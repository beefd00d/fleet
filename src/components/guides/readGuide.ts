import { z } from 'zod';

const guideHeaderSchema = z.object({
  title: z.string().min(1),
  version: z.string().min(1),
  created: z.string().min(1),
  modified: z.string().min(1),
  // Empty until somebody followed the guide on a real machine.
  tested: z.string(),
  tested_versions: z.string(),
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
