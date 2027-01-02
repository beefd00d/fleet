import type { CheckKey } from '../../../shared';
import type { Judge } from '../observation';
import { judgeLogins, judgeSudo } from './accounts';
import { judgeBenchmarks } from './benchmarks';
import { judgeCertificates } from './certificates';
import { judgeContainers, judgeFromOutside, judgePrograms } from './exposure';
import {
  judgeDockerRules,
  judgeFirewallDefaults,
  judgeFirewallOn,
  judgeFirewallRules,
  judgePackageGuard,
} from './firewall';
import { hardwareJudges } from './hardware';
import { judgeHomePorts } from './home';
import { judgeLogSilence } from './logs';
import { judgeNames } from './names';
import { judgePrivateNames } from './privateNames';
import {
  judgeClock,
  judgeDocker,
  judgeFail2ban,
  judgeHostname,
  judgeJournal,
  judgeJournalUpload,
  judgePulseAgent,
  judgeAuditProgram,
  judgeRestoreProgram,
  judgeTailscaleConnection,
  judgeTailscaleKey,
  judgeTailscaleSsh,
  judgeTailscaleTag,
  judgeVlagent,
} from './services';
import { sftpJudges } from './sftp';
import { judgePublicSsh, judgeSetupKey, judgeSshKeys, judgeSshListening, judgeSshLogins } from './ssh';
import {
  judgeTrueNasAccess,
  judgeTrueNasAlerts,
  judgeTrueNasDisks,
  judgeTrueNasPools,
  judgeTrueNasReplication,
} from './trueNas';
import { judgeAutomaticUpdates, judgeRestart, judgeSecurityUpdates, judgeSupport } from './updates';

export const judges: Readonly<Record<CheckKey, Judge>> = {
  ssh_public_ports: judgePublicSsh,
  ssh_listening: judgeSshListening,
  ssh_logins: judgeSshLogins,
  ssh_keys: judgeSshKeys,
  ssh_setup_key: judgeSetupKey,
  firewall_on: judgeFirewallOn,
  firewall_defaults: judgeFirewallDefaults,
  firewall_rules: judgeFirewallRules,
  firewall_docker_rules: judgeDockerRules,
  firewall_package_guard: judgePackageGuard,
  exposure_from_outside: judgeFromOutside,
  exposure_programs: judgePrograms,
  exposure_containers: judgeContainers,
  exposure_home_ports: judgeHomePorts,
  accounts_logins: judgeLogins,
  accounts_sudo: judgeSudo,
  tailscale_connected: judgeTailscaleConnection,
  tailscale_ssh: judgeTailscaleSsh,
  tailscale_tag: judgeTailscaleTag,
  tailscale_key: judgeTailscaleKey,
  updates_security: judgeSecurityUpdates,
  updates_automatic: judgeAutomaticUpdates,
  updates_restart: judgeRestart,
  updates_support: judgeSupport,
  services_fail2ban: judgeFail2ban,
  services_docker: judgeDocker,
  services_pulse_agent: judgePulseAgent,
  services_vlagent: judgeVlagent,
  services_journal_upload: judgeJournalUpload,
  services_journal: judgeJournal,
  services_clock: judgeClock,
  hostname: judgeHostname,
  dns_names: judgeNames,
  recovery_restore_ssh: judgeRestoreProgram,
  audit_program: judgeAuditProgram,
  truenas_pools: judgeTrueNasPools,
  truenas_disks: judgeTrueNasDisks,
  truenas_replication: judgeTrueNasReplication,
  truenas_alerts: judgeTrueNasAlerts,
  truenas_access: judgeTrueNasAccess,
  ...hardwareJudges,
  ...sftpJudges,
  logs_silent: judgeLogSilence,
  https_certificate: judgeCertificates,
  private_name_refused: judgePrivateNames,
  benchmark_results: judgeBenchmarks,
};
