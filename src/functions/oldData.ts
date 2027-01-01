import type { Query, QueryClient } from '@tanstack/react-query';

/** Of the query that notices the end of a job. What it says is never marked as old. */
export const jobProgressKey = ['jobProgress'];

const isOther = ({ queryKey }: Query) => queryKey[0] !== jobProgressKey[0];

/**
 * After a job changed something: reads again what the page shows, and marks the rest as old. A loader with
 * `staleTime: Infinity` reads what is marked again before its page opens. One with `'static'` would not.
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
