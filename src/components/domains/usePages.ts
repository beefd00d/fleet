import { useState } from 'react';

const rowsPerPage = 50;

/** Pages for a list that was searched and filtered already. Another `listKey` goes back to the first page. */
export function usePages(total: number, listKey: string) {
  const [chosen, setChosen] = useState({ listKey, page: 1 });
  if (chosen.listKey !== listKey) setChosen({ listKey, page: 1 });
  const lastPage = Math.max(1, Math.ceil(total / rowsPerPage));
  const current = Math.min(chosen.page, lastPage);
  const showPage = (page: number) => setChosen({ listKey, page });
  return {
    showPage,
    pickPage: <Row>(rows: readonly Row[]) => rows.slice((current - 1) * rowsPerPage, current * rowsPerPage),
    /** For `Pagination`, and for `Table`, which picks the rows itself after sorting them. */
    pagination: {
      current,
      total,
      pageSize: rowsPerPage,
      onChange: showPage,
      hideOnSinglePage: true,
      showSizeChanger: false,
      size: 'small' as const,
    },
  };
}
