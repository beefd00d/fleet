// Letters that Unicode does not split into a plain letter and a mark.
const plainLetters: Record<string, string> = { ø: 'o', ł: 'l', đ: 'd', ı: 'i', æ: 'ae', œ: 'oe', ß: 'ss' };

/** Other names of places, by UN/LOCODE. The address lookup uses them, and so may the owner. */
export const otherNames: Record<string, string> = {
  // `Frankfurt (Oder)` without what is in brackets. The region tells it from the other one.
  'DE FFO': 'Frankfurt',
  'DE FRA': 'Frankfurt am Main',
  'IN BLR': 'Bengaluru',
  'US NYC': 'New York City',
  'US WAS': 'Washington D.C.',
};

const removeAccents = (text: string) =>
  text
    .toLowerCase()
    .normalize('NFKD')
    .replaceAll(/\p{Mark}/gu, '')
    .replaceAll(/[øłđıæœß]/g, (letter) => plainLetters[letter] ?? letter);

/** The words of a name in lowercase, without accents, punctuation or what stands in brackets. */
export function splitWords(text: string): string[] {
  return removeAccents(text)
    .replaceAll(/\([^)]*\)/g, ' ')
    .replaceAll(/[.'’]/g, '')
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** The same text for every way to write a city, such as `St. Louis` and `Saint Louis`. */
export const normalizePlaceName = (city: string) =>
  splitWords(city)
    .map((word) => (word === 'st' ? 'saint' : word))
    .join(' ');

/**
 * The ways in which the list can have what the owner typed: without accents, and with `St`, `St.` or `Saint`,
 * followed by a space or a hyphen.
 */
export function listSpellings(text: string): string[] {
  const [, rest] = /^(?:st\.?|saint)[\s-]+(.+)$/i.exec(text) ?? [];
  const saints = ['St ', 'St. ', 'Saint ', 'St-', 'Saint-'];
  const spellings = rest ? saints.map((saint) => `${saint}${rest}`) : [text];
  return [...new Set(spellings.flatMap((spelling) => [spelling, removeAccents(spelling)]))];
}
