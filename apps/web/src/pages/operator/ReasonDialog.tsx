import { type ReactNode, type SubmitEvent, useId, useLayoutEffect, useRef, useState } from 'react';
import { useUser } from '../../session.js';
import { forgetReason, useReason } from '../../useDraft.js';
import type { Reply, Send } from './useCommand.js';

/**
 * One question to the operator. It is filled in once, when the dialog opens: what the screen
 * learns later must not get into an answer about what was shown.
 */
export type Question = {
  title: string;
  /** What will happen and what will not, in one sentence. */
  effect: string;
  shown?: ReactNode;
  submit: string;
  path: string;
  body: Record<string, unknown>;
};

type Props<T, C> = {
  question: Question;
  send: Send;
  /** May come when this dialog is gone and another one is open. */
  onReply: (reply: Exclude<Reply<T, C>, { kind: 'invalid' }>) => void;
  onClose: () => void;
};

const MAX = 1000;

export function ReasonDialog<T, C>({ question, send, onReply, onClose }: Props<T, C>) {
  const { title, effect, shown, submit, path, body } = question;
  const { id: userId } = useUser();
  const [reason, setReason] = useReason(userId, path);
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const id = useId();

  // before the element goes: then the browser returns the focus to where it was
  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    field.current?.focus();
    return () => element?.close();
  }, []);

  const complain = (message: string) => {
    setError(message);
    field.current?.focus();
  };
  const answer = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (sending) return;
    if (reason.trim() === '') return complain('Укажите причину');
    setError('');
    setSending(true);
    const reply = await send<T, C>(path, { ...body, reason });
    setSending(false);
    if (reply === null) return complain('Предыдущее действие ещё выполняется, подождите');
    if (reply.kind === 'invalid') return complain(reply.message);
    if (reply.kind === 'done') forgetReason(userId, path, reason);
    onReply(reply);
  };
  const length = [...reason.normalize('NFC').trim()].length; // as the server counts

  return (
    <dialog
      ref={dialog}
      aria-labelledby={`${id}-title`}
      aria-describedby={`${id}-effect`}
      onCancel={(event) => {
        if (sending) event.preventDefault();
      }}
      onClose={() => {
        if (dialog.current?.open) return;
        // the browser lets a page refuse Esc only once
        if (sending) dialog.current?.showModal();
        else onClose();
      }}
    >
      <form onSubmit={answer} noValidate>
        <h2 id={`${id}-title`}>{title}</h2>
        <p id={`${id}-effect`}>{effect}</p>
        {shown}
        <div className="field">
          <label htmlFor={`${id}-reason`}>Причина</label>
          <textarea
            id={`${id}-reason`}
            ref={field}
            rows={3}
            required
            value={reason}
            readOnly={sending}
            aria-invalid={error ? true : undefined}
            aria-describedby={`${id}-error ${id}-hint`}
            onChange={(e) => {
              setReason(e.target.value);
              setError('');
            }}
          />
          <p className="error" id={`${id}-error`}>
            {error}
          </p>
          <p className="hint" id={`${id}-hint`}>
            <span>Останется в истории вместе с вашим именем</span>
            <span className={length > MAX ? 'counter error' : 'counter'}>
              {length} из {MAX}
            </span>
          </p>
        </div>
        <div className="choices">
          <button type="submit" className="primary" disabled={sending}>
            {sending ? 'Выполняем…' : submit}
          </button>
          <button type="button" disabled={sending} onClick={onClose}>
            Отмена
          </button>
        </div>
      </form>
    </dialog>
  );
}
