import {
  checkDefinitions,
  defaultSshPort,
  fleetSshPort,
  readAuditCheck,
  type Audit,
  type AuditAnswer,
  type AuditCheckName,
  type AuditValue,
  type CheckDifference,
  type CheckKey,
  type FixTag,
  type MachineChange,
  type OwnerRule,
} from '../../shared';
import { nameContainer } from '../checks/judges/exposure';
import { describeRule, itemOfFile, itemOfRule, readLoadedText } from '../checks/judges/firewall';
import { ownSshUnits } from '../checks/judges/ssh';
import { makeId, portId, showText } from '../checks/observation';
import { mayBelongTo } from '../firewall/loadedRules';
import { fleetComment, groupRules, ownerComment } from '../firewall/rules';
import { reloadCommand } from '../firewall/findRuleProblem';
import { isWrittenWhole } from '../checks/ownFirewallFiles';
import { isPlainText } from './centralCommands';

/** Only a lockdown puts these right on a machine whose public SSH is not closed: until then the roles keep port 22 open. */
export function needsLockdown(key: CheckKey, difference: CheckDifference, audit: Audit): boolean {
  if (valueOf(audit, 'recovery.lockdown')?.locked_down) return false;
  return key === 'recovery_restore_ssh' || (key === 'ssh_listening' && difference.id === portId('tcp', defaultSshPort));
}

/** What puts a finding right, or why Fleet cannot do it, with commands for the owner. */
export type Resolution = { change: MachineChange } | { reason: string; commands?: string[] };

interface Finding {
  key: CheckKey;
  difference: CheckDifference;
  audit: Audit;
  adminUser: string | undefined;
  fleetFingerprints: ReadonlySet<string>;
  /** Of the keys with which the owner logs in as the admin user. */
  adminFingerprints: ReadonlySet<string>;
}

const changedMeanwhile =
  'This is no longer in the latest data from the machine. Press "Check now" and review the result';
const byHand = (reason: string, ...commands: string[]): Resolution => ({
  reason,
  ...(commands.length && { commands }),
});
const runRole = (tag: FixTag): Resolution => ({ change: { type: 'role', tag } });

function valueOf<Name extends AuditCheckName>(audit: Audit, name: Name): AuditValue<Name> | null {
  const answer: AuditAnswer<AuditValue<Name>> = readAuditCheck(audit, name);
  return 'value' in answer ? answer.value : null;
}

const resolvers: Partial<Record<CheckKey, (finding: Finding) => Resolution>> = {
  ssh_listening: resolveSshServer,
  ssh_keys: resolveKey,
  ssh_setup_key: resolveSetupKey,
  firewall_rules: resolveRule,
  exposure_containers: resolveContainer,
  accounts_logins: resolveLogin,
  accounts_sudo: resolveSudo,
};

const tagOfAction: Partial<Record<string, FixTag>> = {
  set_hostname: 'hostname',
  start_time_sync: 'time_sync',
  run_sshd_role: 'sshd',
  run_tailscale_role: 'tailscale',
  run_firewall_role: 'firewall',
  run_docker_role: 'docker',
  run_audit_role: 'audit',
  run_automatic_updates_role: 'automatic_updates',
};

export function resolveFinding(finding: Finding): Resolution {
  const resolve = resolvers[finding.key];
  if (resolve) return resolve(finding);
  const { fix } = checkDefinitions[finding.key];
  const tag = fix === null ? undefined : tagOfAction[fix];
  if (tag) return runRole(tag);
  return byHand('Fleet cannot fix this automatically');
}

/** The programs that `fleet-audit` knows as SSH servers. */
const sshServers = /^(sshd|dropbear|tinysshd)/;

/** The role `sshd` sets up the SSH server of the system. Any other one is stopped. */
function resolveSshServer({ audit, difference }: Finding): Resolution {
  const now = (valueOf(audit, 'ssh.listening') ?? []).filter(({ port }) => portId('tcp', port) === difference.id);
  const later = (valueOf(audit, 'ssh.at_next_start') ?? []).filter(({ ports }) =>
    ports.some((port) => portId('tcp', port) === difference.id),
  );
  const port = now[0]?.port ?? later[0]?.ports.find((one) => portId('tcp', one) === difference.id);
  if (port === undefined) return byHand(changedMeanwhile);
  const processes = now.flatMap((entry) => entry.processes);
  if (processes.some(({ executable }) => executable?.endsWith('/docker-proxy'))) {
    const published = valueOf(audit, 'exposure.container_ports');
    const container = published?.containers.find((entry) => entry.protocol === 'tcp' && entry.port === port);
    return container
      ? stopContainer(published, container)
      : byHand('A container uses this port. Stop it on the machine');
  }
  const other = processes.find(({ program }) => program && program !== 'systemd' && !sshServers.test(program));
  if (other) {
    return byHand(
      `${showText(other.program ?? '')} listens there and forwards to an SSH server. Fleet does not stop it, because other things may need it. Change its settings on the machine`,
    );
  }
  const units = [...new Set([...processes.flatMap(({ unit }) => unit ?? []), ...later.map(({ unit }) => unit)])];
  const isOwn = units.some((unit) => ownSshUnits.includes(unit));
  if (isOwn || port === defaultSshPort || port === fleetSshPort) return runRole('sshd');
  const strangers = units.filter((unit) => /\.(service|socket)$/.test(unit));
  return { change: { type: 'remove_access', access: { kind: 'ssh_server', port, units: strangers } } };
}

function resolveKey({ audit, difference, adminUser, fleetFingerprints, adminFingerprints }: Finding): Resolution {
  for (const { user, path, keys } of valueOf(audit, 'ssh.authorized_keys') ?? []) {
    const found = keys.find(({ fingerprint }) => makeId('key', path, fingerprint) === difference.id);
    const isNeeded = [fleetFingerprints, adminFingerprints].some((needed) => needed.has(found?.fingerprint ?? ''));
    if (found && user === adminUser && isNeeded) {
      return byHand(
        `You or Fleet log in as ${showText(adminUser)} with this key, so Fleet does not remove it. Keep the line that has only the key, and remove others with the same key, such as one with options in front`,
        ...(isPlainText(path) ? [`sudo nano ${path}`] : []),
      );
    }
    if (found) {
      return {
        change: { type: 'remove_access', access: { kind: 'key', user, path, fingerprints: [found.fingerprint] } },
      };
    }
    if (makeId('lines', path) === difference.id) {
      return byHand(
        'Fleet cannot tell what these lines are, so it does not remove any of them. Check the file on the machine',
        ...(isPlainText(path) ? [`sudo nano ${path}`] : []),
      );
    }
  }
  if (difference.id === makeId('command') || difference.id === makeId('authorities')) {
    return byHand(
      'This is a setting of the SSH server, and something may depend on it. Find the file that contains it, remove the line, then restart SSH',
      'sudo grep -riE "AuthorizedKeysCommand|TrustedUserCAKeys" /etc/ssh',
    );
  }
  return byHand(changedMeanwhile);
}

function resolveSetupKey({ audit, difference, fleetFingerprints }: Finding): Resolution {
  const file = (valueOf(audit, 'ssh.authorized_keys') ?? []).find(
    ({ user, path }) => makeId('setup_key', user ?? '', path) === difference.id,
  );
  const fingerprints = file?.keys.map(({ fingerprint }) => fingerprint).filter((one) => fleetFingerprints.has(one));
  if (!file || !fingerprints?.length) return byHand(changedMeanwhile);
  const { user, path } = file;
  return { change: { type: 'remove_access', access: { kind: 'key', user, path, fingerprints } } };
}

function resolveContainer({ audit, difference }: Finding): Resolution {
  const published = valueOf(audit, 'exposure.container_ports');
  const container = published?.containers.find(
    ({ protocol, port, container, image }) =>
      portId(protocol, port, nameContainer({ container, image })) === difference.id,
  );
  if (container) return stopContainer(published, container);
  const service = published?.services.find(
    ({ protocol, port, service: name }) => portId(protocol, port, `service ${showText(name)}`) === difference.id,
  );
  return service ? describeService(service) : byHand(changedMeanwhile);
}

type Published = AuditValue<'exposure.container_ports'>;

function stopContainer(
  published: Published | null,
  { container: name, protocol, port }: Published['containers'][number],
): Resolution {
  // The program on the machine gives the containers of a service the name of the service.
  const service = published?.services.find(
    (entry) => entry.service === name && entry.port === port && entry.protocol === protocol,
  );
  if (service) return describeService(service);
  return { change: { type: 'remove_access', access: { kind: 'container', name, protocol, port } } };
}

function describeService(service: Published['services'][number]): Resolution {
  return byHand(
    'Swarm runs this service and would start it again. Remove the port in Dokploy, or on the machine that manages the swarm',
    ...(isPlainText(service.service)
      ? [`sudo docker service update --publish-rm ${service.container_port} ${service.service}`]
      : []),
  );
}

const lockUser = (name: string, adminUser: string | undefined): Resolution =>
  adminUser === undefined
    ? byHand('Fleet does not know which user you and Fleet log in with, so it does not lock any user')
    : name === 'root' || name === adminUser
      ? byHand(`You and Fleet need ${showText(name)} to get in, so Fleet does not lock it`)
      : { change: { type: 'remove_access', access: { kind: 'user', name } } };

function resolveLogin({ audit, difference, adminUser }: Finding): Resolution {
  const user = (valueOf(audit, 'accounts.login_users') ?? []).find(
    ({ name }) => makeId('user', name) === difference.id,
  );
  return user ? lockUser(user.name, adminUser) : byHand(changedMeanwhile);
}

function resolveSudo({ audit, difference, adminUser }: Finding): Resolution {
  for (const [group, members] of Object.entries(valueOf(audit, 'accounts.admin_groups') ?? {})) {
    const member = members.find((name) => makeId('group', group, name) === difference.id);
    if (member === undefined) continue;
    if (member !== adminUser) return lockUser(member, adminUser);
    return byHand(
      `Fleet does not lock ${showText(member)}, because you and Fleet log in with it. Remove it from the group yourself if it should not be there`,
      ...(isPlainText(group) && isPlainText(member) ? [`sudo gpasswd --delete ${member} ${group}`] : []),
    );
  }
  const rule = (valueOf(audit, 'accounts.sudo_rules') ?? []).find(
    ({ file, text }) => makeId('rule', file, text) === difference.id,
  );
  if (!rule) return byHand(changedMeanwhile);
  return byHand(
    'A wrong line in this file can take away your own root access, so Fleet does not touch it. Edit it with visudo, which checks it first',
    ...(isPlainText(rule.file) ? [`sudo visudo -f ${rule.file}`] : []),
  );
}

/** Reads what `describeRule` wrote for a rule that the owner made in Fleet. Null for anything else. */
export function parseOwnerRule(text: string): OwnerRule | null {
  const match =
    /^IPv[46]: (allow|deny) in (?:(tcp|udp) )?to anywhere(?: port ([\d:]+))? from (\S+) \(fleet owner\)$/.exec(text);
  if (!match) return null;
  const [, action, protocol = 'any', port = null, source = 'anywhere'] = match;
  return {
    action: action === 'deny' ? 'deny' : 'allow',
    protocol: protocol === 'tcp' || protocol === 'udp' ? protocol : 'any',
    port,
    source: source === 'anywhere' ? null : source,
  };
}

function resolveRule({ audit, difference }: Finding): Resolution {
  const { id, expected, actual } = difference;
  const rules = valueOf(audit, 'firewall.ufw_rules')?.rules ?? [];
  const extra = rules.filter((rule) => itemOfRule(rule).id === id);
  const [first] = extra;
  if (actual !== null && first) {
    // Fleet's own role knows which of its rules it needs.
    if (first.comment === fleetComment) return runRole('firewall');
    // The rule for the other address family goes too, because UFW takes both with one command.
    const group = groupRules(rules).find(({ rules: members }) => members.includes(first));
    return { change: { type: 'firewall_rules', add: [], remove: group?.rules ?? extra } };
  }
  if (actual === null && expected !== null && !readLoadedText(expected)) {
    if (expected.endsWith(`(${fleetComment})`)) return runRole('firewall');
    const missing = expected.endsWith(`(${ownerComment})`) ? parseOwnerRule(expected) : null;
    if (missing) return { change: { type: 'firewall_rules', add: [missing], remove: [] } };
    return byHand(
      'Fleet did not create this rule, so it does not know how to restore it. Add it on the Firewall tab if you need it',
    );
  }
  const files = Object.keys(valueOf(audit, 'firewall.ufw_rules')?.other_files_sha256 ?? {});
  const file = files.find((path) => itemOfFile(path, null).id === id);
  if (file) {
    if (isWrittenWhole(file)) return runRole('firewall');
    return byHand(
      `Someone or a program changed the UFW file ${showText(file)}, and Fleet does not know what was in it before. Read it. If everything in it is correct, press "This is expected"`,
      ...(isPlainText(file) ? [`sudo less /etc/ufw/${file}`] : []),
    );
  }
  const loaded = readLoadedText(actual ?? expected ?? '');
  const source = loaded && rules.find((rule) => mayBelongTo(rule, loaded.family, loaded.line));
  if (source) {
    return byHand(
      `${actual === null ? 'UFW has not loaded all of this rule' : 'UFW created this from a rule that it lists'}: ${describeRule(source)}. ` +
        (actual === null
          ? 'Reload the files'
          : 'If that rule is a finding too, fix that one, and this is resolved with it. Otherwise, press "This is expected"'),
      actual === null ? reloadCommand : 'sudo ufw status numbered',
    );
  }
  if (loaded && actual === null) {
    return byHand(
      'The UFW rule that created this is gone too. If you removed it, press "This is expected". If not, add it again on the Firewall tab',
    );
  }
  return byHand(
    '"ufw" does not list this rule. Find out where it comes from. If only the loaded rules differ from the UFW files, reload the files',
    'sudo ufw show raw',
    reloadCommand,
  );
}
