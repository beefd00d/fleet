/** Thrown when an answer is longer than allowed. What was read until then is gone. */
export class TooLongError extends Error {}

/** The text of an answer. Stops reading after `mostBytes`, so that an answer without an end does not fill the memory. */
export async function readLimitedText(response: Response, mostBytes: number): Promise<string> {
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  for await (const chunk of response.body ?? []) {
    bytes += chunk.byteLength;
    if (bytes > mostBytes) throw new TooLongError('The response is too long');
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}
