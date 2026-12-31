import { turnOffCommand, writeUfwCommand, type MachineChange } from '../../shared';

interface CentralFix {
  reason: string;
  commands: string[];
}

const ownMachine = 'Fleet runs on this machine and never changes it.';

/** Text of the machine goes into a command that the owner copies only when no shell can read more into it. */
export const isPlainText = (text: string) => /^[A-Za-z0-9_./@:][A-Za-z0-9_./@:-]*$/.test(text);

/** What the owner runs to put a finding on the central machine right. */
export function describeCentralFix(change: MachineChange, adminUser: string | undefined): CentralFix {
  if (change.type === 'role') {
    return {
      reason: `${ownMachine} Run the installer again on your workstation. It runs every step again, and changes only what is not right`,
      commands: [`./bootstrap/install.sh --admin-user ${adminUser ?? '<user>'} root@<Tailscale address>`],
    };
  }
  const onMachine = (...commands: string[]) => ({
    reason: `${ownMachine} Run this on the machine itself, and keep a second connection open until a new login works`,
    commands,
  });
  if (change.type === 'firewall_rules') {
    return onMachine(
      ...change.add.map(writeUfwCommand),
      ...(change.remove.length > 0 ? ['sudo ufw status numbered', 'sudo ufw delete <number>'] : []),
    );
  }
  const { access } = change;
  const fill = (text: string, place: string) => (isPlainText(text) ? text : place);
  if (access.kind === 'user') return onMachine(turnOffCommand(fill(access.name, '<user>')));
  if (access.kind === 'key') return onMachine(`sudo nano ${fill(access.path, '<file>')}`);
  if (access.kind === 'container' && /^dokploy([-.]|$)/.test(access.name)) {
    return { reason: 'Dokploy manages this container, and would start it again. Stop it in Dokploy', commands: [] };
  }
  if (access.kind === 'container') {
    const name = fill(access.name, '<container>');
    return onMachine(`sudo docker update --restart=no ${name}`, `sudo docker stop ${name}`);
  }
  return onMachine(
    `sudo ss -Hltnp 'sport = :${access.port}'`,
    ...access.units.filter(isPlainText).map((unit) => `sudo systemctl disable --now ${unit}`),
  );
}
