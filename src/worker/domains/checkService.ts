import { eq } from 'drizzle-orm';
import type { CheckRequest, CheckState, ServiceCheck } from '../../shared';
import type { Database } from '../../server/database/connection';
import { machine } from '../../server/database/schema';
import { jobParametersSchema, saveJobParameters } from '../../server/jobs/jobParameters';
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
export const checkService: Step = async ({ database, job, log, signal }) => {
  const { check } = jobParametersSchema.parse(job.parameters);
  if (!check) throw new StepFailure('This job does not say what to check');
  const result = await lookAtService(database, check, signal);
  result.lines.forEach(({ text }) => log(text));
  database.transaction((transaction) => saveJobParameters(transaction, job.id, { checkResult: result }), {
    behavior: 'immediate',
  });
  return succeeded;
};

async function lookAtService(database: Database, check: CheckRequest, signal: AbortSignal): Promise<ServiceCheck> {
  const { name, machineId, targets, current } = check;
  const target = database.select().from(machine).where(eq(machine.id, machineId)).get();
  const machineName = target?.name ?? 'The machine';
  const lines: ServiceCheck['lines'] = [];
  const answers: ServiceCheck['answers'] = { ipv4: null, ipv6: null };
  const add = (state: CheckState, text: string) => lines.push({ state, text });

  if (target?.lifecycle === 'active') {
    add('unchecked', `Whether ${machineName} is healthy: not checked yet, because Fleet has no monitoring so far`);
  } else {
    add('warning', `${machineName} is not set up yet`);
  }
  for (const { family, address } of targets) {
    if (isOwnAddress(database, address)) {
      add('unchecked', describeOwnAddress(address));
      continue;
    }
    if (!(await lookAtPorts(address, { add, signal }))) continue;
    const present = current.find((other) => other.family === family) ?? current[0];
    answers[family] = await lookAtSite({ name, address, present: present?.address ?? null }, { add, signal });
  }
  add('unchecked', `Whether Dokploy has ${name} set up on the new machine: not checked yet. Look there yourself`);
  add(
    'unchecked',
    'Whether the certificate is on the new machine: not checked yet, because Fleet delivers none so far. If it is not there, ' +
      'visitors could see a certificate error for a few minutes',
  );
  return { lines, answers };
}

interface Report {
  add: (state: CheckState, text: string) => void;
  signal: AbortSignal;
}

/** False when nothing more can be asked there. */
async function lookAtPorts(address: string, { add, signal }: Report): Promise<boolean> {
  const answers = await askWebPorts(address, signal);
  if (answers.every((answer) => answer === 'no_route')) {
    add('unchecked', `${address}: not checked, because Fleet has no way to this address from its own machine`);
    return false;
  }
  webPorts.forEach((port, index) => {
    const answer = answers[index] ?? 'silent';
    if (answer === 'open') add('passed', `Port ${port} of ${address} is open`);
    else add('warning', `Port ${port} of ${address} ${hasAnswered(answer) ? 'is closed' : 'does not answer'}`);
  });
  return answers.includes('open');
}

async function lookAtSite(
  { name, address, present }: { name: string; address: string; present: string | null },
  { add, signal }: Report,
): Promise<boolean | null> {
  if (isWildcard(name)) {
    add('unchecked', `${address}: not asked for the service, because ${name} stands for many names`);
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
    add('unchecked', `${present}, where the name points now, gives no answer to compare with`);
  if (answer.protocol === 'http') add('warning', `${address} gives no answer for ${name} over HTTPS`);
  if (answer.certificateProblem) {
    add('warning', `The certificate that ${address} shows for ${name} is not valid (${answer.certificateProblem})`);
  }
  return isFine;
}
