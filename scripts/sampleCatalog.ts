import type { Database } from '../src/server/database/connection';
import { location, role } from '../src/server/database/schema';

type NewRole = typeof role.$inferInsert;
type NewLocation = typeof location.$inferInsert;

/** The roles of section 5 of the spec. */
export const sampleRoles = [
  {
    name: 'Applications',
    code: 'app',
    color: 'blue',
    hintSummary: 'RAM first, then fast disk',
    hintMattersMost: 'RAM, NVMe disk, CPU speed per core',
    hintMattersLess: 'Huge disk',
    hintStartingPoint: '4 vCPU, 8 GB RAM, 80 GB NVMe',
  },
  {
    name: 'Proxy',
    code: 'prx',
    color: 'green',
    hintSummary: 'Good network, close to visitors',
    hintMattersMost: 'Location, network quality, traffic allowance, IPv4 and IPv6',
    hintMattersLess: 'Disk, RAM',
    hintStartingPoint: '1 vCPU, 1 GB RAM, 10 GB disk',
  },
  {
    name: 'Storage and backups',
    code: 'sto',
    color: 'orange',
    hintSummary: 'Cheap space on safe disks',
    hintMattersMost: 'Price per TB, RAID, traffic allowance, a different provider from the data it protects',
    hintMattersLess: 'CPU, disk speed',
    hintStartingPoint: '1 vCPU, 2 GB RAM, HDD, twice the data being backed up',
  },
  {
    name: 'Logging',
    code: 'log',
    color: 'cyan',
    hintSummary: 'Steady writing and enough space',
    hintMattersMost: 'Disk space, unmetered or generous traffic',
    hintMattersLess: 'CPU',
    hintStartingPoint: '1 to 2 vCPU, 2 GB RAM, 50 GB SSD',
  },
  {
    name: 'Management',
    code: 'mgt',
    color: 'purple',
    hintSummary: 'Reliable, and away from the rest',
    hintMattersMost: 'Reliability, a different provider from most machines, a web console and snapshots',
    hintMattersLess: 'Raw speed',
    hintStartingPoint: '2 to 4 vCPU, 4 GB RAM, 60 GB disk',
  },
  {
    name: 'Proxmox node',
    code: 'pve',
    color: 'volcano',
    hintSummary: 'RAM and cores to share',
    hintMattersMost: 'RAM, core count, mirrored NVMe disks, ECC memory, extra IP addresses',
    hintMattersLess: 'Location',
    hintStartingPoint: 'Dedicated, 64 GB RAM, 2 matching NVMe disks',
  },
] as const satisfies NewRole[];

const sampleLocations: NewLocation[] = [
  { unlocode: 'US NYC', country: 'US', code: 'nyc', city: 'New York', region: 'NY', common: true },
  { unlocode: 'DE FRA', country: 'DE', code: 'fra', city: 'Frankfurt', region: 'HE', common: true },
  { unlocode: 'GB LON', country: 'GB', code: 'lon', city: 'London', region: 'LND', common: true },
  { unlocode: 'US DAL', country: 'US', code: 'dal', city: 'Dallas', region: 'TX', common: true },
  // Made up: a place with a code that another one uses too, and one that only the search finds.
  { country: 'NO', code: 'dal', city: 'Exampledal' },
  { country: 'NL', code: 'exa', city: 'Exampledam' },
];

/** Roles and a few places. Leaves alone what is there already. */
export function addSampleCatalog(database: Pick<Database, 'select' | 'insert'>) {
  if (!database.select({ id: role.id }).from(role).limit(1).get()) {
    database
      .insert(role)
      .values([...sampleRoles])
      .run();
  }
  if (!database.select({ id: location.id }).from(location).limit(1).get()) {
    database.insert(location).values(sampleLocations).run();
  }
}
