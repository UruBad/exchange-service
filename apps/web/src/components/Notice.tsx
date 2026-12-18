import type { ReactNode, Ref } from 'react';

type Props = { tone?: 'info' | 'warning'; children: ReactNode };

/** `alert` is announced at once, wherever the focus is. */
export function Notice({ tone = 'info', alert = false, children }: Props & { alert?: boolean }) {
  return (
    <div className="notice" data-tone={tone} role={alert ? 'alert' : undefined}>
      {children}
    </div>
  );
}

/** Read out when the caller moves the focus to it. Not an alert: that would be twice. */
export function FocusNotice({
  tone = 'info',
  ref,
  titleId,
  textId,
  children,
}: Props & { ref: Ref<HTMLDivElement>; titleId: string; textId: string }) {
  return (
    // biome-ignore lint/a11y/useSemanticElements: these are not fields of a form
    <div
      className="notice"
      data-tone={tone}
      role="group"
      ref={ref}
      tabIndex={-1}
      aria-labelledby={titleId}
      aria-describedby={textId}
    >
      {children}
    </div>
  );
}
