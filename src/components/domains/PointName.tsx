import { useNavigate } from '@tanstack/react-router';
import { Alert, Button, Card, Form, Input, Radio, Select, Space } from 'antd';
import { useState } from 'react';
import { startServiceCheck } from '../../functions/domains';
import {
  addressFamilies,
  addressFamilyLabels,
  recordTypeOfFamily,
  isUsableRecordName,
  type AddressChoice,
  type AddressFamily,
  type DomainPage,
  type PointedName,
  type Pointing,
  type PointTarget,
  type ReachKind,
} from '../../shared';
import { useChange } from '../common/useChange';
import { useHeldPage } from '../connection/heldPage';
import { PointReview } from './PointReview';
import { seenRecordOf, withoutDomain } from './recordText';

interface PointNameProps {
  domain: DomainPage;
  /** The name that is edited, or null for a new one. */
  entry: PointedName | null;
  targets: PointTarget[];
  suggested: { name?: string | undefined; machine?: string | undefined; reach?: ReachKind | undefined };
}

interface Values {
  name?: string;
  /** Where the service runs. */
  runsOnId: string;
  reach: ReachKind;
  /** Another machine that visitors reach first. */
  throughId?: string;
  ipv4?: AddressChoice;
  ipv6?: AddressChoice;
}

const proxyRole = 'prx';
const itself = 'itself';
/** The machines that are made for this come first. */
const sortProxies = (targets: PointTarget[]) =>
  targets.toSorted(
    (first, second) => Number(second.mainRoleCode === proxyRole) - Number(first.mainRoleCode === proxyRole),
  );

export const addressesOf = (target: PointTarget | undefined, reach: ReachKind, family: AddressFamily) =>
  target?.addresses.filter((address) => address.reach === reach && address.family === family) ?? [];

const hasAddress = (target: PointTarget | undefined, reach: ReachKind) =>
  addressFamilies.some((family) => addressesOf(target, reach, family).length > 0);

/** First the machine and its addresses, then what Fleet found there. Nothing changes before the second screen. */
export function PointName({ domain, entry, targets, suggested }: PointNameProps) {
  const [form] = Form.useForm<Values>();
  const change = useChange();
  const navigate = useNavigate();
  const [isStarting, setIsStarting] = useState(false);
  const [review, setReview] = useState<{ pointing: Pointing; jobId: string } | null>(null);
  useHeldPage(review !== null);

  const runsOnId =
    Form.useWatch<string | undefined>('runsOnId', form) ??
    entry?.runsOn?.machineId ??
    entry?.machineId ??
    suggested.machine;
  const reach = Form.useWatch<ReachKind | undefined>('reach', form) ?? entry?.reach ?? suggested.reach ?? 'internet';
  const throughId =
    Form.useWatch<string | undefined>('throughId', form) ?? (entry?.runsOn ? (entry.machineId ?? itself) : itself);
  const runsOn = targets.find(({ id }) => id === runsOnId);
  const needsProxy = runsOn !== undefined && !hasAddress(runsOn, reach);
  const reached = throughId === itself ? runsOn : targets.find(({ id }) => id === throughId);
  const proxies = sortProxies(targets.filter((target) => target.id !== runsOnId && hasAddress(target, reach)));
  const isMove = entry !== null && reached !== undefined && reached.id !== entry.machineId;

  const recordOf = (family: AddressFamily) =>
    entry?.records.find(({ type }) => type === recordTypeOfFamily[family]) ?? null;
  const usedSpecificAddress = (family: AddressFamily) => (recordOf(family)?.chosenAddressId ?? null) !== null;
  /** Undefined when the owner has to choose: another machine has other addresses than the one that was picked by hand. */
  const suggestAddress = (target: PointTarget | undefined, wantedReach: ReachKind, family: AddressFamily) => {
    const addresses = addressesOf(target, wantedReach, family);
    const primary = addresses.some(({ isPrimary }) => isPrimary) ? ('primary' as const) : undefined;
    if (!usedSpecificAddress(family)) return primary;
    const chosen = addresses.find(({ id }) => id === recordOf(family)?.chosenAddressId);
    return chosen?.id ?? (addresses.length > 1 ? undefined : primary);
  };
  const resetAddresses = () => {
    const values = form.getFieldsValue();
    const id = values.throughId && values.throughId !== itself ? values.throughId : values.runsOnId;
    const target = targets.find((candidate) => candidate.id === id);
    for (const family of addressFamilies) form.setFieldValue(family, suggestAddress(target, values.reach, family));
  };

  const start = async (values: Values) => {
    if (!reached || !runsOn) return;
    const choose = (family: AddressFamily) =>
      addressesOf(reached, values.reach, family).length > 0 ? (values[family] ?? 'primary') : null;
    const pointing: Pointing = {
      domainId: domain.id,
      seen: entry?.records.map(seenRecordOf) ?? [],
      name: withoutDomain(entry?.name ?? values.name ?? '', domain.name),
      machineId: reached.id,
      runsOnMachineId: reached.id === runsOn.id ? null : runsOn.id,
      reach: values.reach,
      addresses: { ipv4: choose('ipv4'), ipv6: choose('ipv6') },
    };
    setIsStarting(true);
    const result = await change(() => startServiceCheck({ data: pointing }), 'Fleet looks at the machine now');
    setIsStarting(false);
    if (result) setReview({ pointing, jobId: result.jobId });
  };

  return (
    <Card>
      {review && reached && runsOn && (
        <PointReview
          {...review}
          domain={domain}
          entry={entry}
          reached={reached}
          runsOn={runsOn}
          onBack={() => setReview(null)}
          onSaved={(jobId) => void navigate({ to: '/jobs/$jobId', params: { jobId } })}
        />
      )}
      {/* Kept while the review is open, so that going back finds what was entered. */}
      <Form
        form={form}
        name="point-name"
        layout="vertical"
        className={review ? 'hidden' : 'max-w-xl'}
        initialValues={{
          name: suggested.name,
          runsOnId,
          reach,
          throughId,
          ipv4: suggestAddress(reached, reach, 'ipv4'),
          ipv6: suggestAddress(reached, reach, 'ipv6'),
        }}
        onFinish={(values) => void start(values)}
      >
        {!entry && (
          <Form.Item
            name="name"
            label="Name"
            extra={`Leave it empty for ${domain.name} itself`}
            rules={[
              {
                validator: (_, text: string | undefined) =>
                  isUsableRecordName(withoutDomain(text ?? '', domain.name))
                    ? Promise.resolve()
                    : Promise.reject(new Error('Use letters, digits, hyphens and dots, such as "photos"')),
              },
            ]}
          >
            <Input placeholder="photos" suffix={`.${domain.name}`} autoComplete="off" autoCapitalize="none" />
          </Form.Item>
        )}
        <Form.Item
          name="runsOnId"
          label="Machine that runs the service"
          rules={[{ required: true, message: 'Choose a machine' }]}
        >
          <Select
            showSearch={{ optionFilterProp: 'label' }}
            placeholder="Choose a machine"
            options={targets.map(({ id, name }) => ({ value: id, label: name }))}
            onChange={() => {
              form.setFieldValue('throughId', itself);
              resetAddresses();
            }}
          />
        </Form.Item>
        <Form.Item name="reach" label="Where can it be reached?">
          <Radio.Group
            onChange={() => {
              form.setFieldValue('throughId', itself);
              resetAddresses();
            }}
          >
            <Radio value="internet">Internet</Radio>
            <Radio value="tailnet">Tailscale only</Radio>
          </Radio.Group>
        </Form.Item>
        {reach === 'tailnet' && (
          <TailnetNote isServingPublicly={[runsOn, reached].some((target) => target?.servesPublicSites)} />
        )}
        {runsOn && (
          <Form.Item
            name="throughId"
            label="Visitors reach it through"
            extra={
              needsProxy
                ? `${runsOn.name} has no ${reach === 'internet' ? 'public' : 'Tailscale'} address. Choose the machine that visitors reach, such as one with the role ${proxyRole}`
                : undefined
            }
            rules={[
              {
                validator: (_, value: string) =>
                  needsProxy && value === itself
                    ? Promise.reject(new Error('Choose the machine that visitors reach'))
                    : Promise.resolve(),
              },
            ]}
          >
            <Select
              showSearch={{ optionFilterProp: 'label' }}
              options={[
                { value: itself, label: `${runsOn.name} itself` },
                ...proxies.map(({ id, name, mainRoleCode }) => ({
                  value: id,
                  label: mainRoleCode === proxyRole ? `${name} (${proxyRole})` : name,
                })),
              ]}
              onChange={resetAddresses}
            />
          </Form.Item>
        )}
        {reached &&
          addressFamilies.map((family) => {
            const addresses = addressesOf(reached, reach, family);
            const primary = addresses.find(({ isPrimary }) => isPrimary);
            if (addresses.length === 0) return null;
            return (
              <Form.Item
                key={family}
                name={family}
                label={`${addressFamilyLabels[family]} address of ${reached.name}`}
                extra={
                  isMove && usedSpecificAddress(family) && addresses.length > 1
                    ? 'The name used a specific address of the old machine. Choose the one to use here'
                    : undefined
                }
                rules={[{ required: true, message: 'Choose an address' }]}
              >
                <Select
                  placeholder="Choose an address"
                  options={[
                    ...(primary ? [{ value: 'primary', label: `Primary, now ${primary.address}` }] : []),
                    ...addresses.map(({ id, address, label }) => ({
                      value: id,
                      label: label ? `${label}: ${address}` : `Always ${address}`,
                    })),
                  ]}
                />
              </Form.Item>
            );
          })}
        <Button type="primary" htmlType="submit" loading={isStarting}>
          Check the service
        </Button>
      </Form>
    </Card>
  );
}

function TailnetNote({ isServingPublicly }: { isServingPublicly: boolean }) {
  return (
    <Alert
      className="mb-6"
      type="info"
      showIcon
      title="DNS alone does not make a service private"
      description={
        <Space orientation="vertical">
          <span>
            Everybody can see the name and its address in public DNS, although only devices on your tailnet can use the
            address.
          </span>
          <span>
            {isServingPublicly
              ? 'This machine also accepts visitors on its public address. Anyone who guesses the name can ask that address for the service, and Fleet does not block that yet.'
              : 'If the machine also accepts visitors on a public address, anyone who guesses the name can ask that address for the service.'}
          </span>
          <span>
            If the name works on mobile data but not at home, your router blocks public names that point to private
            addresses. Look for &quot;DNS rebind protection&quot; in its settings.
          </span>
          <span>
            A name is either for the internet or for Tailscale only, because public DNS gives everyone the same answer.
            Use a second name for the other.
          </span>
        </Space>
      }
    />
  );
}
