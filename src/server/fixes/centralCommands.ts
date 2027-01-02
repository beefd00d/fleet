import type { MachineChange, OwnerRule, UfwRule } from '../../shared';
import { dokployTraefik, isOfficialTraefik } from '../checks/judges/exposure';
import { showText } from '../checks/observation';
import { isNetwork } from '../firewall/compareWaysIn';
import { describeInWords, everywhereOf, groupRules, isEverywhere } from '../firewall/rules';
import { turnOffCommand } from '../ssh/userCommands';

interface CentralFix {
  reason: string;
  commands: string[];
}

const ownMachine = 'This is the Fleet host, which Fleet never changes.';

/** Text of the machine goes into a command that the owner copies only when no shell can read more into it. */
export const isPlainText = (text: string) => /^[A-Za-z0-9_./@:][A-Za-z0-9_./@:-]*$/.test(text);

/** What `ufw` in these commands needs from the owner, who sees the numbers on the machine. */
export const listRulesCommand = 'sudo ufw status numbered';
export const deleteRuleCommand = 'sudo ufw delete <number>';

/** The command that makes a rule by hand. Every part has passed `ownerRuleSchema`, so nothing in it is more than a word. */
export function writeUfwCommand({ action, protocol, port, source }: OwnerRule): string {
  return [
    // The first rule that fits counts, so one that refuses has to come before those that let in.
    `sudo ufw ${action === 'deny' ? 'prepend deny' : 'allow'}`,
    ...(protocol === 'any' ? [] : [`proto ${protocol}`]),
    `from ${source ?? 'any'} to any`,
    ...(port === null ? [] : [`port ${port}`]),
    "comment 'fleet owner'",
  ].join(' ');
}

/**
 * The command that puts a rule at a place again, or null for one that it cannot say in full. It names the address family, because `ufw`
 * otherwise makes a rule for each of both.
 */
export function writeInsertCommand(rule: UfwRule): string | null {
  const isPlain =
    rule.direction === 'in' &&
    ['allow', 'limit', 'deny', 'reject'].includes(rule.action) &&
    ['any', 'tcp', 'udp'].includes(rule.protocol) &&
    [rule.to_port, rule.from_port].every((ports) => ports === 'any' || /^[\d:,]+$/.test(ports)) &&
    (rule.interface_in === null || isPlainText(rule.interface_in)) &&
    /^[\w .-]*$/.test(rule.comment) &&
    !(rule.to_application ?? rule.from_application ?? rule.interface_out ?? rule.log);
  const [from, to] = [rule.from_address, rule.to_address].map((address) =>
    isEverywhere(address) ? everywhereOf[rule.family] : address,
  );
  if (!isPlain || !from || !to || !isNetwork(from) || !isNetwork(to)) return null;
  return [
    `sudo ufw insert <number> ${rule.action}`,
    ...(rule.interface_in ? [`in on ${rule.interface_in}`] : []),
    ...(rule.protocol === 'any' ? [] : [`proto ${rule.protocol}`]),
    `from ${from}`,
    ...(rule.from_port === 'any' ? [] : [`port ${rule.from_port}`]),
    `to ${to}`,
    ...(rule.to_port === 'any' ? [] : [`port ${rule.to_port}`]),
    ...(rule.comment ? [`comment '${rule.comment}'`] : []),
  ].join(' ');
}

/** Without the comment, which can hold any text and stands beside the rule on the page. */
const describeRemoved = (removed: UfwRule[]) =>
  groupRules(removed)
    .map(({ rules }) => {
      const twice =
        rules.length > 1
          ? `. It is there ${rules.length} times, so delete the one with the highest number first, then list the rules again`
          : '';
      return `"${showText(describeInWords(rules))}"${twice}`;
    })
    .join('. ');

/** What the owner runs to put a finding on the central machine right. `image` is that of the container that the change stops. */
export function describeCentralFix(
  change: MachineChange,
  adminUser: string | undefined,
  image: string | undefined,
): CentralFix {
  if (change.type === 'role') {
    return {
      reason: `${ownMachine} Run the installer again on your workstation. It runs every step again, and changes only what is not correct`,
      commands: [`./bootstrap/install.sh --admin-user ${adminUser ?? '<user>'} root@<Tailscale address>`],
    };
  }
  const onMachine = (...commands: string[]) => ({
    reason: `${ownMachine} Run this on the machine itself, and keep a second connection open until a new login works`,
    commands,
  });
  if (change.type === 'firewall_rules') {
    const isRemoving = change.remove.length > 0;
    const { reason, commands } = onMachine(
      ...change.add.map(writeUfwCommand),
      ...(isRemoving ? [listRulesCommand, deleteRuleCommand] : []),
    );
    return {
      reason: isRemoving ? `${reason}. Delete only the rule that ${describeRemoved(change.remove)}` : reason,
      commands,
    };
  }
  const { access } = change;
  const fill = (text: string, place: string) => (isPlainText(text) ? text : place);
  if (access.kind === 'user') return onMachine(turnOffCommand(fill(access.name, '<user>')));
  if (access.kind === 'key') return onMachine(`sudo nano ${fill(access.path, '<file>')}`);
  const stop = (name: string) => [`sudo docker update --restart=no ${name}`, `sudo docker stop ${name}`];
  if (
    access.kind === 'container' &&
    access.name === dokployTraefik &&
    image !== undefined &&
    !isOfficialTraefik(image)
  ) {
    const { reason, commands } = onMachine(
      `sudo docker inspect --format '{{.Config.Image}}' ${dokployTraefik}`,
      ...stop(dokployTraefik),
      `sudo docker rename ${dokployTraefik} ${dokployTraefik}-old`,
    );
    return {
      reason:
        `${reason}. If the first command shows exactly traefik with a version, such as traefik:v3, this is Dokploy's own proxy: stop here, and press "This is expected". ` +
        "If it shows anything else, also a name that only ends in traefik, run the others. Then run the installer again on your workstation, which starts Dokploy's own proxy",
      commands,
    };
  }
  if (access.kind === 'container' && /^dokploy([-.]|$)/.test(access.name)) {
    return { reason: 'Dokploy manages this container and would start it again. Stop it in Dokploy', commands: [] };
  }
  if (access.kind === 'container') {
    const name = fill(access.name, '<container>');
    return onMachine(...stop(name));
  }
  return onMachine(
    `sudo ss -Hltnp 'sport = :${access.port}'`,
    ...access.units.filter(isPlainText).map((unit) => `sudo systemctl disable --now ${unit}`),
  );
}
