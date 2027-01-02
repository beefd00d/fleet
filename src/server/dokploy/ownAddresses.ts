import { eq, inArray } from 'drizzle-orm';
import type { Reader } from '../database/connection';
import { dnsRecord, domain, machineAddress } from '../database/schema';
import { wholeName } from '../dns/planRecords';

/** What this machine is called in an address: its own ones, also earlier ones that no other machine has now, and the names that lead to them. */
export function readOwnAddresses(database: Reader, machineId: string) {
  const rows = database
    .select()
    .from(machineAddress)
    .where(inArray(machineAddress.scope, ['public', 'tailnet']))
    .all();
  const ofOthers = new Set(
    rows.filter((row) => row.machineId !== machineId && row.status === 'active').map(({ address }) => address),
  );
  const own = rows.filter((row) => row.machineId === machineId && !ofOthers.has(row.address));
  const names = database
    .select({ record: dnsRecord, domainName: domain.name })
    .from(dnsRecord)
    .innerJoin(domain, eq(dnsRecord.domainId, domain.id))
    .where(inArray(dnsRecord.type, ['A', 'AAAA', 'CNAME', 'ALIAS']))
    .all()
    .map(({ record, domainName }) => ({
      name: wholeName(domainName, record).toLowerCase(),
      target: record.content.toLowerCase().replace(/\.$/, ''),
    }));
  const found = new Set(own.map(({ address }) => address));
  let countBefore: number;
  // An alias can lead to another alias. Ends, because a round that adds nothing is the last one.
  do {
    countBefore = found.size;
    for (const { name, target } of names) if (found.has(target)) found.add(name);
  } while (found.size > countBefore);
  return { ofOthers, own: found };
}
