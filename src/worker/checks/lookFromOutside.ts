import { eq } from 'drizzle-orm';
import { listPortsThatAnswered } from '../../server/checks/portsThatAnswered';
import type { OutsideAnswer, OutsideLook } from '../../server/checks/observation';
import { readOutsideMachineId } from '../../server/checks/outsideMachine';
import { machine } from '../../server/database/schema';
import { listPublicAddresses, readLockdownState } from '../../server/ssh/lockdownState';
import { addressFamilyLabels, defaultSshPort, fleetSshPort, portsTriedFromOutside } from '../../shared';
import { saveSshAnswers } from '../lockdown/lookFromOutside';
import type { MachineReading } from '../readMachine/auditAlone';
import { probePort, probeSshBanner } from '../ssh';
import { askOtherMachine, type AskedPort, type PortFound } from './askOtherMachine';

type Machine = typeof machine.$inferSelect;

/** A machine with more than these in use gets the first ones tried, and the rest is a problem that the owner sees. */
const mostPorts = 300;
const portsAtOnce = 32;
const sshPorts: readonly number[] = [defaultSshPort, fleetSshPort];

/**
 * Tries the public addresses of a machine from another one: IPv4 from here, and IPv6 and the addresses of the central machine from the
 * machine that the owner has chosen. An address that nobody can try is `notChecked` and never closed.
 */
export async function lookFromOutside(
  reading: MachineReading,
  target: Machine,
  portsInUse: readonly number[],
  { portsAlways = portsTriedFromOutside }: { portsAlways?: readonly number[] } = {},
): Promise<OutsideLook> {
  const { database, settings, signal } = reading;
  const addresses = listPublicAddresses(database, target);
  const look: OutsideLook = { answers: [], problems: [], notChecked: [] };
  if (addresses.length === 0) return look;
  if (settings.NODE_ENV !== 'production') {
    look.notChecked.push('Fleet does not check addresses from outside in development mode');
    return look;
  }
  // Those that answered before first, because only a new look can say that they are closed now.
  const wanted = [...new Set([...portsAlways, ...listPortsThatAnswered(database, target.id), ...portsInUse])];
  const ports = wanted.slice(0, mostPorts);
  if (wanted.length > mostPorts) {
    look.problems.push(`Only ${mostPorts} of ${wanted.length} ports in use were tried from outside`);
  }
  const before = readLockdownState(database, target.id);

  const isFromHere = ({ family }: { family: string }) => family === 'ipv4' && !target.isCentral;
  const toAsk = (chosen: typeof addresses) =>
    chosen.flatMap(({ address, family }) => ports.map((port) => ({ address, family, port })));
  const here = await tryFromHere(toAsk(addresses.filter(isFromHere)), signal);
  addAnswers(look, here, 'The Fleet host');

  const others = addresses.filter((address) => !isFromHere(address));
  if (others.length > 0) await askChosenMachine(reading, target, toAsk(others), look);

  if (before?.isLockedDown)
    saveSshAnswers(
      database,
      target.id,
      before,
      describeSsh(look.answers, [...before.openPorts, ...before.refusedPorts.map(({ port }) => port)]),
    );
  return look;
}

async function askChosenMachine(reading: MachineReading, target: Machine, asked: AskedPort[], look: OutsideLook) {
  const { database } = reading;
  const tell = (reason: string) => {
    const addresses = [...new Set(asked.map(({ address, family }) => `${addressFamilyLabels[family]} ${address}`))];
    look.notChecked.push(`Not tried from outside: ${addresses.join(', ')}. ${reason}`);
  };
  const id = readOutsideMachineId(database);
  const helper = id === null ? undefined : database.select().from(machine).where(eq(machine.id, id)).get();
  if (!helper) {
    tell('Choose a machine that can check from outside in Settings > Checks');
    return;
  }
  if (helper.id === target.id) {
    tell('It is the machine that checks the others, and no machine can check itself from outside');
    return;
  }
  const name = helper.name ?? 'The chosen machine';
  const answers = await askOtherMachine({ ...reading, machineId: helper.id }, asked);
  if ('problem' in answers) look.problems.push(`${name} could not check from outside: ${answers.problem}`);
  else addAnswers(look, answers, name);
}

/** An address of which not one port could be tried was not looked at. Where others answered, a firewall sent that error. */
function addAnswers(look: OutsideLook, found: PortFound[], from: string) {
  for (const address of new Set(found.map((entry) => entry.address))) {
    const answers = found.filter((entry) => entry.address === address);
    if (answers.every(({ answer }) => answer === 'no_route')) {
      look.problems.push(`${from} has no route to ${address}`);
      continue;
    }
    look.answers.push(
      ...answers.map(({ answer, ...rest }): OutsideAnswer => ({
        ...rest,
        answer: answer === 'no_route' ? 'refused' : answer,
      })),
    );
  }
}

async function tryFromHere(asked: AskedPort[], signal: AbortSignal): Promise<PortFound[]> {
  const found: PortFound[] = [];
  for (let start = 0; start < asked.length; start += portsAtOnce) {
    const part = asked.slice(start, start + portsAtOnce).map(async (target): Promise<PortFound> => {
      const answer = await probePort(target.address, target.port, signal);
      const isSsh = answer === 'open' && (await probeSshBanner(target.address, target.port, signal));
      return { ...target, answer, isSsh };
    });
    found.push(...(await Promise.all(part)));
  }
  return found;
}

const describeSsh = (answers: OutsideAnswer[], answeredBefore: readonly number[]) => ({
  looked: answers.filter(({ port }) => sshPorts.includes(port) || answeredBefore.includes(port)).map(toPortSeen),
  openPorts: answers
    .filter(({ port, answer, isSsh }) => answer === 'open' && (isSsh || sshPorts.includes(port)))
    .map(({ port }) => port),
});

export const toPortSeen = ({ address, port, answer }: OutsideAnswer) => ({ host: address, port, answer });
