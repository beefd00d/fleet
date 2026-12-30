import { describe, expect, it } from 'vitest';
import {
  addKeyCommand,
  banCommands,
  copyKeyCommand,
  joinCommand,
  joinCommandsToType,
  openFleetPortCommand,
} from '../../src/components/bootstrap/setupCommands';

describe('the commands to copy', () => {
  it('join without Tailscale SSH, which would take port 22 from the normal SSH server', () => {
    expect(joinCommand('atlas', 'example-key')).toBe(
      'curl -fsSL https://tailscale.com/install.sh | sh && sudo tailscale up --hostname=atlas --auth-key=example-key',
    );
    expect(joinCommandsToType('atlas').join()).not.toContain('--ssh');
  });

  it('open 5822 next to 22, in the file that the role sshd replaces', () => {
    expect(openFleetPortCommand).toContain(
      String.raw`printf 'Port 22\nPort 5822\n' | sudo tee /etc/ssh/sshd_config.d/00-fleet.conf`,
    );
  });

  it('add a key and copy one', () => {
    expect(addKeyCommand('ssh-ed25519 AAAAexample fleet')).toBe(
      "(umask 077; mkdir -p ~/.ssh; echo 'ssh-ed25519 AAAAexample fleet' >> ~/.ssh/authorized_keys)",
    );
    expect(copyKeyCommand({ host: '2001:db8::10', port: 2222, username: 'debian' })).toBe(
      'ssh-copy-id -f -i ./fleet.pub -p 2222 debian@2001:db8::10',
    );
  });

  it('end a ban, with a gap where the address is not known', () => {
    expect(banCommands('192.0.2.1')).toContain('unbanip 192.0.2.1');
    expect(banCommands(null)).toContain("unbanip <Fleet's address>");
  });
});
