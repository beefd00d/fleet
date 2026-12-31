const newLine = '\n';
const cutMark = '…';
/** What nobody sees, such as signs that turn the direction of the text around. */
const invisible = /[\p{C}\p{Zl}\p{Zp}]/gu;
/** Every sign with which Discord formats text, links it or mentions somebody. */
const discordSigns = /[\\*_~`|<>@#[\]]/g;

/** Text can come from a machine that somebody took over. Lines stay. */
export const cleanText = (text: string): string =>
  text.replaceAll(invisible, (sign) => (sign === newLine ? newLine : ' '));

/** Never cuts a sign in two. */
export function cutText(text: string, mostBytes: number): string {
  if (Buffer.byteLength(text) <= mostBytes) return text;
  let left = mostBytes - Buffer.byteLength(cutMark);
  let end = 0;
  for (const sign of text) {
    left -= Buffer.byteLength(sign);
    if (left < 0) break;
    end += sign.length;
  }
  return text.slice(0, end) + cutMark;
}

/** Shows the text as it is: no mention, no link, no formatting. */
export const escapeDiscord = (text: string): string =>
  text.replaceAll(discordSigns, String.raw`\$&`).replaceAll('://', String.raw`:\//`);
