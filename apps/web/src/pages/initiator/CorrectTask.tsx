import { useCallback } from 'react';
import { Link, useParams } from 'react-router';
import type { TaskView } from '../../api.js';
import { Notice } from '../../components/Notice.js';
import { PageTitle } from '../../components/PageTitle.js';
import { FirstLoad } from '../../components/Remote.js';
import { useApi } from '../../session.js';
import { usePolling } from '../../usePolling.js';
import { TaskNotFound } from './TaskCard.js';
import { TaskForm } from './TaskForm.js';

export function CorrectTask() {
  const { id = '' } = useParams();
  const api = useApi();
  const load = useCallback(
    (signal: AbortSignal) => api.get<TaskView>(`/api/tasks/${encodeURIComponent(id)}`, signal),
    [api, id],
  );
  // once: nothing may change under the hands of a person who is typing
  const { data: original, error, reload } = usePolling(load, { once: true });

  if (error?.status === 404) return <TaskNotFound />;
  if (!original) return <FirstLoad error={error} reload={reload} />;
  return (
    <>
      <PageTitle>Исправленное задание</PageTitle>
      {original.corrected_by_task_id ? (
        <Notice>
          Исправление для «{original.title}» уже создано:{' '}
          <Link to={`/tasks/${original.corrected_by_task_id}`}>Исправленное задание</Link>
        </Notice>
      ) : original.status.action !== 'create_corrected' ? (
        <Notice tone="warning">
          Исправить можно только отклонённое или невыполненное задание.{' '}
          <Link to={`/tasks/${original.id}`}>{original.title}</Link>
        </Notice>
      ) : (
        <>
          <p>
            Исправляем <Link to={`/tasks/${original.id}`}>{original.title}</Link>.{' '}
            {original.status.text}
          </p>
          <TaskForm
            key={original.id}
            slot={`correct:${original.id}`}
            initial={{
              title: original.title,
              object_code: original.object_code,
              instructions: original.instructions,
            }}
            correctsTaskId={original.id}
          />
        </>
      )}
    </>
  );
}
