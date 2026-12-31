import { eq } from 'drizzle-orm';
import type { CheckRequest, CheckState, ServiceCheck } from '../../shared';
import type { Database } from '../../server/database/connection';
import { machine } from '../../server/database/schema';
import { jobParametersSchema, saveJobParameters } from '../../server/jobs/jobParameters';
import { describeAddress } from '../../server/machines/addressScope';
import { StepFailure, succeeded, type Step } from '../jobContext';
import { hasAnswered, probePort } from '../ssh';
import { askSite, type SiteAnswer } from './askSite';

const webPorts = [80, 443] as const;
const wildcard = '*';
const firstRedirectStatus = 300;
const firstErrorStatus = 400;
/** The site is there, and asks who you are. */
const loginStatuses: readonly number[] = [401, 403];

/** Without HTTPS a redirect proves little: it most likely leads to HTTPS, which did not answer. */
const isWorking = ({ protocol, status }: SiteAnswer) =>
  status < (protocol === 'https' ? firstErrorStatus : firstRedirectStatus) || loginStatuses.includes(status);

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
  const answers = await Promise.all(webPorts.map((port) => probePort(address, port, signal)));
  signal.throwIfAborted();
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

const describeAnswer = ({ protocol, status }: SiteAnswer) => `${status} over ${protocol.toUpperCase()}`;

/** Only addresses that visitors can use. A record can point at anything, also into the network of Fleet itself. */
const isAskable = (address: string) => ['public', 'tailnet'].includes(describeAddress(address).scope ?? '');

async function lookAtSite(
  { name, address, present }: { name: string; address: string; present: string | null },
  { add, signal }: Report,
): Promise<boolean | null> {
  if (name.startsWith(wildcard)) {
    add('unchecked', `${address}: not asked for the service, because ${name} stands for many names`);
    return null;
  }
  const answer = await askSite(name, address, signal);
  if (!answer) {
    add('warning', `${address} gives no answer when it is asked for ${name}`);
    return false;
  }
  const isCompared = present !== null && present !== address && isAskable(present);
  const before = isCompared ? await askSite(name, present, signal) : null;
  const comparison = before ? `, and ${present} with ${describeAnswer(before)}` : '';
  const isWorse = !isWorking(answer) || (before !== null && isWorking(before) && before.status !== answer.status);
  const advice = isWorking(answer) ? '' : '. The service may not be set up there yet';
  add(
    isWorse ? 'warning' : 'passed',
    `${address} answers for ${name} with ${describeAnswer(answer)}${comparison}${advice}`,
  );
  if (isCompared && !before) add('unchecked', `${present}, where the name points now, gives no answer to compare with`);
  if (answer.protocol === 'http') add('warning', `${address} gives no answer for ${name} over HTTPS`);
  if (answer.certificateProblem) {
    add('warning', `The certificate that ${address} shows for ${name} is not valid (${answer.certificateProblem})`);
  }
  return isWorking(answer);
}
