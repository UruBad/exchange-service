import { createHash, timingSafeEqual } from 'node:crypto';

type Req = { headers: { authorization?: string } };
type Res = { status(code: number): { json(body: unknown): void } };

const digest = (value: string) => createHash('sha256').update(value).digest();

/**
 * Bearer check for everything under /operations. Registered before the body parser, so an
 * unauthenticated caller gets 401 whatever it sent. Digests have equal length, which keeps
 * the comparison in constant time.
 */
export function bearerAuth(token: string) {
  const expected = digest(token);
  return (req: Req, res: Res, next: () => void) => {
    const given = /^Bearer +(.+)$/i.exec(req.headers.authorization ?? '')?.[1] ?? '';
    if (timingSafeEqual(digest(given), expected)) return next();
    res.status(401).json({ code: 'UNAUTHORIZED', message: 'Неверный токен доступа' });
  };
}
