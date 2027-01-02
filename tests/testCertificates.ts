import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const openssl = (...parameters: string[]) =>
  execFileSync('openssl', parameters, { stdio: ['ignore', 'pipe', 'ignore'] }).toString();
const ecKey = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes'];

/**
 * Signs certificates for a test. Made for each run, because a private key does not belong in the repository. Every certificate starts now:
 * to see an old one, a test moves its own clock.
 */
export function createTestAuthority() {
  const directory = mkdtempSync(join(tmpdir(), 'fleet-authority-'));
  const fileNamed = (name: string) => join(directory, name);
  const [authorityKey, authorityFile] = [fileNamed('authority.key'), fileNamed('authority.crt')];
  openssl(
    'req',
    '-x509',
    ...ecKey,
    '-days',
    '3650',
    '-subj',
    '/CN=Example authority',
    '-addext',
    'keyUsage=critical,keyCertSign,cRLSign',
    '-keyout',
    authorityKey,
    '-out',
    authorityFile,
  );
  const authorityCertificate = readFileSync(authorityFile, 'utf8');
  let made = 0;

  /** In PEM, with the authority's own behind it, for the names in a request in DER or PEM. */
  function sign(request: Buffer | string, days: number): string {
    made += 1;
    const [requestFile, extensions] = [fileNamed(`${made}.csr`), fileNamed(`${made}.txt`)];
    writeFileSync(requestFile, request);
    const names = readRequestedNames(request).map((name) => `DNS:${name}`);
    writeFileSync(
      extensions,
      `subjectAltName=${names.join(',')}\nauthorityKeyIdentifier=keyid:always\nextendedKeyUsage=serverAuth\n`,
    );
    const form = Buffer.isBuffer(request) ? 'DER' : 'PEM';
    const signed = openssl(
      'x509',
      '-req',
      '-inform',
      form,
      '-in',
      requestFile,
      '-days',
      String(days),
      '-extfile',
      extensions,
      '-CA',
      authorityFile,
      '-CAkey',
      authorityKey,
      '-set_serial',
      `0x${made.toString(16).padStart(2, '0')}c0de`,
    );
    return `${signed}${authorityCertificate}`;
  }

  function readRequestedNames(request: Buffer | string): string[] {
    const requestFile = fileNamed('read.csr');
    writeFileSync(requestFile, request);
    const form = Buffer.isBuffer(request) ? 'DER' : 'PEM';
    const shown = openssl('req', '-inform', form, '-in', requestFile, '-noout', '-text');
    return [...shown.matchAll(/DNS:([^\s,]+)/g)].map(([, name]) => name ?? '');
  }

  return {
    /** For a client that has to trust what is signed here. */
    authorityCertificate,
    sign,
    readRequestedNames,
    /** As Fleet saves them. */
    makeFiles(names: string[], days = 90) {
      const [keyFile, requestFile] = [fileNamed('new.key'), fileNamed('new.csr')];
      const wanted = `subjectAltName=${names.map((name) => `DNS:${name}`).join(',')}`;
      openssl('req', ...ecKey, '-subj', '/', '-addext', wanted, '-keyout', keyFile, '-out', requestFile);
      return { certificate: sign(readFileSync(requestFile, 'utf8'), days), privateKey: readFileSync(keyFile, 'utf8') };
    },
    remove: () => rmSync(directory, { recursive: true }),
  };
}
export type TestAuthority = ReturnType<typeof createTestAuthority>;

/** How the renewal information of ACME names a certificate (RFC 9773). */
export function renewalIdOf(certificate: string): string {
  const { serialNumber } = new X509Certificate(certificate);
  const shown = execFileSync('openssl', ['x509', '-noout', '-ext', 'authorityKeyIdentifier'], {
    input: certificate,
  }).toString();
  const keyId = /(?:[0-9A-F]{2}:)+[0-9A-F]{2}/.exec(shown)?.[0].replaceAll(':', '') ?? '';
  // A number whose first bit is set has a zero in front of it, as in the certificate.
  const serial = /^[89A-F]/.test(serialNumber) ? `00${serialNumber}` : serialNumber;
  return [keyId, serial].map((hex) => Buffer.from(hex, 'hex').toString('base64url')).join('.');
}
