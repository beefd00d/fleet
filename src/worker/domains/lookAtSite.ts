import { eq } from 'drizzle-orm';
import type { Database } from '../../server/database/connection';
import { machine, machineAddress } from '../../server/database/schema';
import { describeAddress, normalizeAddress } from '../../server/machines/addressScope';
import { probePort, type PortAnswer } from '../ssh';
import { askSite, type SiteAnswer } from './askSite';

export const webPorts = [80, 443] as const;
const firstRedirectStatus = 300;
export const firstErrorStatus = 400;
/** The site is there, and asks who you are. */
const loginStatuses: readonly number[] = [401, 403];

export const isLoginAnswer = ({ status }: SiteAnswer) => loginStatuses.includes(status);
export const sameAnswerNote = 'Both give the same answer, which does not show that the service works';

/** Without HTTPS a redirect proves little: it most likely leads to HTTPS, which did not answer. */
const isWorking = (answer: SiteAnswer) =>
  answer.status < (answer.protocol === 'https' ? firstErrorStatus : firstRedirectStatus) || isLoginAnswer(answer);

const describeAnswer = ({ protocol, status }: SiteAnswer) => `${status} over ${protocol.toUpperCase()}`;

/** Only addresses that visitors can use. A record can point at anything, also into the network of Fleet itself. */
export const isAskable = (address: string) => ['public', 'tailnet'].includes(describeAddress(address).scope ?? '');

/** An answer to Fleet from its own machine does not pass the firewall, so it says nothing about visitors. */
export const isOwnAddress = (database: Database, address: string) =>
  database
    .select({ address: machineAddress.address })
    .from(machineAddress)
    .innerJoin(machine, eq(machineAddress.machineId, machine.id))
    .where(eq(machine.isCentral, true))
    .all()
    .some((own) => normalizeAddress(own.address) === normalizeAddress(address));
export const describeOwnAddress = (address: string) =>
  `${address}: not checked, because Fleet runs on this machine itself and does not see what its firewall lets through. ` +
  'Open the site from another device';

export const isWildcard = (name: string) => name.startsWith('*');

export async function askWebPorts(address: string, signal: AbortSignal): Promise<PortAnswer[]> {
  const answers = await Promise.all(webPorts.map((port) => probePort(address, port, signal)));
  signal.throwIfAborted();
  return answers;
}

export interface SiteComparison {
  answer: SiteAnswer | null;
  /** The answer where the name pointed before. Null when there is none, or nothing to compare with. */
  earlier: SiteAnswer | null;
  /** Something else answers at `present`, or should. */
  isCompared: boolean;
  isFine: boolean;
  /** Not fine, but the other address answers the same. So it can be normal for this site, or missing at both. */
  isSame: boolean;
  /** It works where the name points now, and answers in another way here. */
  isOther: boolean;
  description: string;
}

/** Asks an address for a site by its name, and the one where the name points or pointed for the same. */
export async function compareSite(
  name: string,
  { address, present }: { address: string; present: string | null },
  signal: AbortSignal,
): Promise<SiteComparison> {
  const isOtherAddress = present !== null && present !== address && isAskable(present);
  const [answer, earlierAnswer] = await Promise.all([
    askSite(name, address, signal),
    isOtherAddress ? askSite(name, present, signal) : null,
  ]);
  const isCompared = answer !== null && isOtherAddress;
  const earlier = isCompared ? earlierAnswer : null;
  if (!answer) {
    const description = `${address} gives no answer when it is asked for ${name}`;
    return { answer, earlier, isCompared, isFine: false, isSame: false, isOther: false, description };
  }
  const isFine = isWorking(answer);
  const comparison = earlier ? `, and ${present} with ${describeAnswer(earlier)}` : '';
  return {
    answer,
    earlier,
    isCompared,
    isFine,
    isSame: !isFine && earlier?.protocol === answer.protocol && earlier.status === answer.status,
    isOther: earlier !== null && isWorking(earlier) && earlier.status !== answer.status,
    description: `${address} answers for ${name} with ${describeAnswer(answer)}${comparison}`,
  };
}
