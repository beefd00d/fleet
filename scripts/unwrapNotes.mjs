const blank = /^\s*$/;
const fence = /^\s*(?:(?:[-*+]|\d+[.)])\s+)?(`{3,}|~{3,})/;
const indentedCode = /^(?: {4}|\t)/;
/** Headings, tables, quotes, HTML, rules, targets of links, and the line that the release needs as a line of its own. */
const standsAlone = /^\s*(?:#{1,6}\s|\||>|<|\[[^\]]+\]:|(?:[-*_]\s*){3,}$|=+\s*$|Machine setup: )/;
const listItem = /^\s*(?:[-*+]|\d+[.)])\s/;
const tableRule = /^\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)+$/;
const hardBreak = /(?: {2}|\\)$/;

/**
 * Makes one line of each paragraph and list item. GitHub shows every line break in the notes of a release as a break,
 * other than in a file of the repository.
 */
export function unwrapNotes(notes) {
  const lines = [];
  let openFence = null;
  let canContinue = false;
  let isCodePossible = true;
  let isInTable = false;
  const source = notes.split('\n');
  for (const [index, line] of source.entries()) {
    const mark = fence.exec(line)?.[1];
    if (openFence) {
      lines.push(line);
      if (mark?.startsWith(openFence) && line.trim() === mark) openFence = null;
      continue;
    }
    // A table can come without a | at the start of its rows. The line under its heading shows it.
    isInTable = tableRule.test(source[index + 1] ?? '') || (isInTable && !blank.test(line));
    const isCode = isCodePossible && indentedCode.test(line) && !listItem.test(line);
    const isText = !mark && !isCode && !isInTable && !blank.test(line) && !standsAlone.test(line);
    if (isText && canContinue && !listItem.test(line)) {
      lines.push(`${lines.pop()} ${line.trimStart()}`);
    } else {
      lines.push(line);
    }
    if (mark) openFence = mark;
    canContinue = isText && !hardBreak.test(line);
    isCodePossible = isCode || blank.test(line);
  }
  return lines.join('\n');
}
