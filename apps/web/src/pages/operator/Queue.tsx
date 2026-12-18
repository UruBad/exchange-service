import { useState } from 'react';
import { Link } from 'react-router';
import type { Column } from '../../components/DataTable.js';
import { PagesView } from '../../components/Pages.js';
import { PageTitle } from '../../components/PageTitle.js';
import { formatAge, formatMoment } from '../../format.js';
import { usePages } from '../../usePages.js';
import type { QueueItem } from './types.js';
import { useCommand } from './useCommand.js';
import { unsuccessful, useTold } from './useTold.js';

const LISTING = { time: (i: QueueItem) => i.since, oldestFirst: true };
const MAX_BATCH = 100;

type Result =
  | { id: string; ok: true }
  | {
      id: string;
      ok: false;
      code: string;
      message: string;
      row_version?: number;
      changed_at?: string;
    };

/** The version of such a row is the one of the operation itself. */
const canRetry = (i: QueueItem) => i.type === 'operation' && i.allowed_actions.includes('retry');

export function Queue() {
  const pages = usePages('/api/operator/queue', '', LISTING);
  const { send, sending } = useCommand();
  const { notice, tell } = useTold();
  /** The version of a row when it was chosen: what has changed since is not what was chosen. */
  const [chosen, setChosen] = useState<ReadonlyMap<string, number>>(new Map());

  const items = pages.data?.items ?? [];
  const selectable = items.filter(canRetry);
  const selected = selectable.filter((i) => chosen.has(i.id));
  const full = selected.length >= MAX_BATCH;

  const toggle = (item: QueueItem) => {
    const next = new Map(chosen);
    if (!next.delete(item.id)) next.set(item.id, item.row_version);
    setChosen(next);
  };
  const toggleAll = () =>
    setChosen(
      selected.length > 0
        ? new Map()
        : new Map(selectable.slice(0, MAX_BATCH).map((i) => [i.id, i.row_version])),
    );

  const retry = async () => {
    const batch = selected.slice(0, MAX_BATCH);
    const reply = await send<{ results: Result[] }, never>('/api/operator/operations/retry-batch', {
      items: batch.map(({ id }) => ({ id, row_version: chosen.get(id) })),
    });
    if (!reply || reply.kind === 'gone') return;
    void pages.reload();
    if (reply.kind === 'invalid') {
      tell({ tone: 'warning', title: 'Повтор не начат', text: <p>{reply.message}</p> });
    } else if (reply.kind !== 'done') {
      tell(unsuccessful(reply, () => ''));
    } else {
      const { results } = reply.data;
      setChosen((before) => {
        const next = new Map(before);
        for (const r of results) {
          if (r.ok) next.delete(r.id);
          else if (r.row_version) next.set(r.id, r.row_version); // told to the operator just now
        }
        return next;
      });
      const done = results.filter((r) => r.ok).length;
      tell({
        tone: done === results.length ? 'info' : 'warning',
        title: `Поставлено на отправку: ${done} из ${results.length}`,
        text: <Results results={results} batch={batch} />,
      });
    }
  };

  const columns: Column<QueueItem>[] = [
    {
      key: 'choose',
      header: 'Выбрать',
      width: '9%',
      render: (i) =>
        canRetry(i) ? (
          <input
            type="checkbox"
            aria-label={`Выбрать: ${i.title}`}
            checked={chosen.has(i.id)}
            disabled={full && !chosen.has(i.id)}
            onChange={() => toggle(i)}
          />
        ) : null,
    },
    { key: 'what', header: 'Что случилось', width: '44%', render: (i) => <What of={i} /> },
    {
      key: 'age',
      header: 'Ждёт',
      width: '13%',
      render: (i) => (
        <time dateTime={i.since} title={formatMoment(i.since)}>
          {formatAge(i.since)}
        </time>
      ),
    },
    { key: 'todo', header: 'Что сделать', width: '34%', render: (i) => i.recommended_action },
  ];

  return (
    <>
      <PageTitle>Очередь проблем</PageTitle>
      {notice}
      <PagesView
        pages={pages}
        caption="Очередь проблем, старые сверху"
        columns={columns}
        empty={<p>Проблем нет. Здесь появится всё, что требует решения оператора.</p>}
        header={() =>
          selectable.length > 0 ? (
            <div className="batch">
              <button type="button" onClick={toggleAll}>
                {selected.length > 0 ? 'Снять выбор' : 'Выбрать все показанные'}
              </button>
              <button
                type="button"
                className="primary"
                disabled={selected.length === 0 || sending}
                onClick={retry}
              >
                {sending ? 'Отправляем…' : 'Повторить отправку выбранных'}
              </button>
              <span role="status">
                Выбрано: {selected.length}
                {full ? `. Больше ${MAX_BATCH} за один раз нельзя` : ''}
              </span>
            </div>
          ) : null
        }
      />
    </>
  );
}

function What({ of: item }: { of: QueueItem }) {
  return (
    <div>
      {item.operation_id ? (
        <Link to={`/operator/operations/${item.operation_id}`}>{item.title}</Link>
      ) : null}
      <span className={item.operation_id ? 'note' : undefined}>{item.reason}</span>
      {item.type === 'inbox' ? (
        <span className="note">
          <Link to={`/operator/messages/${item.id}`}>Прочитать сообщение</Link>
        </span>
      ) : null}
      {item.type === 'discrepancy' && !item.operation_id ? (
        <span className="note">
          <Link to="/operator/reconciliation?kind=unknown_to_us">Открыть в сверке</Link>
        </span>
      ) : null}
    </div>
  );
}

/** One line for each operation, those that need a look first. */
function Results({ results, batch }: { results: Result[]; batch: QueueItem[] }) {
  const titles = new Map(batch.map((i) => [i.id, i.title]));
  return (
    <ul className="results">
      {[...results.filter((r) => !r.ok), ...results.filter((r) => r.ok)].map((r) => (
        <li key={r.id}>
          {r.ok ? (
            <>
              {titles.get(r.id)}: <span className="muted">поставлена на отправку</span>
            </>
          ) : (
            <>
              <Link to={`/operator/operations/${r.id}`}>{titles.get(r.id)}</Link>: {failure(r)}
            </>
          )}
        </li>
      ))}
    </ul>
  );
}

function failure({ code, message, changed_at }: Extract<Result, { ok: false }>): string {
  if (code === 'STALE') return `${message}, ${formatMoment(changed_at ?? null)}`;
  if (code === 'UNAVAILABLE') return 'ответа нет, отправка могла начаться. Проверьте карточку';
  return message;
}
