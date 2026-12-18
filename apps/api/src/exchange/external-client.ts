import { type Fact, parseFact } from './fact.js';
import { isObject, isText, MAX_BODY_BYTES, parseJson } from './wire.js';

export type OutgoingOperation = {
  /** Never changes, whatever the number of attempts: the other side recognises a repeat by it. */
  operationId: string;
  reference: string;
  payload: { title: string; object_code: string; instructions: string };
};

/** `detail` is for the operator, `message` is the external system's own explanation. */
export type SendOutcome =
  | { kind: 'fact'; fact: Fact }
  | { kind: 'transient' | 'malformed' | 'id_conflict' | 'refused'; detail: string }
  | { kind: 'rejected'; code: string; message: string };

/** What the attempt keeps of the exchange: HTTP status or network error, and the answer's start. */
export type Trace = { code: string; excerpt: string | null };

const MAX_TEXT = 500;

/** `body` is undefined if the answer is too long or is not JSON. */
type Answer = { status: number; text: string; body: unknown; echoesToken: boolean };

/** The only code that calls the external system. */
export class ExternalClient {
  private readonly base: string;

  constructor(private readonly cfg: { url: string; token: string; timeoutMs: number }) {
    this.base = cfg.url.replace(/\/+$/, '');
  }

  /** Never throws: every failure of the exchange is an outcome. */
  async sendOperation(
    op: OutgoingOperation,
    attemptId: string,
  ): Promise<SendOutcome & { trace: Trace }> {
    let answer: Answer;
    try {
      answer = await this.exchange('POST', '/operations', {
        operation_id: op.operationId,
        attempt_id: attemptId,
        reference: op.reference,
        payload: op.payload,
      });
    } catch (err) {
      const code = errorCode(err);
      const detail =
        code === 'TIMEOUT'
          ? `Внешняя система не ответила за ${this.cfg.timeoutMs / 1000} с`
          : `Нет связи с внешней системой (${code})`;
      return { kind: 'transient', detail, trace: { code, excerpt: null } };
    }
    const trace = {
      code: String(answer.status),
      excerpt: this.storable(answer.text) || null,
    };
    return { ...this.classify(op, answer), trace };
  }

  private classify(op: OutgoingOperation, { status, body, echoesToken }: Answer): SendOutcome {
    if (status === 408 || status === 429 || status >= 500) {
      return { kind: 'transient', detail: `Внешняя система временно недоступна (${status})` };
    }
    if (echoesToken) {
      // nothing from it may be stored as a fact or shown as a reason
      const detail = `В ответе внешней системы наш токен доступа (${status}), ответ не использован. Операция могла быть принята: запросите её состояние`;
      return { kind: 'malformed', detail };
    }
    if (status >= 200 && status < 300) {
      const fact = parseFact(body);
      if (fact?.operationId === op.operationId) return { kind: 'fact', fact };
      const detail = `Ответ внешней системы не разобрать (${status}). Операция могла быть принята: запросите её состояние`;
      return { kind: 'malformed', detail };
    }
    if (status === 422) {
      if (isObject(body) && isText(body.code) && isText(body.message)) {
        const { code, message } = body;
        return { kind: 'rejected', code: this.storable(code), message: this.storable(message) };
      }
      const detail = `Внешняя система отклонила операцию, но причину не разобрать (${status})`;
      return { kind: 'malformed', detail };
    }
    if (status === 409) {
      const detail = `Внешняя система уже знает операцию с этим ID, но с другим содержанием (${status})`;
      return { kind: 'id_conflict', detail };
    }
    const detail = `Внешняя система не приняла запрос (${status}): проверьте адрес и доступ`;
    return { kind: 'refused', detail };
  }

  /** The timeout covers reading the body too. Throws only if there is no whole answer. */
  private async exchange(method: string, path: string, body: unknown): Promise<Answer> {
    const res = await fetch(`${this.base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.cfg.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
      redirect: 'manual', // a redirect must not carry the token elsewhere
      signal: AbortSignal.timeout(this.cfg.timeoutMs),
    });
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of res.body ?? []) {
      chunks.push(chunk);
      size += chunk.length;
      if (size > MAX_BODY_BYTES) break; // leaving the loop cancels the rest
    }
    return this.read(res.status, Buffer.concat(chunks));
  }

  private read(status: number, bytes: Buffer): Answer {
    const raw = bytes.toString('utf8');
    const body = bytes.length <= MAX_BODY_BYTES ? parseJson(bytes) : undefined;
    // JSON may write any character as an escape, so the token is looked for in the values too
    const decoded = JSON.stringify(body) ?? '';
    const escaped = !raw.includes(this.cfg.token) && decoded.includes(this.cfg.token);
    const text = escaped ? decoded : raw;
    return { status, text, body, echoesToken: text.includes(this.cfg.token) };
  }

  /** Text of the other side in a form PostgreSQL can keep, without our token if it is echoed. */
  private storable(text: string): string {
    const start = text
      .replaceAll(this.cfg.token, '***')
      .replaceAll('\0', '\uFFFD')
      .slice(0, MAX_TEXT);
    return Buffer.from(start).toString(); // replaces a surrogate pair cut in half
  }
}

/** fetch hides the network error in `cause`; its message is not kept, only the code. */
function errorCode(err: unknown): string {
  const { name, code, cause } = (err ?? {}) as { name?: string; code?: unknown; cause?: unknown };
  if (name === 'TimeoutError') return 'TIMEOUT';
  if (typeof code === 'string') return code;
  return cause ? errorCode(cause) : 'NETWORK';
}
