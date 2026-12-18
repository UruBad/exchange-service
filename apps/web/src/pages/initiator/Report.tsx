import { Link, useSearchParams } from 'react-router';
import type { TaskItem } from '../../api.js';
import type { Column } from '../../components/DataTable.js';
import { Pages } from '../../components/Pages.js';
import { PageTitle } from '../../components/PageTitle.js';
import { formatDateTime, localDayStart, toDateInput } from '../../format.js';

const COLUMNS: Column<TaskItem>[] = [
  {
    key: 'confirmed',
    header: 'Подтверждено',
    width: '17%',
    render: (t) => formatDateTime(t.confirmed_at),
  },
  {
    key: 'title',
    header: 'Тема',
    width: '34%',
    render: (t) => <Link to={`/tasks/${t.id}`}>{t.title}</Link>,
  },
  { key: 'object', header: 'Объект', width: '14%', render: (t) => t.object_code },
  { key: 'result', header: 'Результат', width: '35%', render: (t) => t.result },
];

const LISTING = { time: (t: TaskItem) => t.confirmed_at };

/** The current month, unless the address says otherwise. An empty field means no bound. */
function period(params: URLSearchParams) {
  const now = new Date();
  return {
    from: params.get('from') ?? toDateInput(new Date(now.getFullYear(), now.getMonth(), 1)),
    to: params.get('to') ?? toDateInput(now),
  };
}

/** Local days as [start of the first, start of the day after the last), or what is wrong. */
function bounds(from: string, to: string): { query: string } | { error: string } {
  const start = localDayStart(from);
  const end = localDayStart(to, 1);
  if ((from && !start) || (to && !end)) return { error: 'Укажите дату полностью.' };
  if (start && end && start >= end) return { error: 'Начало периода позже конца.' };
  const query = new URLSearchParams();
  if (start) query.set('from', start.toISOString());
  if (end) query.set('to', end.toISOString());
  return { query: query.toString() };
}

export function Report() {
  const [params, setParams] = useSearchParams();
  const { from, to } = period(params);
  const range = bounds(from, to);
  const change = (next: Record<string, string>) =>
    setParams({ from, to, ...next }, { replace: true });
  return (
    <>
      <PageTitle>Отчёт о выполнении</PageTitle>
      <p className="muted">
        Только ваши задания с подтверждённым результатом, по дате подтверждения.
      </p>
      <div className="filters">
        <div className="field">
          <label htmlFor="from">С даты</label>
          <input
            id="from"
            type="date"
            value={from}
            onChange={(e) => change({ from: e.target.value })}
          />
        </div>
        <div className="field">
          <label htmlFor="to">По дату</label>
          <input id="to" type="date" value={to} onChange={(e) => change({ to: e.target.value })} />
        </div>
      </div>
      {'error' in range ? (
        <p className="error" role="alert">
          {range.error}
        </p>
      ) : (
        <Pages
          key={range.query}
          path="/api/report"
          query={range.query}
          caption="Подтверждённые выполнения"
          columns={COLUMNS}
          listing={LISTING}
          header={({ total }) => <p className="total">Выполнено заданий: {total}</p>}
          empty={<p>За этот период подтверждённых выполнений нет.</p>}
        />
      )}
    </>
  );
}
