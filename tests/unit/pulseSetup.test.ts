import { beforeEach, expect, it, onTestFinished } from 'vitest';
import {
  createAgentToken,
  hasAgentReported,
  removeAgentToken,
  removeOldAgentTokens,
  saveProxmoxNode,
} from '../../src/server/integrations/pulseSetup';
import { atlasItem, startFakePulse, type FakePulse } from '../fakePulse';

const node = {
  name: 'forge',
  host: 'https://100.64.0.9:8006',
  tokenId: 'fleet@pve!fleet-atlas',
  secret: '00000000-0000-4000-8000-000000000001',
  fingerprint: 'a'.repeat(64),
};

let pulse: FakePulse;
let asking: Parameters<typeof createAgentToken>[0];

beforeEach(async () => {
  pulse = await startFakePulse();
  onTestFinished(() => pulse.stop());
  asking = { access: pulse.access, signal: new AbortController().signal };
});

it('gives each agent a token that can only report', async () => {
  const { token, id } = await createAgentToken(asking, 'm1');
  expect(token.length).toBeGreaterThanOrEqual(32);
  expect(pulse.tokens).toEqual([{ id, name: 'fleet-agent-m1', scopes: ['agent:report', 'docker:report'] }]);
});

it('removes only the older tokens of the same machine', async () => {
  await createAgentToken(asking, 'm1');
  const other = await createAgentToken(asking, 'm10');
  const current = await createAgentToken(asking, 'm1');
  expect(await removeOldAgentTokens(asking, 'm1', current.id)).toBe(1);
  expect(pulse.tokens.map(({ id }) => id)).toEqual([other.id, current.id]);
});

it('takes a token that is gone already as removed', async () => {
  await expect(removeAgentToken(asking, 'gone')).resolves.toBeUndefined();
});

it('knows by its token whether an agent has reported', async () => {
  pulse.items = [{ ...atlasItem, agent: { ...atlasItem.agent, tokenId: 'token-1' } }];
  expect(await hasAgentReported(asking, 'token-1')).toBe(true);
  expect(await hasAgentReported(asking, 'token-2')).toBe(false);
});

it('adds a Proxmox node once, also after its address changed', async () => {
  expect(await saveProxmoxNode(asking, node)).toBe('added');
  expect(await saveProxmoxNode(asking, { ...node, host: 'https://100.64.0.10:8006' })).toBe('updated');
  expect(pulse.nodes).toMatchObject([
    { host: 'https://100.64.0.10:8006', tokenName: node.tokenId, tokenValue: node.secret, verifySSL: true },
  ]);
});

it('says that the token is refused, without the token', async () => {
  const access = { ...pulse.access, setupToken: 'x'.repeat(64) };
  const failure = createAgentToken({ ...asking, access }, 'm1');
  await expect(failure).rejects.toMatchObject({ wasRefused: true });
  await expect(failure).rejects.not.toThrow(/xxxx/);
});
