import { logSilenceCheckKey, silentMinutes, unsteadyMinutes } from '../../../shared';
import { formatMoment } from '../../formatMoment';
import { makeId, showText, type Judge, type LogLook, type ObservedItem, type OwnLogServer } from '../observation';

const isOlder = (moment: string, now: Date) => now.getTime() - new Date(moment).getTime() > silentMinutes * 60_000;
const silenceKind = logSilenceCheckKey;
const idOf = (serverId: string) => makeId(silenceKind, serverId);
/** Of a difference about the lines of the machine itself, and not about the log server on it. */
export const isSilenceId = (id: string) => id.startsWith(`${silenceKind}|`);
const linesAheadId = 'lines_ahead';
const ownServerId = 'log_server';
const refusingId = 'log_server_refuses';
const fullId = 'log_server_full';
const laterDaysId = 'log_server_later_days';

function findSilent({ servers, notChecked }: LogLook, now: Date): ObservedItem[] {
  if (notChecked) return [];
  return servers
    .filter((server) => !server.notChecked && (server.lastLineAt === null || isOlder(server.lastLineAt, now)))
    .map(({ machineId, name }) => ({
      id: idOf(machineId),
      value: `Nothing arrives on the log server ${showText(name)}`,
      expected: null,
      severity: 'warning',
      meaning: `No line from this machine has arrived there for more than ${silentMinutes} minutes. Check the services vlagent and systemd-journal-upload on this machine. New lines wait on the machine's disk until the space for them is used up.`,
    }));
}

const findLinesAhead = ({ linesAhead }: LogLook): ObservedItem[] =>
  linesAhead
    ? [
        {
          id: linesAheadId,
          value: `${linesAhead} ${linesAhead === 1 ? 'line has' : 'lines have'} a time in the future`,
          // The number is another one at each look.
          state: 'ahead',
          expected: null,
          severity: 'warning',
          meaning:
            'This machine\'s clock is or was ahead, or someone sent lines in its name. Until that time has passed, Fleet may not notice that its logs stop arriving. Log servers discard lines dated later than tomorrow. Check the clock with "timedatectl".',
        },
      ]
    : [];

function findOwnProblems({ silentSince, unsteadySince, store }: OwnLogServer, now: Date): ObservedItem[] {
  const shared = { expected: null, severity: 'warning' as const };
  const items: ObservedItem[] = [];
  // One finding, which becomes worse once. So a server that fails again and again is told once.
  if (unsteadySince) {
    items.push({
      ...shared,
      id: ownServerId,
      value: 'The log server on this machine has not worked reliably for more than an hour',
      severity: 'critical',
      meaning: `It has failed to respond since ${formatMoment(new Date(unsteadySince))}, all the time or again and again. Until it works, only the other log server, if there is one, can show whether a machine's logs stop. The machines keep unsent lines until the space for them is used up. On this machine, "journalctl -u 'fleet-log-*'" shows why. The finding ends after at least ${unsteadyMinutes} minutes without a failure.`,
    });
  } else if (silentSince && isOlder(silentSince, now)) {
    items.push({
      ...shared,
      id: ownServerId,
      value: 'The log server on this machine does not answer Fleet',
      meaning: `It last responded ${formatMoment(new Date(silentSince))}. Fleet reads errors from the other log server, if there is one. The machines keep unsent lines on their disks. On this machine, "systemctl status fleet-log-store fleet-log-gateway" shows why.`,
    });
  }
  if (store?.refusingSince) {
    items.push({
      ...shared,
      id: refusingId,
      value: 'The log server on this machine discards new lines',
      severity: 'critical',
      meaning: `Lines arrive, but it has stored none from today (UTC). Fleet noticed this ${formatMoment(new Date(store.refusingSince))}. The machines do not keep these lines, so they are lost unless the other log server has them. Restart it with "sudo systemctl restart fleet-log-store", then choose Install again in Settings > Integrations. The finding ends at least an hour after the log server stores lines again.`,
    });
  }
  if (store?.isReadOnly) {
    items.push({
      ...shared,
      id: fullId,
      value: 'The log server on this machine accepts no logs, because its disk is nearly full',
      severity: 'critical',
      meaning:
        'The machines keep their lines until the space for them is used up. The log server does not free space by itself while the logs of the two newest days fill the disk. Free up some space on this machine, or give it a larger disk and choose Install again in Settings > Integrations. The finding ends at least an hour after there is enough space.',
    });
  }
  if (store?.hasLaterDays) {
    items.push({
      ...shared,
      id: laterDaysId,
      value: 'The log server on this machine has lines dated later than tomorrow',
      meaning:
        "They can push today's logs out of the log server, which then discards new lines. An up-to-date log server removes them automatically within an hour. If the finding stays, choose Install again in Settings > Integrations.",
    });
  }
  return items;
}

/**
 * One difference for each log server that gets nothing. A server that cannot tell is no witness, and takes nothing from what the other one
 * says: only without any witness is the check unknown. What is wrong with a server is a finding of the machine that it runs on.
 */
export const judgeLogSilence: Judge = ({ logs, now }) => {
  if (!logs) return null;
  const { servers, ownServer, linesAhead } = logs;
  const unseen = new Map(
    servers.flatMap(({ machineId, notChecked }) => (notChecked ? [[idOf(machineId), notChecked] as const] : [])),
  );
  const hasWitness = unseen.size < servers.length;
  const notes = [...new Set([logs.notChecked, ...(hasWitness ? [] : unseen.values())])].filter((text) => text !== null);
  return {
    items: [...findSilent(logs, now), ...findLinesAhead(logs), ...(ownServer ? findOwnProblems(ownServer, now) : [])],
    problem: null,
    notChecked: notes.join('. ') || null,
    // No answer never ends a finding.
    cannotTell: ({ id }) => {
      if (id === ownServerId) return ownServer?.silentSince != null;
      // A disk at the edge of being full would otherwise be news again and again.
      if (id === refusingId) return ownServer !== null && (!ownServer.store || ownServer.wasRefusingLately);
      if (id === fullId) return ownServer !== null && (!ownServer.store || ownServer.wasFullLately);
      if (id === laterDaysId) return ownServer !== null && ownServer.store === null;
      if (id === linesAheadId) return linesAhead === null;
      return isSilenceId(id) && (logs.notChecked !== null || unseen.has(id));
    },
  };
};
