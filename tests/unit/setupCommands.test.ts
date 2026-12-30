import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  addKeyCommand,
  banCommands,
  copyKeyCommand,
  joinCommand,
  joinCommandsToType,
  openFleetPortCommand,
} from '../../src/components/bootstrap/setupCommands';
import { createTemporaryDirectory } from '../testDatabase';

let folder: string;
beforeEach(() => {
  folder = createTemporaryDirectory();
});

const run = (command: string) => {
  const { status, stderr } = spawnSync('sh', ['-c', command], {
    env: { PATH: `${folder}/programs:/usr/bin:/bin`, HOME: folder },
    encoding: 'utf8',
  });
  expect(stderr).toBe('');
  return status;
};

describe('the commands to copy', () => {
  it('join without Tailscale SSH, which would take port 22 from the normal SSH server', () => {
    expect(joinCommand('atlas', 'example-key')).toBe(
      'curl -fsSL https://tailscale.com/install.sh | sh && $(command -v sudo) tailscale up --hostname=atlas --auth-key=example-key',
    );
    expect(joinCommandsToType('atlas').join()).not.toContain('--ssh');
  });

  it('copy the kind of key that was chosen', () => {
    expect(copyKeyCommand({ host: '2001:db8::10', port: 2222, username: 'debian' }, 'rsa4096')).toBe(
      'ssh-copy-id -f -i ./fleet-rsa4096.pub -p 2222 debian@2001:db8::10',
    );
  });

  it('end a ban, with a word to replace where the address is not known', () => {
    expect(banCommands('192.0.2.1')).toContain('unbanip 192.0.2.1');
    expect(banCommands(null)).toContain('unbanip FLEET_ADDRESS');
  });
});

describe('the command that adds a key', () => {
  const key = 'ssh-ed25519 AAAAexample fleet';
  const read = () => readFileSync(join(folder, '.ssh/authorized_keys'), 'utf8');

  it('adds it once, also to a new file', () => {
    expect(run(addKeyCommand(key))).toBe(0);
    expect(run(addKeyCommand(key))).toBe(0);
    expect(read()).toBe(`${key}\n`);
  });

  it('keeps a key whose line has no end', () => {
    mkdirSync(join(folder, '.ssh'));
    writeFileSync(join(folder, '.ssh/authorized_keys'), 'ssh-ed25519 AAAAowner owner');
    expect(run(addKeyCommand(key))).toBe(0);
    expect(read()).toBe(`ssh-ed25519 AAAAowner owner\n${key}\n`);
  });
});

describe('the command that opens the port', () => {
  const fileOf = (name: string) => join(folder, 'etc/ssh', name);
  const command = () =>
    openFleetPortCommand
      .replaceAll('/etc/ssh', join(folder, 'etc/ssh'))
      .replaceAll('/run/sshd', join(folder, 'run'))
      // The computer that runs the test may have sudo, which must not be used.
      .replace('$(command -v sudo)', '');
  const addProgram = (name: string, script: string) => {
    writeFileSync(join(folder, 'programs', name), `#!/bin/sh\n${script}\n`);
    chmodSync(join(folder, 'programs', name), 0o700);
  };

  beforeEach(() => {
    mkdirSync(fileOf('sshd_config.d'), { recursive: true });
    writeFileSync(fileOf('sshd_config'), '#Port 22\n');
    mkdirSync(join(folder, 'programs'));
    addProgram('sshd', 'true');
    addProgram('systemctl', `echo "$*" >> ${folder}/systemctl.log`);
  });

  it('keeps port 22, and restarts the socket and the service', () => {
    expect(run(command())).toBe(0);
    expect(readFileSync(fileOf('sshd_config.d/00-fleet.conf'), 'utf8')).toBe('Port 22\nPort 5822\n');
    expect(readFileSync(join(folder, 'systemctl.log'), 'utf8')).toBe(
      'daemon-reload\ntry-restart ssh.socket\ntry-restart ssh.service\n',
    );
  });

  it('adds only its own port to one that another file names', () => {
    writeFileSync(fileOf('sshd_config'), 'Port 22\n');
    expect(run(command())).toBe(0);
    expect(readFileSync(fileOf('sshd_config.d/00-fleet.conf'), 'utf8')).toBe('Port 5822\n');
  });

  it('leaves the settings of a setup alone', () => {
    writeFileSync(fileOf('sshd_config.d/00-fleet.conf'), 'PasswordAuthentication no\n');
    expect(run(command())).toBe(0);
    expect(readFileSync(fileOf('sshd_config.d/00-fleet.conf'), 'utf8')).toBe('PasswordAuthentication no\n');
  });

  it('restarts nothing when the settings are wrong', () => {
    addProgram('sshd', 'exit 1');
    expect(run(command())).toBe(1);
    expect(existsSync(join(folder, 'systemctl.log'))).toBe(false);
  });
});
