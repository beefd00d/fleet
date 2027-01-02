import type { Transaction } from '../server/database/connection';
import type { Job } from '../server/jobs/claimJob';
import type { JobStepKey, JobType } from '../shared';
import type { JobContext, Step } from './jobContext';
import { runBenchmark } from './benchmarks/runBenchmark';
import { deliverCertificate } from './certificateDelivery/deliverCertificate';
import { issueCertificate } from './certificates/issueCertificate';
import { checkService } from './domains/checkService';
import { changeRecords, readAllDomains } from './domains/records';
import { testSite } from './domains/testSite';
import { waitForDns } from './domains/waitForDns';
import { registerInDokploy } from './dokploy/registerInDokploy';
import { testDokployKeys } from './dokploy/testDokployKeys';
import { deployLogServer } from './logServers/deployLogServer';
import { sendLogs } from './logServers/sendLogs';
import { testLogServers } from './logServers/testLogServers';
import { readLogErrors } from './logs/readLogErrors';
import { explainCutOffLockdown, lockDownMachine } from './lockdown/closePublicSsh';
import { explainCutOffTurnOff, turnOffFirstLogin } from './lockdown/turnOffFirstLogin';
import { fixCheck } from './fixes/fixCheck';
import { previewChange } from './fixes/previewChange';
import { changeFirewall } from './fixes/changeFirewall';
import { installUpdates } from './updates/installUpdates';
import { applyUpdateSchedule } from './updates/applyUpdateSchedule';
import { protectPrivateName } from './privateNames/protectPrivateName';
import { installPulseAgent } from './pulse/installPulseAgent';
import { restartMachine } from './updates/restartMachine';
import { updateMachines } from './updates/updateMachines';
import { readHostKey } from './readHostKey';
import { publishNames, setUpMachine } from './setUpMachine';
import { setUpProxmoxNode } from './setUpProxmoxNode';
import { readSftpHostKey } from './sftp/readSftpHostKey';
import { testSftpLogin } from './sftp/testSftpLogin';
import { testLogin } from './testLogin';
import { lookAtTrueNasJob } from './trueNas/lookAtTrueNas';
import { setUpTrueNasJob } from './trueNas/setUpTrueNas';
import { tryMonitor } from './uptime/tryMonitor';

export interface JobDefinition {
  steps: Readonly<Partial<Record<string, Step>>>;
  /** When one of these fails, it is saved as skipped with the reason, and the job goes on. */
  optionalSteps?: readonly string[];
  /** Before the first step, each time the job starts. */
  begin?: (context: Omit<JobContext, 'log' | 'startedAt' | 'isLookingAgain'>) => void;
  /** In the same change that saves how the job ended, also when the worker had stopped in the middle of it. */
  end?: (transaction: Transaction, job: Job) => void;
}

type CompleteDefinition<Type extends JobType> = JobDefinition & { steps: Readonly<Record<JobStepKey<Type>, Step>> };

/** Every type of job, with all the steps that `jobStepKeys` in `src/shared/jobs.ts` lists for it. */
export const jobDefinitions: { readonly [Type in JobType]: CompleteDefinition<Type> } = {
  read_host_key: { steps: { read_host_key: readHostKey } },
  test_login: { steps: { test_login: testLogin } },
  set_up_machine: setUpMachine,
  set_up_proxmox_node: setUpProxmoxNode,
  lock_down_machine: {
    steps: { lockdown: lockDownMachine },
    end: (transaction, { id }) => explainCutOffLockdown(transaction, id),
  },
  turn_off_first_login: {
    steps: { turn_off_first_login: turnOffFirstLogin },
    end: (transaction, { id }) => explainCutOffTurnOff(transaction, id),
  },
  update_names: { steps: { dns: publishNames } },
  read_domains: { steps: { read_domains: readAllDomains } },
  check_service: { steps: { check_service: checkService } },
  change_records: { steps: { change_records: changeRecords } },
  point_name: { steps: { change_records: changeRecords, wait_for_dns: waitForDns, test_site: testSite } },
  preview_change: previewChange,
  fix_check: fixCheck,
  change_firewall: changeFirewall,
  install_updates: installUpdates,
  apply_update_schedule: applyUpdateSchedule,
  install_pulse_agent: installPulseAgent,
  restart_machine: restartMachine,
  update_machines: updateMachines,
  look_at_truenas: lookAtTrueNasJob,
  set_up_truenas: setUpTrueNasJob,
  try_monitor: tryMonitor,
  read_sftp_host_key: readSftpHostKey,
  test_sftp_login: testSftpLogin,
  run_benchmark: runBenchmark,
  register_in_dokploy: { steps: { dokploy: registerInDokploy } },
  test_dokploy_keys: { steps: { test_dokploy_keys: testDokployKeys } },
  send_logs: { steps: { logs: sendLogs } },
  deploy_log_server: { steps: { deploy_log_server: deployLogServer } },
  test_log_servers: { steps: { test_log_servers: testLogServers } },
  read_log_errors: { steps: { read_log_errors: readLogErrors } },
  issue_certificate: { steps: { issue_certificate: issueCertificate } },
  deliver_certificate: { steps: { deliver_certificate: deliverCertificate } },
  protect_private_name: { steps: { protect_private_name: protectPrivateName } },
};
