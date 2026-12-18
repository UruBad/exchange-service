import type { Actor } from '../exchange/audit.js';

/** The system as a whole, when the record does not say which part of it acted. */
export const SYSTEM = 'Система';

const PARTS: Record<Extract<Actor, { kind: 'system' }>['name'], string> = {
  worker: 'Система отправки',
  callback: 'Внешняя система',
  reconciler: 'Сверка',
};

/** Who made a change, for a person to read. */
export const actorName = (row: { user_name: string | null; actor_name: string | null }) =>
  row.user_name ?? PARTS[row.actor_name as keyof typeof PARTS] ?? SYSTEM;
