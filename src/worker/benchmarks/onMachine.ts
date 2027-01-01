import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { benchmarkStateSchema, type BenchmarkPlace, type BenchmarkState } from '../../shared';
import type { WorkerSettings } from '../../server/settings';

// The fixed scripts that run a benchmark on a machine. It runs there by itself, in a unit of systemd that deletes everything when it
// ends, however it ends: with the job, without Fleet, after an error or at its time limit.

const programFile = 'roles/benchmark/files/fleet-benchmark';
const endOfProgram = 'END_OF_FLEET_BENCHMARK';
const endOfPlan = 'END_OF_PLAN';
const unit = 'fleet-benchmark.service';
/** In memory, as the program expects it. */
const folder = '/run/fleet-benchmark';
/** Only there for a moment, on a filesystem that cannot make a file without a name. */
const namedTestFile = '/var/lib/.fleet-benchmark';
const longestRunSeconds = 900;
const stopSeconds = 10;
const mostAnswerCharacters = 200_000;

export interface BenchmarkPlan {
  network: { limitBytes: number; places: BenchmarkPlace[] } | null;
}

const readProgram = ({ FLEET_BOOTSTRAP_DIRECTORY }: Pick<WorkerSettings, 'FLEET_BOOTSTRAP_DIRECTORY'>) =>
  readFileSync(join(FLEET_BOOTSTRAP_DIRECTORY, programFile), 'utf8');

/** Looks once, and changes nothing. */
export const checkScript = (settings: WorkerSettings) => `
echo "state=$(systemctl show --property ActiveState --value ${unit})"
for tool in fio iperf3 openssl; do command -v "$tool" > /dev/null || echo "missing=$tool"; done
python3 -IB - check <<'${endOfProgram}'
${readProgram(settings)}
${endOfProgram}
`;

const checkSchema = z.object({ obstacle: z.string().max(300).nullable() });

/** Null for an answer in another form. */
export function readCheck(output: string) {
  const answer = readLastLine(output, checkSchema);
  if (!answer) return null;
  return {
    obstacle: answer.obstacle,
    isBusy: isActive(output),
    isToolMissing: /^missing=/m.test(output),
  };
}

/** Another one after a restart. */
const sayBootId = 'echo "boot=$(cat /proc/sys/kernel/random/boot_id 2> /dev/null)"';
export const readBootId = (output: string) => /^boot=([\da-f-]{36})$/m.exec(output)?.[1] ?? null;

export const startScript = (settings: WorkerSettings, plan: BenchmarkPlan) => `
set -eu
case "$(systemctl show --property ActiveState --value ${unit})" in inactive | failed) ;; *) echo state=busy; exit 0 ;; esac
rm -rf ${folder}
mkdir -m 700 ${folder}
trap 'rm -rf ${folder}' EXIT
cat > ${folder}/program <<'${endOfProgram}'
${readProgram(settings)}
${endOfProgram}
cat > ${folder}/plan.json <<'${endOfPlan}'
${JSON.stringify(plan)}
${endOfPlan}
touch ${folder}/seen
systemctl reset-failed ${unit} 2> /dev/null || true
systemd-run --quiet --collect --unit=${unit} --property=RuntimeMaxSec=${longestRunSeconds} --property=TimeoutStopSec=${stopSeconds} \\
  "--property=ExecStopPost=/bin/rm -rf ${folder} ${namedTestFile}" /usr/bin/python3 -IB ${folder}/program run
trap - EXIT
${sayBootId}
echo state=started
`;

/**
 * Each look also tells the program that Fleet is still there. The state of the system comes after that of the unit: a
 * shutdown is queued before it stops any unit, so a unit that it ended is never seen without it.
 */
export const lookScript = `
touch -c ${folder}/seen 2> /dev/null || true
${sayBootId}
echo "state=$(systemctl show --property ActiveState --value ${unit})"
echo "system=$(systemctl is-system-running 2> /dev/null)"
cat ${folder}/state.json 2> /dev/null || true
echo
exit 0
`;

interface Look {
  isRunning: boolean;
  /** The machine shuts down or restarts, and still answers. */
  isStopping: boolean;
  bootId: string | null;
  /** Null until the program has written it. */
  state: BenchmarkState | null;
  /** There is an answer, and it is not one of the program. */
  isDamaged: boolean;
}

/** Null also when systemd gave no answer, which says nothing about the test. */
export function readLook(output: string): Look | null {
  if (!/^state=\S/m.test(output) || !/^system=(?!unknown$)\S/m.test(output)) return null;
  const state = readLastLine(output, benchmarkStateSchema);
  const isDamaged = state === null && !/(^|\n)system=.*$/.test(output.trim());
  const isStopping = /^system=stopping$/m.test(output);
  return { isRunning: isActive(output), isStopping, bootId: readBootId(output), state, isDamaged };
}

/** Ends everything that the benchmark started. Says so only when nothing of it is left. */
export const stopScript = `
systemctl stop ${unit} 2> /dev/null || true
case "$(systemctl show --property ActiveState --value ${unit})" in inactive | failed) ;; *) exit 0 ;; esac
if [ ! -e ${folder} ]; then echo state=gone; fi
exit 0
`;
export const isGone = (output: string | null) => output !== null && /^state=gone$/m.test(output);

const isActive = (output: string) => {
  const state = /^state=(.*)$/m.exec(output)?.[1]?.trim() ?? '';
  return !['', 'inactive', 'failed'].includes(state);
};

/** The last one, because some providers print a greeting. */
function readLastLine<Schema extends z.ZodType>(output: string, schema: Schema): z.infer<Schema> | null {
  if (output.length > mostAnswerCharacters) return null;
  const line = output.trim().split('\n').at(-1) ?? '';
  try {
    return schema.safeParse(JSON.parse(line)).data ?? null;
  } catch {
    return null;
  }
}
