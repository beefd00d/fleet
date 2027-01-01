import { sql, type SQLWrapper } from 'drizzle-orm';

/**
 * All values of a column as one text. To hand over a quarter of a million rows one by one takes twice as long as to count them.
 * The lists of one query have the same order.
 */
export const listOf = (value: SQLWrapper) => sql<string>`json_group_array(${value})`;
export const parseList = <Value>(text: string | undefined) => JSON.parse(text ?? '[]') as Value[];

/** In place of a list that the caller does not need. */
export const nothingListed = sql<string>`'[]'`;
