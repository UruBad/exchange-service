import { createContext, type ReactNode, useCallback, useContext, useEffect, useState } from 'react';
import { ApiError, get, request, setUnauthorizedHandler, type User } from './api.js';
import { dropForeignDrafts } from './useDraft.js';

type State =
  | { phase: 'loading' }
  | { phase: 'unavailable' }
  | { phase: 'guest'; why: 'new' | 'expired' | 'signed_out' }
  /** `switched`: the previous user of this tab was another person. */
  | { phase: 'user'; user: User; switched: boolean };

type Session = {
  state: State;
  reload(): Promise<void>;
  signIn(login: string, password: string): Promise<void>;
  signOut(): Promise<void>;
};

const LAST_USER = 'last-user';
const Context = createContext<Session | null>(null);

export function useSession(): Session {
  const session = useContext(Context);
  if (!session) throw new Error('SessionProvider is missing');
  return session;
}

/** For the screens behind the login. */
export function useUser(): User {
  const { state } = useSession();
  if (state.phase !== 'user') throw new Error('no user');
  return state.user;
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<State>({ phase: 'loading' });

  const adopt = useCallback((user: User) => {
    const last = sessionStorage.getItem(LAST_USER);
    dropForeignDrafts(user.id);
    sessionStorage.setItem(LAST_USER, user.id);
    setState((s) =>
      s.phase === 'user' && s.user.id === user.id
        ? s
        : { phase: 'user', user, switched: last !== null && last !== user.id },
    );
  }, []);

  const reload = useCallback(async () => {
    try {
      adopt(await get<User>('/api/me'));
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return; // handled below
      // a failed check does not take away a screen that is already open
      setState((s) => (s.phase === 'loading' ? { phase: 'unavailable' } : s));
    }
  }, [adopt]);

  useEffect(() => {
    setUnauthorizedHandler(() =>
      setState((s) =>
        s.phase === 'guest' ? s : { phase: 'guest', why: s.phase === 'user' ? 'expired' : 'new' },
      ),
    );
    void reload();
    // the cookie is shared: another person may have logged in from another tab
    const onReturn = () => {
      if (document.visibilityState === 'visible') void reload();
    };
    document.addEventListener('visibilitychange', onReturn);
    window.addEventListener('focus', onReturn);
    return () => {
      document.removeEventListener('visibilitychange', onReturn);
      window.removeEventListener('focus', onReturn);
    };
  }, [reload]);

  const signIn = async (login: string, password: string) => {
    await request('POST', '/api/auth/login', { body: { login, password }, anonymous: true });
    adopt(await get<User>('/api/me'));
  };
  const signOut = async () => {
    try {
      await request('POST', '/api/auth/logout', { body: {}, anonymous: true });
    } catch (err) {
      if (!(err instanceof ApiError) || err.status !== 401) throw err; // 401: already signed out
    }
    setState({ phase: 'guest', why: 'signed_out' });
  };

  return <Context value={{ state, reload, signIn, signOut }}>{children}</Context>;
}
