import type { ReactNode } from 'react';
import type { Page } from '../api.js';
import { type Listing, type PagesState, usePages } from '../usePages.js';
import { type Column, DataTable } from './DataTable.js';
import { KeepScroll } from './KeepScroll.js';
import { FirstLoad, StaleNotice } from './Remote.js';

type View<T> = {
  caption: string;
  columns: Column<T>[];
  empty: ReactNode;
  /** Stands above the rows. */
  header?: (page: Page<T>) => ReactNode;
};
type Props<T> = View<T> & { path: string; query: string; listing: Listing<T> };

/** A refreshed list with its states. Give it `key={query}`: rows of two queries never mix. */
export function Pages<T extends { id: string }>({ path, query, listing, ...view }: Props<T>) {
  return <PagesView pages={usePages(path, query, listing)} {...view} />;
}

/** The same for a screen that has to know the rows or to reload them. */
export function PagesView<T extends { id: string }>({
  pages,
  caption,
  columns,
  empty,
  header,
}: View<T> & { pages: PagesState<T> }) {
  const { reload, loadMore, loadingMore, data, error, at } = pages;
  if (!data) return <FirstLoad error={error} reload={reload} />;
  return (
    <>
      {header?.(data)}
      {data.items.length === 0 ? (
        <div className="empty">{empty}</div>
      ) : (
        <KeepScroll>
          <DataTable caption={caption} columns={columns} rows={data.items} rowKey={(i) => i.id} />
        </KeepScroll>
      )}
      {data.next_cursor ? (
        <button type="button" className="more" aria-disabled={loadingMore} onClick={loadMore}>
          {loadingMore ? 'Загружаем…' : 'Показать ещё'}
        </button>
      ) : null}
      <StaleNotice data={data} error={error} at={at} />
    </>
  );
}
