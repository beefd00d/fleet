const mostNames = 20;
const mostCharacters = 100;

/** The machine chose the names and how many there are, and a page shows them. */
export function listNames(names: readonly string[]): string {
  const shown = names.slice(0, mostNames).map((name) => name.slice(0, mostCharacters));
  return names.length > mostNames ? `${shown.join(', ')} and ${names.length - mostNames} more` : shown.join(', ');
}
