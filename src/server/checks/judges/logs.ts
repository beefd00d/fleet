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
      meaning: `For more than ${silentMinutes} minutes no line of this machine has arrived there. Look at the services vlagent and systemd-journal-upload on this machine. What the machine writes meanwhile waits on its disk, until the space for it is used up.`,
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
              meaning: `It last answered ${formatMoment(new Date(ownServer.silentSince))}. Fleet reads errors from the other log server, if there is one. What the machines send waits on their disks. On this machine, "systemctl status fleet-log-store fleet-log-gateway" says why.`,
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
