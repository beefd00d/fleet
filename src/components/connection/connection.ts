import { useSyncExternalStore } from 'react';
import { buildHeader, buildMetaName, diskFullProblem, serverProblem } from '../../shared';
import { healthPath } from '../../shared/webHealth';
import { holdPage, isPageHeld } from './heldPage';

const pollMilliseconds = 1000;
const answerLimitMilliseconds = 5000;
const mostAttempts = 3;
const lastReloadKey = 'fleet-last-reload';
/** For a page that fails while Fleet is there. */
const failureReloadPauseMilliseconds = 60_000;
/** Until the page has done something with the answer to a change. */
const answerUseMilliseconds = 1000;

/** What Tailscale Serve answers while Fleet is away. */
const gatewayStatuses: readonly number[] = [502, 503, 504];
const refusedStatuses: readonly number[] = [401, 403];
/** Fleet writes each refused request into its log, and a page can ask several times a second. */
const refusalPauseMilliseconds = 60_000;

const updatedProblem =
  'Fleet is now running a different version. Reload this page, and check whether this was done before you try again.';
const cutOffProblem = 'Fleet stopped responding. Check whether this was done before you try again.';
const unreachableProblem = 'Fleet did not respond. Try again.';
const missingFileText = 'Part of this page could not be loaded: ';

/** Its message is for the owner. Every other error is a fault, in Fleet or in the page. */
export class ConnectionProblem extends Error {}

interface Connection {
  /** Fleet restarts, or this computer cannot reach it. */
  isAway: boolean;
  /** The build that answers, when it is not the one that made this page. */
  otherBuild: string | null;
  /** Why Fleet does not let the owner in any more. */
  refusal: string | null;
}

const connected: Connection = { isAway: false, otherBuild: null, refusal: null };
let connection = connected;
const listeners = new Set<() => void>();

function changeConnection(change: Partial<Connection>) {
  const next = { ...connection, ...change };
  if (Object.entries(connection).every(([key, value]) => next[key as keyof Connection] === value)) return;
  connection = next;
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export const useConnection = (): Connection =>
  useSyncExternalStore(
    subscribe,
    () => connection,
    () => connected,
  );

const findPageBuild = () => document.querySelector<HTMLMetaElement>(`meta[name="${buildMetaName}"]`)?.content ?? null;

/** Also learns from the answer which build runs. */
function isFromFleet(response: Response): boolean {
  const build = response.headers.get(buildHeader);
  if (build === null) return !gatewayStatuses.includes(response.status);
  changeConnection({ isAway: false, otherBuild: build === findPageBuild() ? null : build });
  return true;
}

async function isFleetThere(): Promise<boolean> {
  try {
    const signal = AbortSignal.timeout(answerLimitMilliseconds);
    return isFromFleet(await fetch(healthPath, { signal, cache: 'no-store' }));
  } catch {
    return false;
  }
}

const pause = () => new Promise((resolve) => setTimeout(resolve, pollMilliseconds));

/** Since this page was loaded. */
let hasBeenAway = false;

async function askUntilFleetAnswers() {
  while (!(await isFleetThere())) {
    hasBeenAway = true;
    changeConnection({ isAway: true });
    await pause();
  }
  changeConnection({ isAway: false });
}

let waiting: Promise<void> | null = null;

/** Resolves when Fleet answers, at once when it is there. */
export const waitForFleet = (): Promise<void> =>
  (waiting ??= askUntilFleetAnswers().finally(() => {
    waiting = null;
  }));

/**
 * Sends the requests of all server functions. One that only reads is repeated until Fleet is back. A change is held back
 * while Fleet is away, but never sent twice: when the answer is missing, nobody knows whether it was done.
 */
export const fetchFromFleet: typeof fetch = async (input, options) => {
  if ((options?.method ?? 'GET') === 'GET') return send(input, options, true);
  const releasePage = holdPage();
  try {
    await waitForFleet();
    return await send(input, options, false);
  } finally {
    setTimeout(releasePage, answerUseMilliseconds);
  }
};

/** When Fleet last refused to let the owner read. */
let refusedAt = 0;

async function send(...[input, options, canRepeat]: [...Parameters<typeof fetch>, boolean]): Promise<Response> {
  if (canRepeat && connection.refusal !== null && Date.now() - refusedAt < refusalPauseMilliseconds) {
    throw new ConnectionProblem(connection.refusal);
  }
  for (let attempt = 1; ; attempt += 1) {
    const response = await fetch(input, options).catch((error: unknown) => {
      if (options?.signal?.aborted) throw error;
      return null;
    });
    if (response && isFromFleet(response)) {
      if (response.ok) {
        changeConnection({ refusal: null });
        return response;
      }
      if (connection.otherBuild !== null) throw new ConnectionProblem(updatedProblem);
      // A refusal, such as of the sign-in, says why.
      if (response.headers.get('content-type')?.startsWith('text/plain')) {
        const refusal = await response.text();
        // A change can also be refused for another reason, such as a wrong origin.
        if (canRepeat && refusedStatuses.includes(response.status)) {
          refusedAt = Date.now();
          changeConnection({ refusal });
        }
        throw new ConnectionProblem(refusal);
      }
      return response;
    }
    if (!canRepeat) {
      void waitForFleet();
      throw new ConnectionProblem(cutOffProblem);
    }
    if (attempt === mostAttempts) throw new ConnectionProblem(unreachableProblem);
    await waitForFleet();
  }
}

/** The build or the failure that loaded the page again, and when. */
function readLastReload(): { reason: string; at: number } | null {
  const saved = sessionStorage.getItem(lastReloadKey);
  return saved === null ? null : (JSON.parse(saved) as { reason: string; at: number });
}

/** Loads the page again, unless the last time makes it likely that it would go round in circles. */
function reloadUnless(isRepeated: (last: { reason: string; at: number }) => boolean, reason: string): boolean {
  try {
    const last = readLastReload();
    if (last && isRepeated(last)) return false;
    sessionStorage.setItem(lastReloadKey, JSON.stringify({ reason, at: Date.now() }));
  } catch {
    // Without a memory it could not know that it did this already.
    return false;
  }
  window.location.reload();
  return true;
}

/** Only once for each build. */
export const reloadForUpdate = (otherBuild: string) => reloadUnless(({ reason }) => reason === otherBuild, otherBuild);

/** Says once whether this page was loaded again because Fleet runs another version now. */
export function wasReloadedForUpdate(): boolean {
  try {
    if (readLastReload()?.reason !== findPageBuild()) return false;
    sessionStorage.removeItem(lastReloadKey);
    return true;
  } catch {
    return false;
  }
}

/**
 * A file of the page is gone or did not arrive. TanStack Router knows such an error by its message and loads the page
 * again at once. While Fleet restarts that ends on an empty page of the browser, so the error gets another message.
 */
function renameMissingFile(event: Event & { payload?: unknown }) {
  void waitForFleet();
  if (event.payload instanceof Error) event.payload.message = missingFileText + event.payload.message;
}

export function watchMissingFiles() {
  window.addEventListener('vite:preloadError', renameMissingFile);
  return () => window.removeEventListener('vite:preloadError', renameMissingFile);
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

export const isMissingFile = (error: unknown) => messageOf(error).startsWith(missingFileText);

/**
 * For the error page, which asks for nothing by itself. After an update `ConnectionNotice` loads it again. Returns a
 * function that stops it, for an owner who has gone to another page.
 */
export function reloadWhenFleetAnswers(error: unknown) {
  const stopping = new AbortController();
  const reload = async () => {
    await waitForFleet();
    while (!stopping.signal.aborted && isPageHeld()) await pause();
    if (stopping.signal.aborted || connection.otherBuild !== null) return;
    reloadUnless(({ at }) => !hasBeenAway && Date.now() - at < failureReloadPauseMilliseconds, messageOf(error));
  };
  void reload();
  return () => stopping.abort();
}

/** Why something did not work, for the owner. The same text on the server and in the browser. */
export function describeFailure(error: unknown): string {
  if (error instanceof ConnectionProblem) return error.message;
  const message = messageOf(error);
  if (message === diskFullProblem || message === serverProblem) return message;
  return `This failed in the browser, so Fleet's log has nothing about it: ${message}`;
}
