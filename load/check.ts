/**
 * After the load: waits until nothing is under way, then compares both databases with what k6 was
 * told. Prints every violation and ends with code 1 if there is any.
 * Run: npx tsx load/check.ts load/out/clean
 */
import { readFile } from 'node:fs/promises';
import type { Pool } from 'pg';
import { openStand, SEEDED_TASKS, sleep } from './stand.js';

const DEADLINE_S = Number(process.env.CHECK_DEADLINE_S || 300);
const SHOWN = 5;

type Answer = { task: string; status: 200 | 201; key: string; title: string; author: string };
/** What k6 was told, from its own output. */
type Told = { answers: Answer[]; unknown: Set<string>; created: number };

async function readTold(run: string): Promise<Told> {
  const lines = (await readFile(`${run}.jsonl`, 'utf8')).split('\n').filter(Boolean);
  const records = lines.map((line) => JSON.parse(line) as Partial<Answer> & { unknown?: string });
  const summary = JSON.parse(await readFile(`${run}.json`, 'utf8')) as { tasks_created: number };
  return {
    answers: records.filter((r): r is Answer => r.task !== undefined),
    unknown: new Set(records.flatMap((r) => r.unknown ?? [])),
    created: summary.tasks_created,
  };
}

let violations = 0;
/** Each row of `found` is one violation; an empty list is what has to be. */
function report(what: string, found: unknown[], checked: number) {
  violations += found.length;
  console.log(
    `${found.length === 0 ? 'верно ' : 'ОШИБКА'}  ${what}: ${found.length} из ${checked}`,
  );
  for (const one of found.slice(0, SHOWN)) console.log(`          ${JSON.stringify(one)}`);
}

const rows = async <T extends object>(db: Pool, sql: string, values: unknown[] = []) =>
  (await db.query<T>(sql, values)).rows;

/**
 * Idle: nothing to send, to execute or to report, and a whole reconciliation has begun after the
 * last change in the emulator. What is due only in the second half of the time does not count.
 */
async function waitUntilIdle(app: Pool, emulator: Pool): Promise<unknown[]> {
  const started = Date.now();
  const deadline = started + DEADLINE_S * 1000;
  const soon = new Date(started + DEADLINE_S * 500);
  for (;;) {
    const waits = await rows<{ what: string; n: number }>(
      emulator,
      `SELECT 'исполняется в эмуляторе' AS what, count(*)::int AS n FROM operations
       WHERE status IN ('accepted', 'running') AND run_after <= $1
       UNION ALL
       SELECT 'событий в пути', count(*)::int FROM outgoing_events WHERE status = 'pending'`,
      [soon],
    );
    const [last] = await rows<{ at: Date }>(
      emulator,
      'SELECT max(updated_at) AS at FROM operations',
    );
    waits.push(
      ...(await rows<{ what: string; n: number }>(
        app,
        `SELECT 'ждут отправки' AS what, count(*)::int AS n FROM operations
         WHERE delivery IN ('pending', 'retry_wait')
         UNION ALL SELECT 'строк в очереди отправки', count(*)::int FROM outbox
         UNION ALL SELECT 'попыток в пути', count(*)::int FROM delivery_attempts
           WHERE outcome = 'in_flight'
         UNION ALL SELECT 'нет полной сверки после последнего изменения', 1
           WHERE NOT EXISTS (SELECT FROM reconciliation_runs
                             WHERE status = 'completed' AND boundary_at > $1)`,
        [last?.at],
      )),
    );
    const left = waits.filter(({ n }) => n > 0);
    if (left.length === 0) {
      console.log(`Всё затихло через ${Math.round((Date.now() - started) / 1000)} с`);
      return [];
    }
    if (Date.now() > deadline) return left;
    await sleep(1000);
  }
}

function groupBy<T>(list: T[], key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of list) groups.set(key(item), [...(groups.get(key(item)) ?? []), item]);
  return groups;
}

type Task = {
  id: string;
  author: string;
  idempotency_key: string;
  title: string;
  created_at: Date;
  operation_id: string | null;
  execution: string;
  delivery: string;
  external_version: number;
  act: string | null;
};
type Theirs = { operation_id: string; reference: string; status: string; act: string | null };

async function main() {
  const run = process.argv[2];
  if (!run) throw new Error('Нужен путь к выводу k6 без расширения, например load/out/clean');
  const told = await readTold(run);
  const stand = await openStand();
  const { app, emulator } = stand;
  report('не затихло до срока', await waitUntilIdle(app, emulator), 1);

  const tasks = await rows<Task>(
    app,
    `SELECT t.id, u.login AS author, t.idempotency_key, t.title, t.created_at,
            o.id AS operation_id, o.execution, o.delivery, o.external_version,
            o.result ->> 'reference' AS act
     FROM tasks t JOIN users u ON u.id = t.author_id LEFT JOIN operations o ON o.task_id = t.id`,
  );
  const theirs = await rows<Theirs>(
    emulator,
    `SELECT operation_id, reference, status, result ->> 'reference' AS act FROM operations`,
  );
  const executions = await rows<{ reference: string; n: number }>(
    emulator,
    'SELECT reference, count(*)::int AS n FROM executions GROUP BY reference',
  );
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const theirsById = new Map(theirs.map((o) => [o.operation_id, o]));
  const executed = new Map(executions.map((e) => [e.reference, e.n]));

  // What k6 was told
  const fresh = told.answers.filter((a) => a.status === 201);
  const listed = new Map(told.answers.map((a) => [a.task, a]));
  report(
    'список k6 неполон: счётчик ответов 201 другой',
    fresh.length === told.created && fresh.length > 0
      ? []
      : [{ список: fresh.length, счётчик: told.created }],
    fresh.length,
  );
  report(
    'ответ 201, а такого задания нет',
    fresh.filter((a) => {
      const t = byId.get(a.task);
      return !t || t.author !== a.author || t.idempotency_key !== a.key || t.title !== a.title;
    }),
    fresh.length,
  );
  const ofKey = groupBy(told.answers, (a) => a.key);
  const repeated = [...ofKey.values()].filter((answers) => answers.length > 1);
  report(
    'повтор с тем же ключом дал другое задание',
    repeated.filter((answers) => new Set(answers.map((a) => a.task)).size > 1),
    repeated.length,
  );
  const firstAt = Math.min(...fresh.map((a) => byId.get(a.task)?.created_at.getTime() ?? Infinity));
  const during = tasks.filter((t) => t.created_at.getTime() >= firstAt);
  report(
    'задание появилось, а k6 о нём не знает',
    during.filter((t) => !listed.has(t.id) && !told.unknown.has(t.idempotency_key)),
    during.length,
  );

  const unanswered = during.filter((t) => !listed.has(t.id) && told.unknown.has(t.idempotency_key));
  const total = SEEDED_TASKS + listed.size + unanswered.length;
  report(
    'заданий не столько, сколько записано до нагрузки и создано за неё',
    tasks.length === total ? [] : [{ есть: tasks.length, должно_быть: total }],
    total,
  );

  // Both databases, the seeded rows too
  report(
    'потеряна операция задания',
    tasks.filter((t) => t.operation_id === null).map(({ id, title }) => ({ id, title })),
    tasks.length,
  );
  report(
    'исполнено больше одного раза (по reference)',
    executions.filter((e) => e.n > 1),
    executions.length,
  );
  report(
    'одно задание у эмулятора под двумя ID',
    [...groupBy(theirs, (o) => o.reference)].filter(([, list]) => list.length > 1),
    theirs.length,
  );
  const ours = during.filter((t) => t.operation_id !== null);
  const isNew = new Set(ours.map((t) => t.id));
  const kinds = groupBy(
    await rows<{ operation_id: string; kind: string }>(
      app,
      'SELECT DISTINCT operation_id, kind FROM discrepancies WHERE operation_id IS NOT NULL',
    ),
    (d) => d.operation_id,
  );
  /** Only a seeded operation may differ, and only in the way its discrepancy says. */
  const known = (t: Task, kind: string) =>
    !isNew.has(t.id) && (kinds.get(t.operation_id as string) ?? []).some((d) => d.kind === kind);
  const differs = (t: Task) => {
    const o = theirsById.get(t.operation_id as string);
    const times = executed.get(t.id) ?? 0;
    if (known(t, 'content_mismatch')) return times > 0 || t.delivery === 'accepted';
    if (known(t, 'missing_externally')) return times > 0 || o !== undefined;
    if (t.delivery !== 'accepted') return times > 0 || o !== undefined;
    if (o?.reference !== t.id) return true;
    if (t.execution !== 'succeeded' && t.execution !== 'failed') {
      return times > 0 || isNew.has(t.id) || o.status !== t.execution;
    }
    if (times !== 1) return true;
    if (known(t, 'contradiction')) return o.status === t.execution;
    return o.status !== t.execution || o.act !== t.act;
  };
  report('итог нового задания у сторон разный', ours.filter(differs), ours.length);
  const touched = new Set(
    (
      await rows<{ id: string }>(
        app,
        `SELECT DISTINCT operation_id AS id FROM audit_log
         WHERE actor_kind = 'user' AND action <> 'task_created' AND operation_id IS NOT NULL
           AND at >= $1`,
        [new Date(firstAt)],
      )
    ).map((r) => r.id),
  );
  const seeded = tasks.filter((t) => t.operation_id !== null && !isNew.has(t.id));
  const acted = seeded.filter((t) => touched.has(t.operation_id as string));
  report(
    'итог задания, с которым работал оператор, у сторон разный',
    acted.filter(differs),
    acted.length,
  );
  const others = seeded.filter((t) => !touched.has(t.operation_id as string));
  report('итог остальных прежних заданий у сторон разный', others.filter(differs), others.length);
  const stuck = await rows(
    app,
    `SELECT o.id, o.task_id, o.delivery, o.execution, o.control FROM operations o
     WHERE NOT (o.execution IN ('succeeded', 'failed')
       OR o.delivery = 'rejected'
       OR o.delivery = 'needs_help'
       OR (o.delivery = 'accepted' AND (o.control = 'released' OR EXISTS (
             SELECT FROM discrepancies d WHERE d.operation_id = o.id AND d.status = 'open'))))`,
  );
  report('застряло: ни итога, ни строки у оператора', stuck, tasks.length);

  const finals = tasks.filter((t) => t.execution === 'succeeded' || t.execution === 'failed');
  report(
    'подтверждённый итог без записи в истории',
    await rows(
      app,
      `SELECT o.id, o.task_id, o.execution FROM operations o
       WHERE o.execution IN ('succeeded', 'failed') AND (o.confirmed_at IS NULL
         OR NOT EXISTS (SELECT FROM audit_log l WHERE l.operation_id = o.id
              AND l.action = 'fact_applied' AND l.after ->> 'execution' = o.execution
              AND (l.after ->> 'external_version')::int = o.external_version
              AND l.after -> 'result' = COALESCE(o.result, 'null'))
         OR NOT EXISTS (SELECT FROM audit_log l WHERE l.operation_id = o.id
              AND l.action = 'task_created'))`,
    ),
    finals.length,
  );

  // For the report
  const tally = (list: string[]) =>
    Object.fromEntries([...groupBy(list, (x) => x)].map(([name, all]) => [name, all.length]));
  console.log('Новые задания:', tally(ours.map((t) => `${t.delivery}/${t.execution}`)));
  const [sends] = await rows(
    emulator,
    `SELECT count(*)::int AS operations, count(*) FILTER (WHERE post_count > 1)::int AS sent_again,
            max(post_count) AS most FROM operations WHERE reference = ANY($1)`,
    [during.map((t) => t.id)],
  );
  console.log('Отправки новых заданий, принятые эмулятором:', sends);
  const recent = [new Date(firstAt)];
  const [queue] = await rows<{ n: number }>(
    app,
    `SELECT ((SELECT count(*) FROM operations WHERE delivery = 'needs_help' AND control = 'active')
       + (SELECT count(*) FROM discrepancies d LEFT JOIN operations o ON o.id = d.operation_id
          WHERE d.status = 'open' AND o.control IS DISTINCT FROM 'released')
       + (SELECT count(*) FROM inbox_events
          WHERE disposition = 'quarantined' AND closed_at IS NULL))::int AS n`,
  );
  console.log('Осталось строк в очереди оператора:', queue?.n);
  console.log(
    'Сверки с начала нагрузки:',
    (
      await rows(
        app,
        `SELECT status, count(*)::int AS n, max(compared) AS compared, sum(fixed)::int AS fixed,
                sum(opened)::int AS opened,
                round(avg(extract(epoch FROM finished_at - boundary_at)), 1)::float8 AS avg_s,
                round(max(extract(epoch FROM finished_at - boundary_at)), 1)::float8 AS max_s
         FROM reconciliation_runs WHERE boundary_at >= $1 GROUP BY status`,
        recent,
      )
    ).map((r) => JSON.stringify(r)),
  );
  console.log(
    'Действия операторов:',
    Object.fromEntries(
      (
        await rows<{ command: string; n: number }>(
          app,
          `SELECT command, count(*)::int AS n FROM operator_actions WHERE created_at >= $1
           GROUP BY command ORDER BY command`,
          recent,
        )
      ).map((r) => [r.command, r.n]),
    ),
  );
  console.log(violations === 0 ? 'Нарушений нет' : `Нарушений: ${violations}`);
  await Promise.all([app.end(), emulator.end()]);
  process.exitCode = violations === 0 ? 0 : 1;
}

await main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
