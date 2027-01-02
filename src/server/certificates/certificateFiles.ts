import { createPrivateKey, X509Certificate } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { z } from 'zod';
import { idSchema, type ChangeResult } from '../../shared';
import {
  defineSealedAccess,
  type AccessSettings,
  type SavedAccess,
  type SealedAccess,
} from '../integrations/sealedAccess';
import { certificatesDirectoryIn } from '../settings';

const certificateFilesSchema = z.strictObject({
  /** In PEM: that of the name first, then those that lead to the authority. */
  certificate: z.string(),
  /** In PEM. */
  privateKey: z.string(),
});
export type CertificateFiles = z.infer<typeof certificateFilesSchema>;

/** One file for each certificate. The ID is that of its row, and is checked because it becomes the name of a file. */
const sealedFilesOf = (certificateId: string): SealedAccess<CertificateFiles> =>
  defineSealedAccess({
    directoryIn: certificatesDirectoryIn,
    fileName: idSchema.parse(certificateId),
    label: `The private key of the certificate ${certificateId}`,
    schema: certificateFilesSchema,
  });

function isPair({ certificate, privateKey }: CertificateFiles): boolean {
  try {
    return new X509Certificate(certificate).checkPrivateKey(createPrivateKey(privateKey));
  } catch {
    return false;
  }
}

/**
 * Takes the place of the earlier ones. `saveRest` saves what the database has to know about them, right before the new file gets its name: if
 * that last step fails, the database has the new certificate and the file the old one, so compare them before a delivery. Refuses a key that
 * belongs to another certificate, because Dokploy takes such a pair without a word and the site then shows a certificate error.
 */
export function saveCertificateFiles(
  settings: AccessSettings,
  certificateId: string,
  files: CertificateFiles,
  saveRest?: () => void,
): ChangeResult {
  if (!isPair(files)) return { ok: false, problem: 'The certificate and its private key do not belong together' };
  return sealedFilesOf(certificateId).save(settings, files, saveRest);
}

export const readCertificateFiles = (settings: AccessSettings, certificateId: string): SavedAccess<CertificateFiles> =>
  sealedFilesOf(certificateId).read(settings);

export const removeCertificateFiles = (settings: AccessSettings, certificateId: string) =>
  sealedFilesOf(certificateId).remove(settings);

/** The IDs of the certificates that have files, also of those that the database does not know any more. */
export function listCertificateFiles({
  FLEET_DATA_DIRECTORY: dataDirectory,
}: Pick<AccessSettings, 'FLEET_DATA_DIRECTORY'>): string[] {
  const directory = certificatesDirectoryIn(dataDirectory);
  return existsSync(directory) ? readdirSync(directory).filter((name) => idSchema.safeParse(name).success) : [];
}
