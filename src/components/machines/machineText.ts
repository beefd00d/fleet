import { formatMemory } from '../../shared';
import type { MachineSummary } from '../../server/machines/listMachines';

export const unknownText = 'Unknown';
const unnamedText = 'No name yet';

/** A guest that Fleet only found has the name that it has in Proxmox. */
export const machineTitle = ({ name, providerLabel }: { name: string | null; providerLabel?: string | null }) =>
  name ?? providerLabel ?? unnamedText;

type Specs = Pick<MachineSummary, 'threads' | 'ramMb' | 'diskTotalGb'>;

// Null means unknown and is never shown as 0.
export const threadsText = ({ threads }: Pick<Specs, 'threads'>) => (threads === null ? unknownText : String(threads));

export const memoryText = ({ ramMb }: Pick<Specs, 'ramMb'>) => (ramMb === null ? unknownText : formatMemory(ramMb));

export const diskText = ({ diskTotalGb }: Pick<Specs, 'diskTotalGb'>) =>
  diskTotalGb === null ? unknownText : `${diskTotalGb} GB`;
