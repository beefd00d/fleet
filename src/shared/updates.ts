import { z } from 'zod';

/** Exactly what the updater on the machine accepts: see `parse_version` in `bootstrap/roles/fleet_app/files/fleet`. */
export const versionSchema = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})$/, 'Use a version such as 1.2.3');

/** Below zero when the first version is older. */
export function compareVersions(first: string, second: string): number {
  const others = second.split('.').map(Number);
  const differences = first.split('.').map((part, index) => Number(part) - (others[index] ?? 0));
  return differences.find((difference) => difference !== 0) ?? 0;
}

export const updatePhases = ['downloading', 'backing_up', 'starting', 'checking', 'undoing'] as const;
export type UpdatePhase = (typeof updatePhases)[number];

/** What the updater on the machine says about the latest change of the version. */
export const updateReportSchema = z.object({
  action: z.enum(['update', 'go_back', 'restore']),
  version: versionSchema,
  from: versionSchema.nullable(),
  phase: z.enum(updatePhases),
  result: z.enum(['succeeded', 'undone', 'refused', 'failed']).nullable(),
  message: z.string(),
  changesMachineSetup: z.boolean(),
  startedAt: z.iso.datetime(),
  finishedAt: z.iso.datetime().nullable(),
});
export type UpdateReport = z.infer<typeof updateReportSchema>;

export const installedVersionSchema = z.object({
  version: versionSchema,
  built: z.boolean(),
  installedAt: z.iso.datetime(),
  previous: z.object({ version: versionSchema, until: z.iso.datetime() }).nullable(),
  /** The version of the last setup of the machine. An updater from before this field does not say it. */
  setupVersion: versionSchema.nullish(),
});

export const releaseSchema = z.object({
  version: versionSchema,
  notes: z.string(),
  address: z.url({ protocol: /^https?$/ }),
  publishedAt: z.iso.datetime(),
  changesMachineSetup: z.boolean(),
});
export type Release = z.infer<typeof releaseSchema>;

export const knownReleasesSchema = z.object({
  checkedAt: z.iso.datetime(),
  problem: z.string().nullable(),
  releases: z.array(releaseSchema),
});
export type KnownReleases = z.infer<typeof knownReleasesSchema>;

export const updateRequestSchema = z.object({
  version: versionSchema,
  requestedAt: z.iso.datetime(),
  /** While true, no job and no scheduled task starts. */
  isRunning: z.boolean(),
  problem: z.string().nullable(),
});
export type UpdateRequest = z.infer<typeof updateRequestSchema>;

export interface UpdateState {
  currentVersion: string;
  isBuilt: boolean;
  /** True when the machine was set up with this version or a newer one, so that no command is left to run. */
  isMachineSetupCurrent: boolean;
  /** False where no updater is installed, such as in development. */
  canUpdate: boolean;
  newerReleases: Release[];
  /** Ready to show, in the timezone of the settings. The same for the other two moments. */
  checkedAt: string | null;
  checkProblem: string | null;
  previous: { version: string; until: string } | null;
  request: UpdateRequest | null;
  report: UpdateReport | null;
  isJobRunning: boolean;
}
