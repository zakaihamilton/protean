import Cookies from 'js-cookie';
import { useCallback, useEffect } from 'react';
import { getSession, login, logout } from 'server/login';
import { createState } from 'src/Core/Base/State';
import { createConsole } from 'src/Core/Util/Console';

const console = createConsole('ManagerUser');

const LEGACY_STORAGE_KEYS = ['userHash', 'userId'];

function clearLegacyCookies() {
  for (const key of LEGACY_STORAGE_KEYS) {
    Cookies.remove(key);
    Cookies.remove(key, { path: '' });
  }
}

export function ManagerUser() {
  const managerUser = ManagerUser.State.useState();

  const userLogin = useCallback(
    async (userId, password) => {
      const normalizedUserId = userId.toLowerCase().replace(/[^a-z0-9]/g, '');
      try {
        const result = await login(normalizedUserId, password);
        if (result?.loggedIn) {
          managerUser((draft) => {
            draft.userId = result.userId || normalizedUserId;
            draft.loggedIn = true;
          });
          return;
        }
        if (result?.error) {
          throw new Error(result.error);
        }
        throw new Error('UNKNOWN_ERROR');
      } catch (error) {
        managerUser((draft) => {
          draft.userId = null;
          draft.loggedIn = false;
        });
        console.error(error);
        throw error;
      }
    },
    [managerUser],
  );

  const userLogout = useCallback(async () => {
    try {
      await logout();
    } catch (error) {
      console.error(error);
    } finally {
      clearLegacyCookies();
      managerUser((draft) => {
        draft.userId = null;
        draft.loggedIn = false;
      });
    }
  }, [managerUser]);

  useEffect(() => {
    clearLegacyCookies();
    managerUser((draft) => {
      draft.login = userLogin;
      draft.logout = userLogout;
    });
    let active = true;
    getSession()
      .then((result) => {
        if (!active) {
          return;
        }
        if (result?.loggedIn && result.userId) {
          console.log('auto login successful');
          managerUser((draft) => {
            draft.userId = result.userId;
            draft.loggedIn = true;
          });
        } else {
          managerUser((draft) => {
            draft.userId = null;
            draft.loggedIn = false;
          });
        }
      })
      .catch(() => {
        if (!active) {
          return;
        }
        console.log('auto login failed');
        managerUser((draft) => {
          draft.userId = null;
          draft.loggedIn = false;
        });
      });
    return () => {
      active = false;
    };
  }, [managerUser, userLogin, userLogout]);

  return null;
}

ManagerUser.Ready = function ManagerUserReady({ children }) {
  const managerUser = ManagerUser.State.useState();
  if (typeof managerUser.loggedIn === 'undefined') {
    return null;
  }
  return children;
};

ManagerUser.State = createState('ManagerUser.State');
