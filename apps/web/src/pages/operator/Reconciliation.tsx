import { useCallback, useState } from 'react';
import { useSearchParams } from 'react-router';
import type { Column } from '../../components/DataTable.js';
import { Filters, useFilters } from '../../components/Filters.js';
import { PagesView } from '../../components/Pages.js';
import { PageTitle } from '../../components/PageTitle.js';
import { FirstLoad, StaleNotice } from '../../components/Remote.js';
import { StatusBadge } from '../../components/StatusBadge.js';
import { formatAge, formatMoment } from '../../format.js';
import { useApi } from '../../session.js';
import { usePages } from '../../usePages.js';
import { usePolling } from '../../usePolling.js';
import { closeQuestion, discrepancyColumns, discrepancyNow } from './Discrepancies.js';
import { type Question, ReasonDialog } from './ReasonDialog.js';
import type { Discrepancy, Metrics, Run } from './types.js';
import { type Reply, useCommand } from './useCommand.js';
import { unsuccessful, useTold } from './useTold.js';
import { WorkerStopped } from './WorkerStopped.js';
import { DISCREPANCY, RUN } from './words.js';

const RUNS = { time: (r: Run) => r.created_at, size: 5, journal: true };
const DISCREPANCIES = { time: (d: Discrepancy) => d.opened_at };
const CHOICES = [
  {
    name: 'state',
    label: 'Состояние',
    options: [
      ['closed', 'Закрытые'],
      ['all', 'Все'],
    ],
    otherwise: 'Открытые',
  },
  { name: 'kind', label: 'Вид', options: Object.entries(DISCREPANCY) },
] as const;

export function Reconciliation() {
  const { notice, tell } = useTold();
  const { query } = useFilters(CHOICES);
  return (
    <>
      <PageTitle>Сверка с внешней системой</PageTitle>
      {notice}
      <MetricsLine />
      <Runs tell={tell} />
      <section aria-labelledby="discrepancies">
        <h2 id="discrepancies">Расхождения</h2>
        <Filters choices={CHOICES} />
        <DiscrepancyList key={query} tell={tell} />
      </section>
    </>
  );
}

type Tell = ReturnType<typeof useTold>['tell'];

function MetricsLine() {
  const api = useApi();
  const load = useCallback(
    (signal: AbortSignal) => api.get<Metrics>('/api/operator/metrics', signal),
    [api],
  );
  const { reload, ...loaded } = usePolling(load);
  const { data, error } = loaded;
  if (!data) return <FirstLoad error={error} reload={reload} />;
  const last = data.last_successful_run_at;
  return (
    <>
      <WorkerStopped since={data.worker_stalled_since} />
      <dl className="metrics">
        <div>
          <dt>Ждут отправки</dt>
          <dd>{data.queue_size}</dd>
        </div>
        <div>
          <dt>Старейшая ждёт</dt>
          <dd>{data.oldest_unsent_at ? formatAge(data.oldest_unsent_at) : 'Таких нет'}</dd>
        </div>
        <div>
          <dt>Последняя удачная сверка</dt>
          <dd>{last ? formatMoment(last) : 'Ещё не было'}</dd>
        </div>
      </dl>
      <StaleNotice {...loaded} />
    </>
  );
}

function Runs({ tell }: { tell: Tell }) {
  const pages = usePages('/api/operator/reconciliation/runs', '', RUNS);
  const { send, sending } = useCommand();
  const start = async () => {
    const reply = await send<Run, Run>('/api/operator/reconciliation/runs', {});
    if (!reply || reply.kind === 'gone') return;
    void pages.reload();
    if (reply.kind === 'done') {
      tell({ title: 'Запрос на сверку принят', text: <p>Состояние: {RUN[reply.data.status]}.</p> });
    } else if (reply.kind !== 'invalid') {
      tell(unsuccessful(reply, (run) => `Запрошена ${formatMoment(run.created_at)}.`));
    }
  };
  return (
    <section aria-labelledby="runs">
      <div className="title-row">
        <h2 id="runs">Запуски</h2>
        <button type="button" className="primary" disabled={sending} onClick={start}>
          {sending ? 'Запускаем…' : 'Запустить сверку'}
        </button>
      </div>
      <PagesView
        pages={pages}
        caption="Запуски сверки, новые сверху"
        columns={RUN_COLUMNS}
        empty={<p>Сверок ещё не было.</p>}
      />
    </section>
  );
}

const RUN_COLUMNS: Column<Run>[] = [
  { key: 'at', header: 'Запрошена', width: '18%', render: (r) => formatMoment(r.created_at) },
  { key: 'who', header: 'Кем', width: '20%', render: (r) => r.requested_by ?? 'По расписанию' },
  {
    key: 'state',
    header: 'Состояние',
    width: '38%',
    render: (r) => (
      <div>
        {r.status === 'failed' ? <StatusBadge tone="danger" text={RUN.failed} /> : RUN[r.status]}
        {r.status === 'queued' ? (
          <span className="note">
            Обычно это секунды. Если ожидание затянулось, фоновый процесс, возможно, остановлен.
          </span>
        ) : null}
        {r.error ? <span className="note">{r.error}</span> : null}
      </div>
    ),
  },
  {
    key: 'counts',
    header: 'Итог',
    width: '24%',
    render: (r) =>
      r.compared === null ? (
        <span className="muted">Нет данных</span>
      ) : (
        `Сверено ${r.compared}, исправлено ${r.fixed}, новых расхождений ${r.opened}`
      ),
  },
];

/** Open ones unless the address says otherwise. */
function DiscrepancyList({ tell }: { tell: Tell }) {
  const [params] = useSearchParams();
  const state = params.get('state') ?? 'open';
  const kind = params.get('kind');
  const query = new URLSearchParams({
    ...(state !== 'all' && { state }),
    ...(kind && { kind }),
  }).toString();
  const pages = usePages('/api/operator/discrepancies', query, DISCREPANCIES);
  const { send } = useCommand();
  const [question, setQuestion] = useState<Question | null>(null);

  const settle = (reply: Reply<{ current: Discrepancy }, Discrepancy>) => {
    setQuestion((now) => (now === question ? null : now));
    if (reply.kind === 'gone' || reply.kind === 'invalid') return;
    void pages.reload();
    if (reply.kind !== 'done') return tell(unsuccessful(reply, discrepancyNow));
    tell({
      title: 'Ответ сервиса на закрытие расхождения',
      text: <p>{discrepancyNow(reply.data.current)}</p>,
    });
  };
  return (
    <>
      <PagesView
        pages={pages}
        caption="Расхождения, новые сверху"
        columns={discrepancyColumns((d) => setQuestion(closeQuestion(d)), true)}
        empty={<p>Таких расхождений нет.</p>}
      />
      {question ? (
        <ReasonDialog
          key={question.path}
          question={question}
          send={send}
          onClose={() => setQuestion(null)}
          onReply={settle}
        />
      ) : null}
    </>
  );
}
