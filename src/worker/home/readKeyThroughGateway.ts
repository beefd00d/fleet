import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Access } from '../../server/ssh/access';
import type { JobContext } from '../jobContext';
import { runCommand } from '../runCommand';
import { commandEnvironment, sshOptions, writeKnownSshFiles } from '../ssh';

const readMilliseconds = 60_000;
/** The first that the server has is the one that ssh accepts. RSA keys have other names there than in the file. */
const keyAlgorithms =
  'ssh-ed25519,ecdsa-sha2-nistp256,ecdsa-sha2-nistp384,ecdsa-sha2-nistp521,rsa-sha2-512,rsa-sha2-256';

/**
 * The host key of a machine behind the home gateway, as its type and value. `ssh-keyscan` cannot go through another machine, so this
 * begins a login that offers nothing and keeps the key that ssh was shown. Undefined when the server showed none.
 */
export async function readKeyThroughGateway(context: JobContext, access: Access): Promise<string | undefined> {
  const files = writeKnownSshFiles(context, access);
  const shownKeysFile = join(context.directory, 'shown-keys');
  rmSync(shownKeysFile, { force: true });
  const { problems } = await runCommand(
    'ssh',
    [
      '-F',
      '/dev/null',
      '-T',
      // ssh takes the first of two values, so these come before those of a login.
      ...[
        ['StrictHostKeyChecking', 'accept-new'],
        ['UserKnownHostsFile', shownKeysFile],
        ['HostKeyAlgorithms', keyAlgorithms],
        ['PreferredAuthentications', 'none'],
        ['PubkeyAuthentication', 'no'],
        ['BatchMode', 'yes'],
      ].flatMap(([name = '', value = '']) => ['-o', `${name}=${value}`]),
      ...sshOptions(access, files),
      '-p',
      String(access.port),
      '-l',
      access.username,
      '--',
      access.host,
      'true',
    ],
    { environment: commandEnvironment(context), signal: context.signal, timeoutMilliseconds: readMilliseconds },
  );
  const [, hostKey] = existsSync(shownKeysFile)
    ? (/^\S+ (\S+ [A-Za-z0-9+/=]+)$/m.exec(readFileSync(shownKeysFile, 'utf8')) ?? [])
    : [];
  if (!hostKey) context.log(problems);
  return hostKey;
}
