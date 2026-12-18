import type { ReactNode, Ref } from 'react';

type Props = {
  tone?: 'info' | 'warning' | 'danger';
  /** Announced at once; for an answer to what the user has just done. */
  alert?: boolean;
  ref?: Ref<HTMLDivElement>;
  children: ReactNode;
};

export function Notice({ tone = 'info', alert = false, ref, children }: Props) {
  return (
    <div
      className="notice"
      data-tone={tone}
      role={alert ? 'alert' : undefined}
      ref={ref}
      tabIndex={-1}
    >
      {children}
    </div>
  );
}
