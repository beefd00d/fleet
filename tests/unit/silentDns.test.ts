import { createSocket } from 'node:dgram';
import { setTimeout as wait } from 'node:timers/promises';
import { eq, like } from 'drizzle-orm';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import { domain, job, jobStep } from '../../src/server/database/schema';
import { setDomainManaged } from '../../src/server/dns/changeDomains';
import { pointName } from '../../src/server/dns/changeNames';
import { savePorkbunKeys } from '../../src/server/integrations/porkbunAccess';
import { queueDomainReading } from '../../src/server/jobs/changeJobs';
import { claimJob } from '../../src/server/jobs/claimJob';
import { saveJobParameters } from '../../src/server/jobs/jobParameters';
import { addAddressTo } from '../../src/server/machines/addresses';
import { parseWorkerSettings } from '../../src/server/settings';
import { jobStepKeys } from '../../src/shared';
import { findNameserver } from '../../src/worker/domains/askDns';
import { jobDefinitions } from '../../src/worker/jobDefinitions';
import { runJob } from '../../src/worker/runJob';
import { exampleKeys, startFakePorkbun } from '../fakePorkbun';
import { createDatabase, createTemporaryDirectory, prepareMachines } from '../testDatabase';

vi.mock('../../src/worker/domains/askDns', async (load) => ({
  ...(await load<typeof import('../../src/worker/domains/askDns')>()),
  findNameserver: vi.fn(),
}));

const actor = 'owner@example.dev';
const waitingJobs = 12;
/** As many as in `src/worker/main.ts`. */
const mostJobsAtOnce = 3;

const countLooking = (database: Database) =>
  database.select().from(jobStep).where(eq(jobStep.key, 'wait_for_dns')).all().filter(isRunning).length;
const isRunning = ({ status }: { status: string }) => status === 'running';

it('starts another job at once beside many that wait for a DNS server without an answer', async () => {
  vi.stubEnv('FLEET_OWNER_LOGINS', actor);
  const silent = createSocket('udp4');
  await new Promise<void>((resolve) => silent.bind(0, '127.0.0.1', resolve));
  onTestFinished(() => void silent.close());
  vi.mocked(findNameserver).mockResolvedValue([`127.0.0.1:${silent.address().port}`]);
  const directory = createTemporaryDirectory();
  const database = await createDatabase(directory);
  const porkbun = await startFakePorkbun();
  onTestFinished(() => porkbun.stop());
  const nameserver = { id: '1', name: 'example.dev', type: 'NS', content: 'maceio.porkbun.com', ttl: '86400' };
  porkbun.records.push(nameserver);
  const settings = parseWorkerSettings({
    NODE_ENV: 'production',
    FLEET_DATA_DIRECTORY: directory,
    FLEET_SECRET_KEY: 'a1'.repeat(32),
    FLEET_BASE_DOMAIN: 'example.dev',
    FLEET_PORKBUN_ADDRESS: porkbun.address,
  });
  await savePorkbunKeys(database, settings, exampleKeys, actor);
  const machineId = prepareMachines(database).addMachine({
    name: 'copper',
    identifier: 'app01.nyc',
    sequence: 1,
    lifecycle: 'active',
  }).id;
  database.transaction((transaction) =>
    addAddressTo(transaction, { machineId, address: '203.0.113.20', label: null, hosting: 'provider' }),
  );

  const stopping = new AbortController();
  const running = new Set<Promise<void>>();
  let mostLooking = 0;
  const startJobs = () => {
    mostLooking = Math.max(mostLooking, countLooking(database));
    while (running.size < mostJobsAtOnce) {
      const claimed = claimJob(database, Object.keys(jobStepKeys));
      if (!claimed) return;
      const options = { database, settings, definitions: jobDefinitions, stopping: stopping.signal };
      const one = runJob(claimed, options).finally(() => running.delete(one));
      running.add(one);
    }
  };
  const workUntil = async (isDone: () => boolean) => {
    while (!isDone()) {
      startJobs();
      await wait(10);
    }
  };
  const readJobs = () => database.select().from(job).where(eq(job.type, 'read_domains')).all();
  const readingEnded = () => readJobs().every(({ status }) => status === 'succeeded');

  database.transaction(queueDomainReading);
  await workUntil(readingEnded);
  const domainId = database.select().from(domain).get()?.id ?? '';
  setDomainManaged(database, { domainId, managed: true }, actor);
  await workUntil(readingEnded);
  for (let index = 0; index < waitingJobs; index += 1) {
    const result = pointName(
      database,
      {
        domainId,
        seen: [],
        name: `site${index}`,
        machineId,
        runsOnMachineId: null,
        reach: 'internet',
        addresses: { ipv4: 'primary', ipv6: null },
      },
      actor,
    );
    expect(result).toMatchObject({ ok: true });
  }
  const pointing = () => database.select().from(job).where(eq(job.type, 'point_name')).all();
  const areWaiting = () =>
    database.select().from(jobStep).where(like(jobStep.error, 'Porkbun publishes%')).all().length === waitingJobs;
  await workUntil(areWaiting);
  // All of them are due at the same moment.
  database.transaction((transaction) =>
    pointing().forEach(({ id }) => saveJobParameters(transaction, id, { notBefore: 1 })),
  );
  await workUntil(() => countLooking(database) > 0);

  const queuedAt = Date.now();
  database.transaction(queueDomainReading);
  await workUntil(readingEnded);
  expect(Date.now() - queuedAt).toBeLessThan(1000);
  // Each look ends soon, so the next job gets its turn.
  await workUntil(
    () => pointing().filter(({ parameters }) => (parameters as { notBefore: number }).notBefore > 1).length > 1,
  );
  expect(Date.now() - queuedAt).toBeLessThan(8000);
  expect(mostLooking).toBe(1);

  stopping.abort();
  await Promise.all(running);
}, 30_000);
