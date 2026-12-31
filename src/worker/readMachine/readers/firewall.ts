import { firewallState } from '../../../server/database/schema';
import { readMainRoleCode } from '../../../server/machines/mainRole';
import { isProxmoxNode, readAuditCheck, type Audit, type AuditAnswer, type JsonValue } from '../../../shared';
import type { AuditReader } from '../auditReader';

const valueOf = <Value>(answer: AuditAnswer<Value>) => ('value' in answer ? answer.value : null);

/** The machine decides what it sends, and all of it goes to a page. */
const mostRules = 500;
const longestText = 1000;
const cut = (text: string) => text.slice(0, longestText);
const cutRule = (rule: object): JsonValue =>
  Object.fromEntries(
    Object.entries(rule).map(([name, value]) => [name, typeof value === 'string' ? cut(value) : (value as JsonValue)]),
  );

function readNodeFirewall(audit: Audit) {
  const firewall = valueOf(readAuditCheck(audit, 'proxmox.firewall'));
  if (!firewall) return null;
  return {
    type: 'proxmox' as const,
    active: firewall.is_on,
    startsOnBoot: firewall.is_on,
    defaultIn: firewall.policy_in && cut(firewall.policy_in),
    defaultOut: firewall.policy_out && cut(firewall.policy_out),
    logging: null,
    rules: firewall.rules.slice(0, mostRules).map(cutRule),
    dockerRulesPresent: null,
    ipv6: null,
  };
}

function readUfw(audit: Audit) {
  const loadedAnswer = readAuditCheck(audit, 'firewall.ufw_loaded');
  if (loadedAnswer.status === 'absent') return { ...unknown, type: 'none' as const, active: false };
  const loaded = valueOf(loadedAnswer);
  const settings = valueOf(readAuditCheck(audit, 'firewall.ufw_settings'));
  const rules = valueOf(readAuditCheck(audit, 'firewall.ufw_rules'));
  if (!loaded && !settings && !rules) return null;
  const families = Object.entries(loaded ?? {}).filter(([family]) => family === 'ipv4' || settings?.ipv6 !== false);
  const docker = valueOf(readAuditCheck(audit, 'services.docker'));
  const dockerFamilies = Object.values(valueOf(readAuditCheck(audit, 'firewall.docker_rules')) ?? {});
  return {
    type: 'ufw' as const,
    active: families.length > 0 ? families.every(([, { active }]) => active) : null,
    startsOnBoot: settings?.starts_at_boot ?? null,
    defaultIn: settings?.default_policies.incoming ? cut(settings.default_policies.incoming) : null,
    defaultOut: settings?.default_policies.outgoing ? cut(settings.default_policies.outgoing) : null,
    logging: settings?.logging ? cut(settings.logging) : null,
    // Those from before stay when the machine cannot tell.
    ...(rules && { rules: rules.rules.slice(0, mostRules).map(cutRule) }),
    // Without Docker nothing needs them.
    dockerRulesPresent:
      docker && dockerFamilies.length > 0
        ? dockerFamilies.every(({ in_file: saved, loaded: now }) => saved.length > 0 && saved.join() === now.join())
        : null,
    ipv6: settings?.ipv6 ?? null,
  };
}

const unknown = {
  startsOnBoot: null,
  defaultIn: null,
  defaultOut: null,
  logging: null,
  rules: [],
  dockerRulesPresent: null,
  ipv6: null,
};

/** Fills `firewall_state` for the tab Firewall and the dashboard. What the machine could not tell becomes null. */
export const firewallReader: AuditReader = {
  read: (transaction, { machine, audit, seenAt }) => {
    const isNode = isProxmoxNode(readMainRoleCode(transaction, machine.id));
    const found = isNode ? readNodeFirewall(audit) : readUfw(audit);
    if (!found) return;
    const values = { ...found, checkedAt: seenAt };
    transaction
      .insert(firewallState)
      .values({ machineId: machine.id, ...values })
      .onConflictDoUpdate({ target: firewallState.machineId, set: values })
      .run();
  },
};
