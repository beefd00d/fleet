import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import type { Access } from '../../server/ssh/access';
import type { JobContext } from '../jobContext';
import { commandEnvironment, probePort, writeKnownSshFiles, type PortAnswer } from '../ssh';
import { probeThroughGateway } from './gatewayConnection';

/** Asks the port of a way in once, without a login there, and through the home gateway when that is the way. */
export async function probeAccess(context: JobContext, access: Access): Promise<PortAnswer> {
  const { route, host, port } = access;
  const { signal } = context;
  if (route.kind === 'direct') return probePort(host, port, signal);
  if (route.kind === 'blocked') return 'no_route';
  // Files of its own, because several ports can be asked at the same time.
  const directory = mkdtempSync(join(context.directory, 'probe-'));
  const files = writeKnownSshFiles({ ...context, directory }, access);
  const environment = commandEnvironment({ directory });
  const { answer, problem } = await probeThroughGateway(route.gateway, access, files, { environment, signal });
  if (problem) context.log(problem);
  return answer;
}
