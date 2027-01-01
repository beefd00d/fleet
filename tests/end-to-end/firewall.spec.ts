import type { Page } from '@playwright/test';
import { eq } from 'drizzle-orm';
import { saveResults } from '../../src/server/checks/saveResults';
import { readSubject } from '../../src/server/checks/subject';
import type { Database } from '../../src/server/database/connection';
import { location, machine, machineAddress, role, sshAccess } from '../../src/server/database/schema';
import { saveAudit } from '../../src/server/detection/savedAudit';
import { saveJobParameters } from '../../src/server/jobs/jobParameters';
import { parseWorkerSettings } from '../../src/server/settings';
import { parseAudit } from '../../src/shared';
import { succeeded, type Step } from '../../src/worker/jobContext';
import { firewallReader } from '../../src/worker/readMachine/readers/firewall';
import { createFullAudit, valueOf } from '../systemAudit';
import {
  expect,
  expectCardsToHoldTheirContent,
  expectNoSidewaysScrolling,
  expectReadableText,
  openPage,
  takeScreenshot,
  test,
} from './helpers';
import { done, work } from './playWorker';

const settings = parseWorkerSettings({ NODE_ENV: 'test', FLEET_DATA_DIRECTORY: '/nowhere', FLEET_ADMIN_USER: 'alex' });
const outside = { answers: [], problems: [], notChecked: [] };
const ownerRule = {
  family: 'ipv4',
  action: 'allow',
  direction: 'in',
  protocol: 'tcp',
  to_address: '0.0.0.0/0',
  to_port: '8080',
  to_application: null,
  from_address: '203.0.113.0/24',
  from_port: 'any',
  from_application: null,
  interface_in: null,
  interface_out: null,
  log: null,
  comment: 'fleet owner',
};

/** `atlas` has a rule of the owner and a new user, `cobalt` is the central machine, and `granite` has its firewall off. */
function addMachines(database: Database) {
  const place = database.update(location).set({ inUse: true }).where(eq(location.unlocode, 'US NYC')).returning().get();
  const primaryRoleId = database.select().from(role).where(eq(role.code, 'app')).get()?.id;
  const audit = createFullAudit();
  valueOf<{ rules: object[] }>(audit, 'firewall.ufw_rules').rules.push(ownerRule, {
    ...ownerRule,
    to_port: '3306',
    comment: 'a comment that somebody made much longer than any table has room for, $(id)',
  });
  const save = (target: typeof machine.$inferSelect, isSetUp: boolean) => {
    const parsed = parseAudit(audit);
    if (!parsed) throw new Error('The recording has another form');
    const seenAt = new Date();
    parsed.generated_at = seenAt.toISOString();
    database.transaction((transaction) => {
      saveAudit(transaction, target.id, parsed, seenAt);
      firewallReader.read(transaction, { machine: target, audit: parsed, seenAt, outside, settings });
      const subject = readSubject(transaction, settings, { machine: target, audit: parsed, outside, now: seenAt });
      saveResults(transaction, subject, { isSetUp });
    });
  };
  const [atlas, cobalt, granite] = ['atlas', 'cobalt', 'granite'].map((name, index) =>
    database
      .insert(machine)
      .values({
        name,
        kind: 'vps',
        lifecycle: 'active',
        manageLevel: 'manage',
        isCentral: name === 'cobalt',
        primaryRoleId,
        locationId: place.id,
        sequence: index + 1,
        identifier: `app0${index + 1}.nyc`,
      })
      .returning()
      .get(),
  );
  if (!atlas || !cobalt || !granite) throw new Error('No machines');
  database
    .insert(machineAddress)
    .values({
      machineId: atlas.id,
      address: '100.64.0.9',
      family: 'ipv4',
      scope: 'tailnet',
      source: 'detected',
      firstSeenAt: new Date(),
    })
    .run();
  database
    .insert(sshAccess)
    .values({
      machineId: atlas.id,
      host: '100.64.0.9',
      port: 5822,
      username: 'alex',
      method: 'fleet_key',
      hostKey: 'ssh-ed25519 AAAAexample',
      status: 'working',
    })
    .run();
  save(atlas, true);
  const ofAtlas = structuredClone(audit.sections);
  const shield = { ...ownerRule, from_address: '0.0.0.0/0', comment: '' };
  const ofCobalt = valueOf<{ rules: (typeof shield)[] }>(audit, 'firewall.ufw_rules');
  ofCobalt.rules = [
    { ...shield, action: 'deny', to_port: '5822' },
    ...ofCobalt.rules.filter(({ to_port }) => !['22', '5822'].includes(to_port)),
    { ...shield, to_port: '5000:6000' },
  ];
  for (const [family, loaded] of Object.entries(
    valueOf<Record<string, { rules: string[] }>>(audit, 'firewall.ufw_loaded'),
  )) {
    loaded.rules = loaded.rules.filter((rule) => !/--dport (22|5822) /.test(rule));
    if (family === 'ipv4') {
      loaded.rules.unshift('-A ufw-user-input -p tcp -m tcp --dport 5822 -j DROP');
      loaded.rules.push('-A ufw-user-input -p tcp -m multiport --dports 5000:6000 -j ACCEPT');
    }
  }
  const openings = valueOf<object[]>(audit, 'firewall.ssh_openings');
  openings.splice(0, openings.length, {
    family: 'ipv4',
    rule: '-A ufw-user-input -p tcp -m multiport --dports 5000:6000 -j ACCEPT',
    source: null,
    ports: [5822],
  });
  valueOf<{ locked_down: boolean }>(audit, 'recovery.lockdown').locked_down = true;
  save(cobalt, true);
  audit.sections = ofAtlas;
  valueOf<object[]>(audit, 'accounts.login_users').push({
    name: 'mallory',
    user_id: 1001,
    group_id: 1001,
    home: '/home/mallory',
    shell: '/bin/bash',
    password: 'set',
  });
  save(atlas, false);
  for (const family of Object.values(valueOf<Record<string, { active: boolean }>>(audit, 'firewall.ufw_loaded'))) {
    family.active = false;
  }
  save(granite, true);
}

const start = { installer: true, prepare: addMachines, environment: { FLEET_ADMIN_USER: 'alex' } };

async function openTab(page: Page, address: string, name: string, tab: string) {
  await openPage(page, address);
  await page.getByRole('link', { name, exact: true }).locator('visible=true').click();
  await page.getByRole('tab', { name: tab }).click();
}

const showChanges =
  (changes: string[], notes: string[]): Step =>
  ({ database, job }) => {
    database.transaction((transaction) =>
      saveJobParameters(transaction, job.id, { preview: { changes, notes, hash: 'example' } }),
    );
    return Promise.resolve(succeeded);
  };

test('shows the rules beside the ports, and changes a rule only after it was shown', async ({
  page,
  startOwnFleet,
}) => {
  const { address, dataDirectory } = await startOwnFleet(start);
  await openTab(page, address, 'atlas', 'Firewall');
  const rules = page.getByRole('region', { name: 'Rules' });
  const own = rules.getByRole('listitem').filter({ hasText: '8080' });
  await expect(own).toContainText('Allows TCP port 8080 from 203.0.113.0/24');
  await expect(own).toContainText('Not used by any program');
  await expect(rules.getByRole('listitem').filter({ hasText: "Fleet's setup needs this rule" }).first()).toBeVisible();
  await expect(page.getByRole('region', { name: 'Listening ports' })).toContainText('/usr/sbin/sshd');
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
  await expectReadableText(page);
  await takeScreenshot(page, 'firewall');

  await own.getByRole('button', { name: 'Edit' }).click();
  const form = page.getByRole('dialog', { name: 'Edit the rule' });
  await expect(form.getByLabel('Port')).toHaveValue('8080');
  await form.getByLabel('Port').fill('80; reboot');
  await form.getByRole('button', { name: 'Preview the change' }).click();
  await expect(form.getByText('Enter a port such as 8080')).toBeVisible();
  await form.getByLabel('Port').fill('8081');
  await takeScreenshot(page, 'firewall-rule');
  await form.getByRole('button', { name: 'Preview the change' }).click();

  const preview = page.getByRole('dialog', { name: 'Change the firewall' });
  await expect(preview).toContainText('Nothing has been changed yet');
  await expect(preview.getByRole('button', { name: 'Make this change' })).toBeDisabled();
  await work(dataDirectory, {
    preview_change: showChanges(['Removes the rule for 8080', 'Adds the rule for 8081'], ['The machine undoes it']),
  });
  await expect(preview).toContainText('Adds the rule for 8081');
  await takeScreenshot(page, 'firewall-preview');
  await preview.getByRole('button', { name: 'Make this change' }).click();
  await expect(page).toHaveURL(/\/jobs\//);
  await work(dataDirectory, { change_firewall: done });
  await expect(page.getByText('Done').first()).toBeVisible();
});

test('Fix it shows what it would do, and changes nothing when there is nothing to do', async ({
  page,
  startOwnFleet,
}) => {
  const { address, dataDirectory } = await startOwnFleet(start);
  await openPage(page, `${address}/checks`);
  const finding = page
    .getByRole('list', { name: 'Not as expected' })
    .getByRole('listitem')
    .filter({ hasText: 'mallory' })
    .last();
  await finding.getByRole('button', { name: 'Fix it' }).click();
  const preview = page.getByRole('dialog');
  await expect(preview).toContainText('Nothing has been changed yet');
  await work(dataDirectory, { preview_change: showChanges([], ['The user mallory no longer exists on this machine']) });
  await expect(preview).toContainText('The user mallory no longer exists');
  await expect(preview.getByRole('button', { name: 'Make this change' })).toBeDisabled();
  await preview.getByRole('button', { name: 'Cancel' }).click();
  await expect(preview).toBeHidden();

  await finding.getByRole('button', { name: 'Fix it' }).click();
  await expect(preview).toContainText('Nothing has been changed yet');
  await work(dataDirectory, {
    preview_change: showChanges(['Locks the user mallory', 'Writes a file\n- old line\n+ new line'], []),
  });
  await expect(preview).toContainText('+ new line');
  await takeScreenshot(page, 'fix-preview');
  await preview.getByRole('button', { name: 'Make this change' }).click();
  await expect(page).toHaveURL(/\/jobs\//);
});

test('shows only commands for the central machine, and a firewall that is off on the dashboard', async ({
  page,
  startOwnFleet,
}) => {
  const { address } = await startOwnFleet(start);
  await openPage(page, address);
  await expect(page.getByText('Firewall').locator('visible=true').first()).toBeVisible();
  await openTab(page, address, 'cobalt', 'Firewall');
  await page.getByRole('button', { name: 'Add a rule' }).click();
  const form = page.getByRole('dialog', { name: 'Add a rule' });
  await form.getByLabel('Port').fill('8080');
  await form.getByRole('button', { name: 'Show the command' }).click();
  await expect(page.getByRole('dialog', { name: 'Change the firewall' })).toContainText(
    "sudo ufw allow proto tcp from any to any port 8080 comment 'fleet owner'",
  );
  await openTab(page, address, 'cobalt', 'Firewall');
  const rules = page.getByRole('region', { name: 'Rules' }).getByRole('listitem');
  const answer = page.getByRole('dialog', { name: 'Change the firewall' });
  await rules.filter({ hasText: 'Drops TCP port 5822' }).getByRole('button', { name: 'Remove' }).click();
  await expect(answer).toContainText('port 5822 for SSH would be open to the internet again');
  await expect(answer).toContainText('port 5000:6000');
  await expect(answer).not.toContainText('sudo');
  await expectNoSidewaysScrolling(page);
  await answer.getByRole('button', { name: 'Close' }).click();
  await rules.filter({ hasText: '5000 to 6000' }).getByRole('button', { name: 'Remove' }).click();
  await expect(answer).toContainText('sudo ufw delete <number>');
  await expect(answer).toContainText('Delete only the rule that "Allows TCP port 5000 to 6000');
  await openTab(page, address, 'granite', 'Firewall');
  await expect(page.getByText('The firewall is off', { exact: true })).toBeVisible();
});
