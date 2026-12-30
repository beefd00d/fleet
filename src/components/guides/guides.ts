import { readGuide, readGuideLink, type Guide } from './readGuide';

// Part of the page and not loaded when a guide is opened, because the owner needs some of them while Fleet is away.
const files = import.meta.glob<string>('../../../guides/*.md', { query: '?raw', import: 'default', eager: true });

export interface NamedGuide extends Guide {
  name: string;
}

export const guides: readonly NamedGuide[] = Object.entries(files)
  .map(([path, file]) => ({ name: path.replace(/^.*\/(.+)\.md$/, '$1'), ...readGuide(file) }))
  .sort((first, second) => first.title.localeCompare(second.title, 'en'));

export const findGuide = (name: string): NamedGuide | undefined => guides.find((guide) => guide.name === name);

/** The guides that have every word of the search, in any order. */
export function searchGuides(search: string): NamedGuide[] {
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  return guides.filter(({ title, text }) => {
    const searched = `${title}\n${text}`.toLowerCase();
    return words.every((word) => searched.includes(word));
  });
}

export const testedText = ({ tested, tested_versions: versions }: Guide) =>
  tested === '' ? 'Not tested yet' : `Tested ${tested}${versions && ` with ${versions}`}`;

/** Every guide in one Markdown file, for reading while Fleet is down. */
export function joinGuides(): string {
  const parts = guides.map((guide) => {
    const { title, version, modified, unavailable, tested_limits: limits, text } = guide;
    // In one file a link leads to the title of the other guide.
    const linked = text.replaceAll(/\]\(([^)]+)\)/g, (link, address: string) => {
      const target = readGuideLink(address, guide.name);
      return target ? `](#${target.guide})` : link;
    });
    // Most programs that show Markdown leave out what stands behind the language of a block.
    const labelled = linked.replaceAll(/^( *)```(\w+) (.+)$/gm, '$1$3:\n\n$1```$2');
    return [
      `<a id="${guide.name}"></a>`,
      `# ${title}`,
      `Version ${version}, ${modified}. ${testedText(guide)}.${limits ? ` ${limits}` : ''}`,
      ...(unavailable ? [`**Not available:** ${unavailable}`] : []),
      labelled,
    ].join('\n\n');
  });
  return `${parts.join('\n\n---\n\n')}\n`;
}
