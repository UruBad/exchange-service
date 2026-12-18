import { useCallback } from 'react';
import { Link, useLocation, useParams } from 'react-router';
import type { TaskView } from '../../api.js';
import { Notice } from '../../components/Notice.js';
import { PageTitle } from '../../components/PageTitle.js';
import { FirstLoad, StaleNotice } from '../../components/Remote.js';
import { StatusBadge } from '../../components/StatusBadge.js';
import { formatDateTime } from '../../format.js';
import { useApi } from '../../session.js';
import { usePolling } from '../../usePolling.js';

export function TaskCard() {
  const { id = '' } = useParams();
  const api = useApi();
  const location = useLocation();
  const load = useCallback(
    (signal: AbortSignal) => api.get<TaskView>(`/api/tasks/${encodeURIComponent(id)}`, signal),
    [api, id],
  );
  const { reload, ...loaded } = usePolling(load);
  const { data: task, error } = loaded;

  if (error?.status === 404) return <TaskNotFound />;
  if (!task) return <FirstLoad error={error} reload={reload} />;
  return (
    <article className="card" key={task.id}>
      <PageTitle>{task.title}</PageTitle>
      {location.state?.alreadyCreated ? (
        <Notice>Это задание уже было создано раньше. Второе не появилось.</Notice>
      ) : null}

      <section className="outcome" data-tone={task.status.tone} aria-label="Состояние">
        <StatusBadge {...task.status} />
        {task.result ? <p className="result">{task.result}</p> : null}
        <NextStep task={task} />
      </section>

      <dl>
        <dt>Код объекта</dt>
        <dd>{task.object_code}</dd>
        <dt>Создано</dt>
        <dd>{formatDateTime(task.created_at)}</dd>
        {task.confirmed_at ? (
          <>
            <dt>Итог подтверждён</dt>
            <dd>{formatDateTime(task.confirmed_at)}</dd>
          </>
        ) : null}
        {task.corrects_task_id ? (
          <>
            <dt>Исправляет</dt>
            <dd>
              <Link to={`/tasks/${task.corrects_task_id}`}>Исходное задание</Link>
            </dd>
          </>
        ) : null}
        <dt>Что сделать</dt>
        <dd className="instructions">{task.instructions}</dd>
      </dl>
      <StaleNotice {...loaded} />
    </article>
  );
}

/** Answers "do I need to do anything". */
function NextStep({ task }: { task: TaskView }) {
  if (task.status.action === 'contact_operator') {
    return (
      <p>
        <strong>Обратитесь к оператору.</strong> Прежнее задание могло быть исполнено, поэтому новое
        может привести ко второму исполнению.
      </p>
    );
  }
  if (task.status.action === 'create_corrected') {
    return task.corrected_by_task_id ? (
      <p>
        Вы уже создали замену:{' '}
        <Link to={`/tasks/${task.corrected_by_task_id}`}>Исправленное задание</Link>
      </p>
    ) : (
      <>
        <p>
          <strong>Нужно ваше действие:</strong> создайте исправленное задание. Прежние данные
          подставятся сами.
        </p>
        <Link className="button primary" to={`/tasks/${task.id}/correct`}>
          Создать исправленное
        </Link>
      </>
    );
  }
  return <p>Вам ничего делать не нужно.</p>;
}

export function TaskNotFound() {
  return (
    <>
      <PageTitle>Задание не найдено</PageTitle>
      <p>
        Проверьте адрес или вернитесь <Link to="/tasks">к списку заданий</Link>.
      </p>
    </>
  );
}
