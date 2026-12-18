import { formatTime } from '../format.js';
import type { Loaded } from '../usePolling.js';

/** Before the first answer: loading, or a failure that cannot be mistaken for an empty list. */
export function FirstLoad({ error, reload }: { error: unknown; reload: () => unknown }) {
  if (!error) return <p className="muted">Загружаем…</p>;
  return (
    <div className="empty" role="alert">
      <p>Не удалось загрузить данные. Проверьте связь или попробуйте чуть позже.</p>
      <button type="button" onClick={() => reload()}>
        Повторить
      </button>
    </div>
  );
}

/** Fixed at the bottom: it is seen at any scroll position and moves nothing on the page. */
export function StaleNotice({ data, error, at }: Loaded<unknown>) {
  return (
    <div className="stale" role="status">
      {data && error && at ? (
        <span>Не удаётся обновить. Данные на {formatTime(at)} могут быть устаревшими.</span>
      ) : null}
    </div>
  );
}
