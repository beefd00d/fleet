const second = 1000;
const units: readonly [milliseconds: number, name: string][] = [
  [86_400 * second, 'day'],
  [3600 * second, 'hour'],
  [60 * second, 'minute'],
  [second, 'second'],
];

/** The two largest units, such as `2 hours 5 minutes`. */
export function describeDuration(milliseconds: number): string {
  let rest = Math.max(milliseconds, second);
  const parts: string[] = [];
  for (const [size, name] of units) {
    const count = Math.floor(rest / size);
    rest -= count * size;
    if (count > 0) parts.push(`${count} ${name}${count === 1 ? '' : 's'}`);
    // Seconds say nothing beside hours.
    if (parts.length === 2 || (parts.length === 1 && size >= 3600 * second && count === 0)) break;
  }
  return parts.join(' ');
}
