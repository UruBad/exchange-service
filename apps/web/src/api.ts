export type User = { id: string; name: string; role: 'initiator' | 'operator' };

export type Tone = 'success' | 'danger' | 'warning' | 'neutral';
/** Decided by the server; the browser only shows it. */
export type Status = {
  code: string;
  text: string;
  action: 'none' | 'create_corrected' | 'contact_operator';
  tone: Tone;
};

export type TaskItem = {
  id: string;
  title: string;
  object_code: string;
  created_at: string;
  status: Status;
  result: string | null;
  confirmed_at: string | null;
  corrects_task_id: string | null;
  corrected_by_task_id: string | null;
};
export type TaskView = TaskItem & { instructions: string };
export type Page<T> = {
  items: T[];
  next_cursor: string | null;
  total?: number;
  /** The operator's queue: since when the background process has left its work undone. */
  worker_stalled_since?: string | null;
};

/** No answer within this time counts as no answer at all. */
const TIMEOUT_MS = 15_000;

/** `status` is 0 if there was no readable answer: the request may or may not have been carried out. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: Record<string, unknown> = {},
  ) {
    super(typeof body.message === 'string' ? body.message : `HTTP ${status}`);
  }
  get code() {
    return this.body.code;
  }
}

/** `userId`: whose screen has asked, if any; by now it may be the screen of another user. */
type Handlers = {
  unauthorized(userId: string | undefined): void;
  sessionChanged(userId: string | undefined): void;
};
let handlers: Handlers = { unauthorized() {}, sessionChanged() {} };
export const setSessionHandlers = (next: Handlers) => {
  handlers = next;
};

/**
 * Requests are numbered as they are sent. An answer that tells whose session it is, or that there is
 * none, outdates everything asked before it: those answers are about an earlier moment.
 */
let lastAsked = 0;
let lastOutdated = 0;
export const nextRequest = () => ++lastAsked;
export const isOutdated = (asked: number) => asked <= lastOutdated;
/** Without a number: everything asked so far. */
export const outdate = (asked = lastAsked) => {
  lastOutdated = Math.max(lastOutdated, asked);
};

type Options = {
  body?: unknown;
  signal?: AbortSignal;
  /** The user whose screen sends the request; the server refuses it for anyone else. */
  userId?: string;
  /** Signing in and out: 401 is an answer here, not the end of the session. */
  anonymous?: boolean;
  /** Its number, for a caller who needs to know it. */
  asked?: number;
};

/** The only way to the server. Screens behind the login call it through `useApi`. */
export async function request<T>(
  method: 'GET' | 'POST',
  path: string,
  { body, signal, userId, anonymous = false, asked = nextRequest() }: Options = {},
): Promise<{ status: number; data: T }> {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  let status: number;
  let text: string;
  try {
    const res = await fetch(path, {
      method,
      cache: 'no-store',
      headers: {
        ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
        ...(userId ? { 'x-expected-user': userId } : {}),
      },
      body: body === undefined ? null : JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    status = res.status;
    text = await res.text();
  } catch {
    throw new ApiError(0);
  }
  let data: unknown = null;
  try {
    if (text !== '') data = JSON.parse(text);
  } catch {
    if (status < 400) throw new ApiError(0);
  }
  if (status >= 400) {
    const error = new ApiError(
      status,
      data !== null && typeof data === 'object' ? { ...data } : {},
    );
    const over = status === 401 && !anonymous;
    const changed = error.code === 'SESSION_CHANGED';
    if ((over || changed) && !isOutdated(asked)) {
      outdate(asked);
      if (over) handlers.unauthorized(userId);
      else handlers.sessionChanged(userId);
    }
    throw error;
  }
  return { status, data: data as T };
}
