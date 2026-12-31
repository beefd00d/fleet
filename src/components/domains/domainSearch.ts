import { z } from 'zod';

const domainTabs = ['names', 'others', 'history', 'domains'] as const;
const domainTabSchema = z.enum(domainTabs);
export type DomainTab = z.infer<typeof domainTabSchema>;

/** What the page shows is in its address, so that a link can open the records of one domain and a reload stays there. */
export const domainSearchSchema = z.object({
  tab: domainTabSchema.optional().catch(undefined),
  /** Names of domains with commas between them. Without it the page shows all domains. */
  domains: z.string().optional().catch(undefined),
});

export const isDomainTab = (key: string): key is DomainTab => (domainTabs as readonly string[]).includes(key);

export const parseDomains = (text = '') => [
  ...new Set(
    text
      .toLowerCase()
      .split(',')
      .map((name) => name.trim())
      .filter(Boolean),
  ),
];
export const joinDomains = (names: readonly string[]) => (names.length > 0 ? names.join(',') : undefined);
