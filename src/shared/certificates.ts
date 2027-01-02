import { z } from 'zod';

/** Who signs the certificates. Staging works in the same way and has far higher limits, but no browser trusts what it signs. */
export const certificateAuthorities = ['letsencrypt', 'letsencrypt_staging'] as const;
export const certificateAuthoritySchema = z.enum(certificateAuthorities);
export type CertificateAuthority = z.infer<typeof certificateAuthoritySchema>;

export const certificateAuthorityLabels: Readonly<Record<CertificateAuthority, string>> = {
  letsencrypt: "Let's Encrypt",
  letsencrypt_staging: "Let's Encrypt staging",
};

export const certificateSettingsSchema = z.strictObject({ authority: certificateAuthoritySchema });
export type CertificateSettings = z.infer<typeof certificateSettingsSchema>;
export const firstCertificateSettings: CertificateSettings = { authority: 'letsencrypt' };
