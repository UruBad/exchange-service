import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import type { TaskItem } from '../../api.js';
import type { Column } from '../../components/DataTable.js';
import { PageTitle } from '../../components/PageTitle.js';
import { StatusBadge } from '../../components/StatusBadge.js';
import { formatDateTime } from '../../format.js';
import { Pages } from './Pages.js';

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

export function TaskList() {
  const [params, setParams] = useSearchParams();
  const q = params.get('q') ?? '';
  const state = params.get('state') ?? '';
  const [text, setText] = useState(q);
  const applied = useRef(q);

  // the address holds the filters, so that they outlive a reload and a login
  useEffect(() => {
    if (text === applied.current) return;
    const timer = setTimeout(() => {
      applied.current = text;
      setParams((p) => withParam(p, 'q', text), { replace: true });
    }, 300);
    return () => clearTimeout(timer);
  }, [text, setParams]);
  useEffect(() => {
    if (q === applied.current) return;
    applied.current = q; // changed by navigation, not by typing
    setText(q);
  }, [q]);

  const filtered = q !== '' || state !== '';
  const query = new URLSearchParams({ ...(q && { q }), ...(state && { state }) }).toString();
  return (
    <>
      <div className="title-row">
        <PageTitle>Мои задания</PageTitle>
        <Link className="button primary" to="/tasks/new">
          Новое задание
        </Link>
      </div>
      <search className="filters">
        <div className="field">
          <label htmlFor="q">Поиск</label>
          <input
            id="q"
            type="search"
            maxLength={200}
            placeholder="Тема или код объекта"
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
        </div>
        <div className="field">
          <label htmlFor="state">Состояние</label>
          <select
            id="state"
            value={state}
            onChange={(e) =>
              setParams((p) => withParam(p, 'state', e.target.value), { replace: true })
            }
          >
            <option value="">Все</option>
            {STATES.map(([code, label]) => (
              <option key={code} value={code}>
                {label}
              </option>
            ))}
          </select>
        </div>
      </search>
      <Pages
        key={query}
        path="/api/tasks"
        query={query}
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

function withParam(params: URLSearchParams, name: string, value: string) {
  const next = new URLSearchParams(params);
  if (value) next.set(name, value);
  else next.delete(name);
  return next;
}
