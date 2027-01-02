import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import acme from 'acme-client';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import {
  listCertificateFiles,
  readCertificateFiles,
  removeCertificateFiles,
  saveCertificateFiles,
} from '../../src/server/certificates/certificateFiles';
import {
  readAcmeDirectory,
  readCertificateSettings,
  saveCertificateSettings,
} from '../../src/server/certificates/certificateSettings';
import { queueDeliveries } from '../../src/server/certificateDelivery/queueDeliveries';
import { certificate, certificateTarget, event, job, setting } from '../../src/server/database/schema';
import { changeDokploy } from '../../src/server/integrations/dokploy';
import { connectToPorkbun } from '../../src/server/integrations/porkbun';
import { startFakeAcme, tooManyCertificates, type FakeAcme } from '../fakeAcme';
import { startFakeDokploy } from '../fakeDokploy';
import { addDokployCertificates } from '../fakeDokployCertificates';
import { exampleKeys, startFakePorkbun } from '../fakePorkbun';
import { createTestAuthority, renewalIdOf, type TestAuthority } from '../testCertificates';
import { createDatabase, createTemporaryDirectory, prepareMachines } from '../testDatabase';

const actor = 'owner@example.dev';
const firstId = '0b9a4b62-7e07-4c5c-9f7e-3f6d5d0c1a01';
const secondId = '0b9a4b62-7e07-4c5c-9f7e-3f6d5d0c1a02';

let authority: TestAuthority;
beforeAll(() => {
  authority = createTestAuthority();
});
afterAll(() => authority.remove());

describe('the files of a certificate', () => {
  const secretKey = 'a'.repeat(64);
  const settingsIn = (dataDirectory: string) => ({ FLEET_DATA_DIRECTORY: dataDirectory, FLEET_SECRET_KEY: secretKey });

  it('are sealed, one file for each certificate, and only Fleet can read them', () => {
    const settings = settingsIn(createTemporaryDirectory());
    const files = authority.makeFiles(['shop.example.dev']);
    expect(listCertificateFiles(settings)).toEqual([]);
    expect(readCertificateFiles(settings, firstId)).toEqual({ state: 'missing' });
    expect(saveCertificateFiles(settings, firstId, files)).toEqual({ ok: true });
    expect(readCertificateFiles(settings, firstId)).toEqual({ state: 'set', access: files });
    expect(listCertificateFiles(settings)).toEqual([firstId]);

    const directory = join(settings.FLEET_DATA_DIRECTORY, 'certificates');
    expect(readdirSync(directory)).toEqual([firstId]);
    expect(statSync(join(directory, firstId)).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(directory, firstId), 'latin1')).not.toMatch(/BEGIN|PRIVATE|example/);

    const otherKey = { ...settings, FLEET_SECRET_KEY: 'b'.repeat(64) };
    expect(readCertificateFiles(otherKey, firstId)).toEqual({ state: 'unreadable' });
    expect(saveCertificateFiles({ ...settings, FLEET_SECRET_KEY: undefined }, secondId, files).ok).toBe(false);

    removeCertificateFiles(settings, firstId);
    removeCertificateFiles(settings, firstId);
    expect(listCertificateFiles(settings)).toEqual([]);
  });

  it('stay as they were when the new key belongs to another certificate, or the rest cannot be saved', () => {
    const settings = settingsIn(createTemporaryDirectory());
    const [files, others] = [authority.makeFiles(['shop.example.dev']), authority.makeFiles(['shop.example.dev'])];
    saveCertificateFiles(settings, firstId, files);
    const wrong = { ok: false, problem: 'The certificate and its private key do not belong together' };
    expect(saveCertificateFiles(settings, firstId, { ...files, privateKey: others.privateKey })).toEqual(wrong);
    expect(saveCertificateFiles(settings, firstId, { certificate: 'x', privateKey: 'y' })).toEqual(wrong);
    expect(() =>
      saveCertificateFiles(settings, firstId, others, () => {
        throw new Error('The database is locked');
      }),
    ).toThrow('The database is locked');
    expect(readCertificateFiles(settings, firstId)).toEqual({ state: 'set', access: files });
  });

  it('never get a name that leads out of their folder', () => {
    const settings = settingsIn(createTemporaryDirectory());
    for (const id of ['../secret', '', 'shop.example.dev']) expect(() => readCertificateFiles(settings, id)).toThrow();
  });
});

describe('where certificates come from', () => {
  it("is Let's Encrypt until the owner chooses staging, and a saved value that cannot be read changes nothing", async () => {
    const database = await createDatabase();
    const settings = { FLEET_ACME_DIRECTORY: undefined };
    const production = 'https://acme-v02.api.letsencrypt.org/directory';
    expect(readAcmeDirectory(database, settings)).toBe(production);
    saveCertificateSettings(database, { authority: 'letsencrypt_staging' }, actor);
    saveCertificateSettings(database, { authority: 'letsencrypt_staging' }, actor);
    expect(readAcmeDirectory(database, settings)).toBe('https://acme-staging-v02.api.letsencrypt.org/directory');
    expect(readAcmeDirectory(database, { FLEET_ACME_DIRECTORY: 'http://127.0.0.1:1/directory' })).toBe(
      'http://127.0.0.1:1/directory',
    );
    expect(database.select({ type: event.type, message: event.message }).from(event).all()).toEqual([
      {
        type: 'certificate_changed',
        message: "New certificates come from Let's Encrypt staging, not from Let's Encrypt",
      },
    ]);
    database
      .update(setting)
      .set({ value: { authority: 'other' } })
      .where(eq(setting.key, 'certificate_settings'))
      .run();
    expect(readCertificateSettings(database)).toEqual({ authority: 'letsencrypt' });
  });
});

describe('a certificate that is ready', () => {
  it('is delivered by one job for each machine, and one that waits is enough', async () => {
    const database = await createDatabase();
    const { addMachine } = prepareMachines(database);
    const [copper, silver] = [addMachine(), addMachine()];
    database
      .insert(certificate)
      .values([
        { id: firstId, names: ['shop.example.dev'] },
        { id: secondId, names: ['other.example.dev'] },
      ])
      .run();
    const targets = database
      .insert(certificateTarget)
      .values([
        { certificateId: firstId, machineId: copper.id, method: 'dokploy' as const },
        { certificateId: firstId, machineId: silver.id, method: 'files' as const, proxy: 'caddy' as const },
        { certificateId: secondId, machineId: copper.id, method: 'dokploy' as const },
      ])
      .returning()
      .all();
    const deliver = () => database.transaction((transaction) => queueDeliveries(transaction, firstId));
    const readJobs = () =>
      database
        .select({ type: job.type, machineId: job.machineId, status: job.status, parameters: job.parameters })
        .from(job)
        .all();
    deliver();
    deliver();
    const wanted = targets.slice(0, 2).map(({ id, machineId }) => ({
      type: 'deliver_certificate',
      machineId,
      status: 'queued',
      parameters: { certificateTargetId: id },
    }));
    expect(readJobs()).toHaveLength(2);
    expect(readJobs()).toEqual(expect.arrayContaining(wanted));
    // One that runs may have read the files before they were new.
    database.update(job).set({ status: 'running' }).where(eq(job.machineId, copper.id)).run();
    deliver();
    expect(readJobs()).toHaveLength(3);
  });
});

describe("the stand-in for Let's Encrypt", () => {
  const names = ['example.dev', '*.example.dev'];
  let service: FakeAcme;
  let porkbun: Awaited<ReturnType<typeof startFakePorkbun>>;
  beforeEach(async () => {
    porkbun = await startFakePorkbun();
    service = await startFakeAcme((name) =>
      porkbun.records.filter((record) => record.type === 'TXT' && record.name === name).map(({ content }) => content),
    );
    onTestFinished(async () => {
      service.stop();
      await porkbun.stop();
    });
  });

  async function order({ isRecordMade = true } = {}) {
    const dns = connectToPorkbun({ address: porkbun.address, keys: exampleKeys });
    const client = new acme.Client({
      directoryUrl: service.directory,
      accountKey: await acme.crypto.createPrivateEcdsaKey(),
      backoffMin: 1,
      backoffMax: 1,
    });
    const [privateKey, request] = await acme.crypto.createCsr({ altNames: names });
    const signed = await client.auto({
      csr: request,
      termsOfServiceAgreed: true,
      challengePriority: ['dns-01'],
      skipChallengeVerification: true,
      challengeCreateFn: async (_authorization, _challenge, content) => {
        if (!isRecordMade) return;
        const record = { type: 'TXT', name: '_acme-challenge', content, ttl: 600, prio: null, note: '' };
        await dns.create('example.dev', record);
      },
      challengeRemoveFn: () => Promise.resolve(),
    });
    return { certificate: signed, privateKey: privateKey.toString() };
  }

  it('signs for names that were proved with records at Porkbun, and says when to renew', async () => {
    service.state.days = 6;
    const files = await order();
    // A name and its wildcard are proved at the same name, with two values.
    expect(porkbun.records.map(({ name }) => name)).toEqual(Array(2).fill('_acme-challenge.example.dev'));
    expect(service.state.certificates).toEqual([files.certificate]);
    const settings = { FLEET_DATA_DIRECTORY: createTemporaryDirectory(), FLEET_SECRET_KEY: 'a'.repeat(64) };
    expect(saveCertificateFiles(settings, firstId, files)).toEqual({ ok: true });

    const renewalWindow = { start: new Date('2027-01-05T00:00:00Z'), end: new Date('2027-01-06T00:00:00Z') };
    const readLinks = async () => (await (await fetch(service.directory)).json()) as Record<string, string>;
    expect(await readLinks()).not.toHaveProperty('renewalInfo');
    service.state.renewalWindow = renewalWindow;
    const { renewalInfo } = await readLinks();
    const answer = await fetch(`${renewalInfo}/${renewalIdOf(files.certificate)}`);
    expect(answer.headers.get('retry-after')).toBe('21600');
    expect(await answer.json()).toEqual(JSON.parse(JSON.stringify({ suggestedWindow: renewalWindow })));
    expect((await fetch(`${renewalInfo}/other`)).status).toBe(404);
  });

  it('is as strict as the real one about accounts, names and what an order replaces', async () => {
    const newClient = async () =>
      new acme.Client({ directoryUrl: service.directory, accountKey: await acme.crypto.createPrivateEcdsaKey() });
    const [client, other] = [await newClient(), await newClient()];
    await expect(client.createAccount({ onlyReturnExisting: true })).rejects.toThrow('no such account');
    await expect(client.createAccount()).rejects.toThrow('terms of service');
    for (const each of [client, other]) await each.createAccount({ termsOfServiceAgreed: true });
    const wanted = (values: string[], replaces?: string) => ({
      identifiers: values.map((value) => ({ type: 'dns', value })),
      ...(replaces && { replaces }),
    });
    await expect(client.createOrder(wanted(['shop.example.dev', '*.example.dev']))).rejects.toThrow('redundant');

    service.state.remembersProofs = true;
    const placed = await client.createOrder(wanted(['shop.example.dev']));
    const [authorization] = await client.getAuthorizations(placed);
    const [challenge] = authorization?.challenges ?? [];
    if (!challenge) throw new Error('There is no challenge');
    const content = await client.getChallengeKeyAuthorization(challenge);
    porkbun.records.push({ id: '1', name: '_acme-challenge.shop.example.dev', type: 'TXT', content, ttl: '600' });
    await client.completeChallenge(challenge);
    // Without a look at the challenge.
    expect((await client.getOrder(placed)).status).toBe('ready');
    expect((await client.createOrder(wanted(['shop.example.dev']))).status).toBe('ready');
    expect((await other.createOrder(wanted(['shop.example.dev']))).status).toBe('pending');

    const signed = authority.makeFiles(['shop.example.dev']).certificate;
    service.state.certificates.push(signed);
    const renewal = wanted(['shop.example.dev'], renewalIdOf(signed));
    expect(await client.createOrder(renewal)).toMatchObject({ replaces: renewalIdOf(signed) });
    await expect(client.createOrder(renewal)).rejects.toThrow('replaced already');
    await expect(client.createOrder(wanted(['shop.example.dev'], 'other'))).rejects.toThrow('not found');
  });

  it('refuses a name that was not proved', async () => {
    await expect(order({ isRecordMade: false })).rejects.toThrow('No TXT record with the right value');
    expect(service.state.certificates).toEqual([]);
  });

  it('refuses when a test says that it was asked too often', async () => {
    const { acmeSettings } = acme.axios.defaults as unknown as { acmeSettings: { retryMaxAttempts: number } };
    const { retryMaxAttempts } = acmeSettings;
    // The library would wait for the hour that the answer names.
    acmeSettings.retryMaxAttempts = 0;
    onTestFinished(() => void (acmeSettings.retryMaxAttempts = retryMaxAttempts));
    service.state.problems.set('new-order', tooManyCertificates);
    await expect(order()).rejects.toThrow('too many certificates');
    expect(service.state.calls.filter((call) => call === 'new-order')).toHaveLength(1);
  });
});

describe('certificates in Dokploy', () => {
  const { signal } = new AbortController();
  const start = async () => {
    const dokploy = await startFakeDokploy();
    onTestFinished(() => dokploy.stop());
    return { dokploy, client: changeDokploy(dokploy.setupAccess, signal), state: addDokployCertificates(dokploy) };
  };

  it('are made, replaced and removed on the server that they are for', async () => {
    const { dokploy, client, state } = await start();
    const [files, renewed] = [authority.makeFiles(['shop.example.dev']), authority.makeFiles(['shop.example.dev'])];
    const made = await client.createCertificate({ name: 'shop.example.dev', serverId: 'server-1', files });
    const { certificateId } = made;
    expect(made).toEqual({ certificateId, name: 'shop.example.dev', serverId: 'server-1', certificateConflicts: [] });
    await client.createCertificate({ name: 'shop.example.dev', serverId: null, files });
    expect(dokploy.requests.at(-1)?.body).not.toHaveProperty('serverId');
    expect((await client.listCertificates()).map(({ serverId }) => serverId)).toEqual(['server-1', null]);
    await client.replaceCertificate(certificateId, renewed);
    expect(state.files.get(certificateId)).toEqual(renewed);
    await client.removeCertificate(certificateId);
    expect(await client.listCertificates()).toHaveLength(1);
    await expect(client.removeCertificate(certificateId)).rejects.toMatchObject({ isGone: true });
    await expect(client.replaceCertificate(certificateId, files)).rejects.toMatchObject({ isGone: true });
  });

  it('can be in its list although their files were never written', async () => {
    const { client, state } = await start();
    const files = authority.makeFiles(['shop.example.dev']);
    state.unreachable.add('server-1');
    await expect(
      client.createCertificate({ name: 'shop.example.dev', serverId: 'server-1', files }),
    ).rejects.toMatchObject({ isGone: false, message: 'Dokploy responded with HTTP 500' });
    const [listed] = await client.listCertificates();
    expect(listed).toMatchObject({ name: 'shop.example.dev', serverId: 'server-1' });
    expect(state.files.size).toBe(0);
  });

  it('name the sites for which Traefik goes on with its own', async () => {
    const { client, state } = await start();
    state.conflicts = ['shop.example.dev'];
    const files = authority.makeFiles(['shop.example.dev']);
    const made = await client.createCertificate({ name: 'shop.example.dev', serverId: null, files });
    expect(made.certificateConflicts).toEqual(['shop.example.dev']);
  });
});
