import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { jobProgressKey, removeUnusedData, throwAwayOldData } from '../../src/functions/oldData';

const list = ['domains', 'list'];

let queryClient: QueryClient;
beforeEach(() => {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});
afterEach(() => queryClient.clear());

/** Each reading waits until the test answers it. */
function startReadings() {
  const answers: ((value: string) => void)[] = [];
  return { answers, queryFn: () => new Promise<string>((resolve) => answers.push(resolve)) };
}
/** As a loader reads: what is there counts, however old it is. */
const load = (queryFn: () => Promise<string>) => queryClient.query({ queryKey: list, queryFn, staleTime: 'static' });

it('removes what no page shows, so that a loader reads again', async () => {
  queryClient.setQueryData(list, 'old');
  throwAwayOldData(queryClient);
  await expect(load(() => Promise.resolve('new'))).resolves.toBe('new');
});

it('reads again what a page shows, and keeps the old data until then', async () => {
  queryClient.setQueryData(list, 'old');
  const { answers, queryFn } = startReadings();
  const observer = new QueryObserver(queryClient, { queryKey: list, queryFn, staleTime: Infinity });
  const stop = observer.subscribe(() => undefined);
  throwAwayOldData(queryClient);
  expect(observer.getCurrentResult().data).toBe('old');
  answers[0]?.('new');
  await vi.waitFor(() => expect(observer.getCurrentResult().data).toBe('new'));
  stop();
});

it('never keeps the answer of a loader that was still reading, and does not make that loader fail', async () => {
  const { answers, queryFn } = startReadings();
  const loading = load(queryFn);
  throwAwayOldData(queryClient);
  answers[0]?.('old');
  await expect(loading).resolves.toBe('old');
  await vi.waitFor(() => expect(queryClient.getQueryData(list)).toBeUndefined());
});

it('reads again when a page was still reading for the first time', async () => {
  const { answers, queryFn } = startReadings();
  const observer = new QueryObserver(queryClient, { queryKey: list, queryFn, staleTime: Infinity });
  const stop = observer.subscribe(() => undefined);
  throwAwayOldData(queryClient);
  answers[0]?.('old');
  await vi.waitFor(() => expect(answers).toHaveLength(2));
  answers[1]?.('new');
  await vi.waitFor(() => expect(observer.getCurrentResult().data).toBe('new'));
  stop();
});

it('starts again what a page was reading once more, and ignores the first answer', async () => {
  queryClient.setQueryData(list, 'older');
  const { answers, queryFn } = startReadings();
  const observer = new QueryObserver(queryClient, { queryKey: list, queryFn, staleTime: Infinity });
  const stop = observer.subscribe(() => undefined);
  void observer.refetch();
  throwAwayOldData(queryClient);
  expect(answers).toHaveLength(2);
  answers[1]?.('new');
  answers[0]?.('old');
  await vi.waitFor(() => expect(observer.getCurrentResult()).toMatchObject({ data: 'new', fetchStatus: 'idle' }));
  stop();
});

it('keeps what the query for the jobs said, and a page that is being read', async () => {
  queryClient.setQueryData(jobProgressKey, 'progress');
  queryClient.setQueryData(list, 'old');
  const { answers, queryFn } = startReadings();
  const loading = queryClient.query({ queryKey: ['machines'], queryFn });
  removeUnusedData(queryClient);
  expect(queryClient.getQueryData(jobProgressKey)).toBe('progress');
  expect(queryClient.getQueryData(list)).toBeUndefined();
  answers[0]?.('machines');
  await expect(loading).resolves.toBe('machines');
});
