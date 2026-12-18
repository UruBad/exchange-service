import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError } from './api.js';

const REFRESH_MS = 3000;

export type Loaded<T> = { data: T | null; error: ApiError | null; at: Date | null };
type State<T> = Loaded<T> & { load: Step<T> | null };
type Step<T> = (signal: AbortSignal, previous: T | null) => Promise<T>;

const idle = async () => {};
const NOTHING = { data: null, error: null, at: null };

/**
 * Loads now and then every 3 s, except in a hidden tab. A failure keeps the last data and sets
 * `error` until the next success. `load` must be stable; a new one starts from scratch.
 */
export function usePolling<T>(load: Step<T>, { once = false } = {}) {
  const [state, setState] = useState<State<T>>({ ...NOTHING, load });
  const runRef = useRef<(step?: Step<T>) => Promise<void>>(idle);

  useEffect(() => {
    let data: T | null = null;
    let running: AbortController | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const run = async (step = load) => {
      clearTimeout(timer);
      running?.abort();
      const mine = new AbortController();
      running = mine;
      try {
        const next = await step(mine.signal, data);
        if (running !== mine) return;
        data = next;
        setState({ data, error: null, at: new Date(), load });
      } catch (err) {
        if (running !== mine) return;
        const error = err instanceof ApiError ? err : new ApiError(0);
        setState((s) => ({ ...(s.load === load ? s : { ...NOTHING, load }), error }));
      }
      running = null;
      if (!once && document.visibilityState === 'visible') {
        timer = setTimeout(run, REFRESH_MS);
      }
    };
    const onVisibility = () => {
      clearTimeout(timer);
      if (document.visibilityState === 'visible' && !running && !once) void run();
    };

    runRef.current = run;
    void run();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      // an answer that comes after the screen has gone must not start the refreshing again
      runRef.current = idle;
      document.removeEventListener('visibilitychange', onVisibility);
      clearTimeout(timer);
      running?.abort();
      running = null;
    };
  }, [load, once]);

  // what another `load` has brought must not be drawn even once
  const { data, error, at } = state.load === load ? state : NOTHING;
  return {
    data,
    error,
    at,
    reload: useCallback(() => runRef.current(), []),
    /** Another step over the same data, for example the next page. It replaces a refresh on the way. */
    update: useCallback((step: Step<T>) => runRef.current(step), []),
  };
}
