import { useCallback, useState } from 'react';
import { Link, useParams } from 'react-router';
import { type Column, DataTable } from '../../components/DataTable.js';
import { PageTitle } from '../../components/PageTitle.js';
import { FirstLoad, StaleNotice } from '../../components/Remote.js';
import { formatAge, formatMoment } from '../../format.js';
import { useApi } from '../../session.js';
import { usePolling } from '../../usePolling.js';
import { closeQuestion, discrepancyColumns, discrepancyNow } from './Discrepancies.js';
import { type Question, ReasonDialog } from './ReasonDialog.js';
import { ControlSign, DeliverySign, ExecutionSign } from './Signs.js';
import type {
  Attempt,
  Card,
  Command,
  Discrepancy,
  HistoryRecord,
  ReceivedMessage,
} from './types.js';
import { type Reply, useCommand } from './useCommand.js';
import { unsuccessful, useTold } from './useTold.js';
import {
  ATTEMPT,
  COMMAND,
  DELIVERY,
  externalState,
  failureText,
  HISTORY,
  MESSAGE,
  signsOf,
} from './words.js';

type Done = { current: Card; outcome?: string };
/** A question about the operation or about one of its discrepancies. */
type Asked =
  | { about: 'operation'; command: Command; question: Question }
  | {
      about: 'discrepancy';
      question: Question;
    };

export function OperationCard() {
  const { id = '' } = useParams();
  return <CardOf key={id} id={id} />; // nothing of one operation may be left on another
}

function CardOf({ id }: { id: string }) {
  const api = useApi();
  const path = `/api/operator/operations/${encodeURIComponent(id)}`;
  const load = useCallback((signal: AbortSignal) => api.get<Card>(path, signal), [api, path]);
  const { reload, update, ...loaded } = usePolling(load);
  const { send, sending } = useCommand();
  const { notice, tell } = useTold();
  const [asked, setAsked] = useState<Asked | null>(null);
  const { data: card, error } = loaded;

  if (error?.status === 404) return <OperationNotFound />;
  if (!card) return <FirstLoad error={error} reload={reload} />;

  /** Shows what the server has returned: it is newer than any refresh on its way. */
  const settle = (command: Command, reply: Reply<Done, Card>) => {
    if (reply.kind === 'gone') return;
    if (reply.kind === 'invalid') {
      tell({ tone: 'warning', title: 'Действие не принято', text: <p>{reply.message}</p> });
      return;
    }
    const current =
      reply.kind === 'done' ? reply.data.current : reply.kind === 'unknown' ? null : reply.current;
    if (current) void update(async () => current);
    else void reload();
    if (reply.kind === 'done') tell(succeeded(command, reply.data));
    else if (reply.kind === 'refused' && reply.code === 'STATE_UNAVAILABLE') {
      tell({
        tone: 'warning',
        title: 'Состояние узнать не удалось',
        text: (
          <>
            <p>{reply.message}</p>
            <p>{signsOf(reply.current ?? card)}</p>
          </>
        ),
      });
    } else tell(unsuccessful(reply, signsOf));
  };
  const settleDiscrepancy = (reply: Reply<{ current: Discrepancy }, Discrepancy>) => {
    if (reply.kind === 'gone' || reply.kind === 'invalid') return;
    void reload();
    if (reply.kind !== 'done') return tell(unsuccessful(reply, discrepancyNow));
    tell({
      title: 'Ответ сервиса на закрытие расхождения',
      text: <p>{discrepancyNow(reply.data.current)}</p>,
    });
  };

  const start = async (command: Command) => {
    if (command === 'release' || command === 'return') {
      setAsked({ about: 'operation', command, question: controlQuestion(command, card, path) });
      return;
    }
    const reply = await send<Done, Card>(`${path}/${command}`, { row_version: card.row_version });
    if (reply) settle(command, reply);
  };

  return (
    <article className="card operation">
      <PageTitle>{card.title}</PageTitle>
      <p className="muted">
        {card.object_code}, инициатор {card.author}, создано {formatMoment(card.created_at)}
      </p>
      {notice}

      <section
        className="outcome"
        data-tone={card.problems.length > 0 ? 'warning' : undefined}
        aria-labelledby="todo"
      >
        <h2 id="todo">Что сделать</h2>
        <Advice card={card} />
        <div className="choices">
          {card.allowed_actions.map((command) => (
            <button
              key={command}
              type="button"
              className={command === card.recommended_command ? 'primary' : undefined}
              disabled={sending}
              onClick={() => start(command)}
            >
              {COMMAND[command]}
            </button>
          ))}
          {sending ? <span role="status">Ждём ответа…</span> : null}
        </div>
      </section>

      <section aria-labelledby="signs">
        <h2 id="signs">Состояние</h2>
        <dl>
          <dt>Доставка</dt>
          <dd>
            <DeliverySign of={card} />
            <Note>{card.delivery_reason}</Note>
            <Note>{card.accepted_at && `Принято ${formatMoment(card.accepted_at)}`}</Note>
          </dd>
          <dt>Исполнение</dt>
          <dd>
            <ExecutionSign of={card} />
            <Note>{card.result && `${card.result.summary} (${card.result.reference})`}</Note>
            <Note>{card.error && failureText(card.error)}</Note>
            <Note>{card.confirmed_at && `Подтверждено ${formatMoment(card.confirmed_at)}`}</Note>
          </dd>
          <dt>Контроль</dt>
          <dd>
            <ControlSign of={card} />
            <Note>{card.released_reason && `Причина: ${card.released_reason}`}</Note>
          </dd>
          <dt>Что поручено</dt>
          <dd className="instructions">{card.instructions}</dd>
        </dl>
      </section>

      {card.discrepancies.length > 0 ? (
        <section aria-labelledby="discrepancies">
          <h2 id="discrepancies">Расхождения</h2>
          <DataTable
            caption="Расхождения операции"
            columns={discrepancyColumns((d) =>
              setAsked({ about: 'discrepancy', question: closeQuestion(d) }),
            )}
            rows={card.discrepancies}
            rowKey={(d) => d.id}
          />
        </section>
      ) : null}

      <section aria-labelledby="attempts">
        <h2 id="attempts">Попытки отправки</h2>
        {card.attempts.length === 0 ? (
          <p className="muted">Отправок ещё не было.</p>
        ) : (
          <DataTable
            caption="Попытки отправки"
            columns={ATTEMPTS}
            rows={card.attempts}
            rowKey={(a) => a.attempt_id}
          />
        )}
      </section>

      <section aria-labelledby="messages">
        <h2 id="messages">Входящие сообщения</h2>
        {card.events.length === 0 ? (
          <p className="muted">Сообщений не было.</p>
        ) : (
          <DataTable
            caption="Входящие сообщения"
            columns={MESSAGES}
            rows={card.events}
            rowKey={(e) => e.id}
          />
        )}
      </section>

      <section aria-labelledby="history">
        <h2 id="history">История</h2>
        <DataTable
          caption="История операции"
          columns={RECORDS}
          rows={card.history}
          rowKey={(r) => String(r.id)}
        />
      </section>

      <Technical card={card} />
      <StaleNotice {...loaded} />

      {asked ? (
        <ReasonDialog<Done & { current: Discrepancy }, Card & Discrepancy>
          key={asked.question.path}
          question={asked.question}
          send={send}
          onClose={() => setAsked(null)}
          onReply={(reply) => {
            setAsked((now) => (now === asked ? null : now));
            if (asked.about === 'operation') settle(asked.command, reply);
            else settleDiscrepancy(reply);
          }}
        />
      ) : null}
    </article>
  );
}

const Note = ({ children }: { children: string | null }) =>
  children ? <span className="note">{children}</span> : null;

function Advice({ card }: { card: Card }) {
  if (card.problems.length === 0) {
    return (
      <p>
        {card.control === 'released'
          ? 'Операция снята с контроля, в очереди её нет.'
          : 'Решение оператора не требуется: в очереди этой операции нет.'}
      </p>
    );
  }
  return (
    <ul className="advice">
      {card.problems.map((p) => (
        <li key={p.id}>
          <strong>{p.recommended_action}</strong>
          <span className="note">
            {p.reason}. Ждёт: {formatAge(p.since)}
            {p.type === 'inbox' ? (
              <>
                . <Link to={`/operator/messages/${p.id}`}>Прочитать сообщение</Link>
              </>
            ) : null}
          </span>
        </li>
      ))}
    </ul>
  );
}

/** The version and the list of discrepancies are those on the screen at this moment. */
function controlQuestion(command: 'release' | 'return', card: Card, path: string): Question {
  const body = { row_version: card.row_version };
  if (command === 'return') {
    return {
      title: 'Вернуть операцию на контроль?',
      effect:
        'Нерешённые проблемы операции снова появятся в очереди, а повторной отправки не будет.',
      submit: COMMAND.return,
      path: `${path}/return`,
      body,
    };
  }
  const open = card.discrepancies.filter((d) => card.open_discrepancies.includes(d.id));
  return {
    title: 'Снять операцию с контроля?',
    effect:
      'Операция уйдёт из очереди вместе со своими расхождениями, но исполнение во внешней системе это не отменит: приём сообщений и сверка продолжатся.',
    shown:
      open.length > 0 ? (
        <div className="quoted">
          <p>Из очереди уйдут открытые расхождения:</p>
          <ul>
            {open.map((d) => (
              <li key={d.id}>{d.reason}</li>
            ))}
          </ul>
        </div>
      ) : null,
    submit: COMMAND.release,
    path: `${path}/release`,
    body: { ...body, seen_discrepancies: card.open_discrepancies },
  };
}

const QUERY_OUTCOME: Record<string, string> = {
  applied: 'Внешняя система сообщила новое состояние, оно применено',
  duplicate: 'Состояние во внешней системе не изменилось',
  stale: 'Внешняя система сообщила состояние старее нашего, оно не применено',
  conflict: 'Ответ внешней системы расходится с нашими данными и не применён',
  not_found: 'Внешняя система не нашла эту операцию',
};

const succeeded = (command: Command, { current, outcome }: Done) => ({
  title:
    command === 'query-state'
      ? (QUERY_OUTCOME[outcome ?? ''] ?? 'Ответ внешней системы получен')
      : `Сервис принял действие «${COMMAND[command]}»`,
  text: <p>{signsOf(current)}</p>,
});

const ATTEMPTS: Column<Attempt>[] = [
  { key: 'number', header: 'Попытка', width: '12%', render: (a) => a.number },
  { key: 'start', header: 'Начата', width: '22%', render: (a) => formatMoment(a.started_at) },
  { key: 'end', header: 'Закончена', width: '22%', render: (a) => formatMoment(a.finished_at) },
  {
    key: 'outcome',
    header: 'Чем кончилась',
    width: '44%',
    render: (a) => ATTEMPT[a.outcome] ?? 'Неизвестно',
  },
];

const MESSAGES: Column<ReceivedMessage>[] = [
  { key: 'at', header: 'Получено', width: '22%', render: (e) => formatMoment(e.received_at) },
  {
    key: 'what',
    header: 'Что с ним стало',
    width: '78%',
    render: (e) => (
      <div>
        {MESSAGE[e.disposition] ?? 'Неизвестно'}
        <Note>
          {e.reported &&
            `Сообщено: ${externalState(e.reported.status)?.toLowerCase()}, версия ${e.reported.version}`}
        </Note>
        <Note>{e.reason}</Note>
        {e.closed_at ? (
          <Note>{`Закрыто: ${e.closed_by}, ${formatMoment(e.closed_at)}: ${e.close_reason}`}</Note>
        ) : null}
        {e.disposition === 'quarantined' ? (
          <span className="note">
            <Link to={`/operator/messages/${e.id}`}>Прочитать сообщение</Link>
          </span>
        ) : null}
      </div>
    ),
  },
];

const RECORDS: Column<HistoryRecord>[] = [
  { key: 'at', header: 'Когда', width: '16%', render: (r) => formatMoment(r.at) },
  { key: 'who', header: 'Кто', width: '18%', render: (r) => r.actor },
  {
    key: 'what',
    header: 'Что',
    width: '24%',
    render: (r) =>
      r.action === 'delivery_changed' && r.after?.delivery
        ? `${HISTORY.delivery_changed}: ${DELIVERY[r.after.delivery]}`
        : (HISTORY[r.action] ?? 'Событие'),
  },
  { key: 'why', header: 'Почему', width: '42%', render: (r) => r.reason },
];

/** Raw texts of the other side are only ever text. */
function Technical({ card }: { card: Card }) {
  return (
    <details className="technical">
      <summary>Технические данные</summary>
      <dl>
        <dt>ID операции</dt>
        <dd>{card.id}</dd>
        <dt>ID задания</dt>
        <dd>{card.task_id}</dd>
        <dt>Версия внешнего состояния</dt>
        <dd>{card.external_version}</dd>
        {card.attempts.map((a) => (
          <Raw key={a.attempt_id} name={`Попытка ${a.number}`} id={a.attempt_id}>
            {[a.code, a.response_excerpt].filter(Boolean).join('\n')}
          </Raw>
        ))}
        {card.events.map((e) => (
          <Raw
            key={e.id}
            name={`Сообщение от ${formatMoment(e.received_at)}`}
            id={e.event_id ?? e.id}
          >
            {e.body}
          </Raw>
        ))}
        {card.history.map((r) =>
          r.action === 'state_query_failed' && r.after?.code ? (
            <Raw key={r.id} name={`Запрос состояния от ${formatMoment(r.at)}`} id={r.after.code} />
          ) : null,
        )}
      </dl>
    </details>
  );
}

function Raw({ name, id, children }: { name: string; id: string; children?: string }) {
  return (
    <>
      <dt>{name}</dt>
      <dd>
        {id}
        {children ? <pre>{children}</pre> : null}
      </dd>
    </>
  );
}

function OperationNotFound() {
  return (
    <>
      <PageTitle>Операция не найдена</PageTitle>
      <p>
        Проверьте адрес или вернитесь <Link to="/operator">к очереди проблем</Link>.
      </p>
    </>
  );
}
