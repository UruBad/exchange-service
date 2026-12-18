import { useCallback, useState } from 'react';
import { Link, useParams } from 'react-router';
import { PageTitle } from '../../components/PageTitle.js';
import { FirstLoad, StaleNotice } from '../../components/Remote.js';
import { formatAge, formatMoment } from '../../format.js';
import { useApi } from '../../session.js';
import { usePolling } from '../../usePolling.js';
import { type Question, ReasonDialog } from './ReasonDialog.js';
import type { Message, QuarantinedMessage } from './types.js';
import { type Reply, useCommand } from './useCommand.js';
import { unsuccessful, useTold } from './useTold.js';

/** The server sends no more of a body than this. */
const SHOWN_BYTES = 64 * 1024;

const messageNow = (m: Message) =>
  m.closed_at
    ? `Сейчас сообщение закрыто: ${m.closed_by}, ${m.close_reason}`
    : 'Сейчас сообщение ждёт решения.';

export function MessageCard() {
  const { id = '' } = useParams();
  return <MessageOf key={id} id={id} />;
}

function MessageOf({ id }: { id: string }) {
  const api = useApi();
  const path = `/api/operator/inbox/${encodeURIComponent(id)}`;
  const load = useCallback(
    (signal: AbortSignal) => api.get<QuarantinedMessage>(path, signal),
    [api, path],
  );
  const { reload, ...loaded } = usePolling(load);
  const { send } = useCommand();
  const { notice, tell } = useTold();
  const [question, setQuestion] = useState<Question | null>(null);
  const { data: message, error } = loaded;

  if (error?.status === 404) {
    return (
      <>
        <PageTitle>Сообщение не найдено</PageTitle>
        <p>
          Проверьте адрес или вернитесь <Link to="/operator">к очереди проблем</Link>.
        </p>
      </>
    );
  }
  if (!message) return <FirstLoad error={error} reload={reload} />;

  const settle = (reply: Reply<{ current: Message }, Message>) => {
    setQuestion((now) => (now === question ? null : now));
    if (reply.kind === 'gone' || reply.kind === 'invalid') return;
    void reload();
    if (reply.kind !== 'done') return tell(unsuccessful(reply, messageNow));
    tell({
      title: 'Ответ сервиса на закрытие сообщения',
      text: <p>{messageNow(reply.data.current)}</p>,
    });
  };
  const { problem } = message;
  return (
    <article className="card operation">
      <PageTitle>Сообщение внешней системы</PageTitle>
      <p className="muted">Получено {formatMoment(message.received_at)}, не применено</p>
      {notice}
      <section
        className="outcome"
        data-tone={problem ? 'warning' : undefined}
        aria-labelledby="todo"
      >
        <h2 id="todo">{problem ? 'Что сделать' : 'Разобрано'}</h2>
        {problem ? (
          <>
            <p>
              <strong>{problem.recommended_action}</strong>
              <span className="note">
                {message.reason}. Ждёт: {formatAge(problem.since)}
              </span>
            </p>
            {problem.operation_id ? (
              <p>
                Операция:{' '}
                <Link to={`/operator/operations/${problem.operation_id}`}>{problem.title}</Link>
              </p>
            ) : null}
            <button
              type="button"
              onClick={() =>
                setQuestion({
                  title: 'Закрыть сообщение?',
                  effect:
                    'Сообщение будет отмечено как разобранное и уйдёт из очереди, но применено не будет.',
                  submit: 'Закрыть сообщение',
                  path: `${path}/close`,
                  body: { row_version: message.row_version },
                })
              }
            >
              Закрыть сообщение
            </button>
          </>
        ) : (
          <p>
            {message.closed_by}, {formatMoment(message.closed_at)}: {message.close_reason}
          </p>
        )}
      </section>
      <section aria-labelledby="body">
        <h2 id="body">Текст сообщения</h2>
        <pre>{message.body}</pre>
        {message.body_bytes > SHOWN_BYTES ? (
          <p className="muted">
            Показано начало: всё сообщение занимает {message.body_bytes} байт.
          </p>
        ) : null}
      </section>
      <StaleNotice {...loaded} />
      {question ? (
        <ReasonDialog
          question={question}
          send={send}
          onClose={() => setQuestion(null)}
          onReply={settle}
        />
      ) : null}
    </article>
  );
}
