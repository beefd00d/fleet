import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { OutsideAnswer } from '../../server/checks/observation';
import { canLogInAlone, findWayIn } from '../../server/ssh/access';
import type { MachineReading } from '../readMachine/auditAlone';
import { loginWithFleetKey } from '../setUpMachine/login';
import { runSsh, writeKnownSshFiles } from '../ssh';

export type AskedPort = Pick<OutsideAnswer, 'address' | 'family' | 'port'>;
/** `no_route` when the machine that looks cannot even try, such as IPv6 without IPv6 there. */
export type PortFound = AskedPort & { answer: OutsideAnswer['answer'] | 'no_route'; isSsh: boolean };

const secondsForPort = 5;
const portsAtOnce = 64;
const loginMilliseconds = 60_000;
const mostProblemCharacters = 300;

/** Runs as the user of the login, without root, and leaves nothing behind. It gets what it asks as the text `ASKED`. */
const program = `
import concurrent.futures, json, socket

# The empty line marks the end of the login.
print(flush=True)

def ask(target):
    family = socket.AF_INET6 if ":" in target["address"] else socket.AF_INET
    is_ssh = False
    with socket.socket(family, socket.SOCK_STREAM) as connection:
        connection.settimeout(${secondsForPort})
        try:
            connection.connect((target["address"], target["port"]))
            answer = "open"
        except ConnectionRefusedError:
            answer = "refused"
        except TimeoutError:
            answer = "silent"
        except OSError:
            answer = "no_route"
        if answer == "open":
            try:
                is_ssh = connection.recv(4) == b"SSH-"
            except OSError:
                pass
    return {**target, "answer": answer, "isSsh": is_ssh}

with concurrent.futures.ThreadPoolExecutor(${portsAtOnce}) as pool:
    print(json.dumps(list(pool.map(ask, json.loads(ASKED)))))
`;

const answersSchema = z.array(
  z.object({
    address: z.string(),
    port: z.number().int(),
    answer: z.enum(['open', 'refused', 'silent', 'no_route']),
    isSsh: z.boolean(),
  }),
);

/** Lets another machine try the ports. What it says is used only for what it was asked. */
export async function askOtherMachine(
  { database, settings, signal, machineId, reads }: MachineReading,
  asked: AskedPort[],
): Promise<PortFound[] | { problem: string }> {
  const adminUser = settings.FLEET_ADMIN_USER;
  const access = findWayIn(database, machineId, adminUser);
  if (!access?.hostKey || !canLogInAlone(database, machineId, adminUser)) {
    return { problem: 'Fleet has no working login there' };
  }
  const directory = mkdtempSync(join(tmpdir(), 'fleet-look-'));
  try {
    const files = writeKnownSshFiles({ directory, settings, protectSecret: () => undefined }, access);
    const targets = JSON.stringify(asked.map(({ address, port }) => ({ address, port })));
    const startedAt = performance.now();
    const { output, problems, hasTimedOut, firstOutputAfter } = await runSsh({ directory, signal }, access, files, {
      command: 'python3 -IB -',
      // JSON in JSON is a text of Python too.
      input: `ASKED = ${JSON.stringify(targets)}\n${program}`,
      loginWith: loginWithFleetKey,
      // Each port can take the time for the connection and for the greeting.
      timeoutMilliseconds: loginMilliseconds + Math.ceil(asked.length / portsAtOnce) * 2 * secondsForPort * 1000,
    });
    const total = performance.now() - startedAt;
    reads?.push({
      machineId,
      login: Math.round(firstOutputAfter ?? total),
      program: firstOutputAfter === null ? null : Math.round(total - firstOutputAfter),
      save: null,
      answerBytes: Buffer.byteLength(output.trim()),
    });
    if (hasTimedOut) return { problem: 'no response in time' };
    const found = parseAnswers(output);
    if (!found)
      return { problem: problems.trim().split('\n').at(-1)?.slice(0, mostProblemCharacters) || 'no response' };
    const answers = asked.flatMap((target) => {
      const answer = found.find(({ address, port }) => address === target.address && port === target.port);
      return answer ? [{ ...target, answer: answer.answer, isSsh: answer.isSsh }] : [];
    });
    return answers.length === asked.length ? answers : { problem: 'part of the response is missing' };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function parseAnswers(output: string) {
  try {
    // The last line, because some providers print a greeting.
    return answersSchema.safeParse(JSON.parse(output.trim().split('\n').at(-1) ?? '')).data;
  } catch {
    return undefined;
  }
}
