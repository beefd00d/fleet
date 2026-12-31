import { makeId, type Judge } from '../observation';

const idStart = 'home-port';
/** Not `portId`: the port belongs to the router, so it is no news about the same port of the gateway. */
const homePortId = (port: number) => makeId(idStart, String(port));

/** The port of a finding or an accepted thing of this check. */
export function readHomePortId(id: string): number | null {
  const [start, port] = id.split('|');
  return start === idStart && port ? Number(port) : null;
}

export const judgeHomePorts: Judge = ({ homeLook }) => {
  if (!homeLook) return null;
  const { openPorts, problem, notChecked } = homeLook;
  return {
    items: openPorts.map(({ port, isFromFirstLook }) => ({
      id: homePortId(port),
      value: `Port ${port} answers at the public address of the home`,
      expected: 'No port of the home answers',
      severity: isFromFirstLook ? 'warning' : 'critical',
      // The daily summary shows only this, one line for each port.
      meaning: `Port ${port} of the home ${isFromFirstLook ? 'was open when Fleet first looked at it' : 'is open, and was closed at an earlier look'}. If you did not open it, look for a forwarded port or UPnP in the router.`,
    })),
    problem,
    notChecked,
    cannotTell: () => notChecked !== null,
  };
};
