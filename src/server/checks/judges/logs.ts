import { silentMinutes } from '../../../shared';
import { formatMoment } from '../../formatMoment';
import { makeId, showText, type Judge, type LogLook, type ObservedItem } from '../observation';

const isOlder = (moment: string, now: Date) => now.getTime() - new Date(moment).getTime() > silentMinutes * 60_000;
const silenceKind = 'logs_silent';
const idOf = (serverId: string) => makeId(silenceKind, serverId);
/** Of a difference about the lines of the machine itself, and not about the log server on it. */
export const isSilenceId = (id: string) => id.startsWith(`${silenceKind}|`);
const ownServerId = 'log_server';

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

/** One difference for each log server that gets nothing. A server that does not answer is a finding of the machine that it runs on. */
export const judgeLogSilence: Judge = ({ logs, now }) => {
  if (!logs) return null;
  const { ownServer } = logs;
  const isAway = Boolean(ownServer?.silentSince && isOlder(ownServer.silentSince, now));
  const unseen = new Map(
    logs.servers.flatMap(({ machineId, notChecked }) => (notChecked ? [[idOf(machineId), notChecked] as const] : [])),
  );
  const notes = [...new Set([logs.notChecked, ...unseen.values()])].filter((text) => text !== null);
  return {
    items: [
      ...findSilent(logs, now),
      ...(isAway && ownServer?.silentSince
        ? [
            {
              id: ownServerId,
              value: 'The log server on this machine does not answer Fleet',
              expected: null,
              severity: 'warning' as const,
              meaning: `It last responded ${formatMoment(new Date(ownServer.silentSince))}. Fleet reads errors from the other log server, if there is one. The machines keep unsent lines on their disks. On this machine, "systemctl status fleet-log-store fleet-log-gateway" shows why.`,
            },
          ]
        : []),
    ],
    problem: null,
    notChecked: notes.join('. ') || null,
    // No answer never ends a finding.
    cannotTell: ({ id }) =>
      id === ownServerId ? ownServer?.silentSince != null : logs.notChecked !== null || unseen.has(id),
  };
};
