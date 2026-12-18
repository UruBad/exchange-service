import type { Control, Delivery, Execution } from '../exchange/lock.js';

export const STATUS_CODES = [
  'succeeded',
  'failed',
  'rejected',
  'released',
  'needs_help',
  'overdue',
  'accepted',
  'retry_wait',
  'pending',
] as const;
export type StatusCode = (typeof STATUS_CODES)[number];

export type StatusInput = {
  delivery: Delivery;
  execution: Execution;
  control: Control;
  /** An open result_overdue discrepancy exists. */
  resultOverdue: boolean;
  /** Why the external system refused or failed the operation. */
  reason: string | null;
};

export type InitiatorStatus = {
  code: StatusCode;
  text: string;
  action: 'none' | 'create_corrected' | 'contact_operator';
  tone: 'success' | 'danger' | 'warning' | 'neutral';
};

const withReason = (text: string, reason: string | null) => (reason ? `${text}: ${reason}` : text);

/** The table of spec section 3: the first matching row wins. Only `succeeded` looks like success. */
export function initiatorStatus(op: StatusInput): InitiatorStatus {
  if (op.execution === 'succeeded') {
    return { code: 'succeeded', text: 'Выполнено', action: 'none', tone: 'success' };
  }
  if (op.execution === 'failed') {
    const text = withReason('Не выполнено', op.reason);
    return { code: 'failed', text, action: 'create_corrected', tone: 'danger' };
  }
  if (op.delivery === 'rejected') {
    const text = withReason('Отклонено внешней системой', op.reason);
    return { code: 'rejected', text, action: 'create_corrected', tone: 'danger' };
  }
  if (op.control === 'released') {
    const text = 'Исход не подтверждён, оператор снял задание с контроля';
    return { code: 'released', text, action: 'contact_operator', tone: 'warning' };
  }
  if (op.delivery === 'needs_help') {
    const text = 'Есть проблема с отправкой, разбирается оператор';
    return { code: 'needs_help', text, action: 'none', tone: 'warning' };
  }
  if (op.delivery === 'accepted' && op.resultOverdue) {
    const text = 'Результат задерживается, разбирается оператор';
    return { code: 'overdue', text, action: 'none', tone: 'warning' };
  }
  if (op.delivery === 'accepted') {
    return { code: 'accepted', text: 'Принято, выполняется', action: 'none', tone: 'neutral' };
  }
  if (op.delivery === 'retry_wait') {
    const text = 'Отправляем, внешняя система пока недоступна';
    return { code: 'retry_wait', text, action: 'none', tone: 'neutral' };
  }
  return { code: 'pending', text: 'Отправляем', action: 'none', tone: 'neutral' };
}

/** SQL for StatusInput.resultOverdue; `o` is the operations row. */
export const RESULT_OVERDUE_SQL = `EXISTS (SELECT FROM discrepancies d
  WHERE d.operation_id = o.id AND d.kind = 'result_overdue' AND d.status = 'open')`;

/**
 * The same table in SQL, because paging needs the filter inside the query.
 * A test compares it with initiatorStatus over every combination of the signs.
 */
export const STATUS_CODE_SQL = `CASE
  WHEN o.execution = 'succeeded' THEN 'succeeded'
  WHEN o.execution = 'failed' THEN 'failed'
  WHEN o.delivery = 'rejected' THEN 'rejected'
  WHEN o.control = 'released' THEN 'released'
  WHEN o.delivery = 'needs_help' THEN 'needs_help'
  WHEN o.delivery = 'accepted' AND ${RESULT_OVERDUE_SQL} THEN 'overdue'
  ELSE o.delivery
END`;
