import bcrypt from 'bcryptjs';

const mockCookieJar = new Map();
const mockCookieCalls = [];
const mockS3Store = new Map();
let mockS3ConnectCalls = 0;
let mockS3ConstructCalls = 0;

jest.mock('next/headers', () => ({
  cookies: jest.fn(async () => ({
    get: (name) => {
      const entry = mockCookieJar.get(name);
      return entry ? { name, value: entry.value } : undefined;
    },
    set: (name, value, options) => {
      mockCookieJar.set(name, { value, options });
      mockCookieCalls.push({ action: 'set', name, value, options });
    },
    delete: (name) => {
      mockCookieJar.delete(name);
      mockCookieCalls.push({ action: 'delete', name });
    },
  })),
}));

jest.mock('src/Storage/Service/S3', () => {
  return jest.fn().mockImplementation(() => {
    mockS3ConstructCalls += 1;
    return {
      connect: jest.fn(async () => {
        mockS3ConnectCalls += 1;
      }),
      get: jest.fn(async (key) => {
        if (!mockS3Store.has(key)) {
          return null;
        }
        return JSON.parse(JSON.stringify(mockS3Store.get(key)));
      }),
      set: jest.fn(async (key, value) => {
        if (value === undefined) {
          mockS3Store.delete(key);
        } else {
          mockS3Store.set(key, JSON.parse(JSON.stringify(value)));
        }
        return true;
      }),
    };
  });
});

describe('server/login Server Actions', () => {
  let serverLogin;
  let aliceHash;
  let bobHash;

  beforeAll(async () => {
    process.env.STORAGE_USERS = JSON.stringify({
      id: 'users',
      api: 's3',
      bucket: 'test-bucket',
      path: 'users/',
    });
    process.env.SESSION_SECRET = 'test-session-secret-key-for-unit-tests';
    aliceHash = await bcrypt.hash('alice-secret-pass', 4);
    bobHash = await bcrypt.hash('bob-secret-pass', 4);
    serverLogin = await import('server/login');
  });

  beforeEach(() => {
    mockCookieJar.clear();
    mockCookieCalls.length = 0;
    mockS3Store.clear();
    mockS3Store.set('users/alice.json', {
      passwordHash: aliceHash,
      info: { role: 'user' },
    });
    mockS3Store.set('users/bob.json', {
      passwordHash: bobHash,
      info: { role: 'admin' },
    });
  });

  it('uses users/<userId>.json in getUserData and caches StorageS3 instance', async () => {
    const info1 = await serverLogin.getInfo('Alice');
    const info2 = await serverLogin.getInfo('bob');

    expect(info1).toEqual({ role: 'user' });
    expect(info2).toEqual({ role: 'admin' });
    expect(mockS3ConstructCalls).toBe(1);
    expect(mockS3ConnectCalls).toBe(1);
  });

  it('rejects raw passwordHash as a login credential and never returns hash', async () => {
    const hashAttempt = await serverLogin.login('alice', aliceHash);
    expect(hashAttempt).toEqual({ error: 'INCORRECT_PASSWORD' });
    expect(mockCookieJar.has('protean_session')).toBe(false);

    const validAttempt = await serverLogin.login('alice', 'alice-secret-pass');
    expect(validAttempt).toEqual({ loggedIn: true, userId: 'alice' });
    expect(validAttempt.hash).toBeUndefined();
    expect(validAttempt.passwordHash).toBeUndefined();

    const sessionCookie = mockCookieJar.get('protean_session');
    expect(sessionCookie).toBeDefined();
    expect(sessionCookie.options.httpOnly).toBe(true);
    expect(sessionCookie.options.sameSite).toBe('lax');
    expect(sessionCookie.value).not.toContain(aliceHash);
  });

  it('verifies httpOnly signed session via getSession and clears it on logout', async () => {
    expect(await serverLogin.getSession()).toEqual({
      loggedIn: false,
      userId: null,
    });

    await serverLogin.login('alice', 'alice-secret-pass');
    expect(await serverLogin.getSession()).toEqual({
      loggedIn: true,
      userId: 'alice',
    });

    const cookie = mockCookieJar.get('protean_session');
    mockCookieJar.set('protean_session', {
      ...cookie,
      value: `${cookie.value}tampered`,
    });
    expect(await serverLogin.getSession()).toEqual({
      loggedIn: false,
      userId: null,
    });

    await serverLogin.login('alice', 'alice-secret-pass');
    await serverLogin.logout();
    expect(mockCookieJar.has('protean_session')).toBe(false);
    expect(await serverLogin.getSession()).toEqual({
      loggedIn: false,
      userId: null,
    });
  });

  it('registers initial password for existing user without passwordHash and sets session', async () => {
    mockS3Store.set('users/newbie.json', { info: {} });

    const shortResult = await serverLogin.login('newbie', 'short');
    expect(shortResult).toEqual({ error: 'PASSWORD_TOO_SHORT' });

    const okResult = await serverLogin.login('newbie', 'validpassword123');
    expect(okResult).toEqual({ loggedIn: true, userId: 'newbie' });
    expect(okResult.hash).toBeUndefined();
    expect(mockCookieJar.has('protean_session')).toBe(true);

    const saved = mockS3Store.get('users/newbie.json');
    expect(await bcrypt.compare('validpassword123', saved.passwordHash)).toBe(
      true,
    );
  });

  it('requires valid session or currentPassword for changePassword', async () => {
    const unauth = await serverLogin.changePassword('alice', 'new-password-1');
    expect(unauth.success).toBe(false);

    const missingUser = await serverLogin.changePassword(
      'ghost',
      'new-password-1',
      'anypass',
    );
    expect(missingUser.success).toBe(false);
    expect(mockS3Store.has('users/ghost.json')).toBe(false);

    const wrongPw = await serverLogin.changePassword(
      'alice',
      'new-password-1',
      'wrong-current',
    );
    expect(wrongPw.success).toBe(false);

    await serverLogin.login('alice', 'alice-secret-pass');
    const crossUser = await serverLogin.changePassword(
      'bob',
      'hacked-password',
    );
    expect(crossUser.success).toBe(false);
    expect(
      await bcrypt.compare(
        'bob-secret-pass',
        mockS3Store.get('users/bob.json').passwordHash,
      ),
    ).toBe(true);

    const staleSession = mockCookieJar.get('protean_session');

    const okSession = await serverLogin.changePassword(
      'alice',
      'alice-new-pass-1',
    );
    expect(okSession.success).toBe(true);
    expect(
      await bcrypt.compare(
        'alice-new-pass-1',
        mockS3Store.get('users/alice.json').passwordHash,
      ),
    ).toBe(true);

    // Refreshed session stays valid, while pre-change cookie is invalidated
    expect(await serverLogin.getSession()).toEqual({
      loggedIn: true,
      userId: 'alice',
    });
    mockCookieJar.set('protean_session', staleSession);
    expect(await serverLogin.getSession()).toEqual({
      loggedIn: false,
      userId: null,
    });

    // Can also change password using currentPassword without a session cookie
    mockCookieJar.clear();
    const okCurrentPw = await serverLogin.changePassword(
      'alice',
      'alice-new-pass-2',
      'alice-new-pass-1',
    );
    expect(okCurrentPw.success).toBe(true);
  });

  it('requires valid session or currentPassword for setInfo', async () => {
    const unauth = await serverLogin.setInfo('alice', { displayName: 'Hack' });
    expect(unauth.success).toBe(false);
    expect(mockS3Store.get('users/alice.json').info).toEqual({ role: 'user' });

    await serverLogin.login('alice', 'alice-secret-pass');
    const crossUser = await serverLogin.setInfo('bob', { role: 'pwned' });
    expect(crossUser.success).toBe(false);
    expect(mockS3Store.get('users/bob.json').info).toEqual({ role: 'admin' });

    const okSession = await serverLogin.setInfo('alice', {
      displayName: 'Alice',
    });
    expect(okSession.success).toBe(true);
    expect(mockS3Store.get('users/alice.json').info).toEqual({
      displayName: 'Alice',
    });

    mockCookieJar.clear();
    const wrongPw = await serverLogin.setInfo(
      'alice',
      { displayName: 'Nope' },
      'bad-pass',
    );
    expect(wrongPw.success).toBe(false);

    const okPw = await serverLogin.setInfo(
      'alice',
      { displayName: 'Alice2' },
      'alice-secret-pass',
    );
    expect(okPw.success).toBe(true);
    expect(mockS3Store.get('users/alice.json').info).toEqual({
      displayName: 'Alice2',
    });
  });

  it('rejects non-string currentPassword on session and corrupt non-string passwordHash', async () => {
    await serverLogin.login('alice', 'alice-secret-pass');
    const badTypeWithSession = await serverLogin.changePassword(
      'alice',
      'alice-new-pass-1',
      12345,
    );
    expect(badTypeWithSession.success).toBe(false);

    mockCookieJar.clear();
    mockS3Store.set('users/corrupt.json', {
      passwordHash: { invalid: true },
      info: {},
    });
    const corruptUserAuth = await serverLogin.setInfo(
      'corrupt',
      { displayName: 'Nope' },
      'some-password',
    );
    expect(corruptUserAuth).toEqual({
      success: false,
      message: 'Authentication failed.',
    });
  });
});
