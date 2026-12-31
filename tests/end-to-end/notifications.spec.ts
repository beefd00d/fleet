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

test('addresses are tested, saved, never shown and removed', async ({ page, startOwnFleet }) => {
  const { address, dataDirectory, output } = await startOwnFleet({
    environment: { FLEET_SECRET_KEY: 'a'.repeat(64), FLEET_DISCORD_ADDRESS: receiver.address },
  });
  await openPage(page, `${address}/settings/notifications`);
  await expect(page.getByText('Fleet sends no messages until')).toBeVisible();
  const secrets = [`${receiver.address}/hook/very-secret`, `${receiver.address}/example-topic`, exampleDiscordAddress];
  const enter = async (format: string, label: string, secret: string) => {
    const card = page.getByTestId(format);
    await card.getByLabel(`Address for ${label}`).fill(secret);
    await card.getByRole('button', { name: 'Test and save' }).click();
  };
  await enter('discord', 'Discord', 'https://example.dev/api/webhooks/1/x');
  await expect(page.getByText('Has the form https://discord.com')).toBeVisible();
  receiver.answer = answerWith(500);
  await enter('webhook', 'Webhook', secrets[0] ?? '');
  await expect(page.getByText('The server answered with HTTP 500')).toBeVisible();
  await expect(page.getByTestId('webhook-state')).toHaveText('Not set');
  receiver.answer = answerWith(200);
  receiver.received.length = 0;
  await enter('webhook', 'Webhook', secrets[0] ?? '');
  await expect(page.getByTestId('webhook-state')).toHaveText('Working');
  await enter('ntfy', 'ntfy', secrets[1] ?? '');
  await expect(page.getByTestId('ntfy-state')).toHaveText('Working');
  await enter('discord', 'Discord', secrets[2] ?? '');
  await expect(page.getByTestId('discord-state')).toHaveText('Working');
  expect(receiver.received.map(({ content }) => Object.keys(content))).toEqual([
    ['id', 'kind', 'severity', 'machine', 'title', 'body', 'createdAt'],
    ['topic', 'title', 'message', 'priority'],
    ['embeds', 'allowed_mentions'],
  ]);

  const database = openDatabase(databaseFileIn(dataDirectory));
  const title = 'SSH of atlas is public <img src=x>';
  notify(database, { dedupeKey: 'x', kind: 'finding', severity: 'critical', machineId: null, title, body: 'y' });
  database.$client.close();
  await openPage(page, `${address}/settings/notifications`);
  await expect(page.getByTestId('messages').getByText(title)).toBeVisible();
  await expect(page.getByTestId('messages').getByText('Waiting')).toBeVisible();
  const shown = (await page.content()) + output();
  for (const secret of ['very-secret', 'example-topic', 'example-Token_1']) expect(shown).not.toContain(secret);
  await expectNoSidewaysScrolling(page);
  await expectCardsToHoldTheirContent(page);
  await expectReadableText(page);
  await takeScreenshot(page, 'notifications');

  const webhook = page.getByTestId('webhook');
  await webhook.getByRole('button', { name: 'Send a test message' }).click();
  await expect(page.getByText('The test message is sent', { exact: true })).toBeVisible();
  expect(receiver.received).toHaveLength(4);
  await webhook.getByRole('button', { name: 'Remove' }).click();
  await page.getByRole('tooltip').getByRole('button', { name: 'Remove' }).click();
  await expect(page.getByTestId('webhook-state')).toHaveText('Not set');
  await expect(page.getByTestId('discord-state')).toHaveText('Working');
});
