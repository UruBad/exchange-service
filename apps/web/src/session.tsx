import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react';
import {
  ApiError,
  isOutdated,
  nextRequest,
  outdate,
  request,
  setSessionHandlers,
  type User,
} from './api.js';
import { dropForeignDrafts } from './useDraft.js';

type State =
  | { phase: 'loading' }
  | { phase: 'unavailable' }
  | { phase: 'guest'; why: 'new' | 'expired' | 'signed_out' }
  /**
   * `switched`: the previous user of this tab was another person.
   * `elsewhere`: that other person logged in from another tab.
   */
  | { phase: 'user'; user: User; switched: boolean; elsewhere: boolean };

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

/** Requests of a screen, bound to the user it is drawn for and not to whoever is logged in now. */
export function useApi() {
  const { id: userId } = useUser();
  return useMemo(
    () => ({
      get: async <T,>(path: string, signal?: AbortSignal) =>
        (await request<T>('GET', path, { userId, ...(signal ? { signal } : {}) })).data,
      post: <T,>(path: string, body: unknown) => request<T>('POST', path, { userId, body }),
    }),
    [userId],
  );
}

/** An answer to the previous user of this tab says nothing about the screen of the present one. */
const isLate = (state: State, userId: string | undefined) =>
  userId !== undefined && state.phase === 'user' && state.user.id !== userId;

export function SessionProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<State>({ phase: 'loading' });

  const adopt = useCallback((user: User, from: 'form' | 'cookie') => {
    const last = sessionStorage.getItem(LAST_USER);
    dropForeignDrafts(user.id);
    sessionStorage.setItem(LAST_USER, user.id);
    const switched = last !== null && last !== user.id;
    setState((s) =>
      s.phase === 'user' && s.user.id === user.id
        ? s
        : { phase: 'user', user, switched, elsewhere: switched && from === 'cookie' },
    );
  }, []);

  /** Who is signed in now. Changes nothing if a later answer has already told that. */
  const check = useCallback(
    async (from: 'form' | 'cookie', asked = nextRequest()) => {
      const { data } = await request<User>('GET', '/api/me', { asked });
      if (isOutdated(asked)) return;
      outdate(asked);
      adopt(data, from);
    },
    [adopt],
  );

  const reload = useCallback(async () => {
    const asked = nextRequest();
    try {
      await check('cookie', asked);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return; // handled below
      if (isOutdated(asked)) return;
      // a failed check does not take away a screen that is already open
      setState((s) => (s.phase === 'loading' ? { phase: 'unavailable' } : s));
    }
  }, [check]);

  useEffect(() => {
    setSessionHandlers({
      unauthorized: (userId) =>
        setState((s) =>
          s.phase === 'guest' || isLate(s, userId)
            ? s
            : { phase: 'guest', why: s.phase === 'user' ? 'expired' : 'new' },
        ),
      sessionChanged: (userId) => {
        // the old screen goes at once, even if the next request fails
        setState((s) => (isLate(s, userId) ? s : { phase: 'loading' }));
        void reload();
      },
    });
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
    outdate(); // asked with the previous cookie or without one
    await check('form');
  };
  const signOut = async () => {
    const userId = state.phase === 'user' ? state.user.id : '';
    try {
      await request('POST', '/api/auth/logout', { body: {}, userId, anonymous: true });
    } catch (err) {
      if (err instanceof ApiError && err.code === 'SESSION_CHANGED') return; // not ours to end
      if (!(err instanceof ApiError) || err.status !== 401) throw err; // 401: already signed out
    }
    outdate(); // the checks on the way were asked before the session ended
    // the answer may be late too: by now another person may have signed in from another tab
    setState((s) => (isLate(s, userId) ? s : { phase: 'guest', why: 'signed_out' }));
  };

  return <Context value={{ state, reload, signIn, signOut }}>{children}</Context>;
}
