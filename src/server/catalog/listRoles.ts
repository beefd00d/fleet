import { asc } from 'drizzle-orm';
import type { Database } from '../database/connection';
import { role } from '../database/schema';

/** All roles with the hints for choosing one. */
export const listRoles = (database: Database) =>
  database
    .select({
      id: role.id,
      name: role.name,
      code: role.code,
      color: role.color,
      summary: role.hintSummary,
      mattersMost: role.hintMattersMost,
      mattersLess: role.hintMattersLess,
      startingPoint: role.hintStartingPoint,
    })
    .from(role)
    .orderBy(asc(role.createdAt), asc(role.name))
    .all();

export type RoleChoice = ReturnType<typeof listRoles>[number];
