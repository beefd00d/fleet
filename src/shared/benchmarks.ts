import { z } from 'zod';
import type { BenchmarkTrigger } from './values';
import { idSchema } from './formats';

// What a benchmark measures, and how the owner limits it.

const bytesPerGigabyte = 1e9;
const bytesPerTerabyte = 1e12;
const longestPlaceName = 40;
const longestHost = 253;
const largestPort = 65_535;
export const mostPlaces = 5;
const largestLimitGigabytes = 100;

/** At most this part of the monthly allowance for one run. */
const shareOfAllowance = 0.01;
/** With less of the allowance left, a run leaves the network out. */
export const leastAllowanceLeft = 0.2;
/** As the spec of Fleet says: from here on a result counts as slower than usual. */
export const slowerPercent = 25;
/** The disk tests move a fixed amount. What ends sooner says more about the memory of the host, and half a second of somebody else changes it by more than 25%. */
export const leastDiskSeconds = 2;
/** The program on the machine has the same number as NETWORK_LEAST_SECONDS. */
export const leastNetworkSeconds = 3;
/** How long the worker waits for the test of one machine at most. */
export const longestRunMinutes = 16;
/** With the looks before the test, an installation and the quiet time after a failure. */
export const longestTurnMinutes = 20;

const portProblem = `Enter a port from 1 to ${largestPort}`;
const portSchema = z.int(portProblem).min(1, portProblem).max(largestPort, portProblem);
const hostProblem = 'Enter a hostname, such as speed.example.dev';
/** It reaches a command on the machine, so nothing but a name is allowed. */
const hostSchema = z
  .string()
  .trim()
  .max(longestHost, hostProblem)
  .regex(/^(?=.*[a-z])[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/i, hostProblem);
export const benchmarkPlaceSchema = z
  .strictObject({
    name: z
      .string()
      .trim()
      .min(1, 'Enter a name')
      .max(longestPlaceName, `Enter at most ${longestPlaceName} characters`),
    host: hostSchema,
    firstPort: portSchema,
    lastPort: portSchema,
  })
  .refine(({ firstPort, lastPort }) => firstPort <= lastPort, {
    message: 'The last port must not be lower than the first',
    path: ['lastPort'],
  });
export type BenchmarkPlace = z.infer<typeof benchmarkPlaceSchema>;

export const limitGigabytesSchema = z
  .int('Enter a whole number of gigabytes')
  .min(1, `Enter 1 to ${largestLimitGigabytes} GB`)
  .max(largestLimitGigabytes, `Enter 1 to ${largestLimitGigabytes} GB`);
export const benchmarkSettingsSchema = z.strictObject({
  /** For the network test of one run, in and out together. */
  limitGigabytes: limitGigabytesSchema,
  places: z
    .array(benchmarkPlaceSchema)
    .min(1, 'Keep at least one location')
    .max(mostPlaces, `Keep at most ${mostPlaces} locations`)
    // The results are found by their server.
    .refine((places) => new Set(places.map(({ host }) => host.toLowerCase())).size === places.length, {
      message: 'Two locations use the same server',
    }),
});
export type BenchmarkSettings = z.infer<typeof benchmarkSettingsSchema>;

/** The locations that YABS uses for its short network test. */
export const firstBenchmarkSettings: BenchmarkSettings = {
  limitGigabytes: 10,
  places: [
    { name: 'London', host: 'lon.speedtest.clouvider.net', firstPort: 5200, lastPort: 5209 },
    { name: 'Singapore', host: 'speedtest.sin1.sg.leaseweb.net', firstPort: 5201, lastPort: 5210 },
    { name: 'New York', host: 'speedtest.nyc1.us.leaseweb.net', firstPort: 5201, lastPort: 5210 },
  ],
};

/** What one run may use at most. */
export const limitInBytes = ({ limitGigabytes }: BenchmarkSettings, allowanceTb: number | null): number =>
  Math.floor(
    Math.min(
      limitGigabytes * bytesPerGigabyte,
      allowanceTb === null ? Infinity : allowanceTb * bytesPerTerabyte * shareOfAllowance,
    ),
  );
export const formatGigabytes = (bytes: number) => `${Number((bytes / bytesPerGigabyte).toFixed(1))} GB`;

/** What the owner chose for one machine. What is missing follows the rules for its kind and place. */
export const benchmarkChoiceSchema = z.strictObject({
  network: z.boolean().optional(),
  schedule: z.boolean().optional(),
});
export type BenchmarkChoice = z.infer<typeof benchmarkChoiceSchema>;
export const saveBenchmarkChoiceSchema = z.strictObject({
  machineId: idSchema,
  key: benchmarkChoiceSchema.keyof(),
  isOn: z.boolean(),
});

// What the machine answers. It can have been taken over, so everything has limits.
const largestNumber = 1e9;
const longestSettings = 300;
const mostSizes = 8;
const mostLines = 200;
const longestLine = 300;
const amount = z.number().min(0).max(largestNumber);
const percent = z.number().min(0).max(100);
const settingsText = z.string().max(longestSettings);
const versionSchema = z
  .string()
  .regex(/^[\w.+~-]{1,40}$/)
  .nullable();

/** Why one direction of a network test has no speed. */
export const networkProblemLabels = {
  unavailable: 'Unavailable: the server was busy or did not respond',
  limit: 'Connection too fast for the remaining traffic limit',
  other: 'Not tested: at the speed of the other direction, it would exceed the traffic limit',
  time: 'Not enough time left',
  route: 'The traffic could not be measured',
} as const;
const networkProblemSchema = z
  .enum(Object.keys(networkProblemLabels) as (keyof typeof networkProblemLabels)[])
  .nullable();

const networkSpeedSchema = z.object({ speed: amount, seconds: amount, port: portSchema }).nullable();
const networkResultSchema = z.object({
  places: z
    .array(
      z.object({
        name: z.string().max(longestPlaceName),
        host: hostSchema,
        /** In Mbit per second, from the machine to the location. */
        out: networkSpeedSchema,
        in: networkSpeedSchema,
        responseMilliseconds: amount.nullable(),
        problems: z.object({ out: networkProblemSchema, in: networkProblemSchema }),
      }),
    )
    .max(mostPlaces),
  limitBytes: z.number().min(0),
  usedBytes: z.number().min(0),
  problem: z.string().max(longestLine).nullable(),
  settings: settingsText,
});

const measuredSchema = z.object({
  cpu: z.object({
    /** SHA-256, in MB per second. */
    oneThread: amount.nullable(),
    allThreads: amount.nullable(),
    threads: amount,
    settings: settingsText,
  }),
  disk: z.object({
    mixed: z
      .array(
        z.object({
          blockSize: z.enum(['4k', '64k', '512k', '1m']),
          readOperations: amount,
          writeOperations: amount,
          readMegabytes: amount,
          writeMegabytes: amount,
          /** How long the test ran. */
          seconds: amount,
        }),
      )
      .max(mostSizes),
    settings: settingsText,
  }),
  /** In milliseconds: what half of the requests needed at most, and 99% of them. */
  latency: z.object({ half: amount.nullable(), most: amount.nullable(), settings: settingsText }),
  network: networkResultSchema.nullable(),
});

export const benchmarkAnswerSchema = measuredSchema.extend({
  testVersion: z.string().regex(/^\d{1,6}$/),
  toolVersions: z.object({ fio: versionSchema, iperf3: versionSchema, openssl: versionSchema }),
  loadBefore: amount,
  stealPercent: percent,
});
export type BenchmarkAnswer = z.infer<typeof benchmarkAnswerSchema>;

/** What `state.json` of the program on the machine holds. */
export const benchmarkStateSchema = z.object({
  lines: z.array(z.string().max(longestLine)).max(mostLines),
  skipped: z.string().max(longestLine).nullable(),
  result: benchmarkAnswerSchema.nullable(),
});
export type BenchmarkState = z.infer<typeof benchmarkStateSchema>;

/** What `benchmark_run.results` holds. */
export const benchmarkResultsSchema = measuredSchema.extend({
  /** Why the network was left out, or null. */
  networkNote: z.string().nullable(),
  /** Of the whole day before, or null when it is not known. */
  dailyStealPercent: percent.nullable(),
});
export type BenchmarkResults = z.infer<typeof benchmarkResultsSchema>;

export const benchmarkTriggerLabels: Readonly<Record<BenchmarkTrigger, string>> = {
  schedule: 'Schedule',
  manual: 'You',
  setup: 'After the setup',
};
