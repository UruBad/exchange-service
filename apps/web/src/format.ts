const dateTime = new Intl.DateTimeFormat('ru-RU', {
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});
const time = new Intl.DateTimeFormat('ru-RU', { timeStyle: 'medium' });

/** Local date and time. */
export const formatDateTime = (iso: string | null) => (iso ? dateTime.format(new Date(iso)) : '');
export const formatTime = (date: Date) => time.format(date);

const pad = (n: number, width = 2) => String(n).padStart(width, '0');
/** The value of a date field for a local day. */
export const toDateInput = (d: Date) =>
  `${pad(d.getFullYear(), 4)}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** Start of the local day `shift` days after the one in a date field; null if it is not a date. */
export function localDayStart(value: string, shift = 0): Date | null {
  const match = /^([1-9]\d{3})-(\d\d)-(\d\d)$/.exec(value);
  return match ? new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + shift) : null;
}
