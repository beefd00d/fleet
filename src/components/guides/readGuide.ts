import { z } from 'zod';

const guideHeaderSchema = z.object({
  title: z.string().min(1),
  version: z.string().min(1),
  created: z.string().min(1),
  modified: z.string().min(1),
  // Empty until somebody followed the guide on a real machine.
  tested: z.string(),
  tested_versions: z.string(),
  /** What the test left out or did in another way than the guide says. Whole sentences. */
  tested_limits: z.string().min(1).optional(),
  /** Why the owner cannot do this in Fleet. Only for a guide whose subject Fleet leaves out. */
  unavailable: z.string().min(1).optional(),
});

export type Guide = z.infer<typeof guideHeaderSchema> & { text: string };

/** Splits a file from `guides/` into the lines about it and its text. */
export function readGuide(file: string): Guide {
  const [, header = '', text = ''] = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(file) ?? [];
  const lines = header.split('\n').map((line) => {
    const colon = line.indexOf(':');
    return [line.slice(0, colon), line.slice(colon + 1).trim()];
  });
  return { ...guideHeaderSchema.parse(Object.fromEntries(lines)), text: text.trim() };
}

/** The part after `#` in the address of a heading, the same as on GitHub for the headings that guides use. */
export const headingId = (heading: string) =>
  heading
    .toLowerCase()
    .replaceAll(/[^a-z0-9 -]/g, '')
    .replaceAll(' ', '-');

export interface GuidePlace {
  /** The name of the file in `guides/`, without its ending. */
  guide: string;
  /** From `headingId`. Without it, the guide opens at its beginning. */
  heading?: string | undefined;
}

/**
 * Reads a link in the guide `from` to a guide, such as `locked-out.md#a-proxmox-node`, or `#afterwards` in the same one.
 * Null for any other link.
 */
export function readGuideLink(address: string, from: string): GuidePlace | null {
  const [found, guide = from, heading] = /^(?:([a-z0-9-]+)\.md)?(?:#(.+))?$/.exec(address) ?? [];
  return found ? { guide, heading } : null;
}
