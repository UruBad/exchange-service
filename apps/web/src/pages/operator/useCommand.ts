import { useRef, useState } from 'react';
import { ApiError } from '../../api.js';
import { useApi } from '../../session.js';

/** What has come back from a command. A screen shows it and draws no conclusion of its own. */
export type Reply<T, C> =
  | { kind: 'done'; data: T }
  | { kind: 'stale'; by: string; at: string; current: C }
  /** Refused or failed, with the fresh state if the server has sent it. */
  | { kind: 'refused'; message: string; code: unknown; current: C | null }
  /** Something is wrong with what the operator has typed. */
  | { kind: 'invalid'; message: string }
  /** No answer: it may have been carried out. */
  | { kind: 'unknown' }
  /** The session is over or is another person's; the whole screen goes. */
  | { kind: 'gone' };

export type Send = <T, C>(path: string, body: unknown) => Promise<Reply<T, C> | null>;

/** Sends one command at a time, and never by itself. Null: another one is still on its way. */
export function useCommand(): { send: Send; sending: boolean } {
  const api = useApi();
  const busy = useRef(false); // a second click may come before the button is drawn as disabled
  const [sending, setSending] = useState(false);
  const send: Send = async <T, C>(path: string, body: unknown) => {
    if (busy.current) return null;
    busy.current = true;
    setSending(true);
    try {
      return { kind: 'done', data: (await api.post<T>(path, body)).data } as const;
    } catch (err) {
      return explain<T, C>(err instanceof ApiError ? err : new ApiError(0));
    } finally {
      busy.current = false;
      setSending(false);
    }
  };
  return { send, sending };
}

function explain<T, C>({ status, code, body, message }: ApiError): Reply<T, C> {
  if (status === 401 || code === 'SESSION_CHANGED') return { kind: 'gone' };
  if (code === 'STALE') {
    const { changed_by, changed_at, current } = body;
    return {
      kind: 'stale',
      by: String(changed_by),
      at: String(changed_at),
      current: current as C,
    };
  }
  if (status === 400) {
    const { reason } = (body.fields ?? {}) as { reason?: string };
    return { kind: 'invalid', message: reason ?? message };
  }
  // the only failure of the server that says what has happened
  if (status === 0 || (status >= 500 && code !== 'STATE_UNAVAILABLE')) return { kind: 'unknown' };
  return { kind: 'refused', message, code, current: (body.current as C | undefined) ?? null };
}
