import type { Page } from '@playwright/test';
import { openDatabase } from '../../src/server/database/connection';
import { notify } from '../../src/server/notifications/notify';
import { databaseFileIn } from '../../src/server/settings';
import { answerWith, exampleDiscordAddress, startReceiver, type Receiver } from '../receiver';
import {
  expect,
  expectCardsToHoldTheirContent,
  expectNoSidewaysScrolling,
  expectReadableText,
  openPage,
  takeScreenshot,
  test,
} from './helpers';

let receiver: Receiver;
test.beforeEach(async () => {
  receiver = await startReceiver();
});
test.afterEach(() => receiver.stop());

const environment = () => ({ FLEET_SECRET_KEY: 'a'.repeat(64), FLEET_DISCORD_ADDRESS: receiver.address });
const fieldOf = (page: Page, format: string) => page.getByTestId(format).getByRole('textbox');
const buttonOf = (page: Page, format: string, name: string) =>
  page.getByTestId(format).getByRole('button', { name, exact: true });
const testButton = 'Send a test message';

async function save(page: Page, format: string, address: string) {
  await fieldOf(page, format).fill(address);
  await buttonOf(page, format, 'Save').click();
}

test('addresses are saved, shown, tested, changed and removed', async ({ page, startOwnFleet }) => {
  const { address, dataDirectory, output } = await startOwnFleet({ environment: environment() });
  const settings = `${address}/settings/notifications`;
  await openPage(page, settings);
  await expect(page.getByText('Fleet sends no notifications until')).toBeVisible();
  await save(page, 'discord', 'https://example.dev/api/webhooks/1/x');
  await expect(page.getByText('Enter an address like https://discord.com')).toBeVisible();
  await expect(page.getByTestId('discord-state')).toHaveText('Not set');

  const addresses = {
    // Far longer than a phone is wide.
    webhook: `${receiver.address}/hook/very-secret-${'x'.repeat(300)}`,
    ntfy: `${receiver.address}/example-topic`,
    discord: exampleDiscordAddress,
  };
  for (const [format, entered] of Object.entries(addresses)) {
    await save(page, format, entered);
    await expect(page.getByTestId(`${format}-state`)).toHaveText('Not tested');
    await expect(buttonOf(page, format, 'Save')).toBeDisabled();
  }
  expect(receiver.received).toEqual([]);
  await openPage(page, settings);
  for (const [format, entered] of Object.entries(addresses)) {
    await expect(fieldOf(page, format)).toHaveValue(entered);
    await expect(buttonOf(page, format, 'Save')).toBeDisabled();
    await buttonOf(page, format, testButton).click();
    await expect(page.getByTestId(`${format}-state`)).toHaveText('Working');
  }
  expect(receiver.received.map(({ content }) => Object.keys(content))).toEqual([
    ['id', 'kind', 'severity', 'machine', 'title', 'body', 'createdAt'],
    ['topic', 'title', 'message', 'priority'],
    ['embeds', 'allowed_mentions'],
  ]);

  const database = openDatabase(databaseFileIn(dataDirectory));
  const title = 'SSH of atlas is public <img src=x>';
  notify(database, { dedupeKey: 'x', kind: 'finding', severity: 'critical', machineId: null, title, body: 'y' });
  database.$client.close();
  receiver.answer = answerWith(500);
  await buttonOf(page, 'ntfy', testButton).click();
  await expect(page.getByTestId('ntfy-state')).toHaveText('Needs attention');
  await openPage(page, settings);
  await expect(page.getByTestId('ntfy').getByText('The server responded with HTTP 500')).toBeVisible();
  await expect(page.getByTestId('messages').getByText(title)).toBeVisible();
  await expect(page.getByTestId('messages').getByText('Waiting')).toBeVisible();
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
  await expectReadableText(page);
  await takeScreenshot(page, 'notifications');

  // The tested address is the saved one, so what is typed has to be saved first.
  const edited = `${receiver.address}/hook/edited`;
  await fieldOf(page, 'webhook').fill(edited);
  await expect(buttonOf(page, 'webhook', testButton)).toBeDisabled();
  await expect(page.getByText('Save the address before you send a test message to it')).toBeVisible();
  await expectNoSidewaysScrolling(page);
  await buttonOf(page, 'webhook', 'Save').click();
  await expect(page.getByTestId('webhook-state')).toHaveText('Not tested');
  receiver.answer = answerWith(200);
  await buttonOf(page, 'webhook', testButton).click();
  await expect(page.getByTestId('webhook-state')).toHaveText('Working');
  expect(receiver.received.at(-1)?.path).toBe('/hook/edited');

  // What was typed goes too, and a new address can be saved at once.
  await fieldOf(page, 'webhook').fill(`${edited}-not-saved`);
  await buttonOf(page, 'webhook', 'Remove').click();
  await page.getByRole('tooltip').getByRole('button', { name: 'Remove' }).click();
  await expect(page.getByTestId('webhook-state')).toHaveText('Not set');
  await expect(fieldOf(page, 'webhook')).toHaveValue('');
  await expect(buttonOf(page, 'webhook', 'Save')).toBeDisabled();
  await expect(fieldOf(page, 'discord')).toHaveValue(exampleDiscordAddress);
  await save(page, 'webhook', edited);
  await expect(page.getByTestId('webhook-state')).toHaveText('Not tested');

  const answers: Promise<string>[] = [];
  page.on('response', (response) => answers.push(response.text().catch(() => '')));
  const documents: string[] = [];
  for (const path of [
    '/',
    '/checks',
    '/settings/general',
    '/settings/integrations',
    '/settings/schedules',
    '/settings/diagnostics',
  ]) {
    const opened = await openPage(page, `${address}${path}`);
    documents.push((await opened?.text()) ?? '');
  }
  for (const text of documents) expect(text).toContain('</html>');
  const elsewhere = [...documents, ...(await Promise.all(answers)), output()].join('\n');
  for (const secret of ['very-secret', 'hook/edited', 'example-topic', 'example-Token_1'])
    expect(elsewhere).not.toContain(secret);
});

test('an address is refused when another one was saved on another page', async ({ page, startOwnFleet }) => {
  const { address } = await startOwnFleet({ environment: environment() });
  const settings = `${address}/settings/notifications`;
  const other = await page.context().newPage();
  await openPage(page, settings);
  await openPage(other, settings);
  const first = `${receiver.address}/first`;
  await save(page, 'webhook', first);
  await expect(page.getByTestId('webhook-state')).toHaveText('Not tested');
  await save(other, 'webhook', `${receiver.address}/second`);
  await expect(other.getByText('This was changed after you opened the page')).toBeVisible();
  await openPage(other, settings);
  await expect(fieldOf(other, 'webhook')).toHaveValue(first);
  await other.close();
});
