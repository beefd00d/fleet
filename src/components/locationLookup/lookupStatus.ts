import type { fetchIplocateAccess, fetchMaxmindAccess } from '../../functions/integrations';
import type { IntegrationStatus } from '../integrations/IntegrationCard';
import { describeStatus } from '../integrations/savedKeys';

type IplocateAccess = Awaited<ReturnType<typeof fetchIplocateAccess>>;
export type MaxmindAccess = Awaited<ReturnType<typeof fetchMaxmindAccess>>;

const notWorking: IntegrationStatus = { color: 'warning', text: 'Not working' };
const downloading: IntegrationStatus = { color: 'default', text: 'Downloading' };
const working: IntegrationStatus = { color: 'success', text: 'Working' };

const describeLookup = ({ state, check }: Pick<IplocateAccess, 'state' | 'check'>): IntegrationStatus =>
  check && check.problems.length > 0 ? notWorking : describeStatus(state, check);

export const describeIplocate = (access: IplocateAccess): IntegrationStatus => describeLookup(access);
/** Only about the keys. What they download is in `describeFallback`. */
export const describeMaxmindKeys = (access: MaxmindAccess): IntegrationStatus => describeLookup(access);

/** Why GeoLite2 does not work as the owner wants, or null. */
export const findGeoLiteProblem = ({ state, check, fallback }: MaxmindAccess): string | null =>
  state === 'set'
    ? (check?.problems[0] ?? fallback.downloadProblem ?? fallback.geoLiteProblem)
    : state === 'missing'
      ? 'The keys of MaxMind are missing. Enter them again'
      : 'The licence key of MaxMind cannot be opened. Enter it again';

/** About the database that the owner chose. */
export function describeFallback(access: MaxmindAccess): IntegrationStatus {
  const { chosen, isDbIpReady, geoLiteFrom, downloadProblem } = access.fallback;
  if (chosen === 'db-ip') return isDbIpReady ? working : downloadProblem === null ? downloading : notWorking;
  if (findGeoLiteProblem(access) !== null) return notWorking;
  return geoLiteFrom === null ? downloading : working;
}
