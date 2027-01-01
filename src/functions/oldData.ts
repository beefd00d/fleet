import type { Query, QueryClient } from '@tanstack/react-query';

/** Of the query that notices the end of a job. What it says is never thrown away. */
export const jobProgressKey = ['jobProgress'];

const isOther = ({ queryKey }: Query) => queryKey[0] !== jobProgressKey[0];

/**
 * After a job changed something: reads again what the page shows, and marks the rest as old. That is not removed yet,
 * because a part of the page that opens later would leave the page empty until its data is there.
 */
export function markAsOld(queryClient: QueryClient) {
  // Their answers can be from before the change too, and such an answer takes the mark away. They are not stopped: a
  // loader that waits for one would fail, and on a slow line no answer would ever arrive while step after step ends.
  const reading = queryClient.getQueryCache().findAll({ fetchStatus: 'fetching', predicate: isOther });
  void queryClient.invalidateQueries({ predicate: isOther }, { cancelRefetch: false });
  for (const { promise, queryKey } of reading) {
    const markAgain = () => queryClient.invalidateQueries({ queryKey, exact: true }, { cancelRefetch: false });
    promise?.then(markAgain, markAgain);
  }
}

/**
 * For a page that opens. A loader with `staleTime: 'static'` gives also what is marked as old, and a form is filled from it
 * and never again.
 */
export const removeUnused = (queryClient: QueryClient, { isAllOld }: { isAllOld: boolean }) =>
  queryClient.removeQueries({
    type: 'inactive',
    fetchStatus: 'idle',
    predicate: (query) => isOther(query) && (isAllOld || query.state.isInvalidated),
  });
