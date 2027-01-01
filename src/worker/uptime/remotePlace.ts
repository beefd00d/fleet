import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkerSettings } from '../../server/settings';
import type { Access } from '../../server/ssh/access';
import { loginWithFleetKey } from '../setUpMachine/login';
import { commandEnvironment, runSsh, writeKnownSshFiles } from '../ssh';
import { runCommand } from '../runCommand';
import { batchCommand, readAnswerLine, writeBatchInput, type Question } from './batchScript';
import { PlaceProblem, type Place, type ProbeAnswer, type SeenAddress } from './place';

const gatherMilliseconds = 40;
/** SSH servers allow 10 over one connection, and a batch is over before the next ones are needed. */
const mostBatchesAtOnce = 6;
const loginMilliseconds = 10_000;
/** For what is not the question itself: the way there, and starting the programs. */
const extraMilliseconds = 3000;
const lookupMilliseconds = 11_000;
const closeMilliseconds = 2000;
/** Of one batch, and of one name. More than any real answer, so that the machine cannot fill the memory of the worker. */
const mostOutputBytes = 1_000_000;
const mostAddresses = 50;
const noAnswer = 'This machine gave no answer in time';

/** In memory of the worker, and away with it. */
let connectionDirectory: string | undefined;
function connectionFileOf({ id, host, port, username, hostKey }: Access): string {
  if (!connectionDirectory) {
    connectionDirectory = join(tmpdir(), `fleet-uptime-${randomBytes(4).toString('hex')}`);
    mkdirSync(connectionDirectory, { mode: 0o700 });
  }
  // Short, because the path of a socket has room for about 100 characters. Another login or host key gets another connection.
  const name = createHash('sha256').update([id, host, port, username, hostKey].join(' ')).digest('hex').slice(0, 16);
  return join(connectionDirectory, name);
}

type Settle = {
  addresses: SeenAddress[];
  resolve: (answer: SeenAddress[] | ProbeAnswer) => void;
  reject: (reason: Error) => void;
};

/** Asks from another machine, over one SSH connection that stays open. What is asked at the same moment goes in one command. */
export function createRemotePlace(
  machine: Pick<Place, 'machineId' | 'name' | 'ownAddresses'>,
  access: Access,
  settings: WorkerSettings,
): Place {
  const directory = mkdtempSync(join(tmpdir(), 'fleet-uptime-keys-'));
  const sharedConnection = connectionFileOf(access);
  const waiting: { question: Question; settle: Settle; limit: number }[] = [];
  let timer: NodeJS.Timeout | undefined;
  let running = 0;
  let nextNumber = 1;
  let login: Promise<void> | undefined;
  let isClosed = false;

  const logIn = async (signal: AbortSignal) => {
    const files = writeKnownSshFiles({ directory, settings, protectSecret: () => undefined }, access);
    // One command before all others, so that they find the connection and do not each open one.
    const { code, gatewayProblem } = await runSsh({ directory, signal }, access, files, {
      command: 'true',
      loginWith: loginWithFleetKey,
      timeoutMilliseconds: loginMilliseconds,
      sharedConnection,
    });
    if (code !== 0) {
      await forgetConnection();
      throw new PlaceProblem(gatewayProblem ?? 'Fleet could not log in to this machine');
    }
  };

  const forgetConnection = async () => {
    // Its server may be gone without a word, and every later command would wait for it.
    await runCommand('ssh', ['-F', '/dev/null', '-o', `ControlPath=${sharedConnection}`, '-O', 'exit', 'fleet'], {
      environment: commandEnvironment({ directory }),
      signal: AbortSignal.timeout(closeMilliseconds),
    }).catch(() => undefined);
    rmSync(sharedConnection, { force: true });
  };

  const sendNext = (signal: AbortSignal) => {
    clearTimeout(timer);
    timer = undefined;
    if (waiting.length === 0 || running >= mostBatchesAtOnce) return;
    running += 1;
    void runBatch(waiting.splice(0), signal).finally(() => {
      running -= 1;
      sendNext(signal);
    });
  };

  const runBatch = async (batch: typeof waiting, signal: AbortSignal) => {
    const open = new Map(batch.map((entry) => [entry.question.number, entry.settle]));
    const failAll = (reason: Error) => open.forEach(({ reject }) => reject(reason));
    try {
      login ??= logIn(signal);
      await login;
      // Writing the keys again would leave them behind.
      if (isClosed) throw new PlaceProblem(noAnswer);
      const files = writeKnownSshFiles({ directory, settings, protectSecret: () => undefined }, access);
      const { hasTimedOut, code } = await runSsh({ directory, signal }, access, files, {
        command: batchCommand,
        input: writeBatchInput(batch.map(({ question }) => question)),
        loginWith: loginWithFleetKey,
        timeoutMilliseconds: Math.max(...batch.map(({ limit }) => limit)) + extraMilliseconds,
        sharedConnection,
        mostOutputBytes,
        onLine: (line) => {
          const read = readAnswerLine(line);
          const settle = read && open.get(read.number);
          if (!settle) return;
          if ('address' in read) {
            if (settle.addresses.length < mostAddresses) settle.addresses.push(read.address);
            return;
          }
          open.delete(read.number);
          settle.resolve('answer' in read ? read.answer : settle.addresses);
        },
      });
      if (open.size > 0) failAll(new PlaceProblem(noAnswer));
      if (hasTimedOut || code !== 0) await forgetConnection();
    } catch (error) {
      failAll(error instanceof Error ? error : new PlaceProblem(noAnswer));
    }
  };

  const send = <Answer extends SeenAddress[] | ProbeAnswer>(
    question: { lookup: string } | { probe: Parameters<Place['ask']>[0] },
    signal: AbortSignal,
  ) =>
    new Promise<Answer>((resolve, reject) => {
      // A check that was given up at its time limit can still go on behind it.
      if (isClosed) {
        reject(new PlaceProblem(noAnswer));
        return;
      }
      const limit = 'probe' in question ? question.probe.timeoutMilliseconds : lookupMilliseconds;
      const settle: Settle = { addresses: [], resolve: (answer) => resolve(answer as Answer), reject };
      waiting.push({ question: { number: nextNumber, ...question }, settle, limit });
      nextNumber += 1;
      timer ??= setTimeout(() => sendNext(signal), gatherMilliseconds);
    });

  return {
    ...machine,
    resolve: (lookup, signal) => send<SeenAddress[]>({ lookup }, signal),
    ask: (probe, signal) => send<ProbeAnswer>({ probe }, signal),
    close: () => {
      isClosed = true;
      clearTimeout(timer);
      waiting.splice(0).forEach(({ settle }) => settle.reject(new PlaceProblem(noAnswer)));
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
