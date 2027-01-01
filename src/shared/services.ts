import type { ServiceType } from './values';

/** Whether the containers of a service run. It says nothing about whether the service answers. */
export const liveStates = ['running', 'partly', 'stopped', 'unknown'] as const;
export type LiveState = (typeof liveStates)[number];

/** Who started a service. `unknown` is a container of which Fleet cannot tell it, because it does not know all of Dokploy. */
export type ServiceKeeper = 'dokploy' | 'truenas' | 'nobody' | 'unknown';

export interface ShownService {
  /** The ID of its row, and for a container that has none the machine and the name. */
  id: string;
  machineId: string;
  machineName: string | null;
  name: string;
  type: ServiceType;
  /** Of Dokploy, or the project of Docker Compose. */
  project: string | null;
  environment: string | null;
  keeper: ServiceKeeper;
  state: LiveState;
  /** When the containers were seen like that, unless it was just now. Also for `unknown`, when they were seen at some time. */
  seenAt: string | null;
  /** How many containers run, and how many there are. Null when nothing is known about them, and for an app of TrueNAS. */
  containers: { running: number; total: number } | null;
  /** In percent of the whole machine, as the use of the machine itself is. */
  cpuPercent: number | null;
  memoryBytes: number | null;
  /** A container that runs did not say how much it uses, so the sums are too low. */
  isUsageIncomplete: boolean;
  /** Names without a scheme. */
  domains: string[];
  /** What Dokploy says about the last deployment, such as `done` or `error`, and TrueNAS about its app. */
  deployStatus: string | null;
  deployedAt: string | null;
  /** Its page in Dokploy or TrueNAS. */
  link: string | null;
}

/** The containers of Dokploy and Fleet themselves on a machine. They are no apps, and use something all the same. */
export interface OwnContainers {
  machineId: string;
  machineName: string | null;
  names: string[];
  cpuPercent: number | null;
  memoryBytes: number | null;
  isUsageIncomplete: boolean;
}

export interface ServicesPage {
  services: ShownService[];
  own: OwnContainers[];
  /** What is missing in the list or may be wrong, as sentences. */
  notes: string[];
  isChecking: boolean;
  /** True when the containers of the one machine are not seen all the time, so that a look now would tell more. */
  canLook: boolean;
}

/** For the dashboard. */
export interface AppCount {
  total: number;
  /** Null when Fleet cannot tell it about any of them. */
  running: number | null;
  /** Of how many it cannot tell whether they run. */
  unknown: number;
  /** When the containers were seen, unless it was just now. */
  seenAt: string | null;
}
