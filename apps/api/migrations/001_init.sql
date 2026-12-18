-- Application schema (target-design section 3). Run as app_owner; the application
-- connects as app_runtime, which owns nothing.

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'app_runtime') THEN
    -- Demonstration credential; the repository never holds real secrets.
    CREATE ROLE app_runtime LOGIN PASSWORD 'app_runtime';
  END IF;
END $$;

CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  login         text NOT NULL UNIQUE,
  name          text NOT NULL,
  role          text NOT NULL CHECK (role IN ('initiator', 'operator')),
  password_hash text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE sessions (
  id         text PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
CREATE INDEX sessions_user_idx ON sessions (user_id);

CREATE TABLE tasks (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  author_id       uuid NOT NULL REFERENCES users (id),
  title           text NOT NULL,
  object_code     text NOT NULL,
  instructions    text NOT NULL,
  idempotency_key text NOT NULL,
  -- What the idempotency key stands for: title, object_code, instructions, corrects_task_id.
  content_hash    text NOT NULL,
  -- For the "similar task" warning only: title, object_code, instructions.
  similarity_hash text NOT NULL,
  corrects_task_id uuid REFERENCES tasks (id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (author_id, idempotency_key),
  UNIQUE (corrects_task_id)
);
CREATE INDEX tasks_author_created_idx ON tasks (author_id, created_at DESC, id DESC);
CREATE INDEX tasks_author_similarity_idx ON tasks (author_id, similarity_hash, created_at DESC);

-- The id doubles as the permanent external operation_id.
CREATE TABLE operations (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id          uuid NOT NULL UNIQUE REFERENCES tasks (id),
  delivery         text NOT NULL DEFAULT 'pending'
                   CHECK (delivery IN ('pending', 'retry_wait', 'accepted', 'rejected', 'needs_help')),
  execution        text NOT NULL DEFAULT 'unconfirmed'
                   CHECK (execution IN ('unconfirmed', 'running', 'succeeded', 'failed')),
  control          text NOT NULL DEFAULT 'active' CHECK (control IN ('active', 'released')),
  external_version integer NOT NULL DEFAULT 0 CHECK (external_version >= 0),
  result           jsonb,
  error            jsonb,
  delivery_reason  text,
  -- Since when the delivery is what it is: the age of a problem in the operator's queue.
  delivery_changed_at timestamptz NOT NULL DEFAULT now(),
  released_reason  text,
  accepted_at      timestamptz,
  confirmed_at     timestamptz,
  row_version      bigint NOT NULL DEFAULT 1,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  -- INV-3: a final outcome needs a version and a confirmation time; success needs a result.
  CONSTRAINT operations_final_needs_proof
    CHECK (execution NOT IN ('succeeded', 'failed') OR (external_version > 0 AND confirmed_at IS NOT NULL)),
  CONSTRAINT operations_success_needs_result
    CHECK (execution <> 'succeeded' OR result IS NOT NULL)
);
CREATE INDEX operations_delivery_idx ON operations (delivery);
CREATE INDEX operations_created_idx ON operations (created_at DESC, id DESC);
-- The operator's queue reads this one and the two *_open_* indexes below, each in its own order.
CREATE INDEX operations_needs_help_idx ON operations (delivery_changed_at, id)
  WHERE delivery = 'needs_help' AND control = 'active';
CREATE INDEX operations_confirmed_idx ON operations (confirmed_at) WHERE confirmed_at IS NOT NULL;

CREATE TABLE outbox (
  operation_id      uuid PRIMARY KEY REFERENCES operations (id),
  next_attempt_at   timestamptz NOT NULL DEFAULT now(),
  attempts_in_cycle integer NOT NULL DEFAULT 0 CHECK (attempts_in_cycle >= 0),
  lease_token       uuid,
  lease_until       timestamptz
);
CREATE INDEX outbox_due_idx ON outbox (next_attempt_at);

CREATE TABLE delivery_attempts (
  attempt_id       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  operation_id     uuid NOT NULL REFERENCES operations (id),
  number           integer NOT NULL CHECK (number > 0),
  started_at       timestamptz NOT NULL DEFAULT now(),
  finished_at      timestamptz,
  outcome          text NOT NULL DEFAULT 'in_flight'
                   CHECK (outcome IN ('in_flight', 'abandoned', 'delivered', 'rejected',
                                      'transient_error', 'permanent_error', 'unreadable')),
  code             text,
  response_excerpt text,
  UNIQUE (operation_id, number)
);
CREATE INDEX delivery_attempts_in_flight_idx ON delivery_attempts (started_at)
  WHERE outcome = 'in_flight';

CREATE TABLE inbox_events (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id    text,
  operation_id text,
  raw_body    bytea NOT NULL,
  -- What it says about the operation, null if that cannot be read: a card needs no whole bodies.
  reported_status  text CHECK (reported_status IN ('accepted', 'running', 'succeeded', 'failed')),
  reported_version integer,
  disposition text NOT NULL
              CHECK (disposition IN ('applied', 'stale', 'duplicate', 'conflict', 'quarantined')),
  reason      text,
  received_at timestamptz NOT NULL DEFAULT now(),
  closed_at   timestamptz,
  closed_by   uuid REFERENCES users (id),
  close_reason text,
  row_version bigint NOT NULL DEFAULT 1,
  CHECK ((reported_status IS NULL) = (reported_version IS NULL))
);
CREATE UNIQUE INDEX inbox_events_applied_uq ON inbox_events (event_id) WHERE disposition = 'applied';
CREATE INDEX inbox_events_operation_idx ON inbox_events (operation_id);
CREATE INDEX inbox_events_open_quarantine_idx ON inbox_events (received_at, id)
  WHERE disposition = 'quarantined' AND closed_at IS NULL;

CREATE TABLE operator_actions (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  command        text NOT NULL,
  actor_id       uuid NOT NULL REFERENCES users (id),
  target_type    text NOT NULL CHECK (target_type IN ('operation', 'discrepancy', 'inbox_event')),
  target_id      uuid NOT NULL,
  reason         text,
  version_before bigint,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX operator_actions_target_idx ON operator_actions (target_type, target_id);

CREATE TABLE audit_log (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at           timestamptz NOT NULL DEFAULT clock_timestamp(),
  actor_kind   text NOT NULL CHECK (actor_kind IN ('user', 'system')),
  actor_id     uuid REFERENCES users (id),
  actor_name   text CHECK (actor_name IN ('worker', 'callback', 'reconciler')),
  -- What the record is about.
  entity       text NOT NULL,
  entity_id    text NOT NULL,
  -- Optional grouping key: one query returns the whole history of an operation.
  operation_id uuid REFERENCES operations (id),
  action       text NOT NULL,
  source       text CHECK (source IN ('send_response', 'callback', 'state_query', 'reconciliation')),
  reason       text,
  before       jsonb,
  after        jsonb,
  CHECK ((actor_kind = 'user' AND actor_id IS NOT NULL) OR (actor_kind = 'system' AND actor_name IS NOT NULL))
);
CREATE INDEX audit_log_operation_idx ON audit_log (operation_id, id);
CREATE INDEX audit_log_entity_idx ON audit_log (entity, entity_id, id);

CREATE TABLE discrepancies (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  external_operation_id text NOT NULL,
  operation_id          uuid REFERENCES operations (id),
  kind                  text NOT NULL
                        CHECK (kind IN ('missed_update', 'missing_externally', 'unknown_to_us',
                                        'contradiction', 'content_mismatch', 'result_overdue')),
  fingerprint           text NOT NULL,
  status                text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  details               jsonb,
  opened_at             timestamptz NOT NULL DEFAULT now(),
  closed_at             timestamptz,
  closed_by_kind        text CHECK (closed_by_kind IN ('user', 'system')),
  closed_by             uuid REFERENCES users (id),
  close_reason          text,
  row_version           bigint NOT NULL DEFAULT 1,
  UNIQUE (external_operation_id, kind, fingerprint)
);
CREATE INDEX discrepancies_open_idx ON discrepancies (opened_at, id) WHERE status = 'open';
CREATE INDEX discrepancies_opened_idx ON discrepancies (opened_at DESC, id DESC);
CREATE INDEX discrepancies_operation_idx ON discrepancies (operation_id);

-- The api puts a manual run in the queue; the worker starts it, or one of the schedule.
CREATE TABLE reconciliation_runs (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  trigger      text NOT NULL CHECK (trigger IN ('manual', 'schedule')),
  requested_by uuid REFERENCES users (id),
  status       text NOT NULL DEFAULT 'queued'
               CHECK (status IN ('queued', 'running', 'completed', 'failed')),
  created_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- The real start. Only operations accepted before it can be missing in the export.
  boundary_at  timestamptz,
  finished_at  timestamptz,
  compared     integer,
  fixed        integer,
  opened       integer,
  error        text,
  CHECK ((trigger = 'manual') = (requested_by IS NOT NULL)),
  CHECK ((status = 'queued') = (boundary_at IS NULL)),
  CHECK ((status IN ('completed', 'failed')) = (finished_at IS NOT NULL)),
  CHECK (status <> 'failed' OR error IS NOT NULL)
);
-- At most one run waits or is under way.
CREATE UNIQUE INDEX reconciliation_runs_one_active ON reconciliation_runs ((true))
  WHERE status IN ('queued', 'running');
CREATE INDEX reconciliation_runs_created_idx ON reconciliation_runs (created_at DESC, id DESC);

-- Privileges for the runtime role, only what the design needs.
-- Task content is immutable (no UPDATE/DELETE); operations are never deleted;
-- audit_log and operator_actions are append-only for it (INV-7).
GRANT USAGE ON SCHEMA public TO app_runtime;
GRANT SELECT ON users TO app_runtime;
GRANT SELECT, INSERT ON tasks, operator_actions, audit_log TO app_runtime;
GRANT SELECT, INSERT, UPDATE ON
  operations, delivery_attempts, inbox_events, discrepancies, reconciliation_runs
TO app_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON sessions, outbox TO app_runtime;
