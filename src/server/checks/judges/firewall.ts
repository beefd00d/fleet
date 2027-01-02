import { isProxmoxNode, type AddressFamily, type AuditValue } from '../../../shared';
import { Evidence, makeId, portId, showText, type ItemOrigin, type Judge, type ObservedItem } from '../observation';

const refusing = ['deny', 'reject'];
const refusingPolicies = ['DROP', 'REJECT'];
const isRefusing = (policy: string | null) => policy !== null && refusingPolicies.includes(policy.toUpperCase());
const critical = 'critical' as const;

const isOff = {
  id: makeId('firewall', 'on'),
  value: 'Off',
  expected: 'On',
  severity: critical,
  meaning: 'Every listening program on this machine is open to anyone who can reach the machine.',
};

export const judgeFirewallOn: Judge = (subject) => {
  const evidence = new Evidence(subject);
  if (isProxmoxNode(subject.roleCode)) {
    const firewall = evidence.readIfPresent('proxmox.firewall');
    if (firewall === 'absent' || firewall === 'missing') return evidence.notThere('proxmox.firewall', firewall);
    return evidence.found(firewall && !firewall.is_on ? [isOff] : []);
  }
  const loaded = evidence.readIfPresent('firewall.ufw_loaded');
  if (loaded === 'absent') return evidence.found([{ ...isOff, value: 'UFW is not installed' }]);
  const items: ObservedItem[] = [];
  const settings = evidence.read('firewall.ufw_settings');
  if (loaded && loaded !== 'missing') {
    if (!loaded.ipv4 && !loaded.ipv6) evidence.problems.push('firewall.ufw_loaded: no answer for any address family');
    const offFamilies = [
      ...(loaded.ipv4 && !loaded.ipv4.active ? ['IPv4'] : []),
      ...(loaded.ipv6 && !loaded.ipv6.active && settings?.ipv6 !== false ? ['IPv6'] : []),
    ];
    if (offFamilies.length > 0) {
      items.push({ ...isOff, value: offFamilies.length === 1 && loaded.ipv4?.active ? 'Off for IPv6' : 'Off' });
    }
  } else if (loaded === 'missing') {
    evidence.addMissing('firewall.ufw_loaded');
  }
  if (settings && !settings.starts_at_boot) {
    items.push({
      id: makeId('firewall', 'boot'),
      value: 'Does not start with the machine',
      expected: 'Starts with the machine',
      severity: critical,
      meaning: 'After the next restart, the firewall is off and nothing is blocked.',
    });
  }
  return evidence.found(items);
};

const loadedDefault = (family: string) => `loaded ${family}`;

const leftOutDefault = 'ipv6';

export const judgeFirewallDefaults: Judge = (subject) => {
  const evidence = new Evidence(subject);
  const lets = (id: string, value: string, what: string): ObservedItem => ({
    id: makeId('default', id),
    value,
    expected: 'Refused',
    severity: critical,
    meaning: `${what} is allowed in although no rule allows it.`,
  });
  if (isProxmoxNode(subject.roleCode)) {
    const firewall = evidence.readIfPresent('proxmox.firewall');
    if (firewall === 'absent' || firewall === 'missing') return evidence.notThere('proxmox.firewall', firewall);
    const isOpen = firewall?.is_on && !isRefusing(firewall.policy_in);
    return evidence.found(
      isOpen ? [lets('incoming', `Incoming: ${showText(firewall.policy_in ?? 'not set')}`, 'What comes in')] : [],
    );
  }
  const settings = evidence.readIfPresent('firewall.ufw_settings');
  const present = evidence.readIfPresent('firewall.ufw_loaded');
  if (present === 'absent') return evidence.notThere('firewall.ufw_loaded', present, 'firewall_on');
  // They are absent too when only the unit of UFW is, while its rules stay loaded.
  if (settings === 'absent' || settings === 'missing') evidence.read('firewall.ufw_settings');
  const items: ObservedItem[] = [];
  if (settings && typeof settings === 'object') {
    const { incoming, routed } = settings.default_policies;
    if (!refusing.includes(incoming ?? ''))
      items.push(lets('incoming', `Incoming: ${showText(incoming ?? 'not set')}`, 'What comes in'));
    if (!refusing.includes(routed ?? ''))
      items.push(lets('routed', `Forwarded: ${showText(routed ?? 'not set')}`, 'What passes through to containers'));
  }
  const loaded = present === 'missing' ? evidence.read('firewall.ufw_loaded') : present;
  // With IPV6=no, UFW has no rules for IPv6 but blocks all of it, so only what the kernel does counts.
  const ipv6Policies = loaded?.ipv6?.policies;
  const isIpv6LeftOut = settings && typeof settings === 'object' && !settings.ipv6;
  if (isIpv6LeftOut && loaded && !ipv6Policies)
    evidence.addProblem('firewall.ufw_loaded: it does not say what the kernel does with IPv6');
  if (isIpv6LeftOut && ipv6Policies && !(isRefusing(ipv6Policies.input) && isRefusing(ipv6Policies.forward)))
    items.push(lets(leftOutDefault, 'IPv6 is left out', 'Everything over IPv6'));
  const families = Object.entries(loaded ?? {});
  for (const [family, state] of families) {
    // While UFW is off, everything is let in, which `firewall_on` says already.
    if (!state.active || isRefusing(state.policies.input)) continue;
    const label = family === 'ipv6' ? 'IPv6' : 'IPv4';
    items.push(
      lets(
        loadedDefault(family),
        `${label}, loaded now: ${showText(state.policies.input ?? 'not set')}`,
        `What comes in over ${label}`,
      ),
    );
  }
  return {
    ...evidence.found(items),
    cannotTell: ({ id }) =>
      (isIpv6LeftOut && !ipv6Policies && id === makeId('default', leftOutDefault)) ||
      families.some(([family, { active }]) => !active && id === makeId('default', loadedDefault(family))),
  };
};

type UfwRule = AuditValue<'firewall.ufw_rules'>['rules'][number];

/** As `ufw status` would say it. Every field is in it, so that no difference goes unseen. */
export function describeRule(rule: UfwRule): string {
  const anywhere = ['0.0.0.0/0', '::/0', 'any'];
  const place = (address: string, port: string, application: string | null) =>
    [
      anywhere.includes(address) ? 'anywhere' : address,
      ...(application ? [`application ${application}`] : []),
      ...(port === 'any' ? [] : [`port ${port}`]),
    ].join(' ');
  return showText(
    [
      rule.family === 'ipv6' ? 'IPv6:' : 'IPv4:',
      rule.action,
      rule.direction,
      ...(rule.protocol === 'any' ? [] : [rule.protocol]),
      ...(rule.interface_in ? [`on ${rule.interface_in}`] : []),
      ...(rule.interface_out ? [`out on ${rule.interface_out}`] : []),
      `to ${place(rule.to_address, rule.to_port, rule.to_application)}`,
      `from ${place(rule.from_address, rule.from_port, rule.from_application)}`,
      ...(rule.log ? [rule.log] : []),
      ...(rule.comment ? [`(${rule.comment})`] : []),
    ].join(' '),
  );
}

const originOfComment = (comment: string): ItemOrigin | undefined =>
  comment === 'fleet' || comment === 'fleet owner' ? comment : undefined;

const ruleMeaning =
  'A rule decides who can reach this machine. Someone or a program changed the firewall outside Fleet.';

const loadedMark = 'Loaded over';

const idOfRule = ({ to_port: port, protocol, direction }: UfwRule, text: string) =>
  direction === 'in' && /^\d+$/.test(port)
    ? portId(protocol === 'udp' ? 'udp' : 'tcp', port, 'rule', text)
    : makeId('rule', text);

/** How the check of the rules calls a rule of UFW. */
export function itemOfRule(rule: UfwRule): { id: string; value: string } {
  const value = describeRule(rule);
  return { id: idOfRule(rule, value), value };
}

/** How it calls a file of UFW. */
export const itemOfFile = (path: string, hash: string | null): { id: string; value: string } => ({
  id: makeId('file', path),
  value: `${showText(path)}: ${hash === null ? 'not there' : showText(hash.slice(0, 16))}`,
});

/** The rule of iptables in the text of a finding about what is loaded, or null for another finding. */
export function readLoadedText(value: string): { family: AddressFamily; line: string } | null {
  const match = /^Loaded over IPv([46]): (.*)$/s.exec(value);
  return match && { family: match[1] === '6' ? 'ipv6' : 'ipv4', line: match[2] ?? '' };
}

export const judgeFirewallRules: Judge = (subject) => {
  const evidence = new Evidence(subject);
  if (isProxmoxNode(subject.roleCode)) {
    const firewall = evidence.readIfPresent('proxmox.firewall');
    if (firewall === 'absent' || firewall === 'missing') return evidence.notThere('proxmox.firewall', firewall);
    return evidence.found(
      (firewall?.rules ?? []).map((rule) => {
        const text = showText(
          Object.entries(rule)
            .filter(([, value]) => value !== null)
            .map(([name, value]) => `${name} ${String(value)}`)
            .join(', '),
        );
        const origin = originOfComment(rule.comment ?? '');
        return {
          id: makeId('rule', text),
          value: text,
          expected: null,
          severity: critical,
          meaning: ruleMeaning,
          ...(origin && { origin }),
        };
      }),
    );
  }
  const answer = evidence.readIfPresent('firewall.ufw_rules');
  if (answer === 'absent') return evidence.notThere('firewall.ufw_rules', answer, 'firewall_on');
  const items: ObservedItem[] = [];
  const add = (id: string, value: string, meaning: string, origin?: ItemOrigin) =>
    items.push({ id, value, expected: null, severity: critical, meaning, ...(origin && { origin }) });
  if (answer && answer !== 'missing') {
    for (const rule of answer.rules) {
      const { id, value } = itemOfRule(rule);
      add(id, value, ruleMeaning, originOfComment(rule.comment));
    }
    for (const [path, hash] of Object.entries(answer.other_files_sha256)) {
      const { id, value } = itemOfFile(path, hash);
      add(id, value, 'This UFW file can contain rules that "ufw status" does not show.');
    }
  } else if (answer === 'missing') evidence.read('firewall.ufw_rules');

  const loaded = evidence.read('firewall.ufw_loaded');
  const isLoaded = (family: string) =>
    Object.entries(loaded ?? {}).some(([name, state]) => name === family && state.active);
  for (const [family, state] of Object.entries(loaded ?? {})) {
    if (!state.active) continue;
    // Every chain of UFW. A rule that is loaded and in no file was added behind the back of UFW.
    for (const rule of state.rules) {
      const text = `${loadedMark} ${family === 'ipv6' ? 'IPv6' : 'IPv4'}: ${showText(rule)}`;
      const port = /\s--dport (\d+)\s/.exec(rule)?.[1];
      const protocol = /\s-p (tcp|udp)\s/.exec(rule)?.[1] ?? 'tcp';
      const id = port ? portId(protocol, port, 'loaded', text) : makeId('loaded', text);
      add(
        id,
        text,
        'What the firewall does now can differ from its files, for example after iptables was changed manually.',
      );
    }
  }
  const others = evidence.read('firewall.other_firewalls');
  if (others) {
    const meaning = 'A second firewall can allow what UFW blocks.';
    others.services
      .filter(({ running, starts_at_boot: startsAtBoot }) => running || startsAtBoot)
      .forEach(({ unit }) => add(makeId('service', unit), `Another firewall: ${showText(unit)}`, meaning));
    others.nftables_tables.forEach((table) =>
      add(makeId('nftables', table), `Table of nftables: ${showText(table)}`, meaning),
    );
    others.legacy_iptables_tables.forEach((table) =>
      add(makeId('legacy', table), `Table of the old iptables: ${showText(table)}`, meaning),
    );
    for (const [family, rules] of Object.entries(others.rules)) {
      for (const { table, rule } of rules) {
        const text = `${family === 'ipv6' ? 'IPv6' : 'IPv4'}, ${table}: ${rule}`;
        add(makeId('other', text), `Rule outside UFW: ${showText(text)}`, meaning);
      }
    }
  }
  return {
    ...evidence.found(items),
    // While UFW is off nothing is loaded, which `firewall_on` says already.
    cannotTell: ({ value }) =>
      (value.startsWith(`${loadedMark} IPv4`) && !isLoaded('ipv4')) ||
      (value.startsWith(`${loadedMark} IPv6`) && !isLoaded('ipv6')),
  };
};

type DockerFault = 'file' | 'loaded' | 'unused' | 'tailnet';

export const judgeDockerRules: Judge = (subject) => {
  if (isProxmoxNode(subject.roleCode)) return null;
  const evidence = new Evidence(subject);
  const docker = evidence.readIfPresent('services.docker');
  if (docker === 'absent' || docker === 'missing')
    return evidence.notThere('services.docker', docker, 'services_docker');
  const ufw = evidence.readIfPresent('firewall.ufw_loaded');
  // What is loaded then says nothing about what UFW would load.
  if (ufw === 'absent') return evidence.notThere('firewall.ufw_loaded', ufw, 'firewall_on');
  const isUfwOff = ufw !== null && ufw !== 'missing' && ufw.ipv4?.active === false;
  const rules = evidence.read('firewall.docker_rules');
  const meaning =
    'Docker opens published ports without going through UFW. These rules keep them closed. Without them, such a port is open to the internet.';
  const idOf = (fault: DockerFault, family: string) => makeId('docker', fault, family);
  const families = Object.entries(rules ?? {});
  const items: ObservedItem[] = [];
  for (const [family, state] of families) {
    const label = family === 'ipv6' ? 'IPv6' : 'IPv4';
    const add = (id: DockerFault, value: string) =>
      items.push({
        id: idOf(id, family),
        value: `${label}: ${value}`,
        expected: 'In place',
        severity: critical,
        meaning,
      });
    if (state.in_file.length === 0) add('file', 'not in the files of UFW');
    if (isUfwOff) continue;
    if (state.in_file.join('\n') !== state.loaded.join('\n')) add('loaded', 'other rules are loaded than in the files');
    if (docker?.running && !state.used_by_docker) add('unused', 'Docker does not use them');
    if (docker?.running && !state.tailnet_rules_come_first)
      add('tailnet', 'a container can use the Tailscale rights of the machine');
  }
  const notLookedAt: DockerFault[] = isUfwOff
    ? ['loaded', 'unused', 'tailnet']
    : docker?.running
      ? []
      : ['unused', 'tailnet'];
  return {
    ...evidence.found(items),
    cannotTell: ({ id }) => families.some(([family]) => notLookedAt.some((fault) => id === idOf(fault, family))),
  };
};

/** The role cannot put this right, because the setting of somebody else stays. */
export const overriddenGuardId = makeId('package guard', 'overridden');

/** Only where public SSH is closed: before that an update can open nothing. */
export const judgePackageGuard: Judge = (subject) => {
  if (isProxmoxNode(subject.roleCode)) return null;
  const evidence = new Evidence(subject);
  const lockdown = evidence.readIfPresent('recovery.lockdown');
  if (lockdown === 'absent' || lockdown === 'missing' || lockdown?.locked_down === false) return null;
  const guard = evidence.readIfPresent('firewall.package_guard');
  if (guard === 'absent' || guard === 'missing') return evidence.notThere('firewall.package_guard', guard);
  if (!guard || (guard.has_program && guard.is_used)) return evidence.found([]);
  const isOverridden = guard.has_program && guard.has_settings;
  return evidence.found([
    {
      id: isOverridden ? overriddenGuardId : makeId('package guard'),
      value: isOverridden ? 'Another setting of apt turns the protection off' : 'The protection is not installed',
      expected: 'In place',
      severity: 'warning',
      meaning:
        'An update, such as a nightly update of openssh-server, can make UFW load its files. A line in them that lets SSH in would then open it to the internet. ' +
        (isOverridden
          ? 'A later file in /etc/apt/apt.conf.d or /etc/apt/apt.conf sets DPkg::Path. Remove that line on the machine.'
          : 'Run the setup of this machine again, or press "Fix it".'),
    },
  ]);
};
