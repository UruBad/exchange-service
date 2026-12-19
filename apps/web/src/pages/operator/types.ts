/** What the server tells an operator (apps/api/src/operator, apps/api/src/reconcile). */
export type Command = 'retry' | 'query-state' | 'release' | 'return';
export type Delivery = 'pending' | 'retry_wait' | 'accepted' | 'rejected' | 'needs_help';
export type Execution = 'unconfirmed' | 'running' | 'succeeded' | 'failed';
export type Control = 'active' | 'released';

export type QueueItem = {
  type: 'operation' | 'discrepancy' | 'inbox';
  id: string;
  operation_id: string | null;
  title: string | null;
  reason: string;
  since: string;
  recommended_action: string;
  allowed_actions: Command[];
  /** The one the advice comes down to. */
  recommended_command: Command | null;
  /** Fit for a group retry. */
  group_retry: boolean;
  row_version: number;
};

export type Operation = {
  id: string;
  task_id: string;
  title: string;
  object_code: string;
  author: string;
  delivery: Delivery;
  delivery_reason: string | null;
  execution: Execution;
  control: Control;
  released_reason: string | null;
  external_version: number;
  result: { summary: string; reference: string } | null;
  error: { code: string; message: string } | null;
  accepted_at: string | null;
  confirmed_at: string | null;
  created_at: string;
  open_discrepancies: string[];
  row_version: number;
  allowed_actions: Command[];
};

export type Attempt = {
  attempt_id: string;
  number: number;
  started_at: string;
  finished_at: string | null;
  outcome: string;
  code: string | null;
  response_excerpt: string | null;
};
export type Message = {
  id: string;
  event_id: string | null;
  operation_id: string | null;
  disposition: string;
  reason: string | null;
  received_at: string;
  body: string;
  closed_at: string | null;
  closed_by: string | null;
  close_reason: string | null;
  row_version: number;
};
/** A message in the card of its operation; `reported` is what it says, if that can be read. */
export type ReceivedMessage = Message & {
  reported: { status: Execution | 'accepted'; version: number } | null;
};
export type QuarantinedMessage = Message & { body_bytes: number; problem: QueueItem | null };
export type Discrepancy = {
  id: string;
  external_operation_id: string;
  operation_id: string | null;
  control: Control | null;
  kind: string;
  status: 'open' | 'closed';
  details: { ours: unknown; theirs: unknown } | null;
  reason: string;
  opened_at: string;
  closed_at: string | null;
  closed_by: string | null;
  close_reason: string | null;
  row_version: number;
};
export type HistoryRecord = {
  id: number;
  at: string;
  action: string;
  reason: string | null;
  after: { delivery?: Delivery; code?: string } | null;
  actor: string;
};
export type Card = Operation & {
  instructions: string;
  problems: QueueItem[];
  recommended_command: Command | null;
  attempts: Attempt[];
  events: ReceivedMessage[];
  discrepancies: Discrepancy[];
  history: HistoryRecord[];
};

export type Run = {
  id: string;
  requested_by: string | null;
  status: 'queued' | 'running' | 'completed' | 'failed';
  created_at: string;
  finished_at: string | null;
  compared: number | null;
  fixed: number | null;
  opened: number | null;
  error: string | null;
};
export type Metrics = {
  queue_size: number;
  oldest_unsent_at: string | null;
  last_successful_run_at: string | null;
  /** Since when the background process has left its work undone; null if it works. */
  worker_stalled_since: string | null;
};
