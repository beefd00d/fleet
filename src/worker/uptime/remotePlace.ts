import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { Database } from '../../server/database/connection';
import { writeLog } from '../../server/log';
import type { WorkerSettings } from '../../server/settings';
import type { Access } from '../../server/ssh/access';
import { loginWithFleetKey } from '../setUpMachine/login';
import { commandEnvironment, rememberRefusal, runSsh, writeKnownSshFiles } from '../ssh';
import { runCommand } from '../runCommand';
import { batchCommand, readAnswerLine, writeBatchInput, type Question } from './batchScript';
import {
  cannotLookUp,
  PlaceProblem,
  type Lookup,
  type Place,
  type Probe,
  type ProbeAnswer,
  type SeenAddress,
} from './place';

const gatherMilliseconds = 40;
const loginMilliseconds = 10_000;
/** Longer than the longest question: the 10 seconds of a monitor, and what a machine with much to do needs on top. */
const silenceMilliseconds = 14_000;
const longestRoundMilliseconds = 5 * 60_000;
const closeMilliseconds = 2000;
/** Of one round, and of one name. More than any real answer, so that the machine cannot fill the memory of the worker. */
const mostOutputBytes = 4_000_000;
const mostAddresses = 50;
const noAnswer = 'This machine did not respond in time';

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
  isLookup: boolean;
  addresses: SeenAddress[];
  resolve: (answer: Lookup | ProbeAnswer) => void;
  reject: (reason: unknown) => void;
};

/** The program on the other machine, which answers all questions of a round over one session. SSH servers allow only 10 of them at once. */
interface Channel {
  input: PassThrough;
  open: Map<number, Settle>;
  stop: AbortController;
  silence: NodeJS.Timeout | undefined;
}

/** Asks from another machine, over one SSH connection that stays open. What is asked at the same moment goes in together. */
export function createRemotePlace(
  machine: Pick<Place, 'machineId' | 'name' | 'ownAddresses'>,
  access: Access,
  { database, settings }: { database: Database; settings: WorkerSettings },
): Place {
  const directory = mkdtempSync(join(tmpdir(), 'fleet-uptime-keys-'));
  const sharedConnection = connectionFileOf(access);
  const waiting: { question: Question; settle: Settle }[] = [];
  let timer: NodeJS.Timeout | undefined;
  let current: Channel | undefined;
  let nextNumber = 1;
  let login: Promise<void> | undefined;
  let isClosed = false;

  const logIn = async (signal: AbortSignal) => {
    const files = writeKnownSshFiles({ directory, settings, protectSecret: () => undefined }, access);
    // One command before all others, so that they find the connection and do not each open one.
    const { code, problems, gatewayProblem } = await runSsh({ directory, signal }, access, files, {
      command: 'true',
      loginWith: loginWithFleetKey,
      timeoutMilliseconds: loginMilliseconds,
      sharedConnection,
    });
    if (code !== 0) {
      await forgetConnection();
      if (gatewayProblem) throw new PlaceProblem(gatewayProblem);
      const log = (text: string) =>
        writeLog('warning', 'A machine refused the login for the monitors', { machine: machine.name, error: text });
      const refusal = await rememberRefusal({ database, signal, log }, access, problems, loginWithFleetKey);
      // At once and until the owner has repaired it, so that it does not hold back an alert of the others.
      throw new PlaceProblem(refusal ?? 'Fleet could not log in to this machine', refusal !== null);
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

  /** Nothing came back for too long. Every later command would wait for the same dead connection. */
  const watch = (channel: Channel) => {
    clearTimeout(channel.silence);
    if (channel.open.size > 0) channel.silence = setTimeout(() => channel.stop.abort(), silenceMilliseconds);
  };

  const readLine = (channel: Channel, line: string) => {
    const read = readAnswerLine(line);
    const settle = read && channel.open.get(read.number);
    // An answer to another question than the one with this number would be read as something that it is not.
    if (!settle || settle.isLookup === 'answer' in read) return;
    if ('address' in read) {
      if (settle.addresses.length < mostAddresses) settle.addresses.push(read.address);
      return;
    }
    channel.open.delete(read.number);
    watch(channel);
    if ('answer' in read) settle.resolve(read.answer);
    else {
      const { canLookUpOthers, ...found } = read.lookup;
      const { addresses } = settle;
      // The name server told of an address after it, or the machine contradicts itself.
      const unanswered = found.unanswered.filter((family) => !addresses.some((entry) => entry.family === family));
      const hasNothing = addresses.length === 0 && !found.hasHiddenIpv6;
      if (hasNothing && unanswered.length > 0 && !canLookUpOthers) {
        settle.reject(new PlaceProblem(cannotLookUp));
      } else settle.resolve({ ...found, addresses, unanswered });
    }
  };

  const runChannel = async (channel: Channel, signal: AbortSignal) => {
    let reason: unknown = new PlaceProblem(noAnswer);
    try {
      login ??= logIn(signal);
      await login;
      // Writing the keys again would leave them behind.
      if (isClosed) return;
      const files = writeKnownSshFiles({ directory, settings, protectSecret: () => undefined }, access);
      watch(channel);
      await runSsh({ directory, signal: AbortSignal.any([signal, channel.stop.signal]) }, access, files, {
        command: batchCommand,
        input: channel.input,
        loginWith: loginWithFleetKey,
        timeoutMilliseconds: longestRoundMilliseconds,
        sharedConnection,
        mostOutputBytes,
        onLine: (line) => readLine(channel, line),
      });
      await forgetConnection();
    } catch (error) {
      if (!channel.stop.signal.aborted) reason = error;
      else if (!isClosed) await forgetConnection();
    } finally {
      clearTimeout(channel.silence);
      if (current === channel) current = undefined;
      channel.open.forEach(({ reject }) => reject(reason));
      channel.open.clear();
    }
  };

  const sendWaiting = (signal: AbortSignal) => {
    timer = undefined;
    const questions = waiting.splice(0);
    if (!current) {
      current = { input: new PassThrough(), open: new Map(), stop: new AbortController(), silence: undefined };
      void runChannel(current, signal);
    }
    const channel = current;
    try {
      channel.input.write(writeBatchInput(questions.map(({ question }) => question)));
      questions.forEach(({ question, settle }) => channel.open.set(question.number, settle));
      if (channel.silence) watch(channel);
    } catch (error) {
      questions.forEach(({ settle }) => settle.reject(error));
    }
  };

  const send = <Answer extends Lookup | ProbeAnswer>(
    question: { lookup: string } | { probe: Probe },
    signal: AbortSignal,
  ) =>
    new Promise<Answer>((resolve, reject) => {
      // A check that was given up at its time limit can still go on behind it.
      if (isClosed) {
        reject(new PlaceProblem(noAnswer));
        return;
      }
      const settle: Settle = {
        isLookup: 'lookup' in question,
        addresses: [],
        resolve: (answer) => resolve(answer as Answer),
        reject,
      };
      waiting.push({ question: { number: nextNumber, ...question }, settle });
      nextNumber += 1;
      timer ??= setTimeout(() => sendWaiting(signal), gatherMilliseconds);
    });

  return {
    ...machine,
    resolve: (lookup, signal) => send<Lookup>({ lookup }, signal),
    ask: (probe, signal) => send<ProbeAnswer>({ probe }, signal),
    close: () => {
      isClosed = true;
      clearTimeout(timer);
      waiting.splice(0).forEach(({ settle }) => settle.reject(new PlaceProblem(noAnswer)));
      current?.stop.abort();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
