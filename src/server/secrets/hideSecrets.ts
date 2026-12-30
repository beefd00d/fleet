export const hiddenText = '[hidden]';
/** The patterns get slow with one very long word, and nobody reads further. */
const longestText = 20_000;

// The same signs of a secret as in `hide_secrets` of fleet-audit (`bootstrap/roles/audit/files/fleet-audit`), without
// its guesses about long random words, which would hide checksums and versions in the output of Ansible.
const secretName =
  '(?:pass|pwd|secret|token|credential|authorization|api[_-]?key|access[_-]?key|private[_-]?key|auth[_-]?key)';
const secretValue = `(?:"[^"]*"?|'[^']*'?|[^\\s,;&]+)`;
const secretPatterns: readonly (readonly [RegExp, string])[] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----.*/gs, hiddenText],
  [/(\bauthorization\s*[:=]).*/gi, `$1 ${hiddenText}`],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9+/=._-]{8,}/gi, `$1 ${hiddenText}`],
  [/(\b\w{1,30}:\/\/)[^/\s@]+@/g, `$1${hiddenText}@`],
  [new RegExp(`((?:^|\\s)--?[\\w.-]*${secretName}[\\w.-]*(?:\\s+|=))${secretValue}`, 'gi'), `$1${hiddenText}`],
  [new RegExp(`((?:^|[^\\w.-])[\\w.-]*${secretName}[\\w.-]*["']?\\s*=\\s*)${secretValue}`, 'gi'), `$1${hiddenText}`],
  [
    /\b(?:gh[pousr]_|github_pat_|glpat-|sk-|[prs]k_(?:live|test)_|xox[a-z]-|tskey-|AKIA|dop_v1_|hvs\.|eyJ)[\w.=-]{8,}/g,
    hiddenText,
  ],
];

/** Hides the secrets that are known, and what looks like another one. For text that is stored or logged. */
export function hideSecrets(text: string, knownSecrets: Iterable<string>): string {
  // The longest first, because one secret can be a part of another.
  const known = [...knownSecrets].filter(Boolean).sort((first, second) => second.length - first.length);
  const withoutKnown = known
    .reduce((result, secret) => result.replaceAll(secret, hiddenText), text)
    .slice(0, longestText);
  return secretPatterns.reduce((result, [pattern, replacement]) => result.replace(pattern, replacement), withoutKnown);
}
