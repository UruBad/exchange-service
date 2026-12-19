-- The operator's pages ask for the latest attempt when a send is overdue.
CREATE INDEX delivery_attempts_started_idx ON delivery_attempts (started_at);
