import { type ReactNode, useEffect, useId, useRef, useState } from 'react';
import { FocusNotice } from '../../components/Notice.js';
import { formatMoment } from '../../format.js';
import type { Reply } from './useCommand.js';

export type Told = { tone?: 'info' | 'warning'; title: string; text: ReactNode };

/** What has come of the last action. It takes the focus: the button that was pressed may be gone. */
export function useTold() {
  const [told, tell] = useState<Told | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const id = useId();
  useEffect(() => {
    if (told) ref.current?.focus();
  }, [told]);
  const notice = told ? (
    <FocusNotice tone={told.tone ?? 'info'} ref={ref} titleId={`${id}-title`} textId={`${id}-text`}>
      <strong id={`${id}-title`}>{told.title}</strong>
      <div id={`${id}-text`}>{told.text}</div>
    </FocusNotice>
  ) : null;
  return { notice, tell };
}

/** Words for everything but success, the same on all screens. `now` describes the fresh state. */
export function unsuccessful<T, C>(
  reply: Exclude<Reply<T, C>, { kind: 'done' | 'invalid' | 'gone' }>,
  now: (current: C) => string,
): Told {
  switch (reply.kind) {
    case 'stale':
      return {
        tone: 'warning',
        title: `Запись уже изменил(а) ${reply.by}, ${formatMoment(reply.at)}`,
        text: (
          <>
            <p>{now(reply.current)}</p>
            <p>
              Ваше действие не выполнено. Посмотрите свежее состояние и решите снова. Если вы писали
              причину, она сохранена.
            </p>
          </>
        ),
      };
    case 'refused':
      return {
        tone: 'warning',
        title: reply.message,
        text: reply.current ? <p>{now(reply.current)}</p> : null,
      };
    case 'unknown':
      return {
        tone: 'warning',
        title: 'Сервис не ответил. Действие могло выполниться',
        text: (
          <p>
            Само оно не повторится. Данные загружаются заново: сначала проверьте их, потом решайте.
            Если вы писали причину, она сохранена.
          </p>
        ),
      };
  }
}
