-- Emulator schema. It never shares a database, role or code with the application.

CREATE TABLE operations (
  operation_id text PRIMARY KEY,
  reference    text NOT NULL,
  payload      jsonb NOT NULL,
  status       text NOT NULL DEFAULT 'accepted'
               CHECK (status IN ('accepted', 'running', 'succeeded', 'failed')),
  version      integer NOT NULL DEFAULT 1 CHECK (version > 0),
  result       jsonb,
  error        jsonb,
  -- when the execution is due; stored, so a restart neither loses nor restarts the delay
  run_after    timestamptz NOT NULL,
  -- every authenticated POST that named this operation, conflicting ones included
  post_count   integer NOT NULL DEFAULT 1,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX emulator_operations_due_idx ON operations (run_after) WHERE status IN ('accepted', 'running');

-- Deliberately no unique constraint on operation_id or reference: a double execution must be visible.
CREATE TABLE executions (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  operation_id text NOT NULL,
  reference    text NOT NULL,
  executed_at  timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX executions_reference_idx ON executions (reference);

CREATE TABLE outgoing_events (
  id              uuid PRIMARY KEY, -- event_id, the same for every retry
  operation_id    text NOT NULL,
  version         integer NOT NULL,
  body            text NOT NULL, -- text, not jsonb: every retry sends and signs the same bytes
  -- dropped: a failure mode lost it on purpose, it was never sent
  status          text NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'delivered', 'undelivered', 'dropped')),
  -- effects of failure modes: send it twice; send it after the later events of the operation
  duplicated      boolean NOT NULL DEFAULT false,
  sent_last       boolean NOT NULL DEFAULT false,
  attempts        integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX outgoing_events_due_idx ON outgoing_events (next_attempt_at) WHERE status = 'pending';
CREATE INDEX outgoing_events_order_idx ON outgoing_events (operation_id, version);

CREATE TABLE failure_modes (
  kind            text PRIMARY KEY
                  CHECK (kind IN ('unavailable', 'lose_response_after_execution', 'duplicate_event',
                                  'delay_event', 'reorder_events', 'drop_event',
                                  'malformed_response', 'malformed_event', 'hold_response',
                                  'slow_execution')),
  enabled         boolean NOT NULL DEFAULT false,
  -- units left; null: until turned off
  remaining       integer CHECK (remaining IS NULL OR remaining >= 0),
  params          jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at      timestamptz NOT NULL DEFAULT now()
);
