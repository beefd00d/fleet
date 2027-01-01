import { z } from 'zod';
import { machineIdentifierSchema, machineNameSchema } from './formats';

export interface ReservedName {
  name: string;
  identifier: string | null;
}

const longestList = 20_000;
export const saveReservedNamesSchema = z.strictObject({
  text: z.string().max(longestList),
  /** The list as the owner saw it. */
  seen: z.string().max(longestList),
});
export type ReservedNamesChange = z.infer<typeof saveReservedNamesSchema>;

/** Reads one name on each line, with an optional identifier after it. */
export function parseReservedNames(text: string): { names: ReservedName[]; problems: string[] } {
  const names: ReservedName[] = [];
  const problems: string[] = [];
  text.split('\n').forEach((line, index) => {
    const [name, identifier, ...rest] = line
      .trim()
      .toLowerCase()
      .split(/[\s,]+/)
      .filter(Boolean);
    if (name === undefined) return;
    const lineNumber = `Line ${index + 1}`;
    if (!machineNameSchema.safeParse(name).success) {
      problems.push(`${lineNumber}: "${name}" is not a name. Use lowercase letters, digits and hyphens`);
    } else if (rest.length > 0 || (identifier && !machineIdentifierSchema.safeParse(identifier).success)) {
      problems.push(`${lineNumber}: after the name comes only an identifier, such as app01.nyc`);
    } else if (names.some((known) => known.name === name || (identifier && known.identifier === identifier))) {
      problems.push(`${lineNumber}: this name or identifier is already on the list`);
    } else {
      names.push({ name, identifier: identifier ?? null });
    }
  });
  return { names, problems };
}

export const formatReservedNames = (names: ReservedName[]) =>
  names.map(({ name, identifier }) => [name, identifier].filter(Boolean).join(' ')).join('\n');
