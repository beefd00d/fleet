import { readdirSync, readFileSync } from 'node:fs';
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { jobProgressKey, markAsOld } from '../../src/functions/oldData';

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
/** As the loaders of the routes read. */
const load = (queryFn: () => Promise<string>) => queryClient.query({ queryKey: list, queryFn, staleTime: Infinity });

it('keeps what the open page has not shown yet, and has the next page read it again', async () => {
  queryClient.setQueryData(list, 'old');
  markAsOld(queryClient);
  expect(queryClient.getQueryData(list)).toBe('old');
  await expect(load(() => Promise.resolve('new'))).resolves.toBe('new');
});

it('leaves what was read after the end of the job to the next page', async () => {
  queryClient.setQueryData(list, 'old');
  markAsOld(queryClient);
  queryClient.setQueryData(list, 'new');
  await expect(load(() => Promise.resolve('read again'))).resolves.toBe('new');
});

it('reads again what a page shows, and keeps the old data until then', async () => {
  queryClient.setQueryData(list, 'old');
  const { answers, queryFn } = startReadings();
  const observer = new QueryObserver(queryClient, { queryKey: list, queryFn, staleTime: Infinity });
  const stop = observer.subscribe(() => undefined);
  markAsOld(queryClient);
  expect(observer.getCurrentResult().data).toBe('old');
  answers[0]?.('new');
  await vi.waitFor(() => expect(observer.getCurrentResult().data).toBe('new'));
  stop();
});

it('marks the answer of a loader that was still reading, and does not make that loader fail', async () => {
  const { answers, queryFn } = startReadings();
  const loading = load(queryFn);
  markAsOld(queryClient);
  answers[0]?.('old');
  await expect(loading).resolves.toBe('old');
  await vi.waitFor(() => expect(queryClient.getQueryState(list)?.isInvalidated).toBe(true));
  await expect(load(() => Promise.resolve('new'))).resolves.toBe('new');
});

it('reads again when a page was still reading for the first time', async () => {
  const { answers, queryFn } = startReadings();
  const observer = new QueryObserver(queryClient, { queryKey: list, queryFn, staleTime: Infinity });
  const stop = observer.subscribe(() => undefined);
  markAsOld(queryClient);
  answers[0]?.('old');
  await vi.waitFor(() => expect(answers).toHaveLength(2));
  answers[1]?.('new');
  await vi.waitFor(() => expect(observer.getCurrentResult().data).toBe('new'));
  stop();
});

it('reads once more after an answer that was on its way, however often a step ends', async () => {
  queryClient.setQueryData(list, 'older');
  const { answers, queryFn } = startReadings();
  const observer = new QueryObserver(queryClient, { queryKey: list, queryFn, staleTime: Infinity });
  const stop = observer.subscribe(() => undefined);
  void observer.refetch();
  for (let step = 0; step < 5; step += 1) markAsOld(queryClient);
  expect(answers).toHaveLength(1);
  answers[0]?.('old');
  await vi.waitFor(() => expect(answers).toHaveLength(2));
  answers[1]?.('new');
  await vi.waitFor(() => expect(observer.getCurrentResult()).toMatchObject({ data: 'new', fetchStatus: 'idle' }));
  expect(answers).toHaveLength(2);
  stop();
});

it('never marks what the query for the jobs said', () => {
  queryClient.setQueryData(jobProgressKey, 'progress');
  markAsOld(queryClient);
  expect(queryClient.getQueryState(jobProgressKey)?.isInvalidated).toBe(false);
});

it('is heeded by the loader of every route', () => {
  const routes = readdirSync('src/routes', { recursive: true, encoding: 'utf8' }).filter(
    // What it reads is shown on every page, and is read again there.
    (file) => file.endsWith('.tsx') && file !== '__root.tsx',
  );
  expect(routes.length).toBeGreaterThan(20);
  expect(routes.filter((file) => readFileSync(`src/routes/${file}`, 'utf8').includes("'static'"))).toEqual([]);
});
