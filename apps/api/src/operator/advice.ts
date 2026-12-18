import type { DiscrepancyKind } from '../exchange/discrepancies.js';

/** What a row of the queue says: the cause and one safe step. */
export type Advice = { reason: string; recommended_action: string };

const ASK_STATE = 'Запросите состояние: операция могла быть принята';

/** `last` is the last attempt to send; it tells why the operation needs help. */
export function operationAdvice(
  reason: string | null,
  last: { outcome: string | null; code: string | null },
): Advice {
  return {
    reason: reason ?? 'Отправка не удалась',
    recommended_action: operationAction(last.outcome, last.code),
  };
}

function operationAction(outcome: string | null, code: string | null): string {
  if (outcome === 'transient_error') {
    return 'Повторите отправку, когда внешняя система снова доступна: второго исполнения не будет';
  }
  if (outcome === 'permanent_error' && code === '409') {
    // the other side has an operation with this id and another content: its state is not ours
    return 'Не повторяйте отправку: выясните у владельца внешней системы, чья это операция';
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
    'Не отправляйте её снова: выясните у владельца внешней системы, исполнена ли она',
  ],
  unknown_to_us: [
    'Во внешней системе есть операция, которой у нас нет',
    'Выясните у владельца внешней системы, откуда она, затем закройте расхождение',
  ],
  contradiction: ['Сведения внешней системы противоречат нашим', ASK_OWNER],
  content_mismatch: ['Содержание задания во внешней системе отличается от нашего', ASK_OWNER],
  result_overdue: ['Операция принята, но результат не пришёл в срок', 'Запросите состояние'],
};

export function discrepancyAdvice(kind: DiscrepancyKind): Advice {
  const [reason, recommended_action] = DISCREPANCIES[kind];
  return { reason, recommended_action };
}

/** `ours`: the message is about an operation that we have. */
export function messageAdvice(reason: string | null, ours: boolean): Advice {
  return {
    reason: reason ?? 'Сообщение внешней системы не удалось применить',
    recommended_action: ours
      ? 'Запросите состояние операции, затем закройте сообщение'
      : 'Выясните у владельца внешней системы, что это за сообщение, затем закройте его',
  };
}
