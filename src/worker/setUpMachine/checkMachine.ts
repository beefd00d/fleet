import type { FailureReason } from '../../shared';
import { StepFailure, type JobContext } from '../jobContext';
import type { LoginWith } from '../ssh';
import { loginWithFleetKey, runAsRoot, type WayIn } from './login';

const smallestMemoryMb = 700;
const smallestDiskGb = 4;
/** The same as in `bootstrap/remote/preflight.sh`, which does this work without Fleet. */
const supportedSystems = ['debian-13', 'ubuntu-24.04', 'ubuntu-26.04'];
const supportedProcessor = 'x86_64';

/** Prints `name=value` lines and changes nothing. The mark is a file that Fleet's setup leaves on every machine. */
const checks = `
PATH=$PATH:/usr/sbin:/sbin
. /etc/os-release
echo "sudo=works"
echo "system=$ID-\${VERSION_ID:-}"
echo "processor=$(uname -m)"
if [ -d /run/systemd/system ]; then echo systemd=runs; fi
echo "memory=$(awk '/^MemTotal:/ {print int($2 / 1024)}' /proc/meminfo)"
echo "disk=$(df --output=avail -k / | awk 'NR == 2 {print int($1 / 1024 / 1024)}')"
if [ -e /etc/sudoers.d/90-fleet ]; then echo mark=yes; exit 0; fi
ssh_ports=" $(sshd -T 2> /dev/null | awk '$1 == "port" {printf "%s ", $2}')"
ss -Hltnp | while read -r listener; do
  address=$(echo "$listener" | awk '{print $4}')
  case "$address" in 127.* | '[::1]'* | '[::ffff:127.'* | *%lo:*) continue ;; esac
  case "$listener" in *'users:(("systemd-resolve"'* | *'users:(("tailscaled"'*) continue ;; esac
  case "$ssh_ports" in *" \${address##*:} "*) continue ;; esac
  echo "used=something listens on port \${address##*:}"
done
for program in docker podman; do
  if command -v "$program" > /dev/null && [ -n "$("$program" ps -aq 2> /dev/null)" ]; then echo "used=$program containers exist"; fi
done
for path in /etc/dokploy /etc/pve /etc/kubernetes /data/coolify; do
  if [ -e "$path" ]; then echo "used=$path exists"; fi
done
`;

const sudoProblems: Readonly<Partial<Record<string, [problem: string, reason: FailureReason]>>> = {
  missing: ['is not root, and this machine has no sudo. Log in as root', 'sudo_missing'],
  password: ['needs a password for sudo. Enter the sudo password too', 'sudo_password_needed'],
  refused: [
    'cannot use sudo with this password. Check the password, and that the user is allowed to use sudo',
    'sudo_password_refused',
  ],
};

/** Runs a script that prints `name=value` lines, the first of them `sudo=works`. Throws when Fleet cannot become root. */
export async function askMachine(
  context: JobContext,
  wayIn: WayIn,
  question: { script: string; loginWith: LoginWith },
) {
  const { output, problems } = await runAsRoot(context, wayIn, question);
  // Only lines of the expected form, because some providers print a greeting.
  const found = output.split('\n').flatMap((line) => {
    const [, name, value] = /^(\w+)=(.*)$/.exec(line) ?? [];
    return name !== undefined && value !== undefined ? [{ name, value }] : [];
  });
  const read = (name: string) => found.find((entry) => entry.name === name)?.value;
  const sudo = read('sudo');
  const [sudoProblem, reason] = sudoProblems[sudo ?? ''] ?? [];
  if (sudoProblem) throw new StepFailure(`${wayIn.access.username} ${sudoProblem}`, reason);
  if (sudo !== 'works') throw new StepFailure(`The machine did not respond to the first checks. ${problems}`);
  return { found, read };
}

/** Finds out whether Fleet can set up this machine, before anything on it is changed. */
export async function checkMachine(context: JobContext, wayIn: WayIn, loginWith = loginWithFleetKey) {
  const { found, read } = await askMachine(context, wayIn, { script: checks, loginWith });
  const [system = '', processor, memory, disk] = [read('system'), read('processor'), read('memory'), read('disk')];
  context.log(`System: ${system}. Memory: ${memory} MB. Free disk space: ${disk} GB`);
  const isKnown = read('mark') === 'yes';
  const faults = [
    !supportedSystems.includes(system) && `${system} is not supported. Supported: ${supportedSystems.join(', ')}`,
    processor !== supportedProcessor && `the processor type ${processor} is not supported`,
    !read('systemd') && 'systemd is not running',
    // Later these would only find what Fleet itself has done.
    !isKnown && Number(memory) < smallestMemoryMb && `at least ${smallestMemoryMb} MB of memory are needed`,
    !isKnown && Number(disk) < smallestDiskGb && `at least ${smallestDiskGb} GB of free disk space are needed`,
    ...found.filter(({ name }) => name === 'used').map(({ value }) => value),
  ].filter(Boolean);
  if (faults.length > 0) {
    throw new StepFailure(
      `This machine cannot be used as it is: ${faults.join('; ')}. Nothing on it was changed`,
      'machine_not_supported',
    );
  }
}
