'use server';

import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { cookies } from 'next/headers';
import StorageS3 from 'src/Storage/Service/S3';

const SESSION_COOKIE_NAME = 'protean_session';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const SESSION_TTL_SECONDS = Math.floor(SESSION_TTL_MS / 1000);
const EPHEMERAL_SECRET_KEY = '__proteanSessionSecret';

let storage = null;
let storagePromise = null;

function getSessionSecret() {
  const envSecret = process.env.SESSION_SECRET || process.env.AUTH_SECRET;
  if (envSecret) {
    return envSecret;
  }
  if (!globalThis[EPHEMERAL_SECRET_KEY]) {
    globalThis[EPHEMERAL_SECRET_KEY] = crypto.randomBytes(32);
  }
  return globalThis[EPHEMERAL_SECRET_KEY];
}

function digestPasswordHash(passwordHash) {
  return crypto
    .createHash('sha256')
    .update(passwordHash)
    .digest('base64url')
    .slice(0, 16);
}

function signSessionPayload(payload) {
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString(
    'base64url',
  );
  const sigB64 = crypto
    .createHmac('sha256', getSessionSecret())
    .update(payloadB64)
    .digest('base64url');
  return `${payloadB64}.${sigB64}`;
}

function constantTimeStringEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') {
    return false;
  }
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

function verifySessionToken(token) {
  if (!token || typeof token !== 'string') {
    return null;
  }
  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return null;
  }
  const [payloadB64, sigB64] = parts;
  const expectedSigB64 = crypto
    .createHmac('sha256', getSessionSecret())
    .update(payloadB64)
    .digest('base64url');

  if (!constantTimeStringEqual(sigB64, expectedSigB64)) {
    return null;
  }

  try {
    const payload = JSON.parse(
      Buffer.from(payloadB64, 'base64url').toString('utf8'),
    );
    if (!payload || typeof payload !== 'object') {
      return null;
    }
    const userId = normalizeAndValidateUserId(payload.userId);
    if (typeof payload.exp !== 'number' || payload.exp <= Date.now()) {
      return null;
    }
    if (typeof payload.sv !== 'string' || !payload.sv) {
      return null;
    }
    return { userId, exp: payload.exp, sv: payload.sv };
  } catch {
    return null;
  }
}

async function setSessionCookie(userId, passwordHash) {
  const now = Date.now();
  const token = signSessionPayload({
    userId,
    iat: now,
    exp: now + SESSION_TTL_MS,
    sv: digestPasswordHash(passwordHash),
  });
  const cookieStore = await cookies();
  cookieStore.set(SESSION_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    maxAge: SESSION_TTL_SECONDS,
  });
}

async function getAuthenticatedUser() {
  try {
    const cookieStore = await cookies();
    const token = cookieStore.get(SESSION_COOKIE_NAME)?.value;
    const verified = verifySessionToken(token);
    if (!verified) {
      return null;
    }
    const userData = await getUserData(verified.userId);
    if (
      !userData ||
      typeof userData !== 'object' ||
      typeof userData.passwordHash !== 'string'
    ) {
      return null;
    }
    if (
      !constantTimeStringEqual(
        verified.sv,
        digestPasswordHash(userData.passwordHash),
      )
    ) {
      return null;
    }
    return { userId: verified.userId, userData };
  } catch {
    return null;
  }
}

async function getStorageInstance() {
  if (storage) {
    return storage;
  }
  if (!storagePromise) {
    storagePromise = (async () => {
      const storageEnv = process.env.STORAGE_USERS;
      if (!storageEnv) {
        throw new Error('Storage users not found');
      }
      const instance = new StorageS3();
      await instance.connect(JSON.parse(storageEnv));
      storage = instance;
      return instance;
    })().catch((error) => {
      storagePromise = null;
      throw error;
    });
  }
  return storagePromise;
}

function normalizeAndValidateUserId(rawUserId) {
  if (!rawUserId || typeof rawUserId !== 'string') {
    throw new Error('User ID must be a non-empty string.');
  }
  const normalizedId = rawUserId.toLowerCase();
  if (!/^[a-z0-9]+$/.test(normalizedId)) {
    throw new Error(
      'User ID must only contain letters (a-z) and numbers (0-9).',
    );
  }
  return normalizedId;
}

async function getUserData(rawUserId) {
  const userId = normalizeAndValidateUserId(rawUserId);
  const key = `users/${userId}.json`;

  const instance = await getStorageInstance();
  return await instance.get(key);
}

async function saveUserData(rawUserId, data) {
  const userId = normalizeAndValidateUserId(rawUserId);
  const key = `users/${userId}.json`;

  const instance = await getStorageInstance();
  return await instance.set(key, data);
}

async function authorizeUserAction(rawUserId, currentPassword) {
  const userId = normalizeAndValidateUserId(rawUserId);
  const session = await getAuthenticatedUser();

  if (session) {
    if (session.userId !== userId) {
      return { authorized: false, message: 'Unauthorized.' };
    }
    if (
      currentPassword !== undefined &&
      currentPassword !== null &&
      currentPassword !== ''
    ) {
      if (typeof currentPassword !== 'string') {
        return { authorized: false, message: 'Current password is incorrect.' };
      }
      const storedHash = session.userData?.passwordHash;
      if (
        !storedHash ||
        !(await bcrypt.compare(currentPassword, storedHash))
      ) {
        return { authorized: false, message: 'Current password is incorrect.' };
      }
    }
    return {
      authorized: true,
      userId,
      userData: session.userData,
      viaSession: true,
    };
  }

  if (!currentPassword || typeof currentPassword !== 'string') {
    return { authorized: false, message: 'Authentication required.' };
  }

  const userData = await getUserData(userId);
  if (
    !userData ||
    typeof userData !== 'object' ||
    typeof userData.passwordHash !== 'string' ||
    !userData.passwordHash
  ) {
    return { authorized: false, message: 'Authentication failed.' };
  }

  const matches = await bcrypt.compare(currentPassword, userData.passwordHash);
  if (!matches) {
    return { authorized: false, message: 'Current password is incorrect.' };
  }

  return { authorized: true, userId, userData, viaSession: false };
}

export async function login(rawUserId, password) {
  const userId = normalizeAndValidateUserId(rawUserId);
  if (!password || typeof password !== 'string') {
    throw new Error('Password is required.');
  }

  const userData = await getUserData(userId);

  if (userData === null) {
    return {
      error: 'USER_NOT_FOUND',
    };
  }

  const storedHash = userData.passwordHash;

  if (storedHash) {
    let passwordsMatch = false;
    try {
      passwordsMatch = await bcrypt.compare(password, storedHash);
    } catch (_compareError) {
      throw new Error(
        'Login failed due to a server error during password check.',
      );
    }

    if (passwordsMatch) {
      await setSessionCookie(userId, storedHash);
      return {
        loggedIn: true,
        userId,
      };
    }
    return {
      error: 'INCORRECT_PASSWORD',
    };
  }

  try {
    if (password.length < 8) {
      return {
        error: 'PASSWORD_TOO_SHORT',
      };
    }
    const saltRounds = 10;
    const newPasswordHash = await bcrypt.hash(password, saltRounds);

    const dataToSave = typeof userData === 'object' ? { ...userData } : {};
    dataToSave.passwordHash = newPasswordHash;
    if (!dataToSave.info) {
      dataToSave.info = {};
    }

    const saved = await saveUserData(userId, dataToSave);

    if (saved) {
      await setSessionCookie(userId, newPasswordHash);
      return {
        loggedIn: true,
        userId,
      };
    }
    throw new Error('Failed to save initial password.');
  } catch (registrationError) {
    const message =
      registrationError instanceof Error
        ? registrationError.message
        : 'Server error during initial password registration.';
    throw new Error(`Password registration failed: ${message}`);
  }
}

export async function getSession() {
  const session = await getAuthenticatedUser();
  if (!session) {
    return { loggedIn: false, userId: null };
  }
  return { loggedIn: true, userId: session.userId };
}

export async function logout() {
  const cookieStore = await cookies();
  cookieStore.delete(SESSION_COOKIE_NAME);
  return { loggedIn: false };
}

export async function changePassword(
  rawUserId,
  newPassword,
  currentPassword,
) {
  const auth = await authorizeUserAction(rawUserId, currentPassword);
  if (!auth.authorized) {
    return { success: false, message: auth.message };
  }

  if (!newPassword || typeof newPassword !== 'string') {
    return { success: false, message: 'New password is required.' };
  }
  if (newPassword.length < 8) {
    return {
      success: false,
      message: 'Password must be at least 8 characters long.',
    };
  }

  const userData =
    auth.userData && typeof auth.userData === 'object'
      ? { ...auth.userData }
      : {};
  if (!userData.info) {
    userData.info = {};
  }

  try {
    const saltRounds = 10;
    const newPasswordHash = await bcrypt.hash(newPassword, saltRounds);

    userData.passwordHash = newPasswordHash;

    const saved = await saveUserData(auth.userId, userData);

    if (saved) {
      if (auth.viaSession) {
        await setSessionCookie(auth.userId, newPasswordHash);
      }
      return { success: true, message: 'Password changed successfully.' };
    }
    return { success: false, message: 'Failed to save updated user data.' };
  } catch (_hashError) {
    return { success: false, message: 'Server error during password hashing.' };
  }
}

export async function setInfo(rawUserId, info, currentPassword) {
  const auth = await authorizeUserAction(rawUserId, currentPassword);
  if (!auth.authorized) {
    return { success: false, message: auth.message };
  }

  if (typeof info !== 'object' || info === null || Array.isArray(info)) {
    return {
      success: false,
      message: 'Info must be a valid JSON object (not an array or null).',
    };
  }

  const userData =
    auth.userData && typeof auth.userData === 'object'
      ? { ...auth.userData }
      : {};

  userData.info = info;

  const saved = await saveUserData(auth.userId, userData);

  if (saved) {
    return { success: true, message: 'User information updated successfully.' };
  }
  return {
    success: false,
    message: 'Failed to save updated user information.',
  };
}

export async function getInfo(rawUserId) {
  const userId = normalizeAndValidateUserId(rawUserId);

  try {
    const userData = await getUserData(userId);

    if (userData && typeof userData === 'object' && userData.info) {
      return userData.info;
    }
    return null;
  } catch (_error) {
    return null;
  }
}
