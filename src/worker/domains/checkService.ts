import { eq } from 'drizzle-orm';
import type { CheckRequest, CheckState, ServiceCheck } from '../../shared';
import type { Database } from '../../server/database/connection';
import { machine } from '../../server/database/schema';
import type { ShownStatus } from '../../server/machines/health';
import { readMonitoring } from '../../server/machines/monitoring';
import { jobParametersSchema, saveJobParameters } from '../../server/jobs/jobParameters';
import type { WorkerSettings } from '../../server/settings';
import { findDomainInDokploy } from '../dokploy/findDomainInDokploy';
import { StepFailure, succeeded, type Step } from '../jobContext';
import { hasAnswered } from '../ssh';
import {
  askWebPorts,
  compareSite,
  describeOwnAddress,
  isOwnAddress,
  isWildcard,
  sameAnswerNote,
  webPorts,
} from './lookAtSite';

/** Looks at the machine and asks it for the service. Changes nothing. The page shows the result before the owner saves. */
export const checkService: Step = async ({ database, settings, job, log, signal }) => {
  const { check } = jobParametersSchema.parse(job.parameters);
  if (!check) throw new StepFailure('This job does not say what to check');
  const result = await lookAtService(database, settings, check, signal);
  result.lines.forEach(({ text }) => log(text));
  database.transaction((transaction) => saveJobParameters(transaction, job.id, { checkResult: result }), {
    behavior: 'immediate',
  });
  return succeeded;
};

async function lookAtService(
  database: Database,
  settings: WorkerSettings,
  check: CheckRequest,
  signal: AbortSignal,
): Promise<ServiceCheck> {
  const { name, machineId, runsOnMachineId, targets, current } = check;
  const machineIds = new Set([machineId, runsOnMachineId ?? machineId]);
  const lines: ServiceCheck['lines'] = [...machineIds].map((id) => describeMachine(database, id));
  const answers: ServiceCheck['answers'] = { ipv4: null, ipv6: null };
  const add = (state: CheckState, text: string) => lines.push({ state, text });

  for (const { family, address } of targets) {
    if (isOwnAddress(database, address)) {
      add('unchecked', describeOwnAddress(address));
      continue;
    }
    if (!(await lookAtPorts(address, { add, signal }))) continue;
    const present = current.find((other) => other.family === family) ?? current[0];
    answers[family] = await lookAtSite({ name, address, present: present?.address ?? null }, { add, signal });
  }
  lines.push(await findDomainInDokploy(database, settings, { name, machineId: runsOnMachineId ?? machineId }, signal));
  add(
    'unchecked',
    'Whether the certificate is on the new machine: not checked yet, because Fleet does not deploy certificates yet. If it is not there, ' +
      'visitors could see a certificate error for a few minutes',
  );
  return { lines, answers };
}

const knownHealth: Partial<Record<ShownStatus, { state: CheckState; phrase: string }>> = {
  healthy: { state: 'passed', phrase: 'is healthy' },
  warning: { state: 'warning', phrase: 'has a warning' },
  at_risk: { state: 'warning', phrase: 'is at risk' },
  down: { state: 'warning', phrase: 'is down' },
  offline: { state: 'warning', phrase: 'is offline' },
};

/** The status that the dashboard shows, with the worst reason, and with why nobody knows whether it is online now. */
function describeMachine(database: Database, machineId: string): ServiceCheck['lines'][number] {
  const target = database.select().from(machine).where(eq(machine.id, machineId)).get();
  const name = target?.name ?? 'The machine';
  const health = readMonitoring(database, { machineId }).get(machineId);
  if (target?.lifecycle !== 'active' || !health) {
    return { state: 'warning', text: `${name} is not set up yet`, isAboutMachine: true };
  }
  const { status, isDown, reasons, unknownReason } = health;
  const known = knownHealth[status];
  const said = new Set([...reasons.slice(0, 1), ...(unknownReason ? [unknownReason] : [])]);
  const start = known
    ? `${name} ${known.phrase}${isDown && status !== 'down' ? ' and down' : ''}`
    : `It is unknown whether ${name} is healthy`;
  return { state: known?.state ?? 'unchecked', text: [start, ...said].join('. '), isAboutMachine: true };
}

interface Report {
  add: (state: CheckState, text: string) => void;
  signal: AbortSignal;
}

/** False when nothing more can be asked there. */
async function lookAtPorts(address: string, { add, signal }: Report): Promise<boolean> {
  const answers = await askWebPorts(address, signal);
  if (answers.every((answer) => answer === 'no_route')) {
    add('unchecked', `${address}: not checked, because the Fleet host has no route to this address`);
    return false;
  }
  webPorts.forEach((port, index) => {
    const answer = answers[index] ?? 'silent';
    if (answer === 'open') add('passed', `Port ${port} of ${address} is open`);
    else add('warning', `Port ${port} of ${address} ${hasAnswered(answer) ? 'is closed' : 'does not respond'}`);
  });
  return answers.includes('open');
}

async function lookAtSite(
  { name, address, present }: { name: string; address: string; present: string | null },
  { add, signal }: Report,
): Promise<boolean | null> {
  if (isWildcard(name)) {
    add('unchecked', `${address}: the service was not requested, because ${name} is a wildcard`);
    return null;
  }
  const { answer, earlier, isCompared, isFine, isSame, isOther, description } = await compareSite(
    name,
    { address, present },
    signal,
  );
  const problem = isSame ? sameAnswerNote : 'The service may not be set up there yet';
  const advice = isFine || !answer ? '' : `. ${problem}`;
  add(isFine && !isOther ? 'passed' : 'warning', `${description}${advice}`);
  if (!answer) return false;
  if (isCompared && !earlier)
    add(
      'unchecked',
      `${present}, where the name currently points, does not respond, so there is nothing to compare with`,
    );
  if (answer.protocol === 'http') add('warning', `${address} does not respond for ${name} over HTTPS`);
  if (answer.certificateProblem) {
    add('warning', `The certificate that ${address} shows for ${name} is not valid (${answer.certificateProblem})`);
  }
  return isFine;
}
