import { z } from 'zod';
import type { PulseAccess } from '../../shared';
import { amount, askPulse, listResources, moment, orNull, shownText } from './pulse';

/** With 100 on a page, 10,000 containers. */
const mostPages = 100;
const highestPercent = 100;

const swarmServiceLabel = 'com.docker.swarm.service.name';
const stackLabel = 'com.docker.stack.namespace';

const agentSchema = z.object({
  id: z.string(),
  /** Only of an agent that sees Docker. */
  docker: orNull(z.object({ containerCount: amount })),
  sourceStatus: orNull(z.object({ docker: orNull(z.object({ lastSeen: moment })) })),
});
const containerSchema = z.object({
  id: z.string(),
  name: shownText,
  parentId: orNull(z.string()),
  /** In percent of the whole machine, not of one processor. Pulse leaves out `percent` when it is 0, and not `value`. */
  metrics: orNull(z.object({ cpu: orNull(z.object({ value: amount })), memory: orNull(z.object({ used: amount })) })),
  docker: orNull(
    z.object({
      containerState: orNull(z.string()),
      composeProject: orNull(shownText),
      // Only the two below are read. Labels can hold passwords, such as those of a proxy.
      labels: orNull(z.object({ [swarmServiceLabel]: orNull(shownText), [stackLabel]: orNull(shownText) })),
    }),
  ),
});

/** A container as a service is compared with it. */
export interface SeenContainer {
  name: string;
  /** The project of Docker Compose, or the stack of Swarm. */
  project: string | null;
  swarmService: string | null;
  isRunning: boolean;
  /** In percent of the whole machine. */
  cpuPercent: number | null;
  memoryBytes: number | null;
}

export interface PulseContainers {
  /** When the machine reported them. Pulse repeats them while the machine is silent. */
  seenAt: string;
  /** False when Pulse lists fewer than the machine has. */
  isComplete: boolean;
  containers: SeenContainer[];
}

/** The containers of each machine with Docker, by the ID that the machine has in Pulse. */
export async function readContainersOfPulse(
  { address, readToken }: PulseAccess,
  signal: AbortSignal,
): Promise<Map<string, PulseContainers>> {
  const get = (path: string) => askPulse({ address, token: readToken, path, signal });
  const agents = await listResources(get, 'type=agent', agentSchema);
  const withDocker = agents.filter(({ docker }) => docker !== null);
  if (withDocker.length === 0) return new Map();
  const listed = await listResources(get, 'type=app-container', containerSchema, mostPages);
  const byMachine = new Map<string, Map<string, SeenContainer>>();
  for (const { id, name, parentId, metrics, docker } of listed) {
    if (!parentId) continue;
    const isRunning = docker?.containerState === 'running';
    const cpuPercent = metrics?.cpu?.value ?? null;
    const ofMachine = byMachine.get(parentId) ?? new Map<string, SeenContainer>();
    // One that moved to the next page while Fleet was reading comes twice.
    ofMachine.set(id, {
      name,
      project: docker?.composeProject ?? docker?.labels?.[stackLabel] ?? null,
      swarmService: docker?.labels?.[swarmServiceLabel] ?? null,
      isRunning,
      cpuPercent: isRunning && cpuPercent !== null ? Math.min(cpuPercent, highestPercent) : null,
      memoryBytes: isRunning ? (metrics?.memory?.used ?? null) : null,
    });
    byMachine.set(parentId, ofMachine);
  }
  return new Map(
    withDocker.flatMap(({ id, docker, sourceStatus }) => {
      const seenAt = sourceStatus?.docker?.lastSeen;
      if (!seenAt) return [];
      const containers = [...(byMachine.get(id)?.values() ?? [])];
      const isComplete = docker?.containerCount != null && containers.length >= docker.containerCount;
      return [[id, { seenAt, isComplete, containers }] as const];
    }),
  );
}
