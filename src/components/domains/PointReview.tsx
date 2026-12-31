import { CheckCircleOutlined, QuestionCircleOutlined, WarningOutlined } from '@ant-design/icons';
import { useQuery } from '@tanstack/react-query';
import { Alert, Button, Radio, Space, Spin } from 'antd';
import { useState, type ReactNode } from 'react';
import { pointName, serviceCheckQuery } from '../../functions/domains';
import { jobQuery } from '../../functions/jobs';
import {
  addressFamilies,
  recordTypeOfFamily,
  type AddressFamily,
  type CheckState,
  type PointedName,
  type Pointing,
  type PointTarget,
  type ServiceCheck,
} from '../../shared';
import { CopyableAddress } from '../common/CopyableAddress';
import { useChange } from '../common/useChange';
import { MovingNote } from './MovingNote';
import { addressesOf } from './PointName';
import { RecordType } from './RecordType';

const familyChoices = {
  both: { label: 'IPv4 and IPv6', families: ['ipv4', 'ipv6'] },
  ipv4: { label: 'IPv4 only', families: ['ipv4'] },
  ipv6: { label: 'IPv6 only', families: ['ipv6'] },
} as const satisfies Record<string, { label: string; families: readonly AddressFamily[] }>;
type FamilyChoice = keyof typeof familyChoices;

const saveLabels = {
  move: { checked: 'Move', unsure: 'Move anyway', unchecked: 'Move without the check' },
  save: { checked: 'Save', unsure: 'Save anyway', unchecked: 'Save without the check' },
} as const;

const stateIcons: Readonly<Record<CheckState, ReactNode>> = {
  passed: <CheckCircleOutlined className="text-success" aria-label="Fine" />,
  warning: <WarningOutlined className="text-warning" aria-label="Warning" />,
  unchecked: <QuestionCircleOutlined className="text-text-secondary" aria-label="Not checked" />,
};

interface PointReviewProps {
  pointing: Pointing;
  /** The whole name, with the domain. */
  name: string;
  jobId: string;
  entry: PointedName | null;
  reached: PointTarget;
  runsOn: PointTarget;
  onBack: () => void;
  onSaved: (jobId: string) => void;
}

/** What Fleet found at the new addresses, and exactly which records change. */
export function PointReview(props: PointReviewProps) {
  const { pointing, name, jobId, entry, reached, runsOn, onBack, onSaved } = props;
  const change = useChange();
  const { data: job } = useQuery(jobQuery(jobId));
  const hasEnded = job?.isActive === false;
  const { data: check } = useQuery({ ...serviceCheckQuery(jobId), enabled: hasEnded });
  const [chosen, setChosen] = useState<FamilyChoice | null>(null);
  const [isSaving, setIsSaving] = useState(false);

  const available = addressFamilies.filter((family) => pointing.addresses[family] !== null);
  const choice = chosen ?? suggestFamilies(available, entry, check ?? null);
  const families: readonly AddressFamily[] = familyChoices[choice].families;
  // Also when it has ended, but could not look at the service, such as on the machine that Fleet runs on.
  const isUnchecked =
    !check || check.lines.every(({ state, isAboutMachine }) => isAboutMachine || state === 'unchecked');
  const isUnsure = check?.lines.some(({ state }) => state === 'warning');
  const isMove = entry !== null && entry.machineId !== reached.id;

  const labels = saveLabels[isMove ? 'move' : 'save'];
  const from = entry?.records.flatMap(({ owners }) => owners)[0]?.machineName ?? 'the old machine';

  const addressOf = (family: AddressFamily) => {
    const picked = pointing.addresses[family];
    return addressesOf(reached, pointing.reach, family).find(({ id, isPrimary }) =>
      picked === 'primary' ? isPrimary : id === picked,
    )?.address;
  };
  const presentOf = (family: AddressFamily) =>
    entry?.records.find(({ type }) => type === recordTypeOfFamily[family])?.content;
  const changes = addressFamilies.flatMap((family) => {
    const before = presentOf(family);
    const after = families.includes(family) ? addressOf(family) : undefined;
    return before === undefined && after === undefined ? [] : [{ type: recordTypeOfFamily[family], before, after }];
  });
  const losesIpv6 = isMove && presentOf('ipv6') !== undefined && !available.includes('ipv6');

  const save = async () => {
    setIsSaving(true);
    const addresses = {
      ipv4: families.includes('ipv4') ? pointing.addresses.ipv4 : null,
      ipv6: families.includes('ipv6') ? pointing.addresses.ipv6 : null,
    };
    const result = await change(() => pointName({ data: { ...pointing, addresses } }), 'The job is in the queue');
    setIsSaving(false);
    if (result) onSaved(result.jobId);
  };

  return (
    <div className="flex max-w-3xl flex-col gap-4">
      <section aria-label="What Fleet found">
        <h3 className="mt-0 mb-2 text-base font-semibold">What Fleet found on {reached.name}</h3>
        {!hasEnded && (
          <Space>
            <Spin size="small" />
            Fleet asks the machine for the service. This can take a minute.
          </Space>
        )}
        {hasEnded && check === null && (
          <Alert
            type="warning"
            showIcon
            title="The check did not end, so Fleet knows nothing about the service there"
          />
        )}
        {check && (
          <ul className="m-0 flex list-none flex-col gap-2 p-0">
            {check.lines.map(({ state, text }) => (
              <li key={text} className="flex items-start gap-2">
                <span className="shrink-0">{stateIcons[state]}</span>
                <span className="wrap-anywhere">{text}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
      {available.length > 1 && (
        <Radio.Group
          aria-label="Records"
          value={choice}
          onChange={({ target }) => setChosen(target.value as FamilyChoice)}
          options={Object.entries(familyChoices).map(([value, { label }]) => ({ value, label }))}
        />
      )}
      {families.includes('ipv6') && check && check.answers.ipv6 !== true && (
        <Alert
          type="warning"
          showIcon
          title={
            check.answers.ipv6 === null
              ? 'Fleet did not check whether the service answers over IPv6'
              : 'The service does not work over IPv6, or Fleet cannot tell'
          }
          description="A wrong AAAA record makes a site fail for some visitors only, which is hard to notice."
        />
      )}
      {!families.includes('ipv4') && (
        <Alert
          type="warning"
          showIcon
          title="Some visitors have no IPv6, and cannot reach a name with only an AAAA record"
        />
      )}
      {losesIpv6 && (
        <Alert
          type="warning"
          showIcon
          title={`${reached.name} has no IPv6 address, so the AAAA record is removed`}
          description="Leaving it would send some visitors to the old machine."
        />
      )}
      {pointing.reach === 'internet' && !reached.servesPublicSites && (
        <Alert
          type="warning"
          showIcon
          title={`Fleet's firewall lets no visitors in to ${reached.name}`}
          description="It opens ports 80 and 443 only on machines with the role app or prx."
        />
      )}
      {runsOn.id !== reached.id && (
        <Alert
          type="info"
          showIcon
          title={`Set up the proxy on ${reached.name} yourself`}
          description={`Visitors reach ${reached.name}, and the service runs on ${runsOn.name}. Fleet does not configure the proxy between them.`}
        />
      )}
      {isMove && <MovingNote from={from} />}
      <section aria-label="What changes in DNS">
        <h3 className="mt-0 mb-2 text-base font-semibold break-all">What changes in DNS for {name}</h3>
        <ul className="m-0 flex list-none flex-col gap-1 p-0">
          {changes.map(({ type, before, after }) => (
            <li key={type} className="wrap-anywhere">
              <RecordType type={type} /> {before === undefined ? 'none' : <CopyableAddress address={before} />}
              {before === after ? (
                ' (stays)'
              ) : (
                <> → {after === undefined ? <strong>removed</strong> : <CopyableAddress address={after} />}</>
              )}
            </li>
          ))}
        </ul>
      </section>
      <Space wrap>
        <Button type="primary" loading={isSaving} onClick={() => void save()}>
          {isUnsure ? labels.unsure : isUnchecked ? labels.unchecked : labels.checked}
        </Button>
        <Button onClick={onBack}>Back</Button>
      </Space>
    </div>
  );
}

/** A name keeps the kinds of records that it has, unless the service was seen to answer over IPv4 only. A new one gets an AAAA record only when the service was seen on both. */
function suggestFamilies(
  available: readonly AddressFamily[],
  entry: PointedName | null,
  check: ServiceCheck | null,
): FamilyChoice {
  const isPresent = (type: string) => entry?.records.some((record) => record.type === type) ?? false;
  const has = (family: AddressFamily) => available.includes(family);
  const wantsIpv4 = entry ? isPresent('A') : true;
  const isIpv6Broken = check?.answers.ipv4 === true && check.answers.ipv6 === false;
  const wantsIpv6 = entry
    ? isPresent('AAAA') && !(isPresent('A') && isIpv6Broken)
    : check?.answers.ipv4 === true && check.answers.ipv6 === true;
  if (!has('ipv4')) return 'ipv6';
  if (!has('ipv6') || !wantsIpv6) return 'ipv4';
  return wantsIpv4 ? 'both' : 'ipv6';
}
