import { useCallback, useState } from 'react';
import type { Page } from './api.js';
import { useApi } from './session.js';
import { usePolling } from './usePolling.js';

const PAGE = 50;
const MAX_PAGE = 200;

/** How a list is sorted and read. Must be a constant: another one starts the list from scratch. */
export type Listing<T> = {
  /** The time the server sorts by, newest first unless `oldestFirst`. */
  time: (item: T) => string | null;
  oldestFirst?: boolean;
  /** Rows of the first page. */
  size?: number;
  /** A journal: a new row pushes out the last one shown instead of making the list longer. */
  journal?: boolean;
};

type Get = ReturnType<typeof useApi>['get'];

function fetchPage<T>(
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
  return get<Page<T>>(`${path}?${params}`, signal);
}

/** Reads again everything that is on the screen: from the first row down to the last one shown. */
async function refresh<T extends { id: string }>(
  get: Get,
  path: string,
  query: string,
  listing: Listing<T>,
  shown: Page<T> | null,
  signal: AbortSignal,
) {
  const missing = new Set(shown?.items.map((i) => i.id));
  const count = Math.max(listing.size ?? PAGE, missing.size);
  const page = await fetchPage<T>(get, path, query, count, null, signal);
  for (const i of page.items) missing.delete(i.id);
  const enough = () =>
    listing.journal
      ? page.items.length >= count
      : missing.size === 0 || covers(page, shown, listing);
  // rows that no longer match the filter stay in `missing`, so the pass ends with the cursor at worst
  while (page.next_cursor && !enough()) {
    const limit = listing.journal ? count - page.items.length : missing.size;
    const next = await fetchPage<T>(get, path, query, limit, page.next_cursor, signal);
    page.items = [...page.items, ...next.items];
    page.next_cursor = next.next_cursor;
    for (const i of next.items) missing.delete(i.id);
  }
  return page;
}

/** The new pages have gone past the last row that was shown. */
function covers<T>(page: Page<T>, shown: Page<T> | null, { time, oldestFirst }: Listing<T>) {
  const [reached, last] = [page.items.at(-1), shown?.items.at(-1)];
  if (!reached || !last) return true;
  const [now, before] = [time(reached) ?? '', time(last) ?? ''];
  return oldestFirst ? now > before : now < before;
}

/** A list that grows on request and refreshes in place. */
export function usePages<T extends { id: string }>(
  path: string,
  query: string,
  listing: Listing<T>,
) {
  const { get } = useApi();
  const load = useCallback(
    (signal: AbortSignal, shown: Page<T> | null) =>
      refresh(get, path, query, listing, shown, signal),
    [get, path, query, listing],
  );
  const { update, ...state } = usePolling<Page<T>>(load);
  const [loadingMore, setLoadingMore] = useState(false);

  const loadMore = async () => {
    if (loadingMore) return;
    setLoadingMore(true);
    await update(async (signal, shown) => {
      if (!shown?.next_cursor) return refresh(get, path, query, listing, shown, signal);
      const next = await fetchPage<T>(get, path, query, PAGE, shown.next_cursor, signal);
      return { ...next, items: [...shown.items, ...next.items] };
    });
    setLoadingMore(false);
  };
  return { ...state, loadMore, loadingMore };
}
export type PagesState<T extends { id: string }> = ReturnType<typeof usePages<T>>;
