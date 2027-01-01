import type { Query, QueryClient } from '@tanstack/react-query';

/** Of the query that notices the end of a job. What it says is never thrown away. */
export const jobProgressKey = ['jobProgress'];

const isOther = ({ queryKey }: Query) => queryKey[0] !== jobProgressKey[0];

/**
 * Marking data as old is not enough: a loader with `staleTime: 'static'` still gives it, and a form is filled from it and
 * never again.
 */
export const removeUnusedData = (queryClient: QueryClient) =>
  queryClient.removeQueries({ type: 'inactive', fetchStatus: 'idle', predicate: isOther });

/** After a job changed something: removes what no page shows, and reads again what one does. */
export function throwAwayOldData(queryClient: QueryClient) {
  // Their answers can be from before the change too. Stopping one would make a loader that waits for it fail. Those that
  // are shown and have data are started again below.
  const reading = queryClient
    .getQueryCache()
    .findAll({ fetchStatus: 'fetching', predicate: isOther })
    .filter((query) => !query.isActive() || query.state.data === undefined);
  removeUnusedData(queryClient);
  void queryClient.invalidateQueries({ predicate: isOther });
  for (const { promise, queryKey } of reading) {
    const readAgain = () => {
      queryClient.removeQueries({ queryKey, exact: true, type: 'inactive', fetchStatus: 'idle' });
      void queryClient.invalidateQueries({ queryKey, exact: true });
    };
    promise?.then(readAgain, readAgain);
  }
}
