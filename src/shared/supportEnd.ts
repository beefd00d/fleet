import supportFile from '../../data/os-support.json' with { type: 'json' };

/**
 * The last day with free security updates, by the `ID` and `VERSION_ID` of `/etc/os-release`. As `YYYY-MM-DD`, or null when Fleet does
 * not know this system. A new release of a system needs an entry in the file.
 */
export const findSupportEnd = (id: string | null, versionId: string | null): string | null =>
  supportFile.systems.find((system) => system.id === id && system.version === versionId)?.supportEnds ?? null;
