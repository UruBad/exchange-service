import type { ReactNode } from 'react';
import type { TaskItem } from '../../api.js';
import { type Column, DataTable } from '../../components/DataTable.js';
import { KeepScroll } from '../../components/KeepScroll.js';
import { FirstLoad, StaleNotice } from '../../components/Remote.js';
import { usePages } from '../../usePages.js';

type Props = {
  path: string;
  query: string;
  caption: string;
  columns: Column<TaskItem>[];
  empty: ReactNode;
  summary?: (total: number) => string;
};

/** A refreshed list of tasks with its states. Give it `key={query}`: rows of two queries never mix. */
export function Pages({ path, query, caption, columns, empty, summary }: Props) {
  const { reload, loadMore, loadingMore, ...loaded } = usePages(path, query);
  const { data } = loaded;
  if (!data) return <FirstLoad error={loaded.error} reload={reload} />;
  return (
    <>
      {summary && data.total !== undefined ? <p className="total">{summary(data.total)}</p> : null}
      {data.items.length === 0 ? (
        <div className="empty">{empty}</div>
      ) : (
        <KeepScroll>
          <DataTable caption={caption} columns={columns} rows={data.items} rowKey={(t) => t.id} />
        </KeepScroll>
      )}
      {data.next_cursor ? (
        <button type="button" className="more" aria-disabled={loadingMore} onClick={loadMore}>
          {loadingMore ? 'Загружаем…' : 'Показать ещё'}
        </button>
      ) : null}
      <StaleNotice {...loaded} />
    </>
  );
}
