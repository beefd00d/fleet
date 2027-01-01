import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { machine } from '../../server/database/schema';
import { planSelfTest, type HealthDisk, type SelfTestKind } from '../../server/hardware/selfTests';
import { findWayIn } from '../../server/ssh/access';
import { parseAudit } from '../../shared';
import { auditAlone, type MachineReading } from '../readMachine/auditAlone';
import { asRoot, loginWithFleetKey } from '../setUpMachine/login';
import { runSsh, writeKnownSshFiles } from '../ssh';
import type { MachineTask } from '../tasks/task';
import { isChecked, notChecked } from './readHardware';

const unit = 'fleet-disk-test';
const startMilliseconds = 60_000;
const day = 24 * 60 * 60;
const mostProblemCharacters = 300;

/**
 * Runs on the machine after Fleet has logged out, and leaves no file there. Before each disk it looks again whether a test runs or an
 * array is at work, because hours can have passed. A disk that sleeps by then is not woken, and so not tested. It only ever starts a test: never one over another, and never one that stops.
 * systemd replaces what follows a dollar sign, so there is none in here.
 */
const program = `
import json, re, subprocess, sys, time

SECONDS_BETWEEN_LOOKS = 60
LONGEST_SECONDS = {"short": 2 * 60 * 60, "long": 4 * 24 * 60 * 60}
RUNS = 15

def ask(disk, *options):
    kind = ["--device", disk["type"]] if disk["type"] else []
    return subprocess.run(
        ["smartctl", "--nocheck=standby", *options, *kind, disk["device"]], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        timeout=120, check=False,
    )

def is_testing(disk):
    data = json.loads(ask(disk, "--json=c", "-c", "-l", "selftest").stdout)
    ata = data.get("ata_smart_data", {}).get("self_test", {}).get("status", {}).get("value", 0) >> 4 == RUNS
    nvme = data.get("nvme_self_test_log", {}).get("current_self_test_operation", {}).get("value", 0) != 0
    return ata or nvme or any(
        name.startswith("scsi_self_test_") and (entry.get("self_test_in_progress") or entry["result"]["value"] == RUNS)
        for name, entry in data.items()
    )

def is_array_at_work():
    try:
        with open("/proc/mdstat") as file:
            if re.search(r"(recovery|resync|reshape|check|repair) *=", file.read()):
                return True
    except FileNotFoundError:
        pass
    try:
        pools = subprocess.run(["zpool", "status"], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=120, check=False)
        return re.search(rb"scan: (resilver|scrub) in progress", pools.stdout) is not None
    except FileNotFoundError:
        return False

kind, disks = sys.argv[1], json.loads(sys.argv[2])
for disk in disks:
    if is_array_at_work() or any(is_testing(other) for other in disks):
        sys.exit("Stopped: an array or another test is at work")
    code = ask(disk, "-t", kind).returncode
    # The lower bits say that the command failed. The others repeat what the disk said before.
    print(disk["device"], "did not start its test" if code & 7 else "tests itself", flush=True)
    if code & 7:
        continue
    end = time.monotonic() + LONGEST_SECONDS[kind]
    time.sleep(SECONDS_BETWEEN_LOOKS)
    while is_testing(disk):
        if time.monotonic() > end:
            sys.exit("Stopped: the test takes too long")
        time.sleep(SECONDS_BETWEEN_LOOKS)
`;

/** The names of the disks were examined by `planSelfTest`, so nothing in them has a meaning for the shell. */
export const startScript = (kind: SelfTestKind, disks: Pick<HealthDisk, 'device' | 'device_type'>[]) => `
set -eu
case "$(systemctl show --property ActiveState --value ${unit}.service)" in inactive | failed) ;; *) echo state=busy; exit 0 ;; esac
systemctl reset-failed ${unit}.service 2> /dev/null || true
program=$(cat << 'END_OF_PROGRAM'
${program}
END_OF_PROGRAM
)
systemd-run --quiet --collect --unit=${unit} --description='Self-tests of the disks, started by Fleet' \\
  --property=Nice=19 --property=ProtectSystem=strict --property=ProtectHome=yes --property=PrivateTmp=yes \\
  --property=NoNewPrivileges=yes --property=RuntimeMaxSec=${kind === 'short' ? day : 21 * day} \\
  /usr/bin/python3 -IB -c "$program" ${kind} '${JSON.stringify(disks.map(({ device, device_type: type }) => ({ device, type })))}'
echo state=started
`;

/** Starts the tests and does not wait for them. The daily check reads from the disks how they ended. */
async function testDisks(reading: MachineReading, kind: SelfTestKind): ReturnType<MachineTask> {
  const { database, settings, machineId, signal } = reading;
  const target = database.select().from(machine).where(eq(machine.id, machineId)).get();
  if (!target || !isChecked(reading)) return { skipped: notChecked };
  if (target.isCentral) {
    return {
      skipped: 'Fleet changes nothing on the machine that it runs on. Its page shows the commands under Hardware',
    };
  }
  if (target.manageLevel !== 'manage')
    return { skipped: 'Fleet only watches this machine, and a test puts load on its disks' };
  const answer = await auditAlone(reading, 'health');
  if ('problem' in answer) throw new Error(`${target.name}: ${answer.problem}`);
  const audit = parseAudit(answer.audit);
  if (!audit) throw new Error(`${target.name}: the answer of fleet-audit has a form that Fleet does not know`);
  const plan = planSelfTest(audit);
  if ('skipped' in plan) return plan;

  const access = findWayIn(database, machineId, settings.FLEET_ADMIN_USER);
  if (!access) throw new Error(`${target.name}: Fleet has no login that works there`);
  const directory = mkdtempSync(join(tmpdir(), 'fleet-test-'));
  try {
    const files = writeKnownSshFiles({ directory, settings, protectSecret: () => undefined }, access);
    const { output, problems, hasTimedOut } = await runSsh({ directory, signal }, access, files, {
      command: asRoot,
      // The first line is the sudo password, which this login does not need.
      input: `\n${startScript(kind, plan.disks)}`,
      loginWith: loginWithFleetKey,
      timeoutMilliseconds: startMilliseconds,
    });
    const state = output.trim().split('\n').at(-1);
    if (state === 'state=started') return undefined;
    if (state === 'state=busy') return { skipped: 'The disks are still being tested, one after the other' };
    const reason = problems.trim().split('\n').at(-1)?.slice(0, mostProblemCharacters);
    throw new Error(`${target.name}: ${hasTimedOut ? 'no answer in time' : reason || 'the test did not start'}`);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export const testDisksShort: MachineTask = (reading) => testDisks(reading, 'short');
export const testDisksLong: MachineTask = (reading) => testDisks(reading, 'long');
