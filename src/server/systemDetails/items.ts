import type { AddressFamily } from '../../shared';

// What is stored in `system_details`. Everything under `now` or `space` changes all the time, and makes no new version. An older version does not have it.

export interface SystemRelease {
  id: string | null;
  versionId: string | null;
}

export interface InterfaceItem {
  name: string;
  /** Null for one that Docker makes, because it is another one after each restart. */
  hardwareAddress: string | null;
  isUp: boolean | null;
  megabitsPerSecond: number | null;
}

export interface NetworkAddressItem {
  interface: string;
  family: AddressFamily;
  address: string;
  prefixLength: number;
  scope: string;
}

export interface RouteItem {
  family: AddressFamily;
  destination: string;
  gateway: string | null;
  interface: string | null;
}

export interface DnsServerItem {
  address: string;
  interface: string | null;
}

export interface FirewallRuleItem {
  family: AddressFamily;
  action: string;
  direction: string;
  protocol: string;
  to: string;
  toPort: string;
  from: string;
  fromPort: string;
  interfaceIn: string | null;
  interfaceOut: string | null;
  log: string | null;
  comment: string;
}

export interface DockerRuleItem {
  family: AddressFamily;
  rule: string;
  /** False for a rule that somebody added by hand, which is gone after a restart. */
  isInFile: boolean;
}

export interface OtherFirewallItem {
  /** Such as `Service` or `IPv4 rule`. */
  kind: string;
  text: string;
}

export interface NodeRuleItem {
  level: string;
  owner: string | null;
  direction: string;
  action: string;
  isEnabled: boolean;
  protocol: string | null;
  source: string | null;
  destination: string | null;
  sourcePort: string | null;
  destinationPort: string | null;
  interface: string | null;
  comment: string | null;
}

export interface ListeningItem {
  protocol: string;
  address: string;
  interface: string | null;
  /** Null for a port that the program gets by chance at each start. It is then in `now`. */
  port: number | null;
  scope: string;
  programs: { program: string | null; user: string | null; unit: string | null }[];
  now?: { ports: number[] };
}

export interface PublishedPort {
  protocol: string;
  address: string | null;
  /** Null for a port that Docker chose by chance, or that is not published. */
  port: number | null;
  containerPort: number;
  isChosenByDocker?: true;
}

export interface ContainerPortItem extends PublishedPort {
  container: string;
  scope: string;
  now?: { port: number };
}

export interface ServicePortItem {
  service: string;
  protocol: string;
  port: number;
  containerPort: number;
  mode: string;
}

export interface LoginUserItem {
  name: string;
  userId: number;
  groupId: number;
  home: string;
  shell: string;
  password: 'set' | 'locked' | 'empty' | 'missing';
}

export interface AdminGroupItem {
  group: string;
  members: string[];
}

export interface SudoRuleItem {
  file: string;
  text: string;
  isWithoutPassword: boolean;
}

export interface SshKeyItem {
  /** Null for a file that counts for every user. */
  user: string | null;
  path: string;
  type: string;
  fingerprint: string;
  comment: string | null;
  options: string[];
}

export interface PackageItem {
  name: string;
  version: string;
  architecture: string;
  source: string | null;
}

export interface BootServiceItem {
  unit: string;
  description: string | null;
}

export interface TimerItem {
  unit: string;
  starts: string;
  now?: { nextRunAt: string | null; lastRunAt: string | null };
}

export interface CronJobItem {
  file: string;
  user: string | null;
  schedule: string;
  command: string;
}

export interface ContainerItem {
  /** Of a container of Swarm, the name of its service, because its own name changes at each start. */
  name: string;
  image: string;
  imageId: string;
  restartPolicy: string | null;
  ports: PublishedPort[];
  volumes: { source: string; target: string; isReadOnly: boolean }[];
  networks: string[];
  environmentNames: string[];
  composeProject: string | null;
  isSwarmService: boolean;
  now?: { state: string };
}
