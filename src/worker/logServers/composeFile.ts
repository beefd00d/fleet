import { logGatewayPort, logSyslogPort } from '../../shared';

// What runs on a log machine. The versions are also in docs/integrations.md, "VictoriaLogs".
const storeImage =
  'victoriametrics/victoria-logs:v1.57.0@sha256:371f181146fcf9c3797f9f0a5dbbde2acf202def80529c455b8e889875ab6e3a';
const gatewayImage =
  'victoriametrics/vmauth:v1.159.0@sha256:67f64c6321c1703cb9c0f80e65c5ba337ff620c2b995c9feb3ccf75281ae3666';

/** The same program as on every machine, here with its receiver for syslog. */
const syslogImage =
  'victoriametrics/vlagent:v1.57.0@sha256:70f755c897146c4903b7237cf1303d9309b8aff478aa4e199a6c1dfe7a66f3f1';

export const storeContainer = 'fleet-logs-store';
export const gatewayContainer = 'fleet-logs-gateway';
/** Only root can read it. The tokens are only there, and in no part of Dokploy. */
export const gatewayFolder = '/etc/fleet/log-server';
const storePort = 9428;
const retentionDays = 30;

const mebibyte = 1024 ** 2;
const gibibyte = 1024 ** 3;
const logsShareOfDisk = 0.7;
const freeShareOfDisk = 0.05;
const memoryShare = 0.5;
const smallestMemory = 512 * mebibyte;
const gatewayMemory = 128 * mebibyte;
const syslogMemory = 128 * mebibyte;
/** Lines wait there while the store is away. The program takes no less than a little over 512 MiB. */
const syslogBufferBytes = 640 * mebibyte;

export interface LogMachineSize {
  /** The address on the tailnet. */
  address: string;
  /** Of the disk that Docker uses. */
  diskBytes: number;
  memoryBytes: number;
}

/** From here on the store deletes the oldest day, also before 30 days are over. */
export const mostLogBytes = (diskBytes: number) => Math.floor((diskBytes * logsShareOfDisk) / mebibyte) * mebibyte;

const quoted = (text: string) => JSON.stringify(text);

/** Nothing in it is secret, because Dokploy shows it. Every port is only on the tailnet address. */
export function describeCompose({ address, diskBytes, memoryBytes }: LogMachineSize): string {
  const freeBytes = Math.max(gibibyte, Math.floor(diskBytes * freeShareOfDisk));
  const storeMemory = Math.max(smallestMemory, Math.floor(memoryBytes * memoryShare));
  const storeOptions = [
    '-storageDataPath=/data',
    `-retentionPeriod=${retentionDays}d`,
    `-retention.maxDiskSpaceUsageBytes=${mostLogBytes(diskBytes)}`,
    // It takes no more logs then, and the machines keep them.
    `-storage.minFreeDiskSpaceBytes=${freeBytes}`,
    '-memory.allowedPercent=60',
    `-httpListenAddr=:${storePort}`,
  ];
  const syslogOptions = [
    '-remoteWrite.tmpDataPath=/data',
    `-remoteWrite.url=http://store:${storePort}/insert/native`,
    `-remoteWrite.maxDiskUsagePerURL=${syslogBufferBytes}`,
    `-syslog.listenAddr.tcp=:${logSyslogPort}`,
    '-syslog.useLocalTimestamp.tcp',
    '-syslog.useRemoteIP.tcp',
  ];
  const gatewayOptions = [
    `-auth.config=${gatewayFolder}/auth.yml`,
    `-httpListenAddr=:${logGatewayPort}`,
    '-configCheckInterval=30s',
  ];
  const list = (options: string[]) => options.map((option) => `      - ${quoted(option)}`).join('\n');
  // "always" and not "unless-stopped", so that a restart of the machine ends a test that had stopped them.
  return `# Made by Fleet. It writes this file again whenever it installs the log server.
services:
  store:
    image: ${storeImage}
    container_name: ${storeContainer}
    restart: always
    command:
${list(storeOptions)}
    volumes:
      - data:/data
    mem_limit: ${storeMemory}
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
  # Apart from the store, because a line of syslog without an end fills the memory of whoever reads it.
  syslog:
    image: ${syslogImage}
    container_name: fleet-logs-syslog
    restart: always
    command:
${list(syslogOptions)}
    volumes:
      - syslog:/data
    ports:
      - ${quoted(`${address}:${logSyslogPort}:${logSyslogPort}`)}
    mem_limit: ${syslogMemory}
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
  gateway:
    image: ${gatewayImage}
    container_name: ${gatewayContainer}
    restart: always
    command:
${list(gatewayOptions)}
    volumes:
      - type: bind
        source: ${gatewayFolder}
        target: ${gatewayFolder}
        read_only: true
        bind:
          create_host_path: false
    ports:
      - ${quoted(`${address}:${logGatewayPort}:${logGatewayPort}`)}
    mem_limit: ${gatewayMemory}
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
volumes:
  data:
    name: fleet-logs-data
  syslog:
    name: fleet-logs-syslog
`;
}

/** The file of the gateway. JSON is YAML too. What is not listed is refused. */
export const describeGateway = ({ readToken, writeToken }: { readToken: string; writeToken: string }): string =>
  JSON.stringify({
    users: [
      {
        name: 'write',
        bearer_token: writeToken,
        url_map: [{ src_paths: ['/insert/native'], url_prefix: `http://store:${storePort}` }],
      },
      {
        name: 'read',
        bearer_token: readToken,
        url_map: [
          { src_paths: ['/select/logsql/.+'], url_prefix: `http://store:${storePort}` },
          // The gateway has numbers of its own at /metrics.
          { src_paths: ['/store/metrics'], drop_src_path_prefix_parts: 1, url_prefix: `http://store:${storePort}` },
        ],
      },
    ],
  });
