import { describe, expect, it } from 'vitest';
import {
  endBanCommand,
  copyKeyCommand,
  joinCommand,
  joinCommandsToType,
} from '../../src/components/bootstrap/setupCommands';

describe('the commands to copy', () => {
  it('join with one command that turns on Tailscale SSH', () => {
    const machine = { name: 'atlas', isProxmoxNode: false };
    expect(joinCommand(machine, 'example-key')).toBe(
      'curl -fsSL https://tailscale.com/install.sh | sh && ' +
        '$(command -v sudo) tailscale up --ssh --hostname=atlas --auth-key=example-key',
    );
    expect(joinCommandsToType(machine)[1]).toBe('sudo tailscale up --ssh --hostname=atlas --advertise-tags=tag:server');
  });

  it('leave Tailscale SSH off on a Proxmox node, and go on when its paid package sources refuse', () => {
    const machine = { name: 'atlas', isProxmoxNode: true };
    expect(joinCommand(machine, 'example-key')).toContain(
      'install.sh | sh || $(command -v sudo) apt-get install -y tailscale && $(command -v sudo) tailscale up ',
    );
    expect(joinCommandsToType(machine)[0]).toContain('install.sh | sh || apt-get install -y tailscale');
    expect(joinCommand(machine, 'example-key')).not.toContain('--ssh');
    expect(joinCommandsToType(machine).join()).not.toContain('--ssh');
  });

  it('copy the kind of key that was chosen', () => {
    expect(copyKeyCommand({ host: '2001:db8::10', port: 2222, username: 'debian' }, 'rsa4096')).toBe(
      'ssh-copy-id -f -i ./fleet-rsa4096.pub -p 2222 debian@2001:db8::10',
    );
  });

  it('end a ban, with a word to replace where the address is not known', () => {
    expect(endBanCommand('192.0.2.1')).toContain('unbanip 192.0.2.1');
    expect(endBanCommand(null)).toContain('unbanip FLEET_ADDRESS');
  });
});
