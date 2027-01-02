import { useSuspenseQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Alert, Button, Card, Form, Input } from 'antd';
import { useState } from 'react';
import { fleetHostQuery, registerFleetHost } from '../../functions/fleetHost';
import type { CentralRegistration } from '../../server/setup/readCentralRegistration';
import { addressFamilyLabels, addressScopeLabels, type CentralMachine } from '../../shared';
import { CopyableAddress } from '../common/CopyableAddress';
import { useChange } from '../common/useChange';
import { LocationSelect } from '../locations/LocationSelect';
import { IdentifierField } from '../naming/IdentifierField';
import { useIdentifier, useNameProblem } from '../naming/useIdentifier';
import { KindSelect } from './KindSelect';

const kinds = ['vps', 'dedicated'] as const satisfies CentralMachine['kind'][];

/** Registers the machine that Fleet runs on. What the installer knows is already filled in. */
export function CentralMachinePage() {
  const { data: registration } = useSuspenseQuery(fleetHostQuery());
  return (
    <Card className="max-w-settings" data-testid="central_machine">
      <CentralMachineForm registration={registration} />
    </Card>
  );
}

function CentralMachineForm({
  registration: { central, installer, managementRoleId },
}: {
  registration: CentralRegistration;
}) {
  if (central) {
    return (
      <p className="m-0">
        Registered as{' '}
        <Link to="/machines/$machineId" params={{ machineId: central.id }}>
          {central.name}
        </Link>{' '}
        ({central.identifier}).
      </p>
    );
  }
  if (!managementRoleId) {
    return <Alert type="error" showIcon title="Fleet has no role for this machine, so it cannot be registered" />;
  }
  return <RegistrationForm installer={installer} managementRoleId={managementRoleId} />;
}

interface RegistrationFormProps {
  installer: CentralRegistration['installer'];
  managementRoleId: string;
}

function RegistrationForm({ installer, managementRoleId }: RegistrationFormProps) {
  const [name, setName] = useState(installer.name ?? '');
  const [kind, setKind] = useState<CentralMachine['kind']>('vps');
  const [location, setLocation] = useState(installer.location);
  const [isSaving, setIsSaving] = useState(false);
  const change = useChange();
  const typedNameProblem = useNameProblem(name, { mayBeReserved: true });
  // The name of the installer is the hostname already, also when it is on the list of reserved names.
  const problem = installer.name === null ? typedNameProblem : null;
  const { suggested, identifier, identifierProblem, setIdentifier } = useIdentifier({
    roles: [managementRoleId],
    locationId: location?.id ?? null,
    name,
  });

  const register = async () => {
    if (!identifier || !location) return;
    setIsSaving(true);
    await change(
      () => registerFleetHost({ data: { name, kind, locationId: location.id, identifier } }),
      `Registered ${name}`,
    );
    setIsSaving(false);
  };

  return (
    <Form layout="vertical" onFinish={() => void register()}>
      <p className="mb-4">
        Fleet runs on this machine, so it is the Fleet host and the first machine in your list. Check the details.
      </p>
      <Form.Item
        label="Name"
        htmlFor="central-name"
        validateStatus={problem ? 'error' : ''}
        help={problem}
        extra={
          installer.name === null
            ? "Use this machine's hostname."
            : 'The hostname that the installer set. It cannot be changed here.'
        }
      >
        <Input
          id="central-name"
          autoCapitalize="none"
          autoComplete="off"
          value={name}
          disabled={installer.name !== null}
          onChange={(event) => setName(event.target.value.trim().toLowerCase())}
        />
      </Form.Item>
      <Form.Item label="What is it?" htmlFor="central-kind">
        <KindSelect id="central-kind" kinds={kinds} value={kind} onChange={setKind} />
      </Form.Item>
      <Form.Item label="Where is it?" htmlFor="central-location">
        <LocationSelect id="central-location" value={location} onChange={setLocation} />
      </Form.Item>
      <Form.Item label="Identifier">
        {suggested && identifier ? (
          <IdentifierField key={suggested} suggested={suggested} value={identifier} onChange={setIdentifier} />
        ) : (
          (!problem && identifierProblem) || 'Shown once the name and the location are filled in'
        )}
      </Form.Item>
      <Form.Item label="Addresses">
        {installer.addresses.length > 0 ? (
          <ul className="m-0 flex list-none flex-col gap-1 p-0" aria-label="Addresses">
            {installer.addresses.map(({ address, family, scope, place }) => (
              <li key={address} className="flex flex-wrap items-baseline gap-x-2">
                <CopyableAddress address={address} />
                <span className="text-text-secondary">
                  {addressScopeLabels[scope]} {addressFamilyLabels[family]}
                  {scope === 'private' && place && `: ${place}`}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          "Unknown so far. You can add them on the machine's page."
        )}
      </Form.Item>
      <Button type="primary" htmlType="submit" loading={isSaving} disabled={!identifier || Boolean(problem)}>
        Register
      </Button>
    </Form>
  );
}
