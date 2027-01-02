import {
  certificateAuthorityLabels,
  certificateSettingsSchema,
  firstCertificateSettings,
  type CertificateAuthority,
  type CertificateSettings,
  type ChangeResult,
} from '../../shared';
import type { Database, Reader } from '../database/connection';
import { recordEvent } from '../events/events';
import { readSavedSetting, writeSavedSetting } from '../savedSettings';
import type { WorkerSettings } from '../settings';

const settingsKey = 'certificate_settings';

const directories: Readonly<Record<CertificateAuthority, string>> = {
  letsencrypt: 'https://acme-v02.api.letsencrypt.org/directory',
  letsencrypt_staging: 'https://acme-staging-v02.api.letsencrypt.org/directory',
};

export const readCertificateSettings = (database: Reader): CertificateSettings =>
  readSavedSetting(database, settingsKey, certificateSettingsSchema) ?? firstCertificateSettings;

/** Where the next certificate comes from. Read it for each, so that a change needs no restart. */
export const readAcmeDirectory = (
  database: Reader,
  { FLEET_ACME_DIRECTORY: testDirectory }: Pick<WorkerSettings, 'FLEET_ACME_DIRECTORY'>,
): string => testDirectory ?? directories[readCertificateSettings(database).authority];

export const saveCertificateSettings = (
  database: Database,
  settings: CertificateSettings,
  actor: string,
): ChangeResult =>
  database.transaction(
    (transaction): ChangeResult => {
      const before = readCertificateSettings(transaction).authority;
      const after = settings.authority;
      writeSavedSetting(transaction, settingsKey, settings);
      if (before !== after) {
        const message = `New certificates come from ${certificateAuthorityLabels[after]}, not from ${certificateAuthorityLabels[before]}`;
        recordEvent(transaction, { machineId: null, type: 'certificate_changed', message, actor });
      }
      return { ok: true };
    },
    { behavior: 'immediate' },
  );
