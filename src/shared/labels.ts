import type { MachineKind, MachineLifecycle } from './values';

export const machineKindLabels: Record<MachineKind, string> = {
  vps: 'VPS',
  dedicated: 'Dedicated server',
  proxmox_node: 'Proxmox node',
  truenas: 'TrueNAS',
  network_device: 'Network device',
  sftp: 'SFTP storage',
  vm: 'Virtual machine',
  lxc: 'LXC container',
  other: 'Other',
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
