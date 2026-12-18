import type { Control, Delivery, Execution } from '../exchange/lock.js';

/** Commands an operator can give to an operation, in the order the screen shows them. */
export const COMMANDS = ['retry', 'query-state', 'release', 'return'] as const;
export type Command = (typeof COMMANDS)[number];

export type Signs = {
  delivery: Delivery;
  execution: Execution;
  control: Control;
  /** Ids of the open discrepancies of this operation. */
  open_discrepancies: readonly string[];
};

const RULES: Record<Command, (op: Signs) => boolean> = {
  // an accepted operation is never sent again, even if the other side has forgotten it (A-09)
  retry: (op) =>
    op.control === 'active' && (op.delivery === 'needs_help' || op.delivery === 'retry_wait'),
  'query-state': () => true,
  release: (op) =>
    op.control === 'active' &&
    op.execution !== 'succeeded' &&
    op.execution !== 'failed' &&
    (op.delivery === 'needs_help' || op.open_discrepancies.length > 0),
  return: (op) => op.control === 'released',
};

/** The only place with these rules: the screens show the answer, the commands obey it. */
export const allowedActions = (op: Signs): Command[] => COMMANDS.filter((c) => RULES[c](op));
