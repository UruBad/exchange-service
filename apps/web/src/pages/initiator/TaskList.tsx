import { Link } from 'react-router';
import type { TaskItem } from '../../api.js';
import type { Column } from '../../components/DataTable.js';
import { Filters, useFilters } from '../../components/Filters.js';
import { Pages } from '../../components/Pages.js';
import { PageTitle } from '../../components/PageTitle.js';
import { StatusBadge } from '../../components/StatusBadge.js';
import { formatDateTime } from '../../format.js';

/** Names of the filter only. The status of a task always comes from the server. */
const STATES = [
  ['pending', 'Отправляем'],
  ['retry_wait', 'Ждём внешнюю систему'],
  ['accepted', 'Принято, выполняется'],
  ['overdue', 'Результат задерживается'],
  ['needs_help', 'Проблема с отправкой'],
  ['released', 'Исход не подтверждён'],
  ['rejected', 'Отклонено'],
  ['failed', 'Не выполнено'],
  ['succeeded', 'Выполнено'],
] as const;

const needsAction = (t: TaskItem) =>
  t.status.action === 'contact_operator' ||
  (t.status.action === 'create_corrected' && !t.corrected_by_task_id);

const COLUMNS: Column<TaskItem>[] = [
  {
    key: 'title',
    header: 'Тема',
    width: '34%',
    render: (t) => <Link to={`/tasks/${t.id}`}>{t.title}</Link>,
  },
  { key: 'object', header: 'Объект', width: '14%', render: (t) => t.object_code },
  {
    key: 'status',
    header: 'Состояние',
    width: '36%',
    render: (t) => (
      <>
        <StatusBadge {...t.status} />
        {needsAction(t) ? <span className="action-needed">Нужно ваше действие</span> : null}
      </>
    ),
  },
  { key: 'created', header: 'Создано', width: '16%', render: (t) => formatDateTime(t.created_at) },
];

const CHOICES = [{ name: 'state', label: 'Состояние', options: STATES }];
const LISTING = { time: (t: TaskItem) => t.created_at };

export function TaskList() {
  const { query, filtered } = useFilters(CHOICES, true);
  return (
    <>
      <div className="title-row">
        <PageTitle>Мои задания</PageTitle>
        <Link className="button primary" to="/tasks/new">
          Новое задание
        </Link>
      </div>
      <Filters choices={CHOICES} search="Тема или код объекта" />
      <Pages
        key={query}
        path="/api/tasks"
        query={query}
        listing={LISTING}
        caption="Мои задания"
        columns={COLUMNS}
        empty={
          filtered ? (
            <p>Ничего не найдено. Измените поиск или состояние.</p>
          ) : (
            <p>Заданий пока нет. Создайте первое, и здесь будет видно, что с ним происходит.</p>
          )
        }
      />
    </>
  );
}
