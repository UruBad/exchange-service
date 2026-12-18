import type { DiscrepancyKind } from '../exchange/discrepancies.js';
import type { Command } from './allowed.js';

/** What the other side and our rules say about the operation of a row. */
export type Known = {
  /** It was asked after the event the row is about, and has no such operation. */
  notFound: boolean;
  canRetry: boolean;
  /** It has another order under our id: whatever it answers is not applied. */
  foreign: boolean;
};

/** The step in words and the command it comes down to, if one of the operation's does it. */
type Step = { recommended_action: string; command: Command | null };
/** What a row of the queue says: the cause and one safe step. */
export type Advice = { reason: string } & Step;

const step = (recommended_action: string, command: Command | null = null): Step => ({
  recommended_action,
  command,
});
const then = ({ recommended_action, command }: Step, more: string) =>
  step(`${recommended_action}${more}`, command);

const SEND_AGAIN = step(
  'Повторите отправку с тем же ID: во внешней системе этой операции нет',
  'retry',
);
const ACCEPTED_AND_LOST = step(
  'Не отправляйте её снова: выясните у владельца внешней системы, исполнена ли она',
);
const FIND_OWNER = step(
  'Повтор не поможет: чужой результат не применяется. Выясните у владельца внешней системы, чья это операция, затем снимите свою с контроля',
  'release',
);
const ASK_STATE = step('Запросите состояние: операция могла быть принята', 'query-state');

/** `last` is the last attempt to send; it tells why the operation needs help. */
export function operationAdvice(
  reason: string | null,
  last: { outcome: string | null },
  { notFound, canRetry, foreign }: Known,
): Advice {
  return {
    reason: reason ?? 'Отправка не удалась',
    ...(foreign ? FIND_OWNER : notFound && canRetry ? SEND_AGAIN : operationAction(last.outcome)),
  };
}

function operationAction(outcome: string | null): Step {
  if (outcome === 'transient_error') {
    return step(
      'Повторите отправку, когда внешняя система снова доступна: второго исполнения не будет',
      'retry',
    );
  }
  if (outcome === 'permanent_error') {
    return step('Проверьте адрес и доступ к внешней системе, затем повторите отправку', 'retry');
  }
  return ASK_STATE;
}

const ASK_OWNER = step(
  'Выясните настоящий исход у владельца внешней системы, затем закройте расхождение',
);

const DISCREPANCIES: Record<DiscrepancyKind, [reason: string, action: Step]> = {
  missed_update: [
    'Изменение во внешней системе дошло до нас только при сверке',
    step('Проверьте состояние в карточке, затем закройте расхождение'),
  ],
  missing_externally: [
    'Внешняя система приняла операцию, но больше её не находит',
    ACCEPTED_AND_LOST,
  ],
  unknown_to_us: [
    'Во внешней системе есть операция, которой у нас нет',
    step('Выясните у владельца внешней системы, откуда она, затем закройте расхождение'),
  ],
  contradiction: ['Сведения внешней системы противоречат нашим', ASK_OWNER],
  content_mismatch: [
    'Содержание задания во внешней системе отличается от нашего',
    then(FIND_OWNER, ' или закройте расхождение'),
  ],
  result_overdue: [
    'Операция принята, но результат не пришёл в срок',
    step('Запросите состояние', 'query-state'),
  ],
};

export const discrepancyReason = (kind: DiscrepancyKind) => DISCREPANCIES[kind][0];

export function discrepancyAdvice(
  kind: DiscrepancyKind,
  { notFound, canRetry, foreign }: Known,
): Advice {
  const [reason, action] = DISCREPANCIES[kind];
  if (kind === 'result_overdue' && foreign) return { reason, ...FIND_OWNER };
  if (kind !== 'result_overdue' || !notFound) return { reason, ...action };
  return { reason, ...(canRetry ? SEND_AGAIN : ACCEPTED_AND_LOST) };
}

/** `ours`: the message is about an operation that we have. */
export function messageAdvice(reason: string | null, ours: boolean, known: Known): Advice {
  return {
    reason: reason ?? 'Сообщение внешней системы не удалось применить',
    ...messageAction(ours, known),
  };
}

function messageAction(ours: boolean, { notFound, canRetry, foreign }: Known): Step {
  const askable = ours && !foreign;
  if (askable && notFound && canRetry) return then(SEND_AGAIN, '. Затем закройте сообщение');
  if (askable && !notFound) {
    return step('Запросите состояние операции, затем закройте сообщение', 'query-state');
  }
  return step('Выясните у владельца внешней системы, что это за сообщение, затем закройте его');
}
