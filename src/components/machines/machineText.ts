import { formatMemory, isRented, isServer } from '../../shared';
import type { MachineSummary } from '../../server/machines/listMachines';

export const unknownText = 'Unknown';
const unnamedText = 'No name yet';

/** A guest that Fleet only found has the name that it has in Proxmox. */
export const machineTitle = ({ name, providerLabel }: { name: string | null; providerLabel?: string | null }) =>
  name ?? providerLabel ?? unnamedText;

/** Where there is nothing to know, which is not the same as unknown. */
export const notApplicableText = '-';

type Specs = Pick<MachineSummary, 'threads' | 'ramMb' | 'diskTotalGb'>;

/** The dashboard shows no specs for what is no server. */
export const specText = (machine: MachineSummary, write: (specs: Specs) => string) =>
  isServer(machine.kind) ? write(machine) : notApplicableText;

export const providerText = (machine: MachineSummary) =>
  machine.providerName ?? (isRented(machine) ? unknownText : notApplicableText);

// Null means unknown and is never shown as 0.
export const threadsText = ({ threads }: Pick<Specs, 'threads'>) => (threads === null ? unknownText : String(threads));

export const memoryText = ({ ramMb }: Pick<Specs, 'ramMb'>) => (ramMb === null ? unknownText : formatMemory(ramMb));

export const diskText = ({ diskTotalGb }: Pick<Specs, 'diskTotalGb'>) =>
  diskTotalGb === null ? unknownText : `${diskTotalGb} GB`;
