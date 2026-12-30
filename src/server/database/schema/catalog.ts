import { sql } from 'drizzle-orm';
import { check, index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { fleetKeyTypes } from '../../../shared/values';
import { allowedValues, baseColumns, flag, isTrue, timestamp } from './columns';

export const provider = sqliteTable('provider', {
  ...baseColumns(),
  name: text().notNull().unique(),
  website: text(),
  dashboardUrl: text(),
  notes: text(),
});

export const role = sqliteTable(
  'role',
  {
    ...baseColumns(),
    name: text().notNull().unique(),
    code: text().notNull().unique(),
    color: text().notNull(),
    description: text(),
    // The hints shown wherever a role is chosen. See section 5 of the spec.
    hintSummary: text(),
    hintMattersMost: text(),
    hintMattersLess: text(),
    hintStartingPoint: text(),
    // The same starting point as numbers, for the note about a machine that is well below it.
    startingThreads: integer(),
    startingRamMb: integer(),
    startingDiskGb: integer(),
  },
  (table) => [check('role_code_format', sql`${table.code} glob '[a-z][a-z][a-z]'`)],
);

export const location = sqliteTable(
  'location',
  {
    ...baseColumns(),
    // Null for a place the owner added because UN/LOCODE does not list it.
    unlocode: text().unique(),
    country: text().notNull(),
    code: text().notNull(),
    city: text().notNull(),
    region: text(),
    common: flag().notNull().default(false),
    inUse: flag().notNull().default(false),
  },
  (table) => [
    check('location_code_format', sql`${table.code} glob '[a-z0-9][a-z0-9][a-z0-9]'`),
    uniqueIndex('location_code_in_use_unique').on(table.code).where(isTrue(table.inUse)),
    index('location_code_index').on(table.code),
    index('location_city_index').on(sql`${table.city} collate nocase`),
  ],
);

/** Labels the owner already uses elsewhere, so that Fleet never gives them to a new machine. */
export const reservedLabel = sqliteTable(
  'reserved_label',
  {
    ...baseColumns(),
    name: text().notNull().unique(),
    // Null means that the owner does not know it, not that there is none.
    identifier: text().unique(),
  },
  (table) => [
    check(
      'reserved_label_identifier_format',
      sql`${table.identifier} glob '[a-z][a-z][a-z][0-9][0-9].[a-z0-9][a-z0-9][a-z0-9]'`,
    ),
  ],
);

/** The private key is in an encrypted file, never in the database. */
export const fleetKey = sqliteTable(
  'fleet_key',
  {
    ...baseColumns(),
    type: text({ enum: fleetKeyTypes }).notNull(),
    publicKey: text().notNull(),
    fingerprint: text().notNull().unique(),
    retiredAt: timestamp(),
  },
  (table) => [allowedValues('fleet_key_type_allowed', table.type, fleetKeyTypes)],
);

export const providerKey = sqliteTable(
  'provider_key',
  {
    ...baseColumns(),
    providerId: text()
      .notNull()
      .references(() => provider.id, { onDelete: 'cascade' }),
    fleetKeyId: text()
      .notNull()
      .references(() => fleetKey.id, { onDelete: 'cascade' }),
    uploadedAt: timestamp().notNull(),
  },
  (table) => [uniqueIndex('provider_key_unique').on(table.providerId, table.fleetKeyId)],
);

/** The owner's choices in Settings. Never a secret: those come from the environment or mounted files. */
export const setting = sqliteTable('setting', {
  ...baseColumns(),
  key: text().notNull().unique(),
  value: text({ mode: 'json' }).$type<unknown>().notNull(),
});
