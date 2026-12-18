import type { Tone } from '../../api.js';
import { formatMoment } from '../../format.js';
import type { Command, Control, Delivery, Execution, Operation, Run } from './types.js';

/** Names only. What is allowed or advised always comes from the server. */
export const DELIVERY: Record<Delivery, string> = {
  pending: 'Ждёт отправки',
  retry_wait: 'Ждёт повтора',
  accepted: 'Принято',
  rejected: 'Отклонено',
  needs_help: 'Нужна помощь',
};
export const EXECUTION: Record<Execution, string> = {
  unconfirmed: 'Не подтверждено',
  running: 'Выполняется',
  succeeded: 'Выполнено',
  failed: 'Не выполнено',
};
export const CONTROL: Record<Control, string> = {
  active: 'Активно',
  released: 'Снято с контроля',
};
export const COMMAND: Record<Command, string> = {
  retry: 'Повторить отправку',
  'query-state': 'Запросить состояние',
  release: 'Снять с контроля',
  return: 'Вернуть на контроль',
};
export const RUN: Record<Run['status'], string> = {
  queued: 'Ждёт запуска',
  running: 'Идёт',
  completed: 'Завершена',
  failed: 'Не удалась',
};

/** Only what needs attention is marked; success is the confirmed result and nothing else (INV-3). */
export const deliveryTone: Partial<Record<Delivery, Tone>> = {
  needs_help: 'warning',
  rejected: 'danger',
};
export const executionTone: Partial<Record<Execution, Tone>> = {
  succeeded: 'success',
  failed: 'danger',
};

export const DISCREPANCY: Record<string, string> = {
  missed_update: 'Пропущенное изменение',
  missing_externally: 'У нас принято, у них нет',
  unknown_to_us: 'У них есть, у нас нет',
  contradiction: 'Противоречие',
  content_mismatch: 'Содержание различается',
  result_overdue: 'Результат просрочен',
};

export const ATTEMPT: Record<string, string> = {
  in_flight: 'Ждём ответа',
  abandoned: 'Прервана, исход неизвестен',
  delivered: 'Ответ получен',
  rejected: 'Внешняя система отклонила операцию',
  transient_error: 'Временный сбой',
  permanent_error: 'Отказ, сам собой повтор не начнётся',
  unreadable: 'Ответ не разобрать',
};
export const MESSAGE: Record<string, string> = {
  applied: 'Применено',
  stale: 'Устарело, не применено',
  duplicate: 'Повтор, ничего не изменил',
  conflict: 'Расходится с нашими данными, не применено',
  quarantined: 'Не разобрано, отложено для оператора',
};
export const HISTORY: Record<string, string> = {
  task_created: 'Задание создано',
  delivery_changed: 'Доставка',
  fact_applied: 'Состояние обновлено',
  fact_stale: 'Устаревшее сообщение',
  fact_conflict: 'Противоречивое сообщение',
  fact_not_ours: 'Сообщение не применено',
  retry_requested: 'Повтор отправки',
  state_requested: 'Запрос состояния',
  state_unchanged: 'Состояние прежнее',
  state_not_found: 'Операция не найдена',
  state_query_failed: 'Состояние не получено',
  control_released: 'Снято с контроля',
  control_returned: 'Возвращено на контроль',
  discrepancy_opened: 'Расхождение открыто',
  discrepancy_closed: 'Расхождение закрыто',
  message_closed: 'Сообщение закрыто',
};

const small = (text: string) => text.toLowerCase();

/** The three signs in one line, as the server has returned them. */
export const signsOf = (op: Pick<Operation, 'delivery' | 'execution' | 'control'>) =>
  `Сейчас: доставка — ${small(DELIVERY[op.delivery])}, исполнение — ${small(EXECUTION[op.execution])}, контроль — ${small(CONTROL[op.control])}.`;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const pair = (value: unknown, main: string, extra: string) =>
  isRecord(value) ? `${value[main]} (${value[extra]})` : null;

/** What one side of a discrepancy knows. Fields without a name here are left out. */
export function sideLines(side: unknown): [label: string, value: string][] {
  if (!isRecord(side)) return [];
  const payload = isRecord(side.payload) ? side.payload : {};
  const state = side.status ?? side.execution;
  const lines: [string, unknown][] = [
    ['Доставка', DELIVERY[side.delivery as Delivery]],
    ['Причина', side.delivery_reason],
    ['Состояние', state === 'accepted' ? DELIVERY.accepted : EXECUTION[state as Execution]],
    ['Версия', side.version],
    ['Результат', pair(side.result, 'summary', 'reference')],
    ['Причина неуспеха', pair(side.error, 'message', 'code')],
    ['Принято', typeof side.accepted_at === 'string' ? formatMoment(side.accepted_at) : null],
    ['Номер задания', side.reference],
    ['Тема', payload.title],
    ['Объект', payload.object_code],
    ['Что сделать', payload.instructions],
  ];
  return lines.flatMap(([label, value]): [string, string][] =>
    typeof value === 'string' || typeof value === 'number' ? [[label, String(value)]] : [],
  );
}
