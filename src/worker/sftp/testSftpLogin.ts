import { StepFailure, succeeded, type Step } from '../jobContext';
import { loginLook } from './checkSftpLogin';
import { lookAtStorage } from './lookAtStorage';

/** The owner asked for it, so it also logs in after a refusal. Another fingerprint still gets nothing. */
const testLogin: Step = async ({ database, settings, signal, job, log }) => {
  if (!job.machineId) throw new StepFailure('This storage no longer exists');
  const outcome = await lookAtStorage({ database, settings, signal, machineId: job.machineId }, loginLook, {
    isAsked: true,
  });
  if ('skipped' in outcome) throw new StepFailure(outcome.skipped);
  if (outcome.problem) throw new StepFailure(outcome.problem.text);
  log('The login works, and Fleet listed the folder. It changed nothing there');
  return succeeded;
};

export const testSftpLogin = { steps: { test_sftp_login: testLogin } };
