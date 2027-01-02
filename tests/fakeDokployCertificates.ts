import type { ServerResponse } from 'node:http';
import type { CertificateFiles } from '../src/server/certificates/certificateFiles';
import type { FakeDokploy } from './fakeDokploy';

interface FakeCertificate {
  certificateId: string;
  name: string;
  certificateData: string;
  privateKey: string;
  serverId: string | null;
}

/**
 * Lets a Dokploy of a test keep certificates, as v0.32.1 was seen to do. Works with `startFakeDokploy` and `startDokployWithServers`.
 * Like the real one it checks nothing, and saves before it writes the files.
 */
export function addDokployCertificates(dokploy: Pick<FakeDokploy, 'answers' | 'answerWith'>) {
  const state = {
    /** What is in Dokploy's database. */
    certificates: [] as FakeCertificate[],
    /** What is in the files on the servers, by the ID of the certificate. */
    files: new Map<string, CertificateFiles>(),
    /** The servers whose files cannot be written. Null is Dokploy's own. */
    unreachable: new Set<string | null>(),
    /** Names for which Traefik has a certificate of its own. */
    conflicts: [] as string[],
  };
  let made = 0;
  dokploy.answerWith('user.get', { organizationId: 'organization-1' });

  const fail = (response: ServerResponse, status: number, message: string) =>
    response.writeHead(status).end(JSON.stringify({ message }));
  const failToWrite = (response: ServerResponse) => fail(response, 500, 'Remote command failed with exit code 1');
  const write = (response: ServerResponse, certificate: FakeCertificate) => {
    if (state.unreachable.has(certificate.serverId)) return failToWrite(response);
    const { certificateId, certificateData, privateKey } = certificate;
    state.files.set(certificateId, { certificate: certificateData, privateKey });
    return response.end(JSON.stringify({ ...certificate, certificateConflicts: state.conflicts }));
  };
  const find = (body: unknown) =>
    state.certificates.find(({ certificateId }) => certificateId === (body as FakeCertificate).certificateId);

  dokploy.answers.set('certificates.all', (response) => response.end(JSON.stringify(state.certificates)));
  dokploy.answers.set('certificates.create', (response, body) => {
    const { name, certificateData, privateKey, serverId, organizationId } = body as Omit<
      FakeCertificate,
      'serverId'
    > & {
      serverId?: string;
      organizationId?: string;
    };
    if (!organizationId) return fail(response, 400, 'Input validation failed');
    made += 1;
    const certificateId = `certificate-${made}`;
    const certificate = { certificateId, name, certificateData, privateKey, serverId: serverId ?? null };
    state.certificates.push(certificate);
    return write(response, certificate);
  });
  dokploy.answers.set('certificates.update', (response, body) => {
    const certificate = find(body);
    if (!certificate) return fail(response, 404, 'Certificate not found');
    const { certificateData, privateKey } = body as FakeCertificate;
    return write(response, Object.assign(certificate, { certificateData, privateKey }));
  });
  dokploy.answers.set('certificates.remove', (response, body) => {
    const certificate = find(body);
    if (!certificate) return fail(response, 404, 'Certificate not found');
    if (state.unreachable.has(certificate.serverId)) return failToWrite(response);
    state.certificates.splice(state.certificates.indexOf(certificate), 1);
    state.files.delete(certificate.certificateId);
    return response.end('true');
  });
  return state;
}
