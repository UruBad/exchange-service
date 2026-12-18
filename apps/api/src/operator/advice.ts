import type { DiscrepancyKind } from '../exchange/discrepancies.js';

/** What the other side and our rules say about the operation of a row. */
export type Known = {
  /** It was asked after the event the row is about, and has no such operation. */
  notFound: boolean;
  canRetry: boolean;
  /** It has another order under our id: whatever it answers is not applied. */
  foreign: boolean;
};

/** What a row of the queue says: the cause and one safe step. */
export type Advice = { reason: string; recommended_action: string };

const SEND_AGAIN = 'Повторите отправку с тем же ID: во внешней системе этой операции нет';
const ACCEPTED_AND_LOST =
  'Не отправляйте её снова: выясните у владельца внешней системы, исполнена ли она';
const FIND_OWNER =
  'Повтор не поможет: чужой результат не применяется. Выясните у владельца внешней системы, чья это операция, затем снимите свою с контроля';
const ASK_STATE = 'Запросите состояние: операция могла быть принята';

/** `last` is the last attempt to send; it tells why the operation needs help. */
export function operationAdvice(
  reason: string | null,
  last: { outcome: string | null },
  { notFound, canRetry, foreign }: Known,
): Advice {
  return {
    reason: reason ?? 'Отправка не удалась',
    recommended_action: foreign
      ? FIND_OWNER
      : notFound && canRetry
        ? SEND_AGAIN
        : operationAction(last.outcome),
  };
}

function operationAction(outcome: string | null): string {
  if (outcome === 'transient_error') {
    return 'Повторите отправку, когда внешняя система снова доступна: второго исполнения не будет';
  }
  if (outcome === 'permanent_error') {
    return 'Проверьте адрес и доступ к внешней системе, затем повторите отправку';
  }
  return ASK_STATE;
}

const ASK_OWNER =
  'Выясните настоящий исход у владельца внешней системы, затем закройте расхождение';

const DISCREPANCIES: Record<DiscrepancyKind, [reason: string, action: string]> = {
  missed_update: [
    'Изменение во внешней системе дошло до нас только при сверке',
    'Проверьте состояние в карточке, затем закройте расхождение',
  ],
  missing_externally: [
    'Внешняя система приняла операцию, но больше её не находит',
    ACCEPTED_AND_LOST,
  ],
  unknown_to_us: [
    'Во внешней системе есть операция, которой у нас нет',
    'Выясните у владельца внешней системы, откуда она, затем закройте расхождение',
  ],
  contradiction: ['Сведения внешней системы противоречат нашим', ASK_OWNER],
  content_mismatch: [
    'Содержание задания во внешней системе отличается от нашего',
    `${FIND_OWNER} или закройте расхождение`,
  ],
  result_overdue: ['Операция принята, но результат не пришёл в срок', 'Запросите состояние'],
};

export const discrepancyReason = (kind: DiscrepancyKind) => DISCREPANCIES[kind][0];

export function discrepancyAdvice(
  kind: DiscrepancyKind,
  { notFound, canRetry, foreign }: Known,
): Advice {
  const [reason, action] = DISCREPANCIES[kind];
  if (kind === 'result_overdue' && foreign) return { reason, recommended_action: FIND_OWNER };
  if (kind !== 'result_overdue' || !notFound) return { reason, recommended_action: action };
  return { reason, recommended_action: canRetry ? SEND_AGAIN : ACCEPTED_AND_LOST };
}

/** `ours`: the message is about an operation that we have. */
export function messageAdvice(reason: string | null, ours: boolean, known: Known): Advice {
  return {
    reason: reason ?? 'Сообщение внешней системы не удалось применить',
    recommended_action: messageAction(ours, known),
  };
}

function messageAction(ours: boolean, { notFound, canRetry, foreign }: Known): string {
  const askable = ours && !foreign;
  if (askable && notFound && canRetry) return `${SEND_AGAIN}. Затем закройте сообщение`;
  if (askable && !notFound) return 'Запросите состояние операции, затем закройте сообщение';
  return 'Выясните у владельца внешней системы, что это за сообщение, затем закройте его';
}
