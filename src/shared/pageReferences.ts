/** The pages that are entries of the menu by themselves, by their address. A text names one as "the page Domains". */
export const mainPages = {
  '/checks': 'Checks',
  '/services': 'Services',
  '/uptime': 'Uptime',
  '/domains': 'Domains',
  '/updates': 'Updates',
  '/discovered': 'Discovered',
  '/guides': 'Guides',
} as const;

/** In the order of the menu. A text names one as "Settings > Backups". */
export const settingsPages = {
  '/settings/setup': 'Setup',
  '/settings/updates': 'Updates',
  '/settings/backups': 'Backups',
  '/settings/integrations': 'Integrations',
  '/settings/checks': 'Checks',
  '/settings/schedules': 'Schedules',
  '/settings/notifications': 'Notifications',
  '/settings/health': 'Health limits',
  '/settings/benchmarks': 'Benchmarks',
  '/settings/diagnostics': 'Diagnostics',
} as const;

/** In the order of the page. A text names one as "the tab Storage". */
export const machineTabNames = {
  overview: 'Overview',
  services: 'Services',
  errors: 'Errors',
  truenas: 'TrueNAS',
  checks: 'Checks',
  firewall: 'Firewall',
  updates: 'Updates',
  system: 'System',
  hardware: 'Hardware',
  storage: 'Storage',
  uptime: 'Uptime',
  benchmarks: 'Benchmarks',
  usage: 'Usage',
  costs: 'Costs',
  addresses: 'Addresses',
  disks: 'Disks',
  guests: 'Guests',
  schedules: 'Schedules',
  jobs: 'Jobs',
  events: 'Events',
} as const;

export type MachineTab = keyof typeof machineTabNames;
export const machineTabs = Object.keys(machineTabNames) as MachineTab[];

type PagePath = keyof typeof mainPages | keyof typeof settingsPages;

/** `tab` is on the page of the machine that the text is about. The text itself does not say which one that is. */
export type PageReference = { path: PagePath } | { tab: MachineTab };

interface Phrase {
  /** What has to stand before the name, and is not part of the link. */
  before: string;
  name: string;
  /** Null for a page of an outside service, which must never lead to a page of Fleet. */
  reference: PageReference | null;
}

const entriesOf = <Key extends string>(names: Readonly<Record<Key, string>>) =>
  Object.entries(names) as [Key, string][];

// The first phrase that fits counts, so "the page Updates" is the one of the menu and not the one of Settings.
const phrases: readonly Phrase[] = [
  { before: '', name: 'Settings > API Tokens', reference: null },
  ...entriesOf(settingsPages).map(([path, name]) => ({ before: '', name: `Settings > ${name}`, reference: { path } })),
  ...[...entriesOf(mainPages), ...entriesOf(settingsPages)].map(([path, name]) => ({
    before: 'page ',
    name,
    reference: { path },
  })),
  ...entriesOf(machineTabNames).map(([tab, name]) => ({ before: 'tab ', name, reference: { tab } })),
  { before: 'from ', name: machineTabNames.jobs, reference: { tab: 'jobs' } },
  { before: 'under ', name: machineTabNames.addresses, reference: { tab: 'addresses' } },
  { before: 'under ', name: machineTabNames.hardware, reference: { tab: 'hardware' } },
  { before: '', name: 'page of the machine', reference: { tab: 'overview' } },
  { before: '', name: 'finding about public SSH', reference: { tab: 'checks' } },
];

// No phrase has a character with a meaning in a regular expression.
const anyPhrase = new RegExp(`\\b(?:${phrases.map(({ before, name }) => before + name).join('|')})(?![\\w-])`, 'g');

export interface TextPart {
  text: string;
  reference: PageReference | null;
}

/** Cuts a text at the pages that it names. The parts together are the text again, unchanged. */
export function splitPageReferences(text: string): TextPart[] {
  const parts: TextPart[] = [];
  let end = 0;
  for (const { 0: found, index } of text.matchAll(anyPhrase)) {
    const phrase = phrases.find(({ before, name }) => before + name === found);
    if (!phrase?.reference) continue;
    const start = index + phrase.before.length;
    if (start > end) parts.push({ text: text.slice(end, start), reference: null });
    parts.push({ text: phrase.name, reference: phrase.reference });
    end = index + found.length;
  }
  if (end < text.length) parts.push({ text: text.slice(end), reference: null });
  return parts;
}
