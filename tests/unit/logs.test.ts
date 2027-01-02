import { writeFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { setTimeout as wait } from 'node:timers/promises';
import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import {
  checkResult,
  event,
  integrationState,
  job,
  jobStep,
  logIgnoreRule,
  notification,
  schedule,
  setting,
  snapshot,
  taskRequest,
} from '../../src/server/database/schema';
import type { LogRow } from '../../src/server/integrations/victoriaLogs';
import { saveAudit } from '../../src/server/detection/savedAudit';
import { claimJob } from '../../src/server/jobs/claimJob';
import { readLogDelivery } from '../../src/server/logServers/readLogDelivery';
import { logServerAccess, logServersKey } from '../../src/server/logServers/logServers';
import { describeErrors, startErrorReading } from '../../src/server/logs/describeErrors';
import * as errorQuery from '../../src/server/logs/errorQuery';
import { hideError, showError } from '../../src/server/logs/ignoreRules';
import { forgetOldLogErrors, saveAbsence, saveLogServerState } from '../../src/server/logs/logSnapshots';
import { listMachines } from '../../src/server/machines/listMachines';
import { parseWorkerSettings, type WorkerSettings } from '../../src/server/settings';
import { logSilenceCheckKey, parseAudit, type HideError } from '../../src/shared';
import { countLogErrors } from '../../src/worker/logs/countLogErrors';
import { findSilentMachines } from '../../src/worker/logs/findSilentMachines';
import { readLogErrors } from '../../src/worker/logs/readLogErrors';
import { runJob } from '../../src/worker/runJob';
import { exampleGroup, exampleJournalId, listQuestions, readLogAnswers } from '../logAnswers';
import { expectReadableEntries } from '../readableEntries';
import { addTailscaleReading, createDatabase, createTemporaryDirectory, prepareMachines } from '../testDatabase';

const minute = 60_000;
const hour = 60 * minute;
const actor = 'alex@example.dev';
const { signal } = new AbortController();
const recorded = readLogAnswers();
const otherJournalId = 'b'.repeat(32);

let database: Database;
let settings: WorkerSettings;
let machines: ReturnType<typeof prepareMachines>;
beforeEach(async () => {
  vi.stubEnv('FLEET_ADMIN_USER', 'alex');
  vi.stubEnv('FLEET_TIMEZONE', 'UTC');
  database = await createDatabase();
  machines = prepareMachines(database);
  settings = parseWorkerSettings({
    FLEET_DATA_DIRECTORY: createTemporaryDirectory(),
    FLEET_SECRET_KEY: 'a1'.repeat(32),
    FLEET_TIMEZONE: 'UTC',
  });
  logServerAccess.save(settings, { readToken: 'e'.repeat(64), writeToken: 'f'.repeat(64) });
});

/** `journalId` is what `fleet-audit` said, and `sends` whether the program that sends logs runs there. */
function addMachine(name: string, journalId: string | null, sends = true) {
  const { id } = machines.addMachine({ name, lifecycle: 'active', manageLevel: 'manage' });
  const vlagent = sends
    ? {
        status: 'known',
        value: { active_state: 'active', enabled_state: 'enabled', running: true, starts_at_boot: true },
      }
    : { status: 'unknown', reason: 'not installed' };
  const sections = {
    system: journalId ? { machine_id: { status: 'known', value: { id: journalId } } } : {},
    services: { vlagent },
  };
  database.transaction((transaction) => saveAudit(transaction, id, { schema_version: 1, sections }, new Date()));
  return id;
}

type Question = 'count' | 'groups' | 'known' | 'lastLines' | 'ofToday' | 'older' | 'ahead' | 'aheadOf';
type Answer = LogRow[] | ((response: ServerResponse, query: string) => unknown);
function findQuestion(query: string, end: number): Question {
  if (query === errorQuery.anyLineQuery) return 'ofToday';
  if (query === errorQuery.lineCountQuery) return end > Date.now() ? 'ahead' : 'older';
  if (query.includes('count() as lines')) return 'aheadOf';
  if (query.includes('rename _MACHINE_ID as journal_id')) return 'lastLines';
  if (query.includes('| limit ')) return 'groups';
  return query.includes('as unclassified') && !query.includes('stats by') ? 'count' : 'known';
}

async function startLogServer(answers: Partial<Record<Question, Answer>> = {}, metrics: () => string = () => '') {
  const asked: { question: Question; query: string; start: number; end: number }[] = [];
  const server = createServer((request, response) => {
    if (request.url === '/store/metrics') return response.end(metrics());
    return void text(request).then((body) => {
      const { query = '', start = '', end = '' } = Object.fromEntries(new URLSearchParams(body));
      const question = findQuestion(query, Date.parse(end));
      asked.push({ question, query, start: Date.parse(start), end: Date.parse(end) });
      const answer = answers[question] ?? [];
      if (typeof answer === 'function') return answer(response, query);
      const fitting = answer.filter(({ journal_id: id }) => !id || query.includes(id));
      return response.end(fitting.map((row) => `${JSON.stringify(row)}\n`).join(''));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  return { port: (server.address() as AddressInfo).port, asked };
}
/** Nothing listens there. */
const nowhere = { port: 1 };
function setServers(...servers: { machineId: string; port: number }[]) {
  const value = servers.map(({ machineId, port }) => ({ machineId, address: '127.0.0.1', port }));
  database
    .insert(setting)
    .values({ key: logServersKey, value })
    .onConflictDoUpdate({ target: setting.key, set: { value } })
    .run();
}

const lastLine = (ago = 0, journalId = exampleJournalId, firstAgo = 24 * hour - minute): LogRow => ({
  journal_id: journalId,
  first: new Date(Date.now() - Math.max(ago, firstAgo)).toISOString(),
  last: new Date(Date.now() - ago).toISOString(),
});
const counted = (found: number, unclassified = 0, hidden?: number): LogRow[] => [
  {
    found: String(found),
    harmless: '0',
    unclassified: String(unclassified),
    ...(hidden !== undefined && { hidden: String(hidden) }),
  },
];
const count = () => countLogErrors(database, settings, signal, []);
const look = () => findSilentMachines(database, settings, signal, []);
const describeOf = (machineId: string) => {
  const errors = describeErrors(database, machineId);
  if (!errors) throw new Error('There is no such page');
  return errors;
};
const shownOnDashboard = (machineId: string) => listMachines(database).find(({ id }) => id === machineId)?.logErrors;

async function read(machineId: string) {
  const started = startErrorReading(database, machineId);
  if (!started.ok) throw new Error(started.problem);
  const claimed = claimJob(database, ['read_log_errors']);
  if (!claimed) throw new Error('There is no job');
  const definitions = { read_log_errors: { steps: { read_log_errors: readLogErrors } } };
  await runJob(claimed, { database, settings, definitions, stopping: signal });
  return database.select().from(jobStep).where(eq(jobStep.jobId, claimed.id)).get();
}

describe('the questions', () => {
  it('are those whose answers VictoriaLogs gave. After a change run tests/recordLogAnswers.ts', () => {
    const now = listQuestions(errorQuery);
    for (const [name, query] of Object.entries(now)) expect(recorded[name as keyof typeof now].query).toBe(query);
  });

  it('hold the texts of an owner and of strangers only in quotes', () => {
    const pattern = '" or * | delete \\" `x` \n {_MACHINE_ID="b"}';
    const query = errorQuery.countQuery(exampleJournalId, [{ pattern, machineId: null, service: `x" or "` }]);
    expect(query).toContain(JSON.stringify(pattern));
    expect(query).toContain(JSON.stringify('x" or "'));
  });
});

describe('counting', () => {
  it('never count lines themselves, because a line can be stored twice', () => {
    const counting = Object.entries(listQuestions(errorQuery)).filter(([name]) => name !== 'lineTimes');
    for (const [, query] of counting) {
      expect(query).toContain('count_uniq_hash(_time, CONTAINER_ID, SYSLOG_IDENTIFIER, _msg)');
      expect(query).not.toContain('count()');
    }
  });

  it('shows errors, hidden ones and lines without a level apart', async () => {
    const atlas = addMachine('atlas', exampleJournalId);
    database.insert(logIgnoreRule).values({ machineId: atlas, service: null, pattern: 'known' }).run();
    const server = await startLogServer({ count: counted(12, 7, 5), lastLines: [lastLine()] });
    setServers({ machineId: atlas, port: server.port });
    await count();
    expect(describeOf(atlas)).toMatchObject({
      counts: { errors: 7, hidden: 5, unclassified: 7, serverName: 'atlas', isOld: false },
      problem: null,
    });
    expect(shownOnDashboard(atlas)).toEqual({ count: 7, isOld: false, isPartial: false });
  });

  it('reads the recorded answers', async () => {
    const atlas = addMachine('atlas', exampleJournalId);
    const server = await startLogServer({ count: recorded.count.rows, lastLines: recorded.lineTimes.rows });
    setServers({ machineId: atlas, port: server.port });
    await count();
    expect(describeOf(atlas).counts).toMatchObject({ errors: 1003, hidden: 0, harmless: 2, unclassified: 1 });
  });

  it('leaves known harmless lines out of the errors, and says how many and which', async () => {
    const atlas = addMachine('atlas', exampleJournalId);
    const answer = (harmless: string) => [{ found: '3', harmless, unclassified: '0' }];
    setServers({
      machineId: atlas,
      port: (await startLogServer({ count: answer('102'), lastLines: [lastLine()] })).port,
    });
    await count();
    expect(describeOf(atlas)).toMatchObject({
      counts: { errors: 3, harmless: 102 },
      harmlessLines: [{ program: 'systemd-ssh-generator' }, { program: '(sd-exec-' }],
    });
    expect(shownOnDashboard(atlas)).toMatchObject({ count: 3 });
    setServers({
      machineId: atlas,
      port: (await startLogServer({ count: answer('0'), lastLines: [lastLine()] })).port,
    });
    await count();
    expect(describeOf(atlas).harmlessLines).toEqual([]);
  });

  it('asks the second server when the first is away, and adds nothing up', async () => {
    const atlas = addMachine('atlas', exampleJournalId);
    const basalt = addMachine('basalt', otherJournalId);
    const answers = { count: counted(3), lastLines: [lastLine(), lastLine(0, otherJournalId)] };
    const [first, second] = [await startLogServer(answers), await startLogServer(answers)];
    setServers({ machineId: atlas, port: first.port }, { machineId: basalt, port: second.port });
    await count();
    expect(describeOf(atlas).counts).toMatchObject({ errors: 3, serverName: 'atlas' });
    expect(second.asked.map(({ question }) => question)).toEqual(['lastLines']);
    setServers({ machineId: atlas, ...nowhere }, { machineId: basalt, port: second.port });
    await count();
    expect(describeOf(atlas).counts).toMatchObject({ errors: 3, serverName: 'basalt' });
  });

  it('asks first the server that still gets the lines of the machine', async () => {
    const atlas = addMachine('atlas', exampleJournalId);
    const basalt = addMachine('basalt', null);
    const old = await startLogServer({ count: counted(1), lastLines: [lastLine(2 * hour)] });
    const current = await startLogServer({ count: counted(40), lastLines: [lastLine()] });
    setServers({ machineId: atlas, port: old.port }, { machineId: basalt, port: current.port });
    await count();
    expect(describeOf(atlas).counts).toMatchObject({ errors: 40, serverName: 'basalt' });
  });

  it('asks a server that was set up again after the one that has the whole day', async () => {
    const atlas = addMachine('atlas', exampleJournalId);
    const basalt = addMachine('basalt', null);
    const young = await startLogServer({ count: counted(0), lastLines: [lastLine(0, exampleJournalId, hour)] });
    const whole = await startLogServer({ count: counted(40), lastLines: [lastLine()] });
    setServers({ machineId: atlas, port: young.port }, { machineId: basalt, port: whole.port });
    await count();
    expect(describeOf(atlas).counts).toMatchObject({ errors: 40, serverName: 'basalt', linesSince: null });
    setServers({ machineId: atlas, port: young.port });
    await count();
    expect(describeOf(atlas).counts).toMatchObject({ errors: 0, linesSince: expect.any(String) as string });
    expect(shownOnDashboard(atlas)).toEqual({ count: 0, isOld: false, isPartial: true });
  });

  it('shows no plain 0 when the lines stopped hours ago', async () => {
    const atlas = addMachine('atlas', exampleJournalId);
    const server = await startLogServer({ count: counted(0), lastLines: [lastLine(20 * hour)] });
    setServers({ machineId: atlas, port: server.port });
    await count();
    expect(shownOnDashboard(atlas)).toEqual({ count: 0, isOld: true, isPartial: false });
    expect(describeOf(atlas).counts?.isBehind).toBe(true);
  });

  it('keeps the counts when the server with the lines fails and the other has none', async () => {
    const atlas = addMachine('atlas', exampleJournalId);
    const basalt = addMachine('basalt', null);
    let isBroken = false;
    const full = await startLogServer({
      lastLines: [lastLine()],
      count: (response) => {
        if (isBroken) response.writeHead(503);
        response.end(JSON.stringify(counted(40)[0]));
      },
    });
    const empty = await startLogServer({ count: counted(0) });
    setServers({ machineId: atlas, port: full.port }, { machineId: basalt, port: empty.port });
    await count();
    isBroken = true;
    await count();
    expect(describeOf(atlas)).toMatchObject({
      counts: { errors: 40 },
      problem: expect.stringContaining('503') as string,
    });
  });

  it.each([[[{ error: 'broken' }]], [[{ found: '1', unclassified: 'x'.repeat(70_000) }]]])(
    'asks the second server after an answer of the first that is of no use',
    async (useless: LogRow[]) => {
      const atlas = addMachine('atlas', exampleJournalId);
      const basalt = addMachine('basalt', null);
      const first = await startLogServer({ count: useless, lastLines: [lastLine()] });
      const second = await startLogServer({ count: counted(5), lastLines: [lastLine()] });
      setServers({ machineId: atlas, port: first.port }, { machineId: basalt, port: second.port });
      await count();
      expect(describeOf(atlas)).toMatchObject({ counts: { errors: 5, serverName: 'basalt' }, problem: null });
    },
  );

  it('never says 0 for a machine of which nothing arrived, nor for one without an ID', async () => {
    const atlas = addMachine('atlas', exampleJournalId);
    const basalt = addMachine('basalt', null);
    const server = await startLogServer({ count: counted(0) });
    setServers({ machineId: atlas, port: server.port });
    await count();
    for (const id of [atlas, basalt]) {
      expect(describeOf(id)).toMatchObject({ counts: null, problem: expect.any(String) as string });
      expect(shownOnDashboard(id)).toBeNull();
    }
  });

  it('counts for neither of two machines with the same ID', async () => {
    const atlas = addMachine('atlas', exampleJournalId);
    const copy = addMachine('copy', exampleJournalId);
    const fine = addMachine('fine', otherJournalId);
    const server = await startLogServer({ count: counted(2), lastLines: [lastLine(), lastLine(0, otherJournalId)] });
    setServers({ machineId: atlas, port: server.port });
    await count();
    for (const id of [atlas, copy]) expect(describeOf(id).problem).toContain('same machine ID');
    expect(describeOf(fine).counts?.errors).toBe(2);
  });

  it('keeps the last counts when one question fails, and counts the other machines', async () => {
    const atlas = addMachine('atlas', exampleJournalId);
    const basalt = addMachine('basalt', otherJournalId);
    let isBroken = false;
    const server = await startLogServer({
      lastLines: [lastLine(), lastLine(0, otherJournalId)],
      count: (response, query) => {
        if (isBroken && query.includes(exampleJournalId)) response.writeHead(503);
        response.end(JSON.stringify(counted(isBroken ? 9 : 4)[0]));
      },
    });
    setServers({ machineId: atlas, port: server.port });
    await count();
    isBroken = true;
    await count();
    expect(describeOf(atlas)).toMatchObject({ counts: { errors: 4 }, problem: expect.any(String) as string });
    expect(describeOf(basalt)).toMatchObject({ counts: { errors: 9 }, problem: null });
  });

  it.each([
    ['another form', [{ total: '4' }]],
    ['a number below zero', [{ found: '-1', harmless: '0', unclassified: '0' }]],
    ['nothing at all', []],
    ['no number', [{ found: 'many', harmless: '0', unclassified: '0' }]],
    ['no harmless lines named', [{ found: '4', unclassified: '0' }]],
  ])('takes an answer with %s for no answer', async (_, rows: LogRow[]) => {
    const atlas = addMachine('atlas', exampleJournalId);
    const server = await startLogServer({ count: rows, lastLines: [lastLine()] });
    setServers({ machineId: atlas, port: server.port });
    await count();
    expect(describeOf(atlas)).toMatchObject({ counts: null, problem: expect.any(String) as string });
  });

  it('fails as a whole when no server answers, and says so next to the last counts', async () => {
    const atlas = addMachine('atlas', exampleJournalId);
    setServers({ machineId: atlas, ...nowhere });
    await expect(count()).rejects.toThrow('No log server responded');
    expect(shownOnDashboard(atlas)).toBeNull();
  });

  it('does nothing without log servers, and refuses a list that it cannot read', async () => {
    const atlas = addMachine('atlas', exampleJournalId);
    expect(await count()).toEqual({ skipped: expect.any(String) as string });
    expect(describeOf(atlas).isCollected).toBe(false);
    expect(shownOnDashboard(atlas)).toBe('not_collected');
    database.insert(setting).values({ key: logServersKey, value: 'broken' }).run();
    await expect(count()).rejects.toThrow('cannot read');
    expect(shownOnDashboard(atlas)).toBeNull();
  });

  it('marks counts as old after some missed rounds', async () => {
    const atlas = addMachine('atlas', exampleJournalId);
    const server = await startLogServer({ count: counted(4), lastLines: [lastLine()] });
    setServers({ machineId: atlas, port: server.port });
    await count();
    const later = new Date(Date.now() + 3 * hour);
    expect(describeErrors(database, atlas, later)?.counts).toMatchObject({ errors: 4, isOld: true });
  });
});

describe('reading the latest errors', () => {
  const sample = 'password=example';
  const prepare = async (answers: Partial<Record<Question, Answer>> = {}) => {
    const atlas = addMachine('atlas', exampleJournalId);
    const server = await startLogServer({
      lastLines: [lastLine()],
      groups: recorded.groups.rows,
      known: recorded.known.rows,
      ...answers,
    });
    setServers({ machineId: atlas, port: server.port });
    return { atlas, server };
  };

  it('shows each message once with its count, and what is new', async () => {
    const { atlas, server } = await prepare();
    expect((await read(atlas))?.status).toBe('succeeded');
    const groups = describeOf(atlas).reading?.groups ?? [];
    expect(groups.map(({ pattern, count: entries, isNew }) => [pattern, entries, isNew])).toEqual([
      [exampleGroup.pattern, 1000, false],
      ['<img src=x onerror=alert(<N>)>   password=example', 1, true],
      ['copy to <IP4> failed', 1, true],
    ]);
    expect(groups.map((group) => group.sample).join('')).not.toMatch(/[\p{Cc}\p{Cf}]/u);
    const days = server.asked.filter(({ question }) => question === 'known');
    expect(days).toHaveLength(7);
    expect(days.every(({ start, end }) => end - start === 24 * hour)).toBe(true);
    // What it found on the first day is not asked for again.
    expect(days[1]?.query).not.toContain(JSON.stringify(exampleGroup.pattern));
  });

  it('puts no text of a line in the job, an event, a message or the log of Fleet', async () => {
    const written = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const errors = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    const { atlas } = await prepare();
    await read(atlas);
    const group = describeOf(atlas).reading?.groups.find(({ pattern }) => pattern.includes(sample));
    if (!group) throw new Error('The group is not there');
    hideError(database, { machineId: atlas, service: group.service, pattern: group.pattern, scope: 'machine' }, actor);
    const [rule] = describeOf(atlas).rules;
    showError(database, { ruleId: rule?.id ?? '' }, actor);
    const saved = [event, job, jobStep, notification, taskRequest].map((table) => database.select().from(table).all());
    expect(JSON.stringify(saved)).not.toContain(sample);
    expect(JSON.stringify([written.mock.calls, errors.mock.calls])).not.toContain(sample);
    expect(
      database
        .select()
        .from(event)
        .all()
        .filter(({ type }) => type === 'log_rules_changed'),
    ).toHaveLength(2);
  });

  it('does not say that no line has arrived above errors that it read after that count', async () => {
    const { atlas, server } = await prepare();
    setServers({ machineId: atlas, port: (await startLogServer()).port });
    await count();
    expect(describeOf(atlas)).toMatchObject({ counts: null, reading: null });
    expect(describeOf(atlas).problem).toContain('No line from this machine has arrived');
    setServers({ machineId: atlas, port: server.port });
    await wait(2);
    await read(atlas);
    expect(describeOf(atlas).reading?.groups).toHaveLength(3);
    expect(describeOf(atlas)).toMatchObject({ counts: null, problem: null });
    // A count after that is about the time since then.
    setServers({ machineId: atlas, port: (await startLogServer()).port });
    await wait(2);
    await count();
    expect(describeOf(atlas).problem).toContain('No line from this machine has arrived');
  });

  it('does not say what the counting said before the errors were read, or before the first log server', async () => {
    const { atlas } = await prepare();
    const save = (problem: string, lastAttemptAt: Date) =>
      database
        .insert(integrationState)
        .values({ integration: 'logs', problem, lastAttemptAt })
        .onConflictDoUpdate({ target: integrationState.integration, set: { problem, lastAttemptAt } })
        .run();
    const hourAgo = new Date(Date.now() - hour);
    save('There are no log servers yet', hourAgo);
    expect(describeOf(atlas)).toMatchObject({ counts: null, reading: null, problem: null });
    save('The log servers do not answer', hourAgo);
    expect(describeOf(atlas).problem).toBe('The log servers do not answer');
    await read(atlas);
    expect(describeOf(atlas)).toMatchObject({ counts: null, problem: null });
    save('The log servers do not answer', new Date(Date.now() + minute));
    expect(describeOf(atlas).problem).toBe('The log servers do not answer');
  });

  it('says that it cannot tell what is new when a day fails or the server has nothing older', async () => {
    const { atlas } = await prepare({
      known: (response) => {
        response.writeHead(503).end();
      },
    });
    await read(atlas);
    expect(describeOf(atlas).reading?.groups.map(({ isNew }) => isNew)).toEqual([null, null, null]);

    let asked = 0;
    const young = await startLogServer({
      groups: recorded.groups.rows,
      known: [],
      // Only the question about today has an answer.
      lastLines: (response) => response.end((asked += 1) === 1 ? JSON.stringify(lastLine()) : ''),
    });
    setServers({ machineId: atlas, port: young.port });
    await read(atlas);
    expect(describeOf(atlas).reading?.groups.map(({ isNew }) => isNew)).toEqual([null, null, null]);
  });

  it('shows 50 groups and says that there are more', async () => {
    const [example = {}] = recorded.groups.rows;
    const groups = Array.from({ length: 51 }, (_, index) => ({ ...example, group_text: `message ${index}` }));
    const { atlas } = await prepare({ groups });
    await read(atlas);
    expect(describeOf(atlas).reading).toMatchObject({ isMore: true });
    expect(describeOf(atlas).reading?.groups).toHaveLength(50);
  });

  it('says when the server that it read lacks the newest lines or the start of the day', async () => {
    const { atlas } = await prepare({ groups: [], lastLines: [lastLine(10 * hour)] });
    await read(atlas);
    expect(describeOf(atlas).reading).toMatchObject({
      groups: [],
      noLinesAfter: expect.any(String) as string,
      linesSince: null,
    });
    const young = await startLogServer({ groups: [], lastLines: [lastLine(0, exampleJournalId, hour)] });
    setServers({ machineId: atlas, port: young.port });
    await read(atlas);
    expect(describeOf(atlas).reading).toMatchObject({ noLinesAfter: null, linesSince: expect.any(String) as string });
  });

  it('fails in words, and keeps what was read before', async () => {
    const { atlas } = await prepare();
    await read(atlas);
    setServers({ machineId: atlas, ...nowhere });
    expect((await read(atlas))?.status).toBe('failed');
    expect(describeOf(atlas)).toMatchObject({
      isReading: false,
      readProblem: expect.stringContaining('No log server responded') as string,
    });
    expect(describeOf(atlas).reading?.groups).toHaveLength(3);
  });

  it('forgets the lines after an hour', async () => {
    const { atlas } = await prepare({ count: counted(1) });
    await read(atlas);
    expect(describeErrors(database, atlas, new Date(Date.now() + 61 * minute))?.reading).toBeNull();
    database
      .update(snapshot)
      .set({ fetchedAt: new Date(Date.now() - 61 * minute) })
      .where(eq(snapshot.integration, 'log_errors'))
      .run();
    forgetOldLogErrors(database);
    expect(JSON.stringify(database.select().from(snapshot).all())).not.toContain(sample);
  });

  it('runs once at a time for a machine, and not for one that Fleet only records', async () => {
    const { atlas } = await prepare();
    const first = startErrorReading(database, atlas);
    expect(startErrorReading(database, atlas)).toEqual(first);
    const recordedOnly = machines.addMachine({ name: 'dune', lifecycle: 'active', manageLevel: 'record' });
    expect(startErrorReading(database, recordedOnly.id).ok).toBe(false);
    expect(describeErrors(database, recordedOnly.id)).toBeNull();
  });
});

describe('hiding a message', () => {
  const prepare = async () => {
    const atlas = addMachine('atlas', exampleJournalId);
    const basalt = addMachine('basalt', otherJournalId);
    const server = await startLogServer({
      lastLines: [lastLine(), lastLine(0, otherJournalId)],
      groups: recorded.groups.rows,
    });
    setServers({ machineId: atlas, port: server.port });
    await read(atlas);
    await read(basalt);
    return { atlas, basalt, server };
  };
  const shown = (machineId: string) => describeOf(machineId).reading?.groups.map(({ pattern }) => pattern) ?? [];

  it.each([
    ['service', 1, 0],
    ['machine', 1, 0],
    ['everywhere', 1, 1],
  ] as const)('works for the scope %s at once', async (scope, onAtlas, onBasalt) => {
    const { atlas, basalt } = await prepare();
    const wanted: HideError = { machineId: atlas, ...exampleGroup, scope };
    expect(hideError(database, wanted, actor)).toEqual({ ok: true });
    // A second click changes nothing.
    expect(hideError(database, wanted, actor)).toEqual({ ok: true });
    expect(database.select().from(logIgnoreRule).all()).toHaveLength(1);
    expect(shown(atlas)).toHaveLength(3 - onAtlas);
    expect(shown(basalt)).toHaveLength(3 - onBasalt);
    expect(describeOf(basalt).rules).toHaveLength(onBasalt);
    const [rule] = describeOf(atlas).rules;
    expect(showError(database, { ruleId: rule?.id ?? '' }, actor)).toEqual({ ok: true });
    expect(shown(atlas)).toHaveLength(3);
  });

  it('refuses a text that is not on the page, and asks for new counts', async () => {
    const { atlas } = await prepare();
    const typed: HideError = { machineId: atlas, service: exampleGroup.service, pattern: '.*', scope: 'everywhere' };
    expect(hideError(database, typed, actor).ok).toBe(false);
    expect(database.select().from(taskRequest).all()).toHaveLength(0);
    hideError(database, { ...typed, pattern: exampleGroup.pattern }, actor);
    expect(
      database
        .select()
        .from(taskRequest)
        .all()
        .map(({ taskKey }) => taskKey),
    ).toEqual(['log_counts']);
  });

  it('sends the rules of the machine and of all machines with the question', async () => {
    const { atlas, basalt, server } = await prepare();
    database
      .insert(logIgnoreRule)
      .values([
        { machineId: atlas, service: null, pattern: 'only on atlas' },
        { machineId: basalt, service: null, pattern: 'only on basalt' },
        { machineId: null, service: null, pattern: 'on both' },
      ])
      .run();
    await count();
    const query =
      server.asked.find((one) => one.question === 'count' && one.query.includes(exampleJournalId))?.query ?? '';
    expect(query).toContain('only on atlas');
    expect(query).toContain('on both');
    expect(query).not.toContain('only on basalt');
  });
});

describe('machines whose logs stop', () => {
  const resultOf = (machineId: string) =>
    database
      .select()
      .from(checkResult)
      .where(eq(checkResult.machineId, machineId))
      .all()
      .find(({ checkKey }) => checkKey === logSilenceCheckKey);
  const textOf = (machineId: string) => JSON.stringify(resultOf(machineId)?.actual);
  /** As if the servers had answered for a day, or had been silent since this long. */
  function setServerState(machineId: string, silentFor: number | null) {
    const at = (ago: number) => new Date(Date.now() - ago).toISOString();
    const state =
      silentFor === null
        ? { lastAnswerAt: at(minute), answersSince: at(24 * hour) }
        : { lastAnswerAt: at(silentFor), answersSince: null };
    database.transaction((transaction) =>
      saveLogServerState(transaction, machineId, { ...state, trouble: null, store: null }),
    );
  }
  const prepare = async (...agoOnEach: (number | null)[]) => {
    const atlas = addMachine('atlas', exampleJournalId);
    addTailscaleReading(database, atlas);
    const servers = await Promise.all(
      agoOnEach.map(async (ago, index) => {
        const machineId = addMachine(`log0${index + 1}`, String(index).repeat(32), false);
        const lastLines = ago === null ? [] : [lastLine(ago)];
        setServerState(machineId, null);
        return { machineId, port: (await startLogServer({ lastLines })).port };
      }),
    );
    setServers(...servers);
    return { atlas, servers };
  };

  it('is fine while lines arrive on each server', async () => {
    const { atlas, servers } = await prepare(minute, 14 * minute);
    await look();
    expect(resultOf(atlas)?.status).toBe('ok');
    for (const { machineId } of servers) expect(resultOf(machineId)?.status).toBe('ok');
  });

  it('finds it on each server by itself', async () => {
    const { atlas } = await prepare(minute, 16 * minute);
    await look();
    expect(resultOf(atlas)?.status).toBe('changed');
    expect(textOf(atlas)).toContain('log02');
    expect(textOf(atlas)).not.toContain('log01');
  });

  it('finds a machine of which nothing ever arrived, when it should send', async () => {
    const { atlas } = await prepare(null);
    const quiet = addMachine('quiet', otherJournalId, false);
    await look();
    expect(resultOf(atlas)?.status).toBe('changed');
    expect(resultOf(quiet)?.status).not.toBe('changed');
  });

  it('makes one finding about a server that does not answer, and none about the machines', async () => {
    const { atlas, servers } = await prepare(minute, minute);
    const [first, second] = servers;
    if (!first || !second) throw new Error('There are two');
    setServers(first, { machineId: second.machineId, ...nowhere });
    await look();
    expect(resultOf(second.machineId)?.status).not.toBe('changed');
    setServerState(second.machineId, 16 * minute);
    await look();
    expect(resultOf(second.machineId)?.status).toBe('changed');
    expect(resultOf(atlas)?.status).not.toBe('changed');
    expect(resultOf(first.machineId)?.status).toBe('ok');
  });

  it('keeps a finding while the server is away and just after it is back, and ends it with a line', async () => {
    const { atlas, servers } = await prepare(16 * minute);
    const [server] = servers;
    if (!server) throw new Error('There is one');
    await look();
    expect(resultOf(atlas)?.status).toBe('changed');
    setServers({ machineId: server.machineId, ...nowhere });
    await look();
    expect(resultOf(atlas)?.status).toBe('changed');
    setServers(server);
    await look();
    expect(resultOf(atlas)?.status).toBe('changed');
    setServerState(server.machineId, null);
    setServers({ machineId: server.machineId, port: (await startLogServer({ lastLines: [lastLine()] })).port });
    await look();
    expect(resultOf(atlas)?.status).toBe('ok');
  });

  it('says nothing new about machines in the first 15 minutes after a server is back', async () => {
    const { atlas, servers } = await prepare(16 * minute);
    setServerState(servers[0]?.machineId ?? '', hour);
    await look();
    expect(resultOf(atlas)?.status).toBe('unknown');
  });

  it('makes none of a machine that is away', async () => {
    const { atlas } = await prepare(16 * minute);
    database.delete(snapshot).where(eq(snapshot.integration, 'tailscale')).run();
    addTailscaleReading(database, atlas, false);
    await look();
    expect(resultOf(atlas)?.status).not.toBe('changed');
  });

  it('makes none just after a machine is back, and one when it stays silent', async () => {
    const { atlas } = await prepare(16 * minute);
    const setOnline = (isOnline: boolean) => {
      database.delete(snapshot).where(eq(snapshot.integration, 'tailscale')).run();
      addTailscaleReading(database, atlas, isOnline);
    };
    setOnline(false);
    await look();
    setOnline(true);
    await look();
    expect(resultOf(atlas)?.status).not.toBe('changed');
    database.transaction((transaction) => saveAbsence(transaction, atlas, new Date(Date.now() - 16 * minute)));
    await look();
    expect(resultOf(atlas)?.status).toBe('changed');
  });

  it('asks a question that has a form when it knows the ID of no machine', async () => {
    const basalt = addMachine('basalt', null, false);
    const server = await startLogServer();
    setServers({ machineId: basalt, port: server.port });
    await look();
    expect(server.asked[0]?.query).toContain(`("${'0'.repeat(32)}")`);
  });

  it('finds it also when it looks only once an hour', async () => {
    const { atlas, servers } = await prepare(3 * hour);
    database.insert(schedule).values({ taskKey: 'log_silence', enabled: true, intervalSeconds: 3600 }).run();
    database
      .update(snapshot)
      .set({ fetchedAt: new Date(Date.now() - hour) })
      .where(eq(snapshot.integration, 'log_server'))
      .run();
    expect(servers).toHaveLength(1);
    await look();
    expect(resultOf(atlas)?.status).toBe('changed');
  });

  it('keeps the finding when the program is turned off, the lines are a day old and no server answers', async () => {
    const { atlas, servers } = await prepare(16 * minute);
    const [server] = servers;
    if (!server) throw new Error('There is one');
    await look();
    const sections = { system: { machine_id: { status: 'known', value: { id: exampleJournalId } } } };
    database.transaction((transaction) => saveAudit(transaction, atlas, { schema_version: 1, sections }, new Date()));
    setServers({ machineId: server.machineId, ...nowhere });
    await look();
    expect(resultOf(atlas)?.status).toBe('changed');
    setServers({ machineId: server.machineId, port: (await startLogServer()).port });
    setServerState(server.machineId, null);
    await look();
    expect(resultOf(atlas)?.status).toBe('changed');
    // The log server itself sends nothing, and its own result does not make it a machine that should.
    expect(resultOf(server.machineId)?.status).toBe('ok');
  });

  it('does not call a server away after the first try when Fleet was off', async () => {
    const { servers } = await prepare(minute);
    const machineId = servers[0]?.machineId ?? '';
    setServerState(machineId, 5 * hour);
    const longAgo = new Date(Date.now() - 5 * hour);
    database.update(snapshot).set({ fetchedAt: longAgo }).where(eq(snapshot.integration, 'log_server')).run();
    setServers({ machineId, ...nowhere });
    await look();
    expect(resultOf(machineId)?.status).not.toBe('changed');
  });

  it('asks for a full check of the Fleet host once its audit says that it sends its logs, as after install.sh --logs', async () => {
    const directory = createTemporaryDirectory();
    settings = { ...settings, FLEET_AUDIT_DIRECTORY: directory };
    const atlas = machines.addMachine({ name: 'atlas', lifecycle: 'active', isCentral: true }).id;
    const { port } = await startLogServer();
    setServers({ machineId: addMachine('basalt', otherJournalId), port });
    const auditAt = (minutesAgo: number, addresses: string[] | null) => {
      const generatedAt = new Date(Date.now() - minutesAgo * minute);
      const server = { waiting_bytes: 0, waiting_since: null, bytes_per_day: null, overflow_bytes: 0 };
      const more = { overflow_at: null, refused_blocks: 0, refused_at: null };
      const unknown = {
        buffer_bytes: null,
        looked_at: null,
        answered_at: null,
        uploaded_until: null,
        journal_gap_at: null,
        clock_ahead_seconds: null,
        clock_wrong_at: null,
        suppressed_lines: 0,
        suppressed_at: null,
        suppressed_from: null,
      };
      const running = { active_state: 'active', enabled_state: 'enabled', running: true, starts_at_boot: true };
      const services = addresses
        ? {
            vlagent: { status: 'known', value: running },
            log_delivery: {
              status: 'known',
              value: { servers: addresses.map((address) => ({ address, ...server, ...more })), ...unknown },
            },
          }
        : { vlagent: { status: 'absent' }, log_delivery: { status: 'absent' } };
      const audit = { schema_version: 1, generated_at: generatedAt.toISOString(), sections: { services } };
      writeFileSync(join(directory, 'latest.json'), JSON.stringify(audit));
      return { audit, generatedAt };
    };
    const save = ({ audit, generatedAt }: ReturnType<typeof auditAt>) => {
      const parsed = parseAudit(audit);
      if (!parsed) throw new Error('The audit has another form');
      database.transaction((transaction) => saveAudit(transaction, atlas, parsed, generatedAt));
    };
    const requests = () =>
      database
        .select({ machineId: taskRequest.machineId })
        .from(taskRequest)
        .where(eq(taskRequest.taskKey, 'full_check'))
        .all();
    save(auditAt(50, null));
    await look();
    auditAt(40, null);
    await look();
    expect(requests()).toEqual([]);
    const sending = auditAt(1, [`http://127.0.0.1:${port}`]);
    await look();
    expect(requests()).toEqual([{ machineId: atlas }]);
    database.delete(taskRequest).run();
    save(sending);
    expect(readLogDelivery(database, settings).machines.find(({ id }) => id === atlas)?.sends).toBe('yes');
    await look();
    expect(requests()).toEqual([]);
  });

  it('takes an answer that was cut off for none', async () => {
    const { atlas, servers } = await prepare(minute);
    const rows = Array.from({ length: 10 }, (_, index) => lastLine(0, String(index).repeat(32)));
    setServers({
      machineId: servers[0]?.machineId ?? '',
      port: (
        await startLogServer({
          lastLines: (response) => response.end(rows.map((row) => JSON.stringify(row)).join('\n')),
        })
      ).port,
    });
    await look();
    expect(resultOf(atlas)?.status).toBe('unknown');
  });

  describe('with a log server that is away, flaps or is just back', () => {
    const start = new Date('2026-12-15T10:00:00Z');
    type Times = (minuteOfDay: number) => boolean;
    const fine: Times = () => true;
    const down: Times = () => false;
    /** Every second look finds it away. */
    const flapping: Times = (at) => (at / 5) % 2 === 0;
    const backAt =
      (moment: number): Times =>
      (at) =>
        at >= moment;

    /**
     * Looks every 5 minutes at two machines and the log servers. `sender` sends to those servers in `sendsTo`, and `steady` to all.
     * Lines that wait for a server arrive when it is back.
     */
    async function run({
      servers: times,
      sendsTo,
      until = 30,
      every = 5,
      isFleetOff = () => false,
      isSetUp = true,
    }: {
      servers: Times[];
      sendsTo: number[];
      until?: number;
      every?: number;
      isFleetOff?: Times;
      /** Whether `fleet-audit` found the program that sends logs. */
      isSetUp?: boolean;
    }) {
      vi.useFakeTimers({ toFake: ['Date'], now: start });
      onTestFinished(() => void vi.useRealTimers());
      const sender = addMachine('atlas', exampleJournalId, isSetUp);
      const steady = addMachine('basalt', otherJournalId);
      const servers = await Promise.all(
        times.map(async (isUp, index) => {
          const machineId = addMachine(`log0${index + 1}`, String(index).repeat(32), false);
          const answer = (response: ServerResponse) => {
            const at = (Date.now() - start.getTime()) / minute;
            if (!isUp(at)) return response.writeHead(502).end();
            const rows = [lastLine(0, otherJournalId), ...(sendsTo.includes(index) ? [lastLine()] : [])];
            return response.end(rows.map((row) => JSON.stringify(row)).join('\n'));
          };
          return { machineId, port: (await startLogServer({ lastLines: answer })).port };
        }),
      );
      setServers(...servers);
      for (let at = 0; at <= until; at += every) {
        if (isFleetOff(at)) continue;
        vi.setSystemTime(start.getTime() + at * minute);
        await look();
      }
      const critical = database.select().from(notification).all();
      return { sender, steady, servers: servers.map(({ machineId }) => machineId), critical };
    }

    it.each([
      ['both are fine', [fine, fine], 'ok', 'changed', 'changed'],
      ['one is down', [fine, down], 'ok', 'ok', 'changed'],
      ['one flaps', [fine, flapping], 'ok', 'ok', 'changed'],
      ['one is just back', [fine, backAt(25)], 'ok', 'ok', 'changed'],
      ['both are down', [down, down], 'unknown', 'unknown', 'unknown'],
      ['the only one is fine', [fine], 'ok', 'ok', 'changed'],
      ['the only one is down', [down], 'unknown', 'unknown', 'unknown'],
      ['the only one flaps', [flapping], 'unknown', 'unknown', 'unknown'],
      ['the only one is just back', [backAt(25)], 'unknown', 'unknown', 'unknown'],
    ] as const)('when %s, decides by those that can tell', async (_, servers, toAll, toFirst, toNone) => {
      for (const [sendsTo, expected] of [
        [[0, 1], toAll],
        [[0], toFirst],
        [[], toNone],
      ] as const) {
        database = await createDatabase();
        machines = prepareMachines(database);
        const { sender, steady } = await run({ servers: [...servers], sendsTo: [...sendsTo] });
        expect(resultOf(sender)?.status).toBe(expected);
        expect(resultOf(steady)?.status).toBe(toAll);
        expect(resultOf(sender)?.checkedAt.getTime()).toBe(Date.now());
      }
    });

    it('says why nobody can tell, and since when', async () => {
      const { sender } = await run({ servers: [(at) => at < 30], sendsTo: [0], until: 40 });
      expect(textOf(sender)).toContain('The log server log01 has not responded since Dec 15, 2026, 10:25 AM');
    });

    it.each([
      ['flaps', flapping],
      ['is down', down],
    ])('tells the owner once of a server that %s for an hour', async (_, isUp) => {
      const { servers, critical } = await run({
        servers: [fine, (at) => at > 300 || isUp(at)],
        sendsTo: [0, 1],
        until: 300,
      });
      expect(critical).toHaveLength(1);
      expect(critical[0]?.body).toContain('has not worked reliably for more than an hour');
      expect(resultOf(servers[1] ?? '')?.status).toBe('changed');
    });

    it('ends it after a calm hour', async () => {
      const ended = await run({ servers: [(at) => at > 90 || flapping(at)], sendsTo: [0], until: 160 });
      expect(ended.critical).toHaveLength(1);
      expect(resultOf(ended.servers[0] ?? '')?.status).toBe('ok');
      expect(resultOf(ended.sender)?.status).toBe('ok');
    });

    it('makes none of one short outage', async () => {
      const { servers, critical } = await run({ servers: [(at) => at < 20 || at > 30], sendsTo: [0], until: 180 });
      expect(critical).toHaveLength(0);
      expect(resultOf(servers[0] ?? '')?.status).toBe('ok');
    });

    it('makes none of two failures that are hours apart, when it looks once an hour', async () => {
      database.insert(schedule).values({ taskKey: 'log_silence', enabled: true, intervalSeconds: 3600 }).run();
      const { critical } = await run({
        servers: [(at) => at !== 120 && at !== 360],
        sendsTo: [0],
        until: 600,
        every: 60,
      });
      expect(critical).toHaveLength(0);
    });

    it('goes on with the same finding when Fleet was off for hours and the server is still down', async () => {
      const { sender, servers, critical } = await run({
        servers: [(at) => at < 10],
        sendsTo: [0],
        until: 400,
        isFleetOff: (at) => at > 100 && at < 300,
      });
      expect(critical).toHaveLength(1);
      expect(resultOf(servers[0] ?? '')?.differences?.[0]).toMatchObject({ severity: 'critical' });
      expect(textOf(servers[0] ?? '')).toContain('not worked reliably');
      // And nobody says that it responded when Fleet came back.
      expect(textOf(sender)).toContain('since Dec 15, 2026, 10:05 AM');
    });

    it('tells nobody of old trouble when a log server comes back to the list after weeks', async () => {
      const { servers, critical } = await run({
        servers: [(at) => at > 120 * 24 * 60 + 5],
        sendsTo: [0],
        until: 120 * 24 * 60 + 30,
        isFleetOff: (at) => at > 100 && at < 120 * 24 * 60,
      });
      expect(critical).toHaveLength(1);
      expect(resultOf(servers[0] ?? '')?.status).toBe('ok');
    });

    it('stays unknown for a machine of which only its lines say that it sends', async () => {
      const { sender } = await run({ servers: [(at) => at < 10], sendsTo: [0], isSetUp: false });
      expect(resultOf(sender)?.status).toBe('unknown');
    });
  });

  describe('with lines from the future', () => {
    const noon = new Date('2026-12-15T12:00:00Z');
    const metrics = (received: number, { newest = noon, readOnly = 0, discarded = 0 } = {}) =>
      [
        `vl_rows_ingested_total{type="nativeinsert"} ${received}`,
        `vl_storage_log_max_timestamp_seconds ${newest.getTime() / 1000}`,
        `vl_storage_is_read_only{path="/data"} ${readOnly}`,
        `vl_rows_dropped_total{reason="debug"} 5`,
        `vl_rows_dropped_total{reason="too_big_timestamp"} ${discarded}`,
      ].join('\n');
    const line: LogRow[] = [{ _time: noon.toISOString() }];

    async function prepareStore() {
      vi.useFakeTimers({ toFake: ['Date'], now: noon });
      onTestFinished(() => void vi.useRealTimers());
      const atlas = addMachine('atlas', exampleJournalId);
      const logMachine = addMachine('log01', otherJournalId, false);
      setServerState(logMachine, null);
      const state = {
        metrics: metrics(100),
        ofToday: line,
        older: '40',
        ahead: '0',
        aheadOf: [] as LogRow[],
        lastLines: [lastLine()],
      };
      const send = (rows: () => LogRow[]) => (response: ServerResponse) =>
        response.end(
          rows()
            .map((row) => JSON.stringify(row))
            .join('\n'),
        );
      const { port } = await startLogServer(
        {
          lastLines: send(() => state.lastLines),
          ofToday: send(() => state.ofToday),
          older: send(() => [{ lines: state.older }]),
          ahead: send(() => [{ lines: state.ahead }]),
          aheadOf: send(() => state.aheadOf),
        },
        () => state.metrics,
      );
      setServers({ machineId: logMachine, port });
      const told = () => database.select().from(notification).all();
      /** With a look every 5 minutes. */
      const pass = async (minutes: number) => {
        for (let passed = 0; passed < minutes; passed += 5) {
          vi.setSystemTime(Date.now() + 5 * minute);
          if (state.lastLines.length > 0) state.lastLines = [lastLine()];
          await look();
        }
      };
      return { atlas, logMachine, state, told, pass };
    }

    it('tells once that a store discards the lines of today, and does not blame the machines', async () => {
      const { atlas, logMachine, state, told, pass } = await prepareStore();
      await look();
      expect(resultOf(logMachine)?.status).toBe('ok');
      // Today goes with all its lines.
      Object.assign(state, { ofToday: [], older: '0' });
      for (const received of [200, 300, 50]) {
        Object.assign(state, { metrics: metrics(received), lastLines: [] });
        await pass(5);
        expect(resultOf(atlas)?.status).toBe('unknown');
      }
      expect(told()).toHaveLength(1);
      expect(told()[0]?.body).toContain('discards new lines');
      expectReadableEntries(database, [/critical finding/]);
      expect(resultOf(atlas)?.status).toBe('unknown');
      expect(textOf(atlas)).toContain('does not store new lines');
      const shown = () => readLogDelivery(database, settings).servers[0]?.health;
      expect(shown()).toMatchObject({ isRefusing: true });
      // An answer without the numbers ends nothing.
      state.metrics = '';
      await look();
      expect(resultOf(logMachine)?.status).toBe('changed');
      Object.assign(state, { metrics: metrics(60), ofToday: line, lastLines: [lastLine()] });
      await look();
      expect(shown()).toMatchObject({ isRefusing: false });
      // Until the others have sent their lines again, nobody is called silent.
      state.lastLines = [];
      await look();
      expect(resultOf(atlas)?.status).toBe('unknown');
      expect(resultOf(logMachine)?.status).toBe('changed');
      state.lastLines = [lastLine()];
      await pass(61);
      expect(resultOf(logMachine)?.status).toBe('ok');
      expect(resultOf(atlas)?.status).toBe('ok');
      expect(told()).toHaveLength(1);
    });

    it('does not take lines that waited over midnight for a refusal', async () => {
      const { logMachine, state, told, pass } = await prepareStore();
      await look();
      for (let more = 1; more <= 6; more += 1) {
        Object.assign(state, { ofToday: [], older: String(40 + more * 100), metrics: metrics(100 + more * 100) });
        await pass(5);
      }
      expect(resultOf(logMachine)?.status).not.toBe('changed');
      expect(told()).toHaveLength(0);
    });

    it('blames no machine at the first look after a full disk, also when it looks once an hour', async () => {
      database.insert(schedule).values({ taskKey: 'log_silence', enabled: true, intervalSeconds: 3600 }).run();
      const { atlas, state } = await prepareStore();
      for (const readOnly of [1, 0]) {
        Object.assign(state, { metrics: metrics(100, { readOnly }), lastLines: [] });
        vi.setSystemTime(Date.now() + hour);
        await look();
        expect(resultOf(atlas)?.status).toBe('unknown');
      }
    });

    it('ends the finding about discarded lines also while the disk is full', async () => {
      const { logMachine, state, pass } = await prepareStore();
      await look();
      for (const received of [200, 300]) {
        Object.assign(state, { ofToday: [], older: '0', metrics: metrics(received) });
        await pass(5);
      }
      Object.assign(state, { ofToday: line, metrics: metrics(400, { readOnly: 1 }) });
      await pass(65);
      expect(resultOf(logMachine)?.differences?.map(({ id }) => id)).toEqual(['log_server_full']);
    });

    it('tells once of a full disk that is freed and full again, and blames no machine when it takes lines again', async () => {
      const { atlas, logMachine, state, told, pass } = await prepareStore();
      for (const readOnly of [1, 0, 1, 0]) {
        Object.assign(state, { metrics: metrics(100, { readOnly }), lastLines: [] });
        await pass(5);
        expect(resultOf(logMachine)?.status).toBe('changed');
        expect(resultOf(atlas)?.status).toBe('unknown');
      }
      expect(told()).toHaveLength(1);
      expect(told()[0]?.body).toContain('its disk is nearly full');
      state.lastLines = [lastLine()];
      await pass(61);
      expect(resultOf(logMachine)?.status).toBe('ok');
      expect(told()).toHaveLength(1);
    });

    it('does not take the first minutes of a day for a refusal', async () => {
      const { logMachine, state, told } = await prepareStore();
      vi.setSystemTime(new Date('2026-12-16T00:04:00Z'));
      Object.assign(state, { ofToday: [] });
      await look();
      state.metrics = metrics(200);
      await look();
      expect(resultOf(logMachine)?.status).not.toBe('changed');
      expect(told()).toHaveLength(0);
    });

    it('finds days later than tomorrow and a full disk', async () => {
      const { logMachine, state } = await prepareStore();
      state.metrics = metrics(100, { newest: new Date('2026-12-16T23:59:00Z') });
      await look();
      expect(resultOf(logMachine)?.status).toBe('ok');
      state.metrics = metrics(100, { newest: new Date('2026-12-17T00:00:00Z'), readOnly: 1 });
      await look();
      expect(resultOf(logMachine)?.differences?.map(({ id }) => id)).toEqual([
        'log_server_full',
        'log_server_later_days',
      ]);
    });

    it('names the machine whose lines are ahead, as one finding whatever their number is', async () => {
      const { atlas, state } = await prepareStore();
      for (const lines of ['7', '9']) {
        Object.assign(state, {
          ahead: '12',
          aheadOf: [{ journal_id: exampleJournalId, lines }],
          metrics: metrics(100, { discarded: 3 }),
        });
        await look();
      }
      expect(textOf(atlas)).toContain('9 lines have a time in the future');
      const changes = database.select().from(event).where(eq(event.machineId, atlas)).all();
      expect(changes.filter(({ type }) => type === 'check_changed')).toHaveLength(1);
      expect(readLogDelivery(database, settings).servers[0]?.health).toMatchObject({
        linesAhead: 12,
        discardedLines: 3,
      });
    });
  });

  it('ends all when the log servers are taken out', async () => {
    const { atlas } = await prepare(16 * minute);
    await look();
    setServers();
    expect(await look()).toEqual({ skipped: expect.any(String) as string });
    expect(resultOf(atlas)?.status).not.toBe('changed');
  });
});
