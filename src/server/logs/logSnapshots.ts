import { and, eq, lt } from 'drizzle-orm';
import { z } from 'zod';
import { readingMinutes } from '../../shared';
import type { Database, Reader, Transaction } from '../database/connection';
import { machine, snapshot } from '../database/schema';

const countsKey = 'log_counts';
const errorsKey = 'log_errors';
const serverKey = 'log_server';
const absenceKey = 'log_absence';
const moment = z.iso.datetime();
const count = z.number().int().nonnegative();

/** The last counts stay when a later question fails, and `problem` says why they get old. */
const countsSchema = z.object({
  counts: z
    .object({
      /** Without those that a rule hides. */
      errors: count,
      hidden: count,
      /** Of `harmlessLines`. They are not among the errors. */
      harmless: count,
      /** Container lines without a level. They are never errors. */
      unclassified: count,
      /** The machine whose log server answered. */
      serverId: z.string(),
      /** Of any line in the last day on that server. */
      firstLineAt: moment,
      lastLineAt: moment,
      countedAt: moment,
    })
    .nullable(),
  problem: z.string().nullable(),
});
export type LogCounts = z.infer<typeof countsSchema>;

const groupSchema = z.object({
  service: z.string(),
  /** The line with placeholders for what changes. An ignore rule has the same text. */
  pattern: z.string(),
  count,
  firstAt: moment,
  lastAt: moment,
  /** The latest line itself, cut. It can hold a password, like any log. */
  sample: z.string(),
  /** Whether it was there in the days before. Null when nobody can tell. */
  isNew: z.boolean().nullable(),
});
export type ErrorGroup = z.infer<typeof groupSchema>;
const errorsSchema = z.object({
  groups: z.array(groupSchema),
  /** There are more groups than these. */
  isMore: z.boolean(),
  serverId: z.string(),
  /** Of any line in the last day on that server. */
  firstLineAt: moment,
  lastLineAt: moment,
  askedAt: moment,
});
export type LogErrors = z.infer<typeof errorsSchema>;

/** What the store of a log server does with the lines that it gets. */
const storeStateSchema = z.object({
  /** Since it started. Only whether the number grows says something. */
  receivedLines: count,
  /** How many lines from the days before today it has, asked only when it has none of today. More of them at the next look are lines that waited. */
  olderLines: count.nullable(),
  /** Since when it stores no line of today although lines arrive, or null. */
  refusingSince: moment.nullable(),
  /** Its disk is nearly full, so it takes nothing. The machines keep their lines. */
  isReadOnly: z.boolean(),
  /** Since when it stores new lines at each look. Null while it does not, or may not. */
  storesSince: moment.nullable(),
  /** The last looks at which it refused the lines of today, and at which its disk was too full. */
  refusedAt: moment.nullable(),
  fullAt: moment.nullable(),
  /** It has lines from later than tomorrow, which could push out those of today. */
  hasLaterDays: z.boolean(),
  /** Stored lines with a time in the future. */
  linesAhead: count,
  /** Lines from later than tomorrow that it did not store, since it started. */
  discardedLines: count,
});
export type LogStoreState = z.infer<typeof storeStateSchema>;

/** How a log server answers. Kept with the machine that it runs on. */
const serverStateSchema = z.object({
  /** When it last answered, or when Fleet first asked it. */
  lastAnswerAt: moment,
  /** Since when it has answered each time. Null while it does not. */
  answersSince: moment.nullable(),
  /** The first and the last failed look of a time without a long calm in it, and how many there were. Null after a calm time. */
  trouble: z.object({ since: moment, until: moment, failures: count }).nullable().default(null),
  /** Of the last answer that Fleet understood. */
  store: storeStateSchema.nullable().default(null),
});
export type LogServerState = z.infer<typeof serverStateSchema>;

/** When a look at the logs last found the machine away. */
const absenceSchema = z.object({ awayAt: moment });

const schemas = {
  [countsKey]: countsSchema,
  [errorsKey]: errorsSchema,
  [serverKey]: serverStateSchema,
  [absenceKey]: absenceSchema,
};
type Key = keyof typeof schemas;
type Payload<Of extends Key> = z.infer<(typeof schemas)[Of]>;

const isRow = (machineId: string, key: Key) => and(eq(snapshot.machineId, machineId), eq(snapshot.integration, key));

function read<Of extends Key>(database: Reader, machineId: string, key: Of) {
  const row = database.select().from(snapshot).where(isRow(machineId, key)).get();
  const payload = schemas[key].safeParse(row?.payload).data as Payload<Of> | undefined;
  return row && payload ? { ...payload, savedAt: row.fetchedAt } : null;
}

function save<Of extends Key>(
  transaction: Pick<Transaction, 'insert'>,
  machineId: string,
  key: Of,
  payload: Payload<Of>,
) {
  const values = { payload, fetchedAt: new Date() };
  transaction
    .insert(snapshot)
    .values({ machineId, integration: key, ...values })
    .onConflictDoUpdate({ target: [snapshot.machineId, snapshot.integration], set: values })
    .run();
}

/** Of all machines at once, for the dashboard. */
export function readAllLogCounts(database: Reader, machineId?: string): Map<string, LogCounts> {
  const rows = database
    .select({ machineId: snapshot.machineId, payload: snapshot.payload })
    .from(snapshot)
    .where(
      and(eq(snapshot.integration, countsKey), machineId === undefined ? undefined : eq(snapshot.machineId, machineId)),
    )
    .all();
  return new Map(
    rows.flatMap(({ machineId: id, payload }) => {
      const { data } = countsSchema.safeParse(payload);
      return data ? [[id, data] as const] : [];
    }),
  );
}
/** `savedAt` is when Fleet last tried to count. */
export const readLogCounts = (database: Reader, machineId: string) => read(database, machineId, countsKey);
export const saveLogCounts = (transaction: Pick<Transaction, 'insert'>, machineId: string, counts: LogCounts) =>
  save(transaction, machineId, countsKey, counts);
export const hasMachine = (database: Reader, machineId: string) =>
  database.select({ id: machine.id }).from(machine).where(eq(machine.id, machineId)).get() !== undefined;

const oldestReading = (now: Date) => new Date(now.getTime() - readingMinutes * 60_000);

/** Null when nobody asked in the last hour. */
export function readLogErrors(database: Reader, machineId: string, now = new Date()) {
  const errors = read(database, machineId, errorsKey);
  return errors && errors.savedAt >= oldestReading(now) ? errors : null;
}
export const saveLogErrors = (transaction: Pick<Transaction, 'insert'>, machineId: string, errors: LogErrors) =>
  save(transaction, machineId, errorsKey, errors);
/** Lines of logs do not stay in the database of Fleet. */
export function forgetOldLogErrors(database: Pick<Database, 'select' | 'delete'>, now = new Date()) {
  const isOld = and(eq(snapshot.integration, errorsKey), lt(snapshot.fetchedAt, oldestReading(now)));
  // Asked first, because the worker calls it each second, and a deletion holds up every other writer.
  if (database.select({ id: snapshot.id }).from(snapshot).where(isOld).limit(1).get()) {
    database.delete(snapshot).where(isOld).run();
  }
}

/** `savedAt` is when Fleet last asked it. */
export const readLogServerState = (database: Reader, machineId: string): (LogServerState & { savedAt: Date }) | null =>
  read(database, machineId, serverKey);
export const saveLogServerState = (
  transaction: Pick<Transaction, 'insert'>,
  machineId: string,
  state: LogServerState,
) => save(transaction, machineId, serverKey, state);

export const readLastAbsence = (database: Reader, machineId: string): string | null =>
  read(database, machineId, absenceKey)?.awayAt ?? null;
export const saveAbsence = (transaction: Pick<Transaction, 'insert'>, machineId: string, now: Date) =>
  save(transaction, machineId, absenceKey, { awayAt: now.toISOString() });
