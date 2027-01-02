import {
  addressFamilyLabels,
  defaultSshPort,
  fleetSshPort,
  isProxmoxNode,
  listPorts,
  readAuditCheck,
  type AddressFamily,
  type Audit,
  type AuditValue,
} from '../../../shared';
import { describeAddress } from '../../machines/addressScope';
import { rootUser } from '../../ssh/access';
import {
  cannotTellFromOutside,
  Evidence,
  makeId,
  openToInternet,
  placeOf,
  portId,
  showText,
  type Judge,
  type ObservedItem,
  type Subject,
} from '../observation';

const isPrivateSource = (source: string | null) =>
  source !== null && describeAddress(source.split('/')[0] ?? '').scope === 'private';

/** At home the router keeps the internet away over IPv4, and SSH from the home network is the owner's way in. */
export const isOpeningToInternet = (
  { family, source }: Pick<AuditValue<'firewall.ssh_openings'>[number], 'family' | 'source'>,
  { hosting }: Pick<Subject['machine'], 'hosting'>,
) => hosting !== 'home' || (family === 'ipv6' && !isPrivateSource(source));

/** A rule that names no port lets every one in. */
export function listPortsOfRule(ports: unknown): (number | 'any')[] {
  const listed = Array.isArray(ports) ? ports.filter((port): port is number => typeof port === 'number') : [];
  return listed.length > 0 ? listed : ['any'];
}

export const sshListensOn = 'SSH listens on port ';
/** Of the SSH server that comes with the system, which the role `sshd` sets up. */
export const ownSshUnits = ['ssh.service', 'ssh.socket', 'sshd.service'];

type LockdownTarget = Pick<Subject['machine'], 'isCentral' | 'manageLevel' | 'name'>;

const describeLockdown = ({ isCentral, name }: LockdownTarget) =>
  isCentral
    ? `To close public SSH, run ./bootstrap/install.sh --lockdown ${name ?? '<name>'} on the workstation that installed Fleet, in the same folder`
    : 'To close public SSH, press "Close public SSH" on the machine\'s page';
const monitoredAdvice =
  'Fleet only monitors this machine, and has never seen public SSH closed on it. Close it on the machine, or mark it as expected if it is meant to be open';

/** The installer sets up the Fleet host, so its level says nothing. */
const isSetUpByFleet = ({ isCentral, manageLevel }: Pick<LockdownTarget, 'isCentral' | 'manageLevel'>) =>
  isCentral || manageLevel === 'manage';

/** What the owner has to know and do about a machine whose public SSH was never closed. */
export const describeNeverClosed = (machine: LockdownTarget) =>
  isSetUpByFleet(machine) ? `This is an unfinished step of the setup. ${describeLockdown(machine)}` : monitoredAdvice;
export const describeNotSeen = (machine: LockdownTarget) =>
  isSetUpByFleet(machine)
    ? `Fleet has never seen public SSH closed on this machine. ${describeLockdown(machine)}`
    : monitoredAdvice;

/** The installer can give the central machine another port, and then the settings have only that one. */
function listExpectedPorts({ machine, roleCode }: Subject, evidence: Evidence): number[] {
  if (machine.isCentral) {
    const settings = evidence.read('ssh.settings');
    if (settings?.port.length === 1) return settings.port;
  }
  // A node keeps 22 for its cluster, and a machine at home for the home network.
  if (isProxmoxNode(roleCode) || machine.hosting === 'home') return [defaultSshPort, fleetSshPort];
  return [fleetSshPort];
}

export const judgePublicSsh: Judge = (subject) => {
  const { machine, outside, publicAddresses } = subject;
  const evidence = new Evidence(subject);
  const isHome = machine.hosting === 'home';
  const items = new Map<string, { item: ObservedItem; source: string | null; texts: string[] }>();
  const add = (
    { family, port, source }: { family: AddressFamily; port: number | string; source: string | null },
    text: string,
    place?: string,
  ) => {
    const value = source === null ? openToInternet : `Open to ${showText(source)}`;
    const label = `Port ${port} over ${addressFamilyLabels[family]}: ${value}`;
    const known = items.get(label) ?? {
      item: {
        id: portId('tcp', port, family),
        value: label,
        expected: 'Closed',
        severity: 'critical' as const,
        meaning: '',
      },
      source,
      texts: [],
    };
    known.texts.push(text);
    if (place) known.item.answeredAt = [...(known.item.answeredAt ?? []), place];
    items.set(label, known);
  };
  const isTried = (port: number) => port === defaultSshPort || port === fleetSshPort;
  for (const answer of outside.answers) {
    if (answer.answer === 'open' && (answer.isSsh || isTried(answer.port))) {
      add(
        { family: answer.family, port: answer.port, source: null },
        `It responds from outside at ${answer.address}.`,
        placeOf(answer),
      );
    }
  }
  const openings = subject.isOnlyFromOutside ? [] : (evidence.read('firewall.ssh_openings') ?? []);
  const withoutAddress: string[] = [];
  const hasPublicIpv6 = publicAddresses.some(({ family }) => family === 'ipv6');
  for (const { family, rule, source, ports } of openings) {
    if (!isOpeningToInternet({ family, source }, machine)) continue;
    const text = `The firewall lets it in with this rule, now or after its next start: ${showText(rule)}.`;
    for (const port of listPortsOfRule(ports)) {
      if (isHome && !hasPublicIpv6) withoutAddress.push(portId('tcp', port, family));
      else add({ family, port, source }, text);
    }
  }
  evidence.problems.push(...outside.problems);
  const isIpv6Untested = isIpv6Silent(subject) && ![...items.values()].some(({ item }) => item.id.endsWith('|ipv6'));
  return {
    ...evidence.found(
      [...items.values()].map(({ item }) => ({
        ...item,
        meaning: describeOpening([...items.values()].filter((entry) => entry.item.id === item.id)),
        ...(isIpv6Untested && { isIpv6Untested }),
      })),
      outside.notChecked.join('. ') || null,
    ),
    // A machine must not end a finding by hiding its address.
    cannotTell: (item) => withoutAddress.includes(item.id) || cannotTellFromOutside(outside)(item),
  };
};

const mostRulesShown = 5;

/** Who gets in on one port, and why. Beside an opening for everybody a smaller one says nothing. */
function describeOpening(openings: { source: string | null; texts: string[] }[]): string {
  const wide = openings.filter(({ source }) => source === null);
  const counting = wide.length > 0 ? wide : openings;
  const texts = [...new Set(counting.flatMap((opening) => opening.texts))];
  const sources = counting.flatMap(({ source }) => (source === null ? [] : [describeSource(showText(source))]));
  const shownSources =
    sources.length > mostRulesShown
      ? [...sources.slice(0, mostRulesShown), `${sources.length - mostRulesShown} more`]
      : sources;
  const who = wide.length > 0 ? 'Anyone on the internet' : `Whoever connects from ${joinWords(shownSources)}`;
  const more = texts.length > mostRulesShown ? ` And ${texts.length - mostRulesShown} more rules.` : '';
  return `${who} can try to log in there. ${texts.slice(0, mostRulesShown).join(' ')}${more}`;
}

const joinWords = (words: string[]) =>
  words.length > 1 ? `${words.slice(0, -1).join(', ')} and ${words.at(-1)}` : words.join('');

/** The lists of addresses that Proxmox makes for its firewall, by their names in the kernel. */
const managementList = /^ipset PVEFW-\d+-management-v[46]$/;
export const describeSource = (source: string) =>
  managementList.test(source) ? "the management addresses of Proxmox's firewall" : source;

/** The machine has a public IPv6 address and SSH listens there, but no other machine tried it. */
function isIpv6Silent({ audit, outside, publicAddresses, isOnlyFromOutside }: Subject): boolean {
  const isIpv6 = ({ family }: { family: AddressFamily }) => family === 'ipv6';
  if (isOnlyFromOutside || !('sections' in audit) || !publicAddresses.some(isIpv6) || outside.answers.some(isIpv6)) {
    return false;
  }
  const listening = readAuditCheck(audit, 'ssh.listening');
  return (
    'value' in listening &&
    listening.value.some(({ address, scope }) => isReachable(scope) && (address.includes(':') || address === '*'))
  );
}

export const isReachable = (scope: string) => scope !== 'loopback' && scope !== 'tailnet';

/**
 * That the SSH server of the system listens on port 22 follows from the finding that the internet reaches it there. Any other program on that
 * port is a finding of its own.
 */
function isSaidByPublicSsh(subject: Subject, { port, processes }: AuditValue<'ssh.listening'>[number]): boolean {
  return (
    subject.isPort22Said &&
    port === defaultSshPort &&
    processes.some(({ unit }) => ownSshUnits.includes(unit ?? '')) &&
    processes.every(({ executable }) => ownServerPrograms.some((program) => program === executable))
  );
}

export const judgeSshListening: Judge = (subject) => {
  const evidence = new Evidence(subject);
  const expected = listExpectedPorts(subject, evidence);
  const listening = evidence.read('ssh.listening') ?? [];
  const atNextStart = evidence.read('ssh.at_next_start') ?? [];
  const isOwnPort = (port: number) => expected.includes(port);
  const now = listening.filter(({ port, scope }) => !isOwnPort(port) && isReachable(scope));
  const later = atNextStart.flatMap(({ unit, ports }) =>
    ports
      .filter((port) => !isOwnPort(port) && !now.some((entry) => entry.port === port))
      .map((port) => ({ unit, port })),
  );
  if (now.length > 0 && later.length === 0 && now.every((entry) => isSaidByPublicSsh(subject, entry))) return null;
  // Only for the text, so what cannot be read is no problem of this check.
  const forText = new Evidence(subject);
  const settings = forText.readIfPresent('ssh.settings');
  const isOwnServer = ({ port, processes }: AuditValue<'ssh.listening'>[number]) =>
    settings !== null &&
    typeof settings === 'object' &&
    settings.port.includes(port) &&
    processes.length > 0 &&
    processes.every(({ executable }) => ownServerPrograms.some((program) => program === executable));
  const common = { expected: `Only ${listPorts(expected)}`, severity: 'critical' } as const;
  return evidence.found([
    ...now.map((entry) => ({
      ...common,
      id: portId('tcp', entry.port),
      value: `${sshListensOn}${entry.port}`,
      meaning: isOwnServer(entry)
        ? describeOwnServer(entry.port, subject)
        : `An SSH server that Fleet did not set up is a second way in, with its own settings. Program: ${describePrograms(entry.processes)}.`,
    })),
    ...later.map(({ port, unit }) => ({
      ...common,
      id: portId('tcp', port),
      value: `${sshListensOn}${port} after the next start`,
      meaning: `${showText(unit)} starts with the machine and opens this port.`,
    })),
  ]);
};

/** systemd holds the port where `ssh.socket` starts the server. */
const ownServerPrograms: readonly string[] = ['/usr/sbin/sshd', '/usr/lib/systemd/systemd'];

function describeOwnServer(port: number, { machine, publicSsh }: Pick<Subject, 'machine' | 'publicSsh'>) {
  if (port !== defaultSshPort) return "The machine's own SSH server is set to listen on this port too.";
  // Not from the mark on the machine, which somebody who broke in can take away.
  if (publicSsh === 'closed_before')
    return "The machine's own SSH server listens on this port, although public SSH was closed.";
  if (!isSetUpByFleet(machine)) return "The machine's own SSH server also listens on this port.";
  return `The machine's own SSH server also listens on this port. Fleet's setup leaves it open until public SSH is closed. ${
    machine.isCentral
      ? 'To close it, run install.sh with --lockdown'
      : "To close it, use Close public SSH on the machine's page"
  }.`;
}

const describePrograms = (processes: AuditValue<'ssh.listening'>[number]['processes']) =>
  [...new Set(processes.map(({ executable, program }) => showText(executable ?? program ?? 'unknown')))].join(', ') ||
  'unknown';

const loginOptions = {
  permitrootlogin: {
    id: 'root',
    text: 'Login as root',
    meaning: 'Anyone with a key for root has full control of the machine immediately.',
  },
  passwordauthentication: {
    id: 'password',
    text: 'Login with a password',
    meaning: 'Passwords can be guessed, and bots try this constantly.',
  },
  kbdinteractiveauthentication: {
    id: 'keyboard',
    text: 'Login with a typed answer',
    meaning: 'This is another way to log in with a password.',
  },
  permitemptypasswords: {
    id: 'empty',
    text: 'Login with an empty password',
    meaning: 'A user without a password can then log in without any credentials.',
  },
} as const;
type LoginOption = keyof typeof loginOptions;
const isLoginOption = (name: string): name is LoginOption => Object.hasOwn(loginOptions, name);

const nodeRootValues = ['no', 'prohibit-password', 'without-password', 'forced-commands-only'];

export const judgeSshLogins: Judge = (subject) => {
  const evidence = new Evidence(subject);
  // Nodes of a cluster log in to each other as root with a key.
  const isRight = (option: LoginOption, value: string) =>
    option === 'permitrootlogin' && isProxmoxNode(subject.roleCode) ? nodeRootValues.includes(value) : value === 'no';
  const items: ObservedItem[] = [];
  const settings = evidence.read('ssh.settings');
  if (settings) {
    for (const [option, { id, text, meaning }] of Object.entries(loginOptions)) {
      const value = settings[option as LoginOption];
      if (isRight(option as LoginOption, value)) continue;
      items.push({
        id: makeId('login', id),
        value: `${text}: ${showText(value)}`,
        expected: 'no',
        severity: 'critical',
        meaning,
      });
    }
  }
  for (const { file, condition, settings: changed } of evidence.read('ssh.match_blocks') ?? []) {
    for (const [name, value] of Object.entries(changed)) {
      const option = name.toLowerCase();
      const text = Array.isArray(value) ? value.join(' ') : String(value);
      if (!isLoginOption(option) || isRight(option, text.toLowerCase())) continue;
      items.push({
        id: makeId('match', file, condition, option),
        value: `${loginOptions[option].text}: ${showText(text)}, for ${showText(condition)}`,
        expected: 'no',
        severity: 'critical',
        meaning: `${showText(file)} makes an exception to the machine's settings. ${loginOptions[option].meaning}`,
      });
    }
  }
  const start = evidence.readIfPresent('ssh.start');
  const startId = makeId('start');
  const options = start && typeof start === 'object' ? (start.options ?? '') : '';
  if (/(^|\s)-\w*[of]/.test(options)) {
    items.push({
      id: startId,
      value: `sshd starts with ${showText(options)}`,
      expected: 'no options',
      severity: 'critical',
      meaning:
        'Options given at startup override the settings files, so they can turn password or root logins on again.',
    });
  }
  return {
    ...evidence.found(items),
    // A machine can start its SSH server in another way, so this is no problem by itself.
    cannotTell: ({ id }) => id === startId && typeof start === 'string',
  };
};

const allUsers = 'every user';

export const judgeSshKeys: Judge = (subject) => {
  const evidence = new Evidence(subject);
  const { adminUser, adminFingerprints, fleetFingerprints } = subject;
  const files = evidence.read('ssh.authorized_keys') ?? [];
  const meaning = 'Anyone with this key can log in.';
  const advice = 'Someone may have broken in, so check the machine before you change anything.';
  const items = files.flatMap(({ user, path, keys, invalid_lines: invalidLines }): ObservedItem[] => {
    const who = user === null ? allUsers : showText(user);
    const isOfAdmin = user !== null && user === adminUser;
    return [
      ...keys
        // The key that Fleet left with another user has a check of its own.
        .filter(({ fingerprint }) => isOfAdmin || !fleetFingerprints.has(fingerprint))
        .map(({ type, fingerprint, comment, options }): ObservedItem => {
          const isFleets = isOfAdmin && (fleetFingerprints.has(fingerprint) || adminFingerprints.has(fingerprint));
          return {
            id: makeId('key', path, fingerprint),
            value: [
              `${who}: ${showText(type)} ${showText(fingerprint)}`,
              ...(options.length > 0 ? [`options ${showText([...options].sort().join(', '))}`] : []),
            ].join(', '),
            expected: null,
            severity: 'critical',
            meaning: `${comment ? `The comment of the key is "${showText(comment)}". ` : ''}It is in ${showText(path)}. ${meaning}`,
            advice,
            ...(isFleets && { origin: 'fleet' as const }),
          };
        }),
      ...(invalidLines.length > 0
        ? [
            {
              id: makeId('lines', path),
              value: `${who}: ${invalidLines.length} lines that are no key`,
              expected: null,
              severity: 'critical' as const,
              meaning: `Fleet cannot read them in ${showText(path)}. The SSH server may understand more than Fleet does. ${meaning}`,
              advice,
            },
          ]
        : []),
    ];
  });
  const settings = evidence.read('ssh.settings');
  const otherSources = [
    { id: 'command', setting: settings?.authorizedkeyscommand, text: 'keys come from the command' },
    { id: 'authorities', setting: settings?.trustedusercakeys, text: 'keys are trusted when signed by those in' },
  ];
  for (const { id, setting, text } of otherSources) {
    if (typeof setting !== 'string' || setting === 'none') continue;
    items.push({
      id: makeId(id),
      value: `${allUsers}: ${text} ${showText(setting)}`,
      expected: null,
      severity: 'critical',
      meaning: `Fleet cannot see which keys these are. ${meaning}`,
      advice,
    });
  }
  return evidence.found(items);
};

export const judgeSetupKey: Judge = (subject) => {
  const evidence = new Evidence(subject);
  const { adminUser, fleetFingerprints, roleCode } = subject;
  const files = evidence.read('ssh.authorized_keys') ?? [];
  const left = files.flatMap(({ user, path, keys }) =>
    user === adminUser
      ? []
      : keys.filter(({ fingerprint }) => fleetFingerprints.has(fingerprint)).map(() => ({ user, path })),
  );
  return evidence.found(
    left
      // Without another user the first login of a node stays the only one.
      .filter(({ user }) => !(isProxmoxNode(roleCode) && user === rootUser && !adminUser))
      .map(({ user, path }) => {
        const who = user === null ? allUsers : showText(user);
        return {
          id: makeId('setup_key', user ?? '', path),
          value: `Fleet's key still lets ${who} in`,
          expected: 'Removed',
          severity: 'critical' as const,
          meaning:
            `It is in ${showText(path)}. It stays there after the first login of a setup if the setup could not remove it. If no setup started with ${who}, ` +
            `someone else put it there. Fleet logs in as ${adminUser ?? 'your user'} and does not need it there.`,
        };
      }),
  );
};

/** For the look from outside. */
export function listPortsWithSsh(audit: Audit): number[] {
  const listening = readAuditCheck(audit, 'ssh.listening');
  if (!('value' in listening)) return [];
  return listening.value.filter(({ scope }) => isReachable(scope)).map(({ port }) => port);
}
