/** The pages that are entries of the menu by themselves, by their address. A text names one as "the Domains page". */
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
  '/settings/general': 'General',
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

/** In the order of the page. A text names one as "the Storage tab". */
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

const fleetHostPage = '/machines/fleet-host';

type PagePath = keyof typeof mainPages | keyof typeof settingsPages | typeof fleetHostPage;

/** `tab` is on the page of the machine that the text is about. The text itself does not say which one that is. */
export type PageReference = { path: PagePath } | { tab: MachineTab };

interface Phrase {
  /** What has to stand before or after the name, and is not part of the link. */
  before?: string;
  name: string;
  after?: string;
  /** Null for a page of an outside service, which must never lead to a page of Fleet. */
  reference: PageReference | null;
}

const entriesOf = <Key extends string>(names: Readonly<Record<Key, string>>) =>
  Object.entries(names) as [Key, string][];

const pages = [...entriesOf(mainPages), ...entriesOf(settingsPages)];
const tabs = entriesOf(machineTabNames);

// The first phrase that fits counts, so "the Updates page" is the one of the menu and not the one of Settings.
const phrases: readonly Phrase[] = [
  { name: 'Settings > API Tokens', reference: null },
  ...entriesOf(settingsPages).map(([path, name]) => ({ name: `Settings > ${name}`, reference: { path } })),
  ...pages.map(([path, name]) => ({ name, after: ' page', reference: { path } })),
  ...tabs.map(([tab, name]) => ({ name, after: ' tab', reference: { tab } })),
  { name: 'Register the Fleet host', after: ' page', reference: { path: fleetHostPage } },
  { name: "machine's page", reference: { tab: 'overview' } },
  { name: 'public SSH finding', reference: { tab: 'checks' } },
  // The order of words before version 0.3. Texts that were saved then, such as the notes of jobs, still have it.
  ...pages.map(([path, name]) => ({ before: 'page ', name, reference: { path } })),
  ...tabs.map(([tab, name]) => ({ before: 'tab ', name, reference: { tab } })),
  { before: 'from ', name: machineTabNames.jobs, reference: { tab: 'jobs' } },
  { before: 'under ', name: machineTabNames.addresses, reference: { tab: 'addresses' } },
  { before: 'under ', name: machineTabNames.hardware, reference: { tab: 'hardware' } },
  { name: 'page of the machine', reference: { tab: 'overview' } },
  { name: 'finding about public SSH', reference: { tab: 'checks' } },
];

const wordingOf = ({ before = '', name, after = '' }: Phrase) => before + name + after;

// No phrase has a character with a meaning in a regular expression.
const anyPhrase = new RegExp(`\\b(?:${phrases.map(wordingOf).join('|')})(?![\\w-])`, 'g');

export interface TextPart {
  text: string;
  reference: PageReference | null;
}

/** Cuts a text at the pages that it names. The parts together are the text again, unchanged. */
export function splitPageReferences(text: string): TextPart[] {
  const parts: TextPart[] = [];
  let end = 0;
  for (const { 0: found, index } of text.matchAll(anyPhrase)) {
    const phrase = phrases.find((entry) => wordingOf(entry) === found);
    if (!phrase?.reference) continue;
    const start = index + (phrase.before?.length ?? 0);
    if (start > end) parts.push({ text: text.slice(end, start), reference: null });
    parts.push({ text: phrase.name, reference: phrase.reference });
    end = start + phrase.name.length;
  }
  if (end < text.length) parts.push({ text: text.slice(end), reference: null });
  return parts;
}
