import type { Disk } from './documents';
import type {
  AddressFamily,
  AddressScope,
  HealthStatus,
  HostingKind,
  MachineKind,
  MachineLifecycle,
  TrafficCountingMethod,
  VirtualizationKind,
} from './values';

export const machineKindLabels: Record<MachineKind, string> = {
  vps: 'VPS',
  dedicated: 'Dedicated server',
  network_device: 'Network device',
  sftp: 'SFTP storage',
  vm: 'Virtual machine',
  lxc: 'LXC container',
  other: 'Other',
};

/** Shown with the label where the owner chooses a kind. */
export const machineKindHints: Partial<Record<MachineKind, string>> = {
  dedicated: 'Any physical machine, rented or at home',
  network_device: 'Router, firewall, switch or access point',
};

export const machineLifecycleLabels: Record<MachineLifecycle, string> = {
  unassigned: 'Unassigned',
  awaiting_ip: 'Waiting for IP',
  draft: 'Draft',
  bootstrapping: 'Being set up',
  active: 'Active',
  failed: 'Setup failed',
  retired: 'Retired',
};

export const healthStatusLabels: Record<HealthStatus, string> = {
  at_risk: 'At risk',
  down: 'Down',
  warning: 'Warning',
  unknown: 'Unknown',
  healthy: 'Healthy',
};

export const trafficCountingLabels: Record<TrafficCountingMethod, string> = {
  unknown: 'Unknown',
  in_and_out: 'In and out together',
  out_only: 'Only out',
  larger_of_in_or_out: 'The larger of in or out',
};

export const addressFamilyLabels: Record<AddressFamily, string> = { ipv4: 'IPv4', ipv6: 'IPv6' };

export const addressScopeLabels: Record<AddressScope, string> = {
  public: 'Public',
  tailnet: 'Tailscale',
  lan: 'Home network',
  private: 'Private',
};

export const virtualizationLabels: Record<VirtualizationKind, string> = {
  kvm: 'Virtual machine (KVM)',
  lxc: 'Container (LXC)',
  bare_metal: 'None, a physical machine',
  other: 'Virtual machine or container of another kind',
};

export const diskTypeLabels: Record<Disk['type'], string> = {
  nvme: 'NVMe',
  ssd: 'SSD',
  hdd: 'HDD',
  virtual: 'Virtual disk',
  unknown: 'Unknown type',
};

export const hostingKindLabels: Record<HostingKind, string> = { provider: 'Rented', home: 'At home' };
