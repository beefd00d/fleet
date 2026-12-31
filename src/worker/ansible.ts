import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { markUnreachable, recordRefusedLogin, setAccessStatus, type Access } from '../server/ssh/access';
import type { JsonValue } from '../shared';
import { findGatewayFault } from './home/gatewayConnection';
import { StepFailure, type JobContext } from './jobContext';
import { runCommand } from './runCommand';
import { saveFinding } from './saveFinding';
import { shellQuote } from './shellQuote';
import { commandEnvironment, sshOptions, type SshFiles } from './ssh';

/** How a role begins the line that says why it does nothing. */
const skipMark = 'Skipped: ';
const closeMilliseconds = 2000;
const privateFolderMode = 0o700;
const privateFileMode = 0o600;
/** Where the worker image has the collections. Elsewhere Ansible looks in its own places. */
const collectionsVariable = 'ANSIBLE_COLLECTIONS_PATH';

export type Variables = Record<string, JsonValue>;

const taskResultSchema = z.looseObject({
  changed: z.boolean().optional(),
  failed: z.boolean().optional(),
  skipped: z.boolean().optional(),
  unreachable: z.boolean().optional(),
  ignore_errors: z.boolean().nullish(),
  msg: z.unknown().optional(),
  stderr: z.unknown().optional(),
  results: z.array(z.unknown()).optional(),
  action: z.string().optional(),
});
type TaskResult = z.infer<typeof taskResultSchema>;

const eventSchema = z.looseObject({
  _event: z.string(),
  task: z.looseObject({ name: z.string() }).optional(),
  hosts: z.record(z.string(), taskResultSchema).optional(),
  stats: z.record(z.string(), z.looseObject({ ok: z.number(), changed: z.number() })).optional(),
});

export interface PlaybookRun {
  access: Access;
  files: SshFiles;
  tags: string[];
  /** The settings of the machine: `bootstrap/group_vars/all.yml` lists them. */
  variables: Variables;
  sudoPassword: string | null;
  playbook?: 'machine.yml' | 'proxmox.yml';
  /** Set when an undo waits on the machine: the next login saves that it works, and to wait for space here takes its time. */
  isLoginProvenNext?: boolean;
}

/**
 * Runs the roles with these tags on the machine, with the same playbook that works without Fleet. `skipNote` says why the
 * last role that left its work out did so.
 */
export async function runPlaybook(context: JobContext, run: PlaybookRun): Promise<{ skipNote: string | null }> {
  const { settings, directory, signal, log } = context;
  const { route } = run.access;
  if (route.kind === 'blocked') throw new StepFailure(route.problem, 'gateway_unavailable');
  const bootstrapDirectory = resolve(settings.FLEET_BOOTSTRAP_DIRECTORY);
  const home = join(directory, 'ansible');
  mkdirSync(home, { recursive: true, mode: privateFolderMode });
  const inventoryFile = join(directory, 'inventory.yml');
  writeFileSync(inventoryFile, describeInventory(run), { mode: privateFileMode });

  const report = new PlaybookReport(log);
  const collections = process.env[collectionsVariable];
  const running = runCommand(
    'ansible-playbook',
    ['--inventory', inventoryFile, '--tags', run.tags.join(','), run.playbook ?? 'machine.yml'],
    {
      directory: bootstrapDirectory,
      environment: {
        ...commandEnvironment(context),
        ANSIBLE_CONFIG: join(bootstrapDirectory, 'ansible.cfg'),
        ANSIBLE_HOME: home,
        ANSIBLE_LOCAL_TEMP: join(home, 'tmp'),
        ANSIBLE_SSH_CONTROL_PATH_DIR: run.files.controlDirectory,
        ANSIBLE_STDOUT_CALLBACK: 'ansible.posix.jsonl',
        ANSIBLE_HOST_KEY_CHECKING: 'True',
        ANSIBLE_NOCOLOR: '1',
        PYTHONDONTWRITEBYTECODE: '1',
        PYTHONWARNINGS: 'ignore::DeprecationWarning,ignore::UserWarning',
        ...(collections && { [collectionsVariable]: collections }),
      },
      signal,
      onLine: report.read,
    },
  );
  const { code, problems } = await running.finally(() => closeConnections(context, run.files.controlDirectory));
  if (problems) log(problems);
  if (code === 0 && report.summary) {
    log(report.summary);
    if (!run.isLoginProvenNext) {
      await saveFinding(context, (transaction) => setAccessStatus(transaction, run.access.id, 'working'));
    }
    return { skipNote: report.skipNote };
  }
  if (report.isUnreachable) {
    const gatewayProblem =
      route.kind === 'gateway'
        ? await findGatewayFault(route.gateway, run.access, run.files, {
            environment: commandEnvironment(context),
            signal,
          })
        : null;
    if (gatewayProblem) throw new StepFailure(gatewayProblem, 'gateway_unavailable');
    const isRefused = /Permission denied/i.test(report.failure ?? '');
    await saveFinding(context, (transaction) => {
      if (isRefused) {
        setAccessStatus(transaction, run.access.id, 'refused');
        recordRefusedLogin(transaction, run.access);
      } else markUnreachable(transaction, run.access.id);
    });
    throw new StepFailure(`Ansible lost the connection to ${run.access.host}: ${report.failure ?? ''}`);
  }
  throw new StepFailure(report.failure ?? `Ansible ended with code ${String(code)}. The output has the reason`);
}

/** Ansible keeps its connections open for some minutes in processes of their own, which would outlive the job. */
async function closeConnections(context: JobContext, controlDirectory: string) {
  const options = { environment: commandEnvironment(context), signal: AbortSignal.timeout(closeMilliseconds) };
  await Promise.allSettled(
    readdirSync(controlDirectory).map((name) =>
      runCommand(
        'ssh',
        ['-F', '/dev/null', '-o', `ControlPath=${join(controlDirectory, name)}`, '-O', 'exit', 'fleet'],
        options,
      ),
    ),
  );
}

/**
 * The inventory with everything in it, for a file that only Fleet can read. Texts are marked as `!unsafe`, so that
 * Ansible never takes something like `{{ }}` in them for a template.
 */
export function describeInventory({ access, files, variables, sudoPassword }: PlaybookRun): string {
  const name = typeof variables.fleet_name === 'string' ? variables.fleet_name : access.machineId;
  const host: Variables = {
    ...variables,
    ansible_host: access.host,
    ansible_port: access.port,
    ansible_user: access.username,
    ansible_ssh_private_key_file: files.keyFiles.ed25519,
    ansible_ssh_common_args: ['-F', '/dev/null', ...sshOptions(access, files)].map(shellQuote).join(' '),
    ...(sudoPassword !== null && { ansible_become_password: sudoPassword }),
  };
  return `${toYaml({ all: { hosts: { [name]: host } } })}\n`;
}

/** YAML reads JSON as it is. An empty text stays unmarked, because Ansible reads `!unsafe ""` as null. */
function toYaml(value: JsonValue): string {
  if (typeof value === 'string' && value !== '') return `!unsafe ${JSON.stringify(value)}`;
  if (Array.isArray(value)) return `[${value.map(toYaml).join(', ')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value).map(([key, entry]) => `${JSON.stringify(key)}: ${toYaml(entry)}`);
    return `{${entries.join(', ')}}`;
  }
  return JSON.stringify(value);
}

/** Turns the events of Ansible into lines for the owner, and remembers how the run went. */
export class PlaybookReport {
  summary: string | null = null;
  failure: string | null = null;
  skipNote: string | null = null;
  isUnreachable = false;

  constructor(private readonly log: (text: string) => void) {}

  readonly read = (line: string) => {
    const event = parseEvent(line);
    if (!event) {
      this.log(line);
      return;
    }
    const { _event: name, task, hosts, stats } = event;
    if (stats) this.summarize(Object.values(stats)[0]);
    const result = Object.values(hosts ?? {})[0];
    if (!task || !result || result.skipped) return;
    if (name === 'v2_runner_on_unreachable') this.isUnreachable = true;
    if (name !== 'v2_runner_on_failed' && name !== 'v2_runner_on_unreachable') {
      this.log(`${result.changed ? 'changed' : 'ok     '}  ${task.name}`);
      if (result.action?.endsWith('debug') && typeof result.msg === 'string') {
        this.log(`         ${result.msg}`);
        if (result.msg.startsWith(skipMark)) this.skipNote = startWithCapital(result.msg.slice(skipMark.length));
      }
      return;
    }
    const reason = explain(result);
    this.log(`failed   ${task.name}: ${reason}`);
    // The last one, because an earlier one was ignored or rescued by the role.
    this.failure = `${task.name}: ${reason}`;
  };

  private summarize(stats: { ok: number; changed: number } | undefined) {
    if (!stats) return;
    this.summary = `${stats.ok} tasks, ${stats.changed === 0 ? 'nothing changed' : `${stats.changed} changed something`}`;
  }
}

const startWithCapital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

function parseEvent(line: string) {
  try {
    return eventSchema.safeParse(JSON.parse(line)).data;
  } catch {
    return undefined;
  }
}

function explain(result: TaskResult): string {
  const failedItem = result.results?.map((item) => taskResultSchema.safeParse(item).data).find((item) => item?.failed);
  const { msg, stderr } = failedItem ?? result;
  // The roles give several problems as a list.
  return (
    [msg, stderr]
      .flat()
      .filter((text) => typeof text === 'string')
      .map((text) => text.trim().replace(/\.$/, ''))
      .filter(Boolean)
      .join('. ') || 'no reason given'
  );
}
