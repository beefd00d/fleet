import { z } from 'zod';

const invisible = /\p{C}/gu;
export const cleanText = (text: string, longest: number) =>
  text.replace(invisible, ' ').replace(/\s+/g, ' ').trim().slice(0, longest);

/** TrueNAS writes some texts with tags, and they are shown as plain text. */
export const plainText = (longest: number) =>
  z.string().transform((value) =>
    cleanText(
      value
        .replace(/<\/?[a-z][^<>]*>/gi, ' ')
        .replaceAll('&lt;', '<')
        .replaceAll('&gt;', '>')
        .replaceAll('&quot;', '"')
        .replaceAll('&amp;', '&'),
      longest,
    ),
  );
