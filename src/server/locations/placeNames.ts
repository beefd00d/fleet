// Letters that Unicode does not split into a plain letter and a mark.
const plainLetters: Record<string, string> = { ø: 'o', ł: 'l', đ: 'd', ı: 'i', æ: 'ae', œ: 'oe', ß: 'ss' };

/** The words of a name in lowercase, without accents, punctuation or what stands in brackets. */
export function splitWords(text: string): string[] {
  return text
    .toLowerCase()
    .normalize('NFKD')
    .replaceAll(/\p{Mark}/gu, '')
    .replaceAll(/[øłđıæœß]/g, (letter) => plainLetters[letter] ?? letter)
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
