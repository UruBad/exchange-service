import { type ArgumentsHost, Catch, type ExceptionFilter, HttpException } from '@nestjs/common';

type Res = { status(code: number): Res; json(body: unknown): void; headersSent?: boolean };

const NETWORK_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'ENOTFOUND',
  'EAI_AGAIN',
]);
const SQLSTATES = new Set(['57P01', '57P02', '57P03', '53300']);
// pg reports its own timeouts and dropped connections by message only.
const MESSAGES = [
  /timeout exceeded when trying to connect/i,
  /query read timeout/i,
  /connection terminated/i,
  /connection timeout/i,
  /client has encountered a connection error/i,
];

/** True only for a database that cannot be reached or is shutting down, not for a bad query. */
export function isDatabaseUnavailable(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as { code?: unknown }).code;
  if (typeof code === 'string') {
    if (NETWORK_CODES.has(code) || SQLSTATES.has(code) || code.startsWith('08')) return true;
  }
  if (err instanceof AggregateError && err.errors.some(isDatabaseUnavailable)) return true;
  return MESSAGES.some((re) => re.test(err.message));
}

/** One mapping for the whole process: outage becomes 503, other failures 500 without details. */
@Catch()
export class ErrorFilter implements ExceptionFilter {
  catch(err: unknown, host: ArgumentsHost) {
    if (host.getType() !== 'http') return;
    const res = host.switchToHttp().getResponse<Res>();
    if (res.headersSent) return;

    if (err instanceof HttpException) {
      const body = err.getResponse();
      res
        .status(err.getStatus())
        .json(typeof body === 'string' ? { statusCode: err.getStatus(), message: body } : body);
      return;
    }
    if (isDatabaseUnavailable(err)) {
      console.error(
        JSON.stringify({ level: 'error', msg: 'database unavailable', error: String(err) }),
      );
      res.status(503).json({ code: 'UNAVAILABLE', message: 'Сервис временно недоступен' });
      return;
    }
    // Body parser errors (malformed JSON, too large) carry their own client status.
    const e = err as { status?: unknown; expose?: unknown };
    if (typeof e?.status === 'number' && e.status >= 400 && e.status < 500 && e.expose === true) {
      res.status(e.status).json({ statusCode: e.status, message: 'Некорректный запрос' });
      return;
    }
    console.error(
      JSON.stringify({
        level: 'error',
        msg: 'unhandled error',
        error: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack : undefined,
      }),
    );
    res.status(500).json({ code: 'INTERNAL', message: 'Внутренняя ошибка' });
  }
}
