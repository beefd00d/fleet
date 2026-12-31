/**
 * The last day with free security updates, by the `ID` and `VERSION_ID` of `/etc/os-release`. For Debian that includes its long-term
 * support. From https://endoflife.date, read on 2026-12-31. A new release of a system needs a line here.
 */
const supportEnds: Partial<Record<string, string>> = {
  'ubuntu 20.04': '2025-05-31',
  'ubuntu 22.04': '2027-06-01',
  'ubuntu 24.04': '2029-05-31',
  'ubuntu 25.10': '2026-07-09',
  'ubuntu 26.04': '2031-05-29',
  'ubuntu 26.10': '2027-07-15',
  'debian 11': '2026-08-31',
  'debian 12': '2028-06-30',
  'debian 13': '2030-06-30',
};

/** As `YYYY-MM-DD`, or null when Fleet does not know this system. */
export const findSupportEnd = (id: string | null, versionId: string | null): string | null =>
  supportEnds[`${id} ${versionId}`] ?? null;
