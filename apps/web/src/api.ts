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
export type TaskPage = { items: TaskItem[]; next_cursor: string | null; total?: number };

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

let onUnauthorized = () => {};
export const setUnauthorizedHandler = (handler: () => void) => {
  onUnauthorized = handler;
};

type Options = { body?: unknown; signal?: AbortSignal; anonymous?: boolean };

/** The only way to the server. Any 401 also ends the session, except for `anonymous` requests. */
export async function request<T>(
  method: 'GET' | 'POST',
  path: string,
  { body, signal, anonymous = false }: Options = {},
): Promise<{ status: number; data: T }> {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  let status: number;
  let text: string;
  try {
    const res = await fetch(path, {
      method,
      cache: 'no-store',
      headers: method === 'POST' ? { 'content-type': 'application/json' } : {},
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
    if (status === 401 && !anonymous) onUnauthorized();
    throw new ApiError(status, data !== null && typeof data === 'object' ? { ...data } : {});
  }
  return { status, data: data as T };
}

export const get = async <T>(path: string, signal?: AbortSignal) =>
  (await request<T>('GET', path, signal ? { signal } : {})).data;
