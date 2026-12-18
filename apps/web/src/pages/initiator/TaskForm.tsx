import { type SubmitEvent, useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { ApiError, type TaskItem, type TaskView } from '../../api.js';
import { FocusNotice } from '../../components/Notice.js';
import { StatusBadge } from '../../components/StatusBadge.js';
import { formatDateTime } from '../../format.js';
import { useApi, useUser } from '../../session.js';
import { type Draft, type TaskFields, useDraft } from '../../useDraft.js';

const FIELDS = [
  { name: 'title', label: 'Тема', max: 200, hint: '' },
  { name: 'object_code', label: 'Код объекта', max: 50, hint: 'Например, OBJ-1001' },
  { name: 'instructions', label: 'Что сделать', max: 4000, hint: '' },
] as const;

/** Measured as the server does it: normalized, trimmed, in code points. */
const lengthOf = (text: string) => [...text.normalize('NFC').trim()].length;

type FieldErrors = Partial<Record<keyof TaskFields, string>>;
type Problem =
  | { kind: 'uncertain' }
  | { kind: 'key_reused'; taskId: string }
  | { kind: 'similar'; tasks: TaskItem[] }
  | { kind: 'refused'; message: string };

type Props = { slot: string; initial: TaskFields; correctsTaskId?: string };

export function TaskForm({ slot, initial, correctsTaskId }: Props) {
  const api = useApi();
  const { draft, setField, renewKey, restart, clear } = useDraft(useUser().id, slot, initial);
  const navigate = useNavigate();
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [errors, setErrors] = useState<FieldErrors>({});
  const formRef = useRef<HTMLFormElement>(null);
  const problemRef = useRef<HTMLDivElement>(null);
  const busy = useRef(false); // a second click may come before the button is drawn as disabled
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // the disabled button has lost the focus: lead to what needs attention
  useEffect(() => {
    if (problem) problemRef.current?.focus();
  }, [problem]);
  const focusField = (name: string | undefined) => {
    const input = name && formRef.current?.elements.namedItem(name);
    if (input instanceof HTMLElement) input.focus();
  };

  const send = async (sent: Draft, confirmSimilar = false) => {
    if (busy.current) return;
    busy.current = true;
    setSending(true);
    setProblem(null);
    setErrors({});
    try {
      const { status, data } = await api.post<TaskView>('/api/tasks', {
        ...sent.fields,
        idempotency_key: sent.key,
        ...(correctsTaskId ? { corrects_task_id: correctsTaskId } : {}),
        ...(confirmSimilar ? { confirm_similar: true } : {}),
      });
      clear(sent);
      if (mounted.current) {
        navigate(`/tasks/${data.id}`, { state: { alreadyCreated: status === 200 } });
      }
    } catch (err) {
      const error = err instanceof ApiError ? err : new ApiError(0);
      const found = fieldErrors(error);
      if (found) {
        setErrors(found);
        focusField(FIELDS.find((f) => found[f.name])?.name);
      } else if (error.status !== 401 && error.code !== 'SESSION_CHANGED') {
        setProblem(describe(error));
      }
    } finally {
      busy.current = false;
      setSending(false);
    }
  };
  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    void send(draft);
  };
  const edit = (name: keyof TaskFields, value: string) => {
    setField(name, value);
    setErrors({ ...errors, [name]: undefined });
    setProblem(null); // it was about the previous text
  };

  return (
    <form ref={formRef} className="task-form" onSubmit={submit} noValidate>
      {FIELDS.map(({ name, label, max, hint }) => {
        const length = lengthOf(draft.fields[name]);
        const error = errors[name];
        const props = {
          id: name,
          name,
          value: draft.fields[name],
          readOnly: sending,
          autoComplete: 'off',
          'aria-invalid': error ? true : undefined,
          'aria-describedby': `${name}-error ${name}-hint`,
          onChange: (e: { target: { value: string } }) => edit(name, e.target.value),
        };
        return (
          <div className="field" key={name}>
            <label htmlFor={name}>{label}</label>
            {name === 'instructions' ? <textarea rows={8} {...props} /> : <input {...props} />}
            <p className="error" id={`${name}-error`}>
              {error}
            </p>
            <p className="hint" id={`${name}-hint`}>
              <span>{hint}</span>
              <span className={length > max ? 'error' : undefined}>
                {length} из {max}
              </span>
            </p>
          </div>
        );
      })}

      {problem ? (
        <FocusNotice tone="warning" ref={problemRef} titleId="problem-title" textId="problem-text">
          <ProblemText
            problem={problem}
            correctsTaskId={correctsTaskId}
            onSeparate={() => send(renewKey())}
            onRestart={() => {
              restart();
              setProblem(null);
              setErrors({});
              focusField('title');
            }}
            onConfirm={() => send(draft, true)}
          />
        </FocusNotice>
      ) : null}

      <button type="submit" className="primary" disabled={sending}>
        {sending ? 'Отправляем…' : 'Отправить задание'}
      </button>
    </form>
  );
}

/** Messages for the fields of this form, or null if the answer is about something else. */
function fieldErrors(error: ApiError): FieldErrors | null {
  if (error.status !== 400) return null;
  const fields = (error.body.fields ?? {}) as Record<string, string>;
  const known = FIELDS.filter((f) => fields[f.name]).map((f) => [f.name, fields[f.name]]);
  return known.length > 0 ? Object.fromEntries(known) : null;
}

function describe(error: ApiError): Problem {
  if (error.status === 0 || error.status >= 500) return { kind: 'uncertain' };
  if (error.code === 'KEY_REUSED') {
    return { kind: 'key_reused', taskId: String(error.body.task_id) };
  }
  if (error.code === 'SIMILAR_EXISTS') {
    return { kind: 'similar', tasks: error.body.tasks as TaskItem[] };
  }
  return { kind: 'refused', message: error.message };
}

function ProblemText({
  problem,
  correctsTaskId,
  onSeparate,
  onRestart,
  onConfirm,
}: {
  problem: Problem;
  correctsTaskId: string | undefined;
  onSeparate: () => void;
  onRestart: () => void;
  onConfirm: () => void;
}) {
  switch (problem.kind) {
    case 'uncertain':
      return (
        <>
          <strong id="problem-title">
            Сервис не подтвердил создание. Задание уже могло быть создано.
          </strong>
          <p id="problem-text">
            Нажмите «Отправить задание» ещё раз. Это безопасно: второго задания не появится. Текст
            сохранён.
          </p>
        </>
      );
    case 'key_reused':
      return (
        <>
          <strong id="problem-title">Задание с прежним текстом уже создано.</strong>
          <p id="problem-text">
            Предыдущая отправка дошла, а после неё текст изменился.{' '}
            <Link to={`/tasks/${problem.taskId}`}>Открыть созданное задание</Link>
          </p>
          {/* an original has at most one correction, so there is nothing to offer (A-08) */}
          {correctsTaskId ? null : (
            <div className="choices">
              <button type="button" onClick={onSeparate}>
                Создать этот текст отдельным заданием
              </button>
              <button type="button" onClick={onRestart}>
                Начать заново
              </button>
            </div>
          )}
        </>
      );
    case 'similar':
      return (
        <>
          <strong id="problem-title">Похожее задание уже есть.</strong>
          <p id="problem-text">За последние 24 часа вы создали задание с тем же содержанием:</p>
          <ul className="similar">
            {problem.tasks.map((t) => (
              <li key={t.id}>
                <Link to={`/tasks/${t.id}`}>{t.title}</Link>
                <span className="muted">{formatDateTime(t.created_at)}</span>
                <StatusBadge {...t.status} />
              </li>
            ))}
          </ul>
          <button type="button" onClick={onConfirm}>
            Это другое поручение, создать
          </button>
        </>
      );
    case 'refused':
      return (
        <>
          <strong id="problem-title">Задание не создано.</strong>
          <p id="problem-text">{problem.message}</p>
          {correctsTaskId ? (
            <p>
              <Link to={`/tasks/${correctsTaskId}`}>Открыть исходное задание</Link>
            </p>
          ) : null}
        </>
      );
  }
}
