import { useCallback, useState } from 'react';
import type { TaskPage } from './api.js';
import { useApi } from './session.js';
import { usePolling } from './usePolling.js';

const PAGE = 50;
const MAX_PAGE = 200;

type Get = ReturnType<typeof useApi>['get'];

function fetchPage(
  get: Get,
  path: string,
  query: string,
  limit: number,
  cursor: string | null,
  signal: AbortSignal,
) {
  const params = new URLSearchParams(query);
  params.set('limit', String(Math.min(limit, MAX_PAGE)));
  if (cursor) params.set('cursor', cursor);
  return get<TaskPage>(`${path}?${params}`, signal);
}

/** Reads again everything that is on the screen: from the newest row down to the last one shown. */
async function refresh(
  get: Get,
  path: string,
  query: string,
  shown: TaskPage | null,
  signal: AbortSignal,
) {
  const missing = new Set(shown?.items.map((i) => i.id));
  const page = await fetchPage(get, path, query, Math.max(PAGE, missing.size), null, signal);
  for (const i of page.items) missing.delete(i.id);
  // rows that no longer match the filter stay in `missing`, so the pass ends with the cursor at worst
  while (missing.size > 0 && page.next_cursor && !covers(page, shown)) {
    const next = await fetchPage(get, path, query, missing.size, page.next_cursor, signal);
    page.items = [...page.items, ...next.items];
    page.next_cursor = next.next_cursor;
    for (const i of next.items) missing.delete(i.id);
  }
  return page;
}

/** Newest first: the new pages have reached the last row that was shown. */
function covers(page: TaskPage, shown: TaskPage | null) {
  const [reached, last] = [page.items.at(-1), shown?.items.at(-1)];
  return !reached || !last || sortTime(reached, page) < sortTime(last, page);
}
const sortTime = (item: TaskPage['items'][number], page: TaskPage) =>
  (page.total === undefined ? item.created_at : item.confirmed_at) ?? '';

/** A list that grows on request and refreshes in place. */
export function usePages(path: string, query: string) {
  const { get } = useApi();
  const load = useCallback(
    (signal: AbortSignal, shown: TaskPage | null) => refresh(get, path, query, shown, signal),
    [get, path, query],
  );
  const { update, ...state } = usePolling<TaskPage>(load);
  const [loadingMore, setLoadingMore] = useState(false);

  const loadMore = async () => {
    if (loadingMore) return;
    setLoadingMore(true);
    await update(async (signal, shown) => {
      if (!shown?.next_cursor) return refresh(get, path, query, shown, signal);
      const next = await fetchPage(get, path, query, PAGE, shown.next_cursor, signal);
      return { ...next, items: [...shown.items, ...next.items] };
    });
    setLoadingMore(false);
  };
  return { ...state, loadMore, loadingMore };
}
