import { asc } from 'drizzle-orm';
import type { Database } from '../database/connection';
import { provider, tag } from '../database/schema';

/** Names that the owner used before, offered while typing. */
export const listSuggestions = (database: Database) => ({
  providers: database
    .select({ name: provider.name })
    .from(provider)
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

export type Suggestions = ReturnType<typeof listSuggestions>;
