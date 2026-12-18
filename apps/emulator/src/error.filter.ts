import { type ArgumentsHost, Catch, type ExceptionFilter, HttpException } from '@nestjs/common';

type Res = { status(code: number): Res; json(body: unknown): void; headersSent: boolean };

export function databaseUnavailable(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err instanceof AggregateError) return err.errors.some(databaseUnavailable);
  const code = String((err as { code?: unknown }).code ?? '');
  return (
    /^(ECONN|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN|08|57P0|53300)/.test(code) ||
    // pg reports its own timeouts and dropped connections by message only
    /timeout exceeded|read timeout|connection (terminated|timeout|error)/i.test(err.message)
  );
}

/** Every failure becomes {code, message}: 4xx for a bad request, 503 without the database. */
@Catch()
export class ErrorFilter implements ExceptionFilter {
  catch(err: unknown, host: ArgumentsHost) {
    const res = host.switchToHttp().getResponse<Res>();
    if (res.headersSent) return;
    if (err instanceof HttpException) {
      const body = err.getResponse();
      res
        .status(err.getStatus())
        .json(typeof body === 'string' ? { code: 'ERROR', message: body } : body);
      return;
    }
    // malformed JSON, a body that is too large, a malformed path
    const status = Number((err as { status?: unknown } | null)?.status);
    if (status >= 400 && status < 500) {
      res.status(status).json({ code: 'BAD_REQUEST', message: 'Некорректный запрос' });
      return;
    }
    console.error(JSON.stringify({ level: 'error', msg: 'request failed', error: String(err) }));
    if (databaseUnavailable(err)) {
      res.status(503).json({ code: 'UNAVAILABLE', message: 'Сервис временно недоступен' });
    } else {
      res.status(500).json({ code: 'INTERNAL', message: 'Внутренняя ошибка' });
    }
  }
}
