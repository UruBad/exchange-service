import type { Stack } from './stack.js';

export type Reply = { status: number; body: unknown; headers: Headers };

/** JSON client that carries one session cookie. */
export type Client = {
  login: string;
  cookie: string;
  request(method: string, path: string, body?: unknown): Promise<Reply>;
  get(path: string): Promise<Reply>;
  post(path: string, body?: unknown): Promise<Reply>;
};

export async function readReply(res: Response): Promise<Reply> {
  const text = await res.text();
  let body: unknown = text === '' ? null : text;
  try {
    if (text !== '') body = JSON.parse(text);
  } catch {
    // keep the text
  }
  return { status: res.status, body, headers: res.headers };
}

/** Logs in through the real API with the demo password and returns a JSON client. */
export async function loginAs(
  stack: Stack,
  login: string,
  baseUrl = stack.apiUrl,
): Promise<Client> {
  const res = await fetch(`${stack.apiUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ login, password: 'demo' }),
  });
  if (res.status !== 204) throw new Error(`login as ${login} failed: ${res.status}`);
  const cookie = (res.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  if (!cookie.startsWith('sid=')) throw new Error('login did not set the sid cookie');
  const request = async (method: string, path: string, body?: unknown) =>
    readReply(
      await fetch(`${baseUrl}${path}`, {
        method,
        headers: { 'content-type': 'application/json', cookie },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
  return {
    login,
    cookie,
    request,
    get: (path) => request('GET', path),
    post: (path, body) => request('POST', path, body),
  };
}
