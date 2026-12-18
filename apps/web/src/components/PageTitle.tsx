import { useEffect, useRef } from 'react';
import { useNavigationType } from 'react-router';

/** The heading takes the focus when a screen opens, so that keyboard and speech start from it. */
export function PageTitle({ children }: { children: string }) {
  const ref = useRef<HTMLHeadingElement>(null);
  const back = useNavigationType() === 'POP';
  // biome-ignore lint/correctness/useExhaustiveDependencies: only when the screen opens
  useEffect(() => {
    if (!back) window.scrollTo(0, 0);
    ref.current?.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    document.title = `${children} · Обмен заданиями`;
  }, [children]);
  return (
    <h1 ref={ref} tabIndex={-1}>
      {children}
    </h1>
  );
}
