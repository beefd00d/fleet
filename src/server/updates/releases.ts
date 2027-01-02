import { z } from 'zod';
import { compareVersions, knownReleasesSchema, releaseSchema, type KnownReleases, type Release } from '../../shared';
import type { Database } from '../database/connection';
import { describeError, writeLog } from '../log';
import { readSavedSetting, writeSavedSetting } from '../savedSettings';

const releasesKey = 'fleet_releases';
const releasesPerRequest = 30;
const answerLimitMilliseconds = 10_000;

// Only what Fleet uses. GitHub documents the rest under "List releases".
const githubReleasesSchema = z.array(
  z.object({
    tag_name: z.string(),
    body: z.string().nullable(),
    html_url: z.string(),
    draft: z.boolean(),
    prerelease: z.boolean(),
    published_at: z.string().nullable(),
  }),
);

/** The line that `scripts/release.mjs` demands in the notes of every release. */
const changedSetupLine = /^Machine setup: changed\r?$/m;

/** It is for the program. The page says what it means. */
export const withoutSetupLine = (notes: string) =>
  notes.replace(/^Machine setup: (?:changed|unchanged)\r?$/gm, '').trim();

/** The published releases, newest first. A tag that is not a version, such as one for a test, is left out. */
export function parseGithubReleases(answer: unknown): Release[] {
  return githubReleasesSchema
    .parse(answer)
    .filter((release) => !release.draft && !release.prerelease)
    .flatMap((release) => {
      const parsed = releaseSchema.safeParse({
        version: release.tag_name.replace(/^v/, ''),
        notes: release.body ?? '',
        address: release.html_url,
        publishedAt: release.published_at,
        changesMachineSetup: changedSetupLine.test(release.body ?? ''),
      });
      return parsed.success ? [parsed.data] : [];
    })
    .sort((first, second) => compareVersions(second.version, first.version));
}

export const readKnownReleases = (database: Database) => readSavedSetting(database, releasesKey, knownReleasesSchema);

/** Asks GitHub which releases there are and saves the answer. Never installs one. */
export async function checkForReleases(database: Database, releasesAddress: string): Promise<KnownReleases> {
  let known: KnownReleases = {
    checkedAt: new Date().toISOString(),
    problem: null,
    releases: readKnownReleases(database)?.releases ?? [],
  };
  try {
    const response = await fetch(`${releasesAddress}?per_page=${releasesPerRequest}`, {
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'fleet', 'x-github-api-version': '2022-11-28' },
      signal: AbortSignal.timeout(answerLimitMilliseconds),
    });
    if (!response.ok) {
      throw new Error(`The release list responded with HTTP ${response.status}`);
    }
    known = { ...known, releases: parseGithubReleases(await response.json()) };
  } catch (error) {
    writeLog('warning', 'Could not check for new versions', { error: describeError(error) });
    known = { ...known, problem: 'Fleet could not read the list of versions. The reason is in its log.' };
  }
  writeSavedSetting(database, releasesKey, known);
  return known;
}
