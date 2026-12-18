import { Link } from 'react-router';
import type { Column } from '../../components/DataTable.js';
import { StatusBadge } from '../../components/StatusBadge.js';
import { formatMoment } from '../../format.js';
import type { Question } from './ReasonDialog.js';
import type { Discrepancy } from './types.js';
import { sideLines } from './words.js';

export const closeQuestion = (d: Discrepancy): Question => ({
  title: 'Закрыть расхождение?',
  effect:
    'Расхождение будет отмечено как разобранное и уйдёт из очереди, а состояние операции не изменится.',
  shown: <p className="quoted">{d.reason}</p>,
  submit: 'Закрыть расхождение',
  path: `/api/operator/discrepancies/${d.id}/close`,
  body: { row_version: d.row_version },
});

export const discrepancyNow = (d: Discrepancy) =>
  d.status === 'open'
    ? 'Сейчас расхождение открыто.'
    : `Сейчас расхождение закрыто: ${d.closed_by}, ${d.close_reason}`;

/** `link`: outside the card of the operation. */
export const discrepancyColumns = (
  close: (d: Discrepancy) => void,
  link = false,
): Column<Discrepancy>[] => [
  {
    key: 'what',
    header: 'Что различается',
    width: '46%',
    render: (d) => <DiscrepancyText of={d} link={link} />,
  },
  { key: 'opened', header: 'Открыто', width: '16%', render: (d) => formatMoment(d.opened_at) },
  {
    key: 'state',
    header: 'Состояние',
    width: '38%',
    render: (d) => (
      <div>
        <DiscrepancyState of={d} />
        {d.status === 'open' ? (
          <button type="button" className="quiet" onClick={() => close(d)}>
            Закрыть расхождение
          </button>
        ) : null}
      </div>
    ),
  },
];

/** Where it stands and, once it is closed, who has closed it and why. */
function DiscrepancyState({ of: d }: { of: Discrepancy }) {
  return (
    <>
      {d.status === 'open' ? <StatusBadge tone="warning" text="Открыто" /> : <span>Закрыто</span>}
      {d.status === 'closed' ? (
        <span className="note">
          {d.closed_by}, {formatMoment(d.closed_at)}
          {d.close_reason ? `: ${d.close_reason}` : ''}
        </span>
      ) : d.control === 'released' ? (
        <span className="note">Операция снята с контроля, поэтому в очереди его нет</span>
      ) : null}
    </>
  );
}

function DiscrepancyText({ of: d, link }: { of: Discrepancy; link: boolean }) {
  return (
    <div>
      <span>{d.reason}</span>
      {link && d.operation_id ? (
        <span className="note">
          <Link to={`/operator/operations/${d.operation_id}`}>Открыть операцию</Link>
        </span>
      ) : null}
      {link && !d.operation_id ? (
        <span className="note">ID у внешней системы: {d.external_operation_id}</span>
      ) : null}
      <details>
        <summary>Сравнить сведения</summary>
        <Side name="У нас" side={d.details?.ours} />
        <Side name="У внешней системы" side={d.details?.theirs} />
      </details>
    </div>
  );
}

function Side({ name, side }: { name: string; side: unknown }) {
  const lines = sideLines(side);
  return (
    <div className="side">
      <strong>{name}</strong>
      {lines.length === 0 ? <p className="muted">Сведений нет</p> : null}
      {lines.map(([label, value]) => (
        <p key={label}>
          <span className="muted">{label}:</span> {value}
        </p>
      ))}
    </div>
  );
}
