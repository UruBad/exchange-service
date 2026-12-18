import { type ExternalState, type Fact, parseFact, parseState } from './fact.js';
import { isId, isObject, isText, MAX_BODY_BYTES, parseJson } from './wire.js';

export type OutgoingOperation = {
  /** Never changes, whatever the number of attempts: the other side recognises a repeat by it. */
  operationId: string;
  reference: string;
  payload: { title: string; object_code: string; instructions: string };
};

/**
 * `detail` is for the operator: words only, and no codes. Those are kept apart, in `trace` or
 * `code`. `message` is the external system's own explanation.
 */
export type SendOutcome =
  | { kind: 'fact'; fact: Fact }
  | { kind: 'transient' | 'malformed' | 'id_conflict' | 'refused'; detail: string }
  | { kind: 'rejected'; code: string; message: string };

/** What a question about the state of an operation brings; `detail` is for the operator. */
export type StateOutcome =
  | { kind: 'state'; state: ExternalState }
  | { kind: 'not_found' | 'unavailable' | 'malformed'; detail: string; code: string };

/** One page of all operations of the other side; `detail` is for the operator. */
export type PageOutcome =
  | {
      kind: 'page';
      states: ExternalState[];
      /** Items that cannot be read: what they are about is unknown. */
      unreadable: number;
      nextCursor: string | null;
    }
  | { kind: 'transient' | 'malformed' | 'refused'; detail: string; code: string };

/** What the attempt keeps of the exchange: HTTP status or network error, and the answer's start. */
export type Trace = { code: string; excerpt: string | null };

const PAGE_SIZE = 500;
/** 500 tasks with the longest texts, every character written as a JSON escape, take 13 MB. */
const MAX_PAGE_BYTES = 16 * 1024 * 1024;
const MAX_TEXT = 500;
const MAX_DEPTH = 100;

/** `body` is undefined if the answer is too long, nested too deeply or is not JSON. */
type Answer = { status: number; text: string; body: unknown; echoesToken: boolean };

/** The only code that calls the external system. */
export class ExternalClient {
  private readonly base: string;
  private readonly tokenPattern: RegExp;

  constructor(private readonly cfg: { url: string; token: string; timeoutMs: number }) {
    this.base = cfg.url.replace(/\/+$/, '');
    this.tokenPattern = inAnyJsonForm(cfg.token);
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
      const { code, detail } = this.noAnswer(err);
      return { kind: 'transient', detail, trace: { code, excerpt: null } };
    }
    const trace = {
      code: String(answer.status),
      excerpt: this.storable(answer.text) || null,
    };
    return { ...this.classify(op, answer), trace };
  }

  /** Never throws either. Nothing here says that the operation has failed: that is a fact. */
  async queryState(operationId: string): Promise<StateOutcome> {
    let answer: Answer;
    try {
      answer = await this.exchange('GET', `/operations/${operationId}`);
    } catch (err) {
      return { kind: 'unavailable', ...this.noAnswer(err) };
    }
    const { status, body, echoesToken } = answer;
    const code = String(status);
    if (echoesToken) return { kind: 'malformed', detail: ECHOED_SECRET, code };
    if (status === 404) {
      return { kind: 'not_found', detail: 'Внешняя система не нашла операцию с этим ID', code };
    }
    if (status < 200 || status >= 300) {
      const detail = isTemporary(status)
        ? UNAVAILABLE
        : status === 401 || status === 403
          ? 'Внешняя система не приняла наш ключ доступа'
          : 'Внешняя система не сообщила состояние';
      return { kind: 'unavailable', detail, code };
    }
    const state = parseState(body);
    if (state?.fact.operationId === operationId) return { kind: 'state', state };
    return { kind: 'malformed', detail: UNREADABLE, code };
  }

  /** Never throws either, not even when `signal` stops it: the caller knows that it did. */
  async listOperations(cursor: string | null, signal?: AbortSignal): Promise<PageOutcome> {
    const query = new URLSearchParams({ limit: String(PAGE_SIZE), ...(cursor && { cursor }) });
    let answer: Answer;
    try {
      answer = await this.exchange('GET', `/operations?${query}`, undefined, {
        signal,
        maxBytes: MAX_PAGE_BYTES,
      });
    } catch (err) {
      return { kind: 'transient', ...this.noAnswer(err) };
    }
    const { status, body, echoesToken } = answer;
    const code = String(status);
    if (isTemporary(status)) return { kind: 'transient', detail: UNAVAILABLE, code };
    if (status < 200 || status >= 300) {
      return { kind: 'refused', detail: 'Внешняя система не отдала список операций', code };
    }
    const page = echoesToken ? null : parsePage(body);
    return page ?? { kind: 'malformed', detail: 'Страницу операций не разобрать', code };
  }

  private noAnswer(err: unknown): { code: string; detail: string } {
    const code = errorCode(err);
    const detail =
      code === 'TIMEOUT'
        ? `Внешняя система не ответила за ${this.cfg.timeoutMs / 1000} с`
        : 'Нет связи с внешней системой';
    return { code, detail };
  }

  private classify(op: OutgoingOperation, { status, body, echoesToken }: Answer): SendOutcome {
    if (isTemporary(status)) return { kind: 'transient', detail: UNAVAILABLE };
    // nothing from it may be stored as a fact or shown as a reason
    if (echoesToken) return { kind: 'malformed', detail: `${ECHOED_SECRET}. ${ASK_STATE}` };
    if (status >= 200 && status < 300) {
      const fact = parseFact(body);
      if (fact?.operationId === op.operationId) return { kind: 'fact', fact };
      return { kind: 'malformed', detail: `${UNREADABLE}. ${ASK_STATE}` };
    }
    if (status === 422) {
      if (isObject(body) && isText(body.code) && isText(body.message)) {
        const { code, message } = body;
        return { kind: 'rejected', code: this.storable(code), message: this.storable(message) };
      }
      const detail = 'Внешняя система отклонила операцию, но причину не разобрать';
      return { kind: 'malformed', detail };
    }
    if (status === 409) {
      const detail = 'Внешняя система уже знает операцию с этим ID, но с другим содержанием';
      return { kind: 'id_conflict', detail };
    }
    const detail = 'Внешняя система не приняла запрос: проверьте адрес и доступ';
    return { kind: 'refused', detail };
  }

  /** The timeout covers reading the body too. Throws only if there is no whole answer. */
  private async exchange(
    method: string,
    path: string,
    body?: unknown,
    { signal, maxBytes = MAX_BODY_BYTES }: { signal?: AbortSignal; maxBytes?: number } = {},
  ): Promise<Answer> {
    const timeout = AbortSignal.timeout(this.cfg.timeoutMs);
    const res = await fetch(`${this.base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.cfg.token}`,
        'content-type': 'application/json',
      },
      body: body === undefined ? null : JSON.stringify(body),
      redirect: 'manual', // a redirect must not carry the token elsewhere
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    });
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of res.body ?? []) {
      chunks.push(chunk);
      size += chunk.length;
      if (size > maxBytes) break; // leaving the loop cancels the rest
    }
    return this.read(res.status, Buffer.concat(chunks), maxBytes);
  }

  private read(status: number, bytes: Buffer, maxBytes: number): Answer {
    const text = bytes.toString('utf8');
    const parsed = bytes.length <= maxBytes ? parseJson(bytes) : undefined;
    const body = isDeeperThan(MAX_DEPTH, parsed) ? undefined : parsed;
    return { status, text, body, echoesToken: text.search(this.tokenPattern) >= 0 };
  }

  /** Text of the other side in a form PostgreSQL can keep, without our token if it is echoed. */
  private storable(text: string): string {
    const start = text
      .replaceAll(this.tokenPattern, '***')
      .replaceAll('\0', '\uFFFD')
      .slice(0, MAX_TEXT);
    return Buffer.from(start).toString(); // replaces a surrogate pair cut in half
  }
}

const UNAVAILABLE = 'Внешняя система временно недоступна';
const UNREADABLE = 'Ответ внешней системы не разобрать';
const ECHOED_SECRET =
  'В ответе внешней системы оказались секретные данные нашего сервиса, ответ не использован';
const ASK_STATE = 'Операция могла быть принята: запросите её состояние';

const isTemporary = (status: number) => status === 408 || status === 429 || status >= 500;

/** Null if the page itself is broken; a broken item is only counted. */
function parsePage(body: unknown): Extract<PageOutcome, { kind: 'page' }> | null {
  if (!isObject(body) || !Array.isArray(body.items)) return null;
  const { items, next_cursor: next } = body;
  if (next !== null && (!isId(next) || items.length === 0)) return null;
  const states = items.map(parseState).filter((state) => state !== null);
  return { kind: 'page', states, unreadable: items.length - states.length, nextCursor: next };
}

/**
 * JSON may write any character as \uXXXX, and a slash as \/ too. The pattern works on the raw
 * text, so it also finds the token in an answer that is cut off or is not JSON at all.
 */
function inAnyJsonForm(token: string): RegExp {
  const forms = Array.from(token, (char) => {
    const hex = char.charCodeAt(0).toString(16).padStart(2, '0');
    const escaped = `\\\\u00(?i:${hex})`;
    return `(?:${char === '/' ? '\\\\?' : ''}\\x${hex}|${escaped})`;
  });
  return new RegExp(forms.join(''), 'g');
}

/** Never goes deeper than the limit itself, so no answer can exhaust the stack. */
function isDeeperThan(limit: number, value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  return limit === 0 || Object.values(value).some((inner) => isDeeperThan(limit - 1, inner));
}

/** fetch hides the network error in `cause`; its message is not kept, only the code. */
function errorCode(err: unknown): string {
  const { name, code, cause } = (err ?? {}) as { name?: string; code?: unknown; cause?: unknown };
  if (name === 'TimeoutError') return 'TIMEOUT';
  if (typeof code === 'string') return code;
  return cause ? errorCode(cause) : 'NETWORK';
}
