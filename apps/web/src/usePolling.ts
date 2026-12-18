import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError } from './api.js';

const REFRESH_MS = 3000;

export type Loaded<T> = { data: T | null; error: ApiError | null; at: Date | null };
type Step<T> = (signal: AbortSignal, previous: T | null) => Promise<T>;

/**
 * Loads now and then every 3 s, except in a hidden tab. A failure keeps the last data and sets
 * `error` until the next success. `load` must be stable; a new one starts from scratch.
 */
export function usePolling<T>(load: Step<T>, { once = false } = {}) {
  const [state, setState] = useState<Loaded<T>>({ data: null, error: null, at: null });
  const runRef = useRef<(step: Step<T>) => Promise<void>>(async () => {});

  useEffect(() => {
    let data: T | null = null;
    let running: AbortController | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const run = async (step: Step<T>) => {
      clearTimeout(timer);
      running?.abort();
      const mine = new AbortController();
      running = mine;
      try {
        const next = await step(mine.signal, data);
        if (running !== mine) return;
        data = next;
        setState({ data, error: null, at: new Date() });
      } catch (err) {
        if (running !== mine) return;
        const error = err instanceof ApiError ? err : new ApiError(0);
        setState((s) => ({ ...s, error }));
      }
      running = null;
      if (!once && document.visibilityState === 'visible') {
        timer = setTimeout(() => run(load), REFRESH_MS);
      }
    };
    const onVisibility = () => {
      clearTimeout(timer);
      if (document.visibilityState === 'visible' && !running && !once) void run(load);
    };

    runRef.current = run;
    setState({ data: null, error: null, at: null });
    void run(load);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      clearTimeout(timer);
      running?.abort();
      running = null;
    };
  }, [load, once]);

  return {
    ...state,
    reload: () => runRef.current(load),
    /** Another step over the same data, for example the next page. It replaces a refresh on the way. */
    update: useCallback((step: Step<T>) => runRef.current(step), []),
  };
}
