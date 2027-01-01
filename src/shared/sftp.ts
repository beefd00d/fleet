import { z } from 'zod';
import type { WatchedFolder } from './documents';
import { idSchema } from './formats';
import { fingerprintSchema } from './jobs';
import { fleetKeyTypeSchema, sshMethodSchema, type FleetKeyType } from './values';

// Storage that is only an SFTP login. Fleet looks at it and never changes anything there.

export const sftpTaskKeys = ['sftp_login_check', 'sftp_folders_check', 'sftp_space_check'] as const;

export const usualSftpPort = 22;
const highestPort = 65_535;
const longestHost = 253;
const longestPath = 1000;
const longestLabel = 80;
const longestPassword = 1000;
const hour = 3600;
const day = 24 * hour;
const shortestExpectation = hour;
const longestExpectation = 366 * day;
const largestCapacityGb = 10_000_000;
export const bytesPerGigabyte = 1024 ** 3;
export const mostWatchedFolders = 50;

const hostLabel = '[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?';
const hostNamePattern = new RegExp(`^${hostLabel}(\\.${hostLabel})*$`, 'i');
const isHost = (host: string) =>
  z.ipv4().safeParse(host).success || z.ipv6().safeParse(host).success || hostNamePattern.test(host);

/** Never with a control character, or one that makes a text look like another. */
const isPlainText = (text: string) => !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u.test(text);
const plainTextProblem = 'This has a character that cannot be shown';

export const sftpPathSchema = z
  .string()
  .min(1, 'Enter a folder')
  .max(longestPath)
  .refine(isPlainText, plainTextProblem);

const sftpLoginFields = {
  host: z
    .string()
    .trim()
    .min(1, 'Enter the host')
    .max(longestHost)
    .refine(isHost, 'Enter a host name or an IP address, without a port or a user')
    .transform((host) => host.toLowerCase()),
  port: z.int('Enter a port').min(1, 'Enter a port').max(highestPort, 'Enter a port'),
  username: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9_][A-Za-z0-9_.@+-]{0,127}$/, 'Enter the user name that the provider gave you'),
  /** Where Fleet begins to look. The one after the login is `.`. */
  basePath: sftpPathSchema,
};
const passwordSchema = z
  .string()
  .min(1, 'Enter the password')
  .max(longestPassword)
  // `sshpass` sends one line, and a server would take the rest for another answer.
  .refine((password) => !/\p{Cc}/u.test(password), 'A password cannot have a line break or a tab');

export const sftpFieldSchemas = { ...sftpLoginFields, password: passwordSchema };

export const saveSftpAccessSchema = z
  .strictObject({
    machineId: idSchema,
    ...sftpLoginFields,
    authMethod: sshMethodSchema,
    keyType: fleetKeyTypeSchema.nullable(),
    /** Null keeps the one that Fleet has. */
    password: passwordSchema.nullable(),
  })
  .refine(({ authMethod, keyType }) => (authMethod === 'fleet_key') === (keyType !== null), {
    path: ['keyType'],
    message: 'Choose which key Fleet logs in with',
  })
  .refine(({ authMethod, password }) => authMethod === 'password' || password === null, {
    path: ['password'],
    message: 'A login with a key has no password',
  });
export type SftpAccessInput = z.infer<typeof saveSftpAccessSchema>;

export const confirmSftpHostKeySchema = z.strictObject({ machineId: idSchema, fingerprint: fingerprintSchema });
export type ConfirmedSftpHostKey = z.infer<typeof confirmSftpHostKeySchema>;

export const watchFolderSchema = z.strictObject({
  machineId: idSchema,
  path: sftpPathSchema,
  label: z.string().trim().max(longestLabel).refine(isPlainText, plainTextProblem),
  expectedEverySeconds: z.int().min(shortestExpectation).max(longestExpectation),
});
export type FolderToWatch = z.infer<typeof watchFolderSchema>;
export const unwatchFolderSchema = z.strictObject({ machineId: idSchema, path: z.string() });

export const sftpCapacitySchema = z
  .int('Enter a whole number of GB')
  .min(1, 'Enter 1 or more')
  .max(largestCapacityGb, `Enter ${largestCapacityGb} or less`);
export const saveSftpCapacitySchema = z.strictObject({ machineId: idSchema, capacityGb: sftpCapacitySchema });
export type SftpCapacity = z.infer<typeof saveSftpCapacitySchema>;

export const expectationChoices: readonly { label: string; seconds: number }[] = [
  { label: 'Every hour', seconds: hour },
  { label: 'Every 6 hours', seconds: 6 * hour },
  { label: 'Every 12 hours', seconds: 12 * hour },
  { label: 'Every day', seconds: day },
  { label: 'Every 2 days', seconds: 2 * day },
  { label: 'Every week', seconds: 7 * day },
  { label: 'Every month', seconds: 31 * day },
];
export const describeExpectation = (seconds: number): string =>
  expectationChoices.find((choice) => choice.seconds === seconds)?.label ?? `Every ${Math.round(seconds / hour)} hours`;

/** From the spec: a backup that comes a little late is no fault. */
const lateAfterIntervals = 1.5;
export const isFolderLate = (
  { expectedEverySeconds, lastChangeAt }: Pick<WatchedFolder, 'expectedEverySeconds' | 'lastChangeAt'>,
  now: Date,
) =>
  lastChangeAt === null ||
  now.getTime() - new Date(lastChangeAt).getTime() > expectedEverySeconds * lateAfterIntervals * 1000;

/** The problem of a folder that was added after the last look. */
export const notLookedAt = 'was not looked at yet';
export const describeFolder = ({ path, label }: Pick<WatchedFolder, 'path' | 'label'>) =>
  label === '' || label === path ? path : `${label} (${path})`;

/** A path that does not begin with a slash is inside the folder of the login. */
export function resolveSftpPath(basePath: string, path: string): string {
  if (path.startsWith('/') || basePath === '.') return path;
  return `${basePath.replace(/\/+$/, '')}/${path}`;
}

const moment = z.iso.datetime();
const amount = z.number().nonnegative();

const sftpSpaceSchema = z.object({
  readAt: moment,
  usedBytes: amount,
  /** Null where the server does not say it. */
  freeBytes: amount.nullable(),
  totalBytes: amount.nullable(),
  /** False when Fleet stopped adding up before the end, so that more is used than this. */
  isComplete: z.boolean(),
});
export type SftpSpace = z.infer<typeof sftpSpaceSchema>;

const sftpProblemSchema = z.object({
  /** With `refused` and `host_key_changed` Fleet does not log in again by itself. With `folder` the login works. */
  kind: z.enum(['refused', 'host_key_changed', 'unreachable', 'folder']),
  text: z.string(),
  at: moment,
});
export type SftpProblem = z.infer<typeof sftpProblemSchema>;

/** What Fleet saw there last, in the table `snapshot`. */
export const sftpSnapshotSchema = z.object({
  /** Another one after each change of the login, so that the answer for the old one is not taken for the new. */
  mark: idSchema,
  /** Read without a login, and waits for the owner to compare it. */
  shownHostKey: z.string().nullable(),
  /** Behind the host name when the fingerprint was read. */
  address: z.string().nullable(),
  lastLogin: z.object({ at: moment, connectMilliseconds: amount, listMilliseconds: amount }).nullable(),
  problem: sftpProblemSchema.nullable(),
  /** Folders to choose from. Only names that can be shown as they are. */
  foundFolders: z.array(z.string()),
  space: sftpSpaceSchema.nullable(),
  /** What the last look at a watched folder could not do. A list, because a folder can be called `constructor`. */
  folderProblems: z.array(z.object({ path: z.string(), text: z.string() })),
  /** By path: those with a folder inside that Fleet may not open. */
  foldersWithClosedParts: z.array(z.string()),
  foldersReadAt: moment.nullable(),
  /** When Fleet asked last how full it is, also when the server did not say it. */
  spaceReadAt: moment.nullable(),
});
export type SftpSnapshot = z.infer<typeof sftpSnapshotSchema>;

export const findFolderProblem = (problems: SftpSnapshot['folderProblems'], path: string): string | null =>
  problems.find((one) => one.path === path)?.text ?? null;

/** Like `df`, which leaves out what only the administrator of the server can use. */
export function describeSftpSpace({ usedBytes, freeBytes, totalBytes }: SftpSpace, enteredGb: number | null) {
  const size =
    totalBytes !== null && freeBytes !== null
      ? usedBytes + freeBytes
      : enteredGb === null
        ? null
        : enteredGb * bytesPerGigabyte;
  return {
    sizeBytes: size,
    freeBytes: size === null ? null : Math.max(0, size - usedBytes),
    percent: size === null || size === 0 ? null : Math.min(100, Math.floor((usedBytes * 100) / size)),
  };
}

const rfc4716LineLength = 70;
/** The same public key in the form of RFC 4716, which some providers want. */
export function toRfc4716(publicKey: string): string {
  const [, content = '', comment = 'fleet'] = publicKey.trim().split(' ');
  const lines = content.match(new RegExp(`.{1,${rfc4716LineLength}}`, 'g')) ?? [];
  return [
    '---- BEGIN SSH2 PUBLIC KEY ----',
    `Comment: "${comment}"`,
    ...lines,
    '---- END SSH2 PUBLIC KEY ----',
    '',
  ].join('\n');
}

export type SftpPublicKeys = Record<FleetKeyType, { openSsh: string; rfc4716: string }>;
