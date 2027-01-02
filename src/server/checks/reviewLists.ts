import { eq } from 'drizzle-orm';
import type { CheckKey, ShownCheck } from '../../shared';
import type { Reader } from '../database/connection';
import { event, type checkResult, type expectedState } from '../database/schema';
import { needsReview } from './checkActions';
import { readActual, readExpected, type Actual, type ExpectedItem } from './compare';
import { markOf } from './observation';
import { sayFromOutside } from './findingText';
import { isRuleOfUfw } from './orderOfRules';
import { rootUser } from '../ssh/access';

type ResultRow = typeof checkResult.$inferSelect;
type ExpectedRow = typeof expectedState.$inferSelect;
type Item = Pick<ExpectedItem, 'id' | 'value'>;

/** Who can get in and become root. The setup expects what it found here, but the owner has to look at what Fleet did not put there. */
const accessKeys: readonly CheckKey[] = ['ssh_keys', 'accounts_logins', 'accounts_sudo'];

const systemFolder = String.raw`(?:/usr)?(?:/local)?/s?bin|/snap/bin`;
/**
 * On every Debian and Ubuntu: root, the user that Debian makes without a password, and the rules of the package sudo. Each is the whole
 * line, because a longer one can give rights to somebody else too.
 */
const builtIn: readonly RegExp[] = [
  /^root, number 0, with(?:out)? a password$/,
  /^sync, number 4, without a password$/,
  /^\/etc\/sudoers: (?:root|%sudo|%admin) ALL=\(ALL(?::ALL)?\) ALL$/,
  // Root is root already.
  /^\/etc\/sudoers\.d\/90-cloud-init-users: root ALL=\(ALL\) NOPASSWD:ALL$/,
  /^\/etc\/sudoers: Defaults (?:env_reset|mail_badpass|use_pty)$/,
  new RegExp(`^/etc/sudoers: Defaults secure_path="(?:${systemFolder})(?::(?:${systemFolder}))*"$`),
];
const isForOwner = ({ origin, value }: ExpectedItem) =>
  origin === undefined && !builtIn.some((pattern) => pattern.test(value));

/** Users, keys and rights that Fleet did not make, also in a list that nobody could read completely. */
export const isForeignAccess = (key: CheckKey, item: ExpectedItem) => accessKeys.includes(key) && isForOwner(item);

/** What the setup marks for the owner. */
export const markForReview = (key: CheckKey, item: ExpectedItem): ExpectedItem =>
  isForeignAccess(key, item) ? { ...item, review: 'needed' } : item;
/** What a job of Fleet or the owner brought. */
export const markReviewed = (key: CheckKey, item: ExpectedItem): ExpectedItem =>
  accessKeys.includes(key) ? { ...item, review: 'done' } : item;

/** The machines that a setup of Fleet made ready. */
export const readSetUpMachines = (database: Reader): ReadonlySet<string | null> =>
  new Set(
    database
      .select({ machineId: event.machineId })
      .from(event)
      .where(eq(event.type, 'machine_set_up'))
      .all()
      .map(({ machineId }) => machineId),
  );

/**
 * A setup by 0.3.0 marked nothing. There the reason of the owner for one thing became that of the whole list, so it does not say that the
 * owner saw the rest.
 */
const isUnmarked = (row: ExpectedRow, items: readonly ExpectedItem[]) =>
  (row.setBy === 'owner' || row.reason === null) && items.every(({ review }) => review === undefined);

/** The expected items, each with whether the owner still has to look at it. */
export function readWithReview(
  key: CheckKey,
  row: ExpectedRow | undefined,
  setUpMachines: ReadonlySet<string | null>,
): ExpectedItem[] | null {
  const items = readExpected(row);
  if (!row || !items || !setUpMachines.has(row.machineId) || !isUnmarked(row, items)) return items;
  return items.map((item) => markForReview(key, item));
}

/** What the owner has to look at: the whole list, or only what the setup found beside its own work. Null for nothing. */
export function findItemsToReview(
  key: CheckKey,
  actual: Actual,
  row: ExpectedRow | undefined,
  setUpMachines: ReadonlySet<string | null>,
): ExpectedItem[] | null {
  if (needsReview(actual)) return actual.items;
  const items = actual.isReviewed
    ? (readWithReview(key, row, setUpMachines) ?? []).filter(({ review }) => review === 'needed')
    : [];
  return items.length > 0 ? items : null;
}

/** Stands for a whole list, so that nothing can be added to it while the owner reads it. */
export const markOfList = (items: readonly Item[]) =>
  markOf(
    'list',
    JSON.stringify([
      items.map(({ id, value }) => [id, value]).sort(([first = ''], [second = '']) => (first < second ? -1 : 1)),
      // The first rule of a firewall that fits counts, so their order is a part of what was seen.
      items.filter(isRuleOfUfw).map(({ value }) => value),
    ]),
  );
export const markOfItem = ({ id, value }: Item) => markOf(id, value);

const cloudInitFile = '/etc/sudoers.d/90-cloud-init-users: ';
const userOfLine: Partial<Record<CheckKey, RegExp>> = {
  ssh_keys: /^(.+?): /,
  accounts_logins: /^(.+?), number /,
  accounts_sudo: /^(?:\/.*?: )?(\S+)/,
};
const findUser = (key: CheckKey, value: string) => userOfLine[key]?.exec(value)?.[1];

/** Where the lines of one machine come from, as far as its other lists and the setups tell. */
export function readOrigins(rows: readonly ResultRow[], firstLogins: readonly string[]) {
  const valuesOf = (key: CheckKey) =>
    rows.filter(({ checkKey }) => checkKey === key).flatMap((row) => readActual(row).items.map(({ value }) => value));
  const usersOf = (key: CheckKey, values: string[]) => new Set(values.map((value) => findUser(key, value)));
  const rules = valuesOf('accounts_sudo');
  const ofCloudInit = usersOf(
    'accounts_sudo',
    rules.filter((value) => value.startsWith(cloudInitFile)),
  );
  const withoutPassword = usersOf(
    'accounts_sudo',
    rules.filter((value) => /NOPASSWD:\s*ALL\b/.test(value)),
  );
  const withKey = usersOf('ssh_keys', valuesOf('ssh_keys'));
  // Fleet logs in as this one, so it is no initial user that can be turned off.
  const ofFleet = new Set(
    accessKeys.flatMap((key) =>
      rows
        .filter(({ checkKey }) => checkKey === key)
        .flatMap((row) => readActual(row).items.filter(({ origin }) => origin !== undefined))
        .map(({ value }) => findUser(key, value)),
    ),
  );
  return (key: CheckKey, { value, origin }: Item & Pick<ExpectedItem, 'origin'>): string | null => {
    const user = findUser(key, value);
    if (!accessKeys.includes(key) || user === undefined || user === rootUser) return null;
    if (origin !== undefined) return 'Fleet set this up.';
    const hints = [
      ...(ofCloudInit.has(user)
        ? [`cloud-init, which sets up new machines for the provider, created the user ${user}.`]
        : []),
      ...(withKey.has(user) && withoutPassword.has(user)
        ? [`${user} can log in with an SSH key and become root without a password.`]
        : []),
      ...(firstLogins.includes(user) && !ofFleet.has(user)
        ? [`${user} is the initial user that the setup logged in with. You can turn it off on the Overview tab.`]
        : []),
    ];
    return hints.join(' ') || null;
  };
}

export const describeReview = (
  key: CheckKey,
  items: readonly Item[],
  describeOrigin: (item: Item) => string | null,
  isAfterSetup: boolean,
): NonNullable<ShownCheck['review']> => ({
  lines: items.map((item) => ({
    text: sayFromOutside(key, item.value),
    hint: describeOrigin(item),
    mark: markOfItem(item),
  })),
  mark: markOfList(items),
  isAfterSetup,
});
