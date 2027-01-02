import { randomUUID } from 'node:crypto';
import { logSyslogPort } from '../src/shared';
import type { FakeLogServer } from './fakeLogServer';
import type { FakeTrueNas } from './fakeTrueNas';
import recorded from './recorded/trueNas.json' with { type: 'json' };

export const temporaryKeyText = `7-${'t'.repeat(64)}`;
export const pulseSecret = 'p'.repeat(64);
export const administrator = 'truenas_admin';

type Query = [filters?: [field: string, operator: string, value: unknown][]];

/** What a setup can find and change in TrueNAS. */
export interface FakeSystem {
  apps: { name: string; state: string; metadata: { name: string }; userspace: boolean; hostNetwork: boolean }[];
  users: { id: number; username: string; roles: string[]; locked: boolean }[];
  apiKeys: { id: number; name: string; username: string | null; key: string }[];
  /** Null while the owner has chosen none for apps. */
  pool: string | null;
  isCatalogThere: boolean;
  /** How the installation of an app ends, and what the app does then. */
  installation: 'SUCCESS' | 'FAILED';
  stateAfterInstallation: string;
  syslog: {
    syslogservers: { host: string; transport: string; tls_certificate: number | null }[];
    syslog_audit: boolean;
  };
  /** Those that TrueNAS reaches. */
  logServers: FakeLogServer[];
  /** False while TrueNAS says that it deleted a key and did not. */
  deletesKeys: boolean;
  /** Each call that changes something, with what was sent. */
  changes: { method: string; sent: unknown }[];
}

const changing = ['app.create', 'user.create', 'api_key.create', 'api_key.delete', 'system.advanced.update'];
const mostSyslogServers = 2;

/** Lets the fake behave as TrueNAS 25.10.10 did on a virtual machine, with a full administrator's temporary key. */
export function prepareForSetup(fake: FakeTrueNas): FakeSystem {
  const system: FakeSystem = {
    apps: [],
    users: [{ id: 33, username: administrator, roles: ['FULL_ADMIN'], locked: false }],
    apiKeys: [{ id: 7, name: 'fleet-setup', username: administrator, key: temporaryKeyText }],
    pool: 'tank',
    isCatalogThere: true,
    installation: 'SUCCESS',
    stateAfterInstallation: 'RUNNING',
    syslog: { syslogservers: [], syslog_audit: false },
    logServers: [],
    deletesKeys: true,
    changes: [],
  };
  const updateLogins = () => {
    fake.keys = system.apiKeys.flatMap(({ username, key }) => (username ? [{ username, key }] : []));
  };
  updateLogins();
  let nextId = 100;
  const filtered = <Row extends object>(rows: Row[], [filters = []]: Query) =>
    rows.filter((row) => filters.every(([field, , value]) => (row as Record<string, unknown>)[field] === value));
  const readOnlyGroup = { id: 41, group: 'truenas_readonly_administrators', roles: ['READONLY_ADMIN'] };
  const handlers: FakeTrueNas['handlers'] = {
    'auth.me': (_, username) => ({
      privilege: { roles: { $set: system.users.find((one) => one.username === username)?.roles ?? [] } },
    }),
    'app.query': () => system.apps.map(({ name, state, metadata }) => ({ name, state, metadata })),
    'app.config': ([name]) => {
      const app = system.apps.find((one) => one.name === name);
      return {
        network: { host_network: app?.hostNetwork },
        tailscale: { userspace: app?.userspace, auth_key: 'tskey-auth-kSecret-ofTheApp' },
      };
    },
    'docker.config': () => ({ pool: system.pool }),
    'docker.status': () => ({ status: 'RUNNING' }),
    'catalog.get_app_details': () => {
      if (!system.isCatalogThere) throw new Error("[ENOENT] Unable to locate 'tailscale'");
      return { latest_version: '1.4.38' };
    },
    'system.advanced.config': () => ({ ...recorded.answers['system.advanced.config'], ...system.syslog }),
    'system.advanced.update': ([change]) => {
      const next = { ...system.syslog, ...(change as Partial<FakeSystem['syslog']>) };
      const hosts = next.syslogservers.map(({ host }) => host);
      if (hosts.length > mostSyslogServers) throw new Error('[EINVAL] List should have at most 2 items');
      if (new Set(hosts).size < hosts.length) throw new Error('[EINVAL] Duplicate host in syslogservers array');
      const syslogservers = next.syslogservers.map((one) => ({ ...one, tls_certificate: one.tls_certificate ?? null }));
      system.syslog = { ...next, syslogservers };
      return { ...recorded.answers['system.advanced.config'], ...system.syslog };
    },
    // The login of this session is in the audit log, which goes to every server over TCP.
    'auth.sessions': () => {
      const id = randomUUID();
      const isSentTo = ({ address }: FakeLogServer) =>
        system.syslog.syslog_audit &&
        system.syslog.syslogservers.some(
          ({ host, transport }) => host === `${address}:${logSyslogPort}` && transport === 'TCP',
        );
      system.logServers.filter(isSentTo).forEach(({ sessions }) => sessions.push(id));
      return recorded.answers['auth.sessions'].map((session) => ({ ...session, id }));
    },
    'system.general.config': () => ({ ui_httpsport: fake.port }),
    'user.query': (query) => filtered(system.users, query as Query),
    'group.query': (query) => filtered([readOnlyGroup], query as Query),
    'api_key.query': (query) =>
      filtered(system.apiKeys, query as Query).map(({ id, name, username }) => ({ id, name, username })),
    'core.get_jobs': () => [
      {
        state: system.installation,
        error: system.installation === 'FAILED' ? '[EFAULT] Failed to pull the image' : null,
        progress: { description: 'pulling images' },
      },
    ],
    'app.create': ([app]) => {
      const { values } = app as {
        values: { tailscale: { userspace: boolean }; network: { host_network: boolean } };
      };
      if (system.installation === 'SUCCESS') {
        system.apps.push({
          name: 'tailscale',
          state: system.stateAfterInstallation,
          metadata: { name: 'tailscale' },
          userspace: values.tailscale.userspace,
          hostNetwork: values.network.host_network,
        });
      }
      return (nextId += 1);
    },
    'user.create': ([user]) => {
      const { username, group } = user as { username: string; group: number };
      const roles = group === readOnlyGroup.id ? readOnlyGroup.roles : [];
      system.users.push({ id: (nextId += 1), username, roles, locked: false });
      return { id: nextId };
    },
    'api_key.create': ([key]) => {
      const { name, username } = key as { name: string; username: string };
      if (system.apiKeys.some((one) => one.name === name)) throw new Error('[EINVAL] name must be unique');
      const added = { id: (nextId += 1), name, username, key: `${nextId}-${pulseSecret}` };
      system.apiKeys.push(added);
      updateLogins();
      return added;
    },
    'api_key.delete': ([id]) => {
      if (system.deletesKeys) system.apiKeys = system.apiKeys.filter((one) => one.id !== id);
      updateLogins();
      return true;
    },
  };
  for (const [method, handle] of Object.entries(handlers)) {
    fake.handlers[method] = (parameters, username) => {
      if (changing.includes(method)) system.changes.push({ method, sent: parameters[0] });
      return handle(parameters, username);
    };
  }
  return system;
}
