/** Ids of the open discrepancies of an operation, oldest first; `o` is the operations row. */
export const OPEN_DISCREPANCIES_SQL = `ARRAY(SELECT x.id::text FROM discrepancies x
  WHERE x.operation_id = o.id AND x.status = 'open' ORDER BY x.opened_at, x.id)`;

/** The id of our operation a message is about; an id in another form is not ours. */
export const MESSAGE_OPERATION_SQL = `CASE WHEN e.operation_id ~
  '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN e.operation_id::uuid END`;
