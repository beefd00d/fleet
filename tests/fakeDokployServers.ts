import { startFakeDokploy } from './fakeDokploy';

export const dokployPublicKey = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDokployExampleKey dokploy';
export const dokployPrivateKey = 'dokploy-private-key';

interface Server {
  serverId: string;
  name: string;
  ipAddress: string;
  port: number;
  username: string;
  sshKeyId: string | null;
  serverType: string;
  enableDockerCleanup: boolean;
}

const ready = {
  docker: { enabled: true },
  traefik: { enabled: true },
  isDokployNetworkInstalled: true,
  isSwarmInstalled: true,
  isMainDirectoryInstalled: true,
  privilegeMode: 'sudo',
};

/** Dokploy without a server, which keeps what it is told. The answers are as recorded with v0.32.1. */
export async function startDokployWithServers() {
  const dokploy = await startFakeDokploy();
  const servers: Server[] = [];
  const keys: { sshKeyId: string; name: string; publicKey: string }[] = [];
  const setUpIds = new Set<string>();
  const state = { servers, keys, setUpIds, doesSetupWork: true, isReachable: true, setups: 0 };
  const serverIn = (body: unknown) => servers.find(({ serverId }) => serverId === (body as Server).serverId);
  dokploy.answers.set('server.all', (response) => response.end(JSON.stringify(servers)));
  dokploy.answers.set('sshKey.all', (response) => response.end(JSON.stringify(keys)));
  dokploy.answerWith('user.get', { organizationId: 'organization-1' });
  dokploy.answerWith('sshKey.generate', { privateKey: dokployPrivateKey, publicKey: dokployPublicKey });
  dokploy.answers.set('sshKey.create', (response, body) => {
    const { name, publicKey } = body as { name: string; publicKey: string };
    const key = { sshKeyId: `key-${keys.length + 1}`, name, publicKey };
    keys.push(key);
    response.end(JSON.stringify({ ...key, privateKey: dokployPrivateKey }));
  });
  dokploy.answers.set('server.create', (response, body) => {
    const server = { ...(body as Server), serverId: `server-${servers.length + 1}` };
    servers.push(server);
    response.end(JSON.stringify(server));
  });
  dokploy.answers.set('server.update', (response, body) => {
    const server = serverIn(body);
    // Dokploy turns the cleanup on when nobody says anything about it.
    Object.assign(server ?? {}, { enableDockerCleanup: true }, body);
    response.end(JSON.stringify(server));
  });
  dokploy.answers.set('server.setup', (response, body) => {
    state.setups += 1;
    if (state.doesSetupWork) setUpIds.add((body as Server).serverId);
    response.end(JSON.stringify(state.isReachable));
  });
  dokploy.answers.set('server.validate', (response) => {
    if (!state.isReachable) return response.writeHead(400).end('{"message":"SSH connection error"}');
    const { search } = dokploy.requests.at(-1) ?? { search: '' };
    const isSetUp = setUpIds.has(new URLSearchParams(search).get('serverId') ?? '');
    return response.end(JSON.stringify(isSetUp ? ready : { ...ready, traefik: { enabled: false } }));
  });
  return { ...dokploy, state };
}
export type DokployWithServers = Awaited<ReturnType<typeof startDokployWithServers>>;
