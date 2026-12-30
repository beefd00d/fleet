import { randomUUID } from 'node:crypto';
import { sql, type SQL } from 'drizzle-orm';
import { check, integer, text, type AnySQLiteColumn } from 'drizzle-orm/sqlite-core';

/** The three columns every table starts with. */
export const baseColumns = () => ({
  id: text().primaryKey().$defaultFn(randomUUID),
  createdAt: timestamp()
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: timestamp()
    .notNull()
    .$defaultFn(() => new Date())
    .$onUpdateFn(() => new Date()),
});

/** A moment, stored as milliseconds since 1970 in UTC. */
export const timestamp = () => integer({ mode: 'timestamp_ms' });

/** A day without a time, stored as `YYYY-MM-DD`. */
export const calendarDate = () => text();

export const flag = () => integer({ mode: 'boolean' });

export const json = <Value>() => text({ mode: 'json' }).$type<Value>();

/** Refuses values outside the list in the database too, because the `enum` of a text column only checks types. */
export const allowedValues = (name: string, column: AnySQLiteColumn, values: readonly string[]) =>
  check(name, sql`${column} in (${sql.raw(values.map((value) => `'${value}'`).join(', '))})`);

export const isTrue = (column: AnySQLiteColumn): SQL => sql`${column} = 1`;
