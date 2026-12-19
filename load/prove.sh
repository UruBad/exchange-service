#!/bin/sh
# Shows that check.ts can fail: spoils copies of both databases of the stand, one thing at a time.
# After load/run.sh, when the stand is idle: load/prove.sh clean. The stand itself is not changed.
set -eu
cd "$(dirname "$0")/.."
run=load/out/${1:?"name of the run"}
app() { docker exec exchange-load-app-db-1 "$@"; }
emulator() { docker exec exchange-load-emulator-db-1 "$@"; }
app_sql() { app psql -qAt -v ON_ERROR_STOP=1 -U app_owner "$@"; }
emulator_sql() { emulator psql -qAt -v ON_ERROR_STOP=1 -U emulator "$@"; }
drop() {
  app_sql -d postgres -c 'DROP DATABASE IF EXISTS app_copy' 2>/dev/null
  emulator_sql -d postgres -c 'DROP DATABASE IF EXISTS emulator_copy' 2>/dev/null
}
trap 'drop; rm -f "$run.prove.txt"' EXIT

# the application last: a reconciliation after the last change in the emulator is then in the copy
emulator pg_dump -U emulator -Fc -f /tmp/emulator.dump emulator
app pg_dump -U app_owner -Fc -f /tmp/app.dump app

failed=0
# name, what the check has to say (nothing: it has to pass), SQL for the application, for the emulator
try() {
  drop
  app_sql -d postgres -c 'CREATE DATABASE app_copy'
  emulator_sql -d postgres -c 'CREATE DATABASE emulator_copy'
  app pg_restore -U app_owner -d app_copy /tmp/app.dump
  emulator pg_restore -U emulator -d emulator_copy /tmp/emulator.dump
  # replica: without foreign keys, or the database itself would refuse the damage
  [ -z "$3" ] || app_sql -d app_copy -c "SET session_replication_role = replica; $3"
  [ -z "$4" ] || emulator_sql -d emulator_copy -c "$4"
  code=0
  LOAD_APP_DB=postgres://app_owner:app_owner@127.0.0.1:55432/app_copy \
    LOAD_EMULATOR_DB=postgres://emulator:emulator@127.0.0.1:55433/emulator_copy \
    CHECK_DEADLINE_S=4 npx tsx load/check.ts "$run" >"$run.prove.txt" 2>&1 || code=$?
  if [ -z "$2" ]; then
    [ $code -eq 0 ] && verdict=да || verdict=НЕТ
  else
    [ $code -eq 1 ] && grep -q "^ОШИБКА *$2" "$run.prove.txt" && verdict=да || verdict=НЕТ
  fi
  [ $verdict = да ] || failed=1
  echo "$1: код $code, как должно быть: $verdict"
  grep '^ОШИБКА' "$run.prove.txt" | sed 's/^/    /' || true
}

pick() { app_sql -d app -c "SELECT t.id FROM tasks t JOIN operations o ON o.task_id = t.id WHERE $1 LIMIT 1"; }
key=$(grep -m 1 '"status":201' "$run.jsonl" | sed 's/.*"key":"\([^"]*\)".*/\1/')
new=$(pick "o.execution = 'succeeded' AND t.title LIKE '%, заявка %'
  AND t.created_at >= (SELECT created_at FROM tasks WHERE idempotency_key = '$key')")
old=$(pick "o.execution = 'succeeded' AND t.title NOT LIKE '%, заявка %' AND o.external_version = 3
  AND NOT EXISTS (SELECT FROM tasks c WHERE c.corrects_task_id = t.id)")
# one that an operator has retried during the load
retried=$(pick "o.execution = 'succeeded' AND t.title NOT LIKE '%, заявка %' AND EXISTS (
  SELECT FROM operator_actions a WHERE a.target_id = o.id AND a.command = 'retry'
    AND a.created_at >= (SELECT created_at FROM tasks WHERE idempotency_key = '$key'))")
unsent="result = NULL, confirmed_at = NULL, accepted_at = NULL, external_version = 0,
  execution = 'unconfirmed'"

try 'нетронутая копия' '' '' ''
try 'удалена операция нового задания' 'потеряна операция' \
  "DELETE FROM operations WHERE task_id = '$new'" ''
try 'второе исполнение с тем же ID' 'исполнено больше одного раза' '' \
  "INSERT INTO executions (operation_id, reference)
   SELECT operation_id, reference FROM executions WHERE reference = '$new'"
try 'второе исполнение с другим ID' 'одно задание у эмулятора под двумя ID' '' \
  "INSERT INTO operations (operation_id, reference, payload, status, version, result, run_after,
                           created_at, updated_at)
   SELECT 'other', reference, payload, status, version, result, run_after, created_at, updated_at
   FROM operations WHERE reference = '$new';
   INSERT INTO executions (operation_id, reference) VALUES ('other', '$new')"
try 'принято, но нет ни результата, ни расхождения' 'застряло' \
  "UPDATE operations SET execution = 'running', result = NULL, confirmed_at = NULL,
     external_version = 2 WHERE task_id = '$new'" ''
try 'ждёт отправки, но в очереди её нет' 'не затихло' \
  "UPDATE operations SET delivery = 'retry_wait', $unsent WHERE task_id = '$new'" ''
try 'удалено новое задание' 'ответ 201, а такого задания нет' \
  "DELETE FROM operations WHERE task_id = '$new'; DELETE FROM tasks WHERE id = '$new'" ''
try 'добавлено второе задание' 'задание появилось' \
  "WITH twin AS (
     INSERT INTO tasks (author_id, title, object_code, instructions, idempotency_key, content_hash,
                        similarity_hash)
     SELECT author_id, title, object_code, instructions, gen_random_uuid()::text, content_hash,
            similarity_hash FROM tasks WHERE id = '$new' RETURNING id)
   INSERT INTO operations (task_id, delivery) SELECT id, 'needs_help' FROM twin" ''
try 'удалена запись об итоге' 'подтверждённый итог без записи' \
  "DELETE FROM audit_log WHERE action = 'fact_applied' AND after ->> 'execution' = 'succeeded'
     AND operation_id = (SELECT id FROM operations WHERE task_id = '$new')" ''
try 'удалено прежнее задание' 'заданий не столько' \
  "DELETE FROM operations WHERE task_id = '$old'; DELETE FROM tasks WHERE id = '$old'" ''
try 'прежнее исполнено у эмулятора, а у нас «нужна помощь»' 'итог задания, с которым работал' \
  "UPDATE operations SET delivery = 'needs_help', $unsent WHERE task_id = '$retried'" ''
exit $failed
