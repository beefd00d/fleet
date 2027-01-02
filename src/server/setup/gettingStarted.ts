import { eq } from 'drizzle-orm';
import type { ChangeResult, GettingStartedState, SavedKeysState } from '../../shared';
import { withheldEnding } from '../../shared/webHealth';
import type { Database, Reader } from '../database/connection';
import { machine } from '../database/schema';
import { readHeartbeatAccess } from '../integrations/heartbeatAccess';
import { readPorkbunAccess, type PorkbunSettings } from '../integrations/porkbunAccess';
import { readTailscaleAccess, type TailscaleSettings } from '../integrations/tailscaleAccess';
import { listReservedNames } from './reservedNames';
import { bringItemBack, markItemSkipped, readSkippedItems, reservedNamesItem } from './skippedItems';

type Settings = PorkbunSettings & TailscaleSettings;
interface Progress {
  state: GettingStartedState;
  /** Why it does not work. */
  problem: string | null;
}

interface Item {
  /** Saved when the owner skips it, so it never changes. */
  key: string;
  title: string;
  /** What it is for, in one short clause that starts with a verb. */
  purpose: string;
  /** Where it is entered, with the ID of the card there. */
  page: { to: '/machines/fleet-host' | '/settings/general' | '/settings/integrations'; hash?: string };
  /** Only from the database and local files: the dashboard waits for it. */
  read: (database: Reader, settings: Settings) => Progress;
}

const doneWhen = (isDone: boolean): Progress => ({ state: isDone ? 'done' : 'missing', problem: null });

/** For a service whose keys are in a locked file and were tested when they were saved. */
export function describeKeys({
  state,
  check,
}: {
  state: SavedKeysState;
  check: { problems: string[] } | null;
}): Progress {
  if (state === 'missing') return { state: 'missing', problem: null };
  if (state === 'unreadable') {
    return {
      state: 'failing',
      problem: "Fleet's secret key is missing or has changed. Enter the saved credentials or URL again",
    };
  }
  if (!check) return { state: 'untested', problem: null };
  const [problem = null] = check.problems;
  return { state: problem === null ? 'done' : 'failing', problem };
}

/** All that the panel "Getting started" can show, in its order. A new integration adds one entry. */
const items: Item[] = [
  {
    key: 'central_machine',
    title: 'Fleet host',
    purpose: 'Adds the machine that Fleet runs on to your list',
    page: { to: '/machines/fleet-host' },
    read: (database) =>
      doneWhen(Boolean(database.select({ id: machine.id }).from(machine).where(eq(machine.isCentral, true)).get())),
  },
  {
    key: reservedNamesItem,
    title: 'Reserved names',
    purpose: 'Prevents new machines from getting names that you already use',
    page: { to: '/settings/general', hash: 'reserved-names-card' },
    read: (database) => doneWhen(listReservedNames(database).length > 0),
  },
  {
    key: 'tailscale',
    title: 'Tailscale',
    purpose: 'Adds new machines to your tailnet',
    page: { to: '/settings/integrations', hash: 'tailscale-card' },
    read: (database, settings) => describeKeys(readTailscaleAccess(database, settings)),
  },
  {
    key: 'porkbun',
    title: 'Porkbun',
    purpose: 'Creates DNS names for your machines',
    page: { to: '/settings/integrations', hash: 'porkbun-card' },
    read: (database, settings) => describeKeys(readPorkbunAccess(database, settings)),
  },
  {
    key: 'heartbeat',
    title: 'Heartbeat',
    purpose: 'Lets an external service alert you when Fleet itself is down',
    page: { to: '/settings/integrations', hash: 'heartbeat-card' },
    read: (database, settings) => {
      const progress = describeKeys(readHeartbeatAccess(database, settings));
      // The ping URL is in order, so this must not look like a mistake in it.
      return progress.problem?.endsWith(withheldEnding) ? { ...progress, state: 'withheld' } : progress;
    },
  },
];

/** What is not set up yet. The skipped ones stay in the answer, so that they can be brought back. */
export function readGettingStarted(database: Reader, settings: Settings) {
  const skipped = readSkippedItems(database);
  return items
    .map(({ read, ...item }) => ({ ...item, ...read(database, settings), isSkipped: skipped.includes(item.key) }))
    .flatMap(({ state, ...item }) => (state === 'done' ? [] : [{ ...item, state }]));
}

export type GettingStartedItem = ReturnType<typeof readGettingStarted>[number];

export function changeSkipped(database: Database, key: string, isSkipped: boolean): ChangeResult {
  if (!items.some((item) => item.key === key)) {
    return { ok: false, problem: 'Fleet does not know this item. Reload the page' };
  }
  if (isSkipped) markItemSkipped(database, key);
  else bringItemBack(database, key);
  return { ok: true };
}
