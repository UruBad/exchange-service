import type { Tone } from '../api.js';

// A check mark means a confirmed result and nothing else (INV-3).
const ICONS: Record<Tone, string> = { success: '✓', danger: '✕', warning: '!', neutral: '…' };

/** Text and tone come from the server. The mark repeats the tone for those who do not see colour. */
export function StatusBadge({ text, tone }: { text: string; tone: Tone }) {
  return (
    <span className="status" data-tone={tone}>
      <span className="status-icon" aria-hidden="true">
        {ICONS[tone]}
      </span>
      <span className="status-text">{text}</span>
    </span>
  );
}
