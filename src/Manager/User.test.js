import { act, render, waitFor } from '@testing-library/react';
import Cookies from 'js-cookie';
import { useEffect } from 'react';
import { getSession, login, logout } from 'server/login';
import Node from 'src/Core/Base/Node';
import { ManagerUser } from './User';

jest.mock('server/login', () => ({
  getSession: jest.fn(),
  login: jest.fn(),
  logout: jest.fn(),
}));

jest.mock('js-cookie', () => ({
  get: jest.fn(),
  set: jest.fn(),
  remove: jest.fn(),
}));

function StateReader({ onChange }) {
  const state = ManagerUser.State.useState();
  useEffect(() => {
    onChange({
      userId: state.userId,
      loggedIn: state.loggedIn,
      hash: state.hash,
      login: state.login,
      logout: state.logout,
    });
  }, [
    onChange,
    state.userId,
    state.loggedIn,
    state.hash,
    state.login,
    state.logout,
  ]);
  return null;
}

describe('ManagerUser', () => {
  beforeEach(() => {
    Node.resetRoot();
    jest.clearAllMocks();
  });

  it('restores session via getSession without reading or writing userHash cookies', async () => {
    getSession.mockResolvedValue({ loggedIn: true, userId: 'alice' });
    let snapshot = {};

    render(
      <Node>
        <ManagerUser />
        <StateReader
          onChange={(next) => {
            snapshot = next;
          }}
        />
      </Node>,
    );

    await waitFor(() => expect(snapshot.loggedIn).toBe(true));
    expect(snapshot.userId).toBe('alice');
    expect(snapshot.hash).toBeUndefined();
    expect(getSession).toHaveBeenCalledTimes(1);
    expect(login).not.toHaveBeenCalled();
    expect(Cookies.set).not.toHaveBeenCalled();
    expect(Cookies.get).not.toHaveBeenCalled();
    expect(Cookies.remove).toHaveBeenCalledWith('userHash');
  });

  it('logs in and logs out via server actions without storing passwordHash', async () => {
    getSession.mockResolvedValue({ loggedIn: false, userId: null });
    login.mockResolvedValue({ loggedIn: true, userId: 'alice' });
    logout.mockResolvedValue({ loggedIn: false });
    let snapshot = {};

    render(
      <Node>
        <ManagerUser />
        <StateReader
          onChange={(next) => {
            snapshot = next;
          }}
        />
      </Node>,
    );

    await waitFor(() => expect(snapshot.loggedIn).toBe(false));

    await act(async () => {
      await snapshot.login('Alice_01!', 'my-password');
    });

    expect(login).toHaveBeenCalledWith('alice01', 'my-password');
    await waitFor(() => expect(snapshot.loggedIn).toBe(true));
    expect(snapshot.userId).toBe('alice');
    expect(snapshot.hash).toBeUndefined();
    expect(Cookies.set).not.toHaveBeenCalled();

    await act(async () => {
      await snapshot.logout();
    });

    expect(logout).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(snapshot.loggedIn).toBe(false));
    expect(snapshot.userId).toBeNull();
  });
});
