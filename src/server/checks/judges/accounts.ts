import { Evidence, makeId, showText, type Judge, type ObservedItem } from '../observation';

const advice = 'Someone may have broken in, so check the machine before you change anything.';
const rootId = 0;
/** The file of the role `user` for the admin user. */
const fleetSudoFile = '/etc/sudoers.d/90-fleet';
const passwordTexts = {
  set: 'with a password',
  locked: 'without a password',
  empty: 'with an empty password',
  missing: 'without an entry for a password',
} as const;

export const judgeLogins: Judge = (subject) => {
  const evidence = new Evidence(subject);
  const users = evidence.read('accounts.login_users') ?? [];
  return evidence.found(
    users.map(({ name, user_id: userId, password, shell }): ObservedItem => {
      const isRoot = userId === rootId && name !== 'root';
      return {
        id: makeId('user', name),
        value: `${showText(name)}, number ${userId}, ${passwordTexts[password]}`,
        expected: null,
        severity: 'critical',
        meaning: `This user can log in, and gets ${showText(shell)}.${isRoot ? ' With user ID 0, it is root under another name.' : ''}`,
        advice,
        ...(name === subject.adminUser && { origin: 'fleet' as const }),
      };
    }),
  );
};

export const judgeSudo: Judge = (subject) => {
  const evidence = new Evidence(subject);
  const { adminUser } = subject;
  const groups = evidence.read('accounts.admin_groups') ?? {};
  const rules = evidence.read('accounts.sudo_rules') ?? [];
  return evidence.found([
    ...Object.entries(groups).flatMap(([group, members]) =>
      members.map((member) => ({
        id: makeId('group', group, member),
        value: `${showText(member)} is in the group ${showText(group)}`,
        expected: null,
        severity: 'critical' as const,
        meaning: 'Members of this group can become root.',
        advice,
        ...(member === adminUser && group === 'sudo' && { origin: 'fleet' as const }),
      })),
    ),
    ...rules.map(({ file, text, without_password: isFree }) => ({
      id: makeId('rule', file, text),
      value: `${showText(file)}: ${showText(text)}`,
      expected: null,
      severity: 'critical' as const,
      meaning: `This line decides who can become root${isFree ? ', and no password is required' : ''}.`,
      advice,
      ...(file === fleetSudoFile && text.startsWith(`${adminUser} `) && { origin: 'fleet' as const }),
    })),
  ]);
};
