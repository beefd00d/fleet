import { asc, eq } from 'drizzle-orm';
import type { Database } from '../database/connection';
import { machine, provider, tag } from '../database/schema';

/** Names that the owner used before, offered while typing. Any other text can be typed. */
export const listSuggestions = (database: Database) => ({
  // Only names that a machine has now, so that a corrected typing mistake is not offered for ever.
  providers: database
    .selectDistinct({ name: provider.name })
    .from(provider)
    .innerJoin(machine, eq(machine.providerId, provider.id))
    .orderBy(asc(provider.name))
    .all()
    .map(({ name }) => name),
  tags: database
    .select({ name: tag.name })
    .from(tag)
    .orderBy(asc(tag.name))
    .all()
    .map(({ name }) => name),
});
