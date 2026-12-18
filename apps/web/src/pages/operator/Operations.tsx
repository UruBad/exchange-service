import { Link } from 'react-router';
import type { Column } from '../../components/DataTable.js';
import { Filters, useFilters } from '../../components/Filters.js';
import { Pages } from '../../components/Pages.js';
import { PageTitle } from '../../components/PageTitle.js';
import { formatDateTime } from '../../format.js';
import { ControlSign, DeliverySign, ExecutionSign } from './Signs.js';
import type { Operation } from './types.js';
import { CONTROL, DELIVERY, EXECUTION } from './words.js';

const CHOICES = [
  { name: 'delivery', label: 'Доставка', options: Object.entries(DELIVERY) },
  { name: 'execution', label: 'Исполнение', options: Object.entries(EXECUTION) },
  { name: 'control', label: 'Контроль', options: Object.entries(CONTROL) },
];
const LISTING = { time: (o: Operation) => o.created_at };

const COLUMNS: Column<Operation>[] = [
  {
    key: 'title',
    header: 'Тема',
    width: '27%',
    render: (o) => (
      <div>
        <Link to={`/operator/operations/${o.id}`}>{o.title}</Link>
        {o.open_discrepancies.length > 0 ? (
          <span className="note">Открытых расхождений: {o.open_discrepancies.length}</span>
        ) : null}
      </div>
    ),
  },
  { key: 'object', header: 'Объект', width: '11%', render: (o) => o.object_code },
  { key: 'delivery', header: 'Доставка', width: '16%', render: (o) => <DeliverySign of={o} /> },
  { key: 'execution', header: 'Исполнение', width: '16%', render: (o) => <ExecutionSign of={o} /> },
  { key: 'control', header: 'Контроль', width: '16%', render: (o) => <ControlSign of={o} /> },
  { key: 'created', header: 'Создано', width: '14%', render: (o) => formatDateTime(o.created_at) },
];

export function Operations() {
  const { query, filtered } = useFilters(CHOICES, true);
  return (
    <>
      <PageTitle>Все операции</PageTitle>
      <Filters choices={CHOICES} search="Тема, код объекта или ID" />
      <Pages
        key={query}
        path="/api/operator/operations"
        query={query}
        listing={LISTING}
        caption="Операции, новые сверху"
        columns={COLUMNS}
        empty={
          <p>{filtered ? 'Ничего не найдено. Измените поиск или отбор.' : 'Операций пока нет.'}</p>
        }
      />
    </>
  );
}
