import { createHash } from 'node:crypto';

/** The fingerprint of a public key such as `ssh-ed25519 AAAA...`, in the form in which `ssh` shows it. */
export function fingerprintOf(publicKey: string): string {
  const [, content = ''] = publicKey.split(' ');
  const hash = createHash('sha256').update(Buffer.from(content, 'base64')).digest('base64');
  return `SHA256:${hash.replace(/=+$/, '')}`;
}
