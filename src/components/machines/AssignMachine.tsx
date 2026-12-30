import { useSuspenseQuery } from '@tanstack/react-query';
import { Alert, Button, Drawer, Form, Radio } from 'antd';
import { useState } from 'react';
import { rolesQuery } from '../../functions/catalog';
import { locationsQuery } from '../../functions/locationsQuery';
import { saveAssignment } from '../../functions/machines';
import type { MachinePage } from '../../server/machines/readMachine';
import { isServer, storageRoleCode, type FieldChange } from '../../shared';
import { useChange, useConfirmChanges } from '../common/useChange';
import { useHeldPage } from '../connection/heldPage';
import { NamesPreview } from '../dns/NamesPreview';
import { LocationSelect } from '../locations/LocationSelect';
import { locationText } from '../locations/locationText';
import { IdentifierField } from '../naming/IdentifierField';
import { useIdentifier } from '../naming/useIdentifier';
import { RolePicker } from '../roles/RolePicker';

type AssignedMachine = MachinePage & { locationId: string };

/** The role of the central machine and of SFTP storage is fixed, and a network device has none. */
function useCanChangeRole({ isCentral, details, primaryRoleId }: AssignedMachine) {
  const { data: roles } = useSuspenseQuery(rolesQuery());
  if (details.kind !== 'sftp') return !isCentral && isServer(details.kind);
  // From before the role was fixed.
  return roles.find(({ id }) => id === primaryRoleId)?.code !== storageRoleCode;
}

/** Changes the main role or the location. Both are part of the identifier, so a new one is offered with them. */
export function AssignMachine({ machine }: { machine: AssignedMachine }) {
  const [isOpen, setIsOpen] = useState(false);
  const label = useCanChangeRole(machine) ? 'Change role or location' : 'Change location';
  return (
    <>
      <Button onClick={() => setIsOpen(true)}>{label}</Button>
      <Drawer
        title={label}
        open={isOpen}
        onClose={() => setIsOpen(false)}
        size={560}
        styles={{ wrapper: { maxWidth: '100vw' } }}
        destroyOnHidden
      >
        <AssignmentForm machine={machine} onDone={() => setIsOpen(false)} />
      </Drawer>
    </>
  );
}

function AssignmentForm({ machine: current, onDone }: { machine: AssignedMachine; onDone: () => void }) {
  // As it was when the drawer opened, so that the server notices a change in the meantime.
  const [machine] = useState(current);
  const { data: roles } = useSuspenseQuery(rolesQuery());
  const { data: places } = useSuspenseQuery(locationsQuery());
  const oldLocation = places.find(({ id }) => id === machine.locationId) ?? null;
  const canChangeRole = useCanChangeRole(machine);
  const [roleId, setRoleId] = useState(machine.primaryRoleId);
  const [location, setLocation] = useState(oldLocation);
  const hasIdentifier = roleId !== null;
  const [takesNewIdentifier, setTakesNewIdentifier] = useState(true);
  const change = useChange();
  useHeldPage();
  const confirmChanges = useConfirmChanges();
  const isDifferent = roleId !== machine.primaryRoleId || (location !== null && location.id !== machine.locationId);
  const { suggested, identifier, identifierProblem, setIdentifier } = useIdentifier({
    roles: roleId === null ? [] : [roleId],
    locationId: location?.id ?? null,
    name: machine.name ?? '',
  });
  const roleName = (id: string | null) => roles.find((role) => role.id === id)?.name ?? '';

  const save = async () => {
    if (!location) return;
    const newIdentifier = takesNewIdentifier && hasIdentifier ? identifier : null;
    const changes: FieldChange[] = [
      { label: 'Role', before: roleName(machine.primaryRoleId), after: roleName(roleId) },
      { label: 'Location', before: oldLocation ? locationText(oldLocation) : '', after: locationText(location) },
      {
        label: machine.lifecycle === 'awaiting_ip' ? 'Identifier' : 'Identifier. The old one is never used again',
        before: machine.identifier ?? 'none',
        after: newIdentifier ?? machine.identifier ?? 'none',
      },
    ].filter(({ before, after }) => before !== after);
    const hasNames = isServer(machine.details.kind) && newIdentifier !== null && newIdentifier !== machine.identifier;
    const names = hasNames && (
      <div className="mt-4">
        <h3 className="mt-0 mb-2 text-base font-semibold">Names in DNS</h3>
        <NamesPreview
          machineId={machine.id}
          newIdentifier={newIdentifier}
          consequence="The identifier would change, and the names in DNS would stay as they are."
          whenPossible="A job makes these changes after you save."
        />
      </div>
    );
    if (!(await confirmChanges(`Change ${machine.name ?? 'this machine'}?`, changes, names))) return;
    const data = {
      machineId: machine.id,
      seenUpdatedAt: machine.seenUpdatedAt,
      primaryRoleId: roleId,
      locationId: location.id,
      newIdentifier,
    };
    if (await change(() => saveAssignment({ data }), 'Saved')) onDone();
  };

  return (
    <Form layout="vertical" onFinish={() => void save()}>
      {canChangeRole && (
        <Form.Item label="What is it for?">
          <RolePicker value={roleId ?? undefined} onChange={setRoleId} />
        </Form.Item>
      )}
      <Form.Item label="Where is it?" htmlFor="new-location">
        <LocationSelect id="new-location" value={location} onChange={setLocation} />
      </Form.Item>
      {isDifferent && (identifier || identifierProblem) && (
        <Form.Item label="Identifier" extra="The name stays the same.">
          <Radio.Group
            name="identifier"
            className="flex flex-col gap-2"
            value={takesNewIdentifier}
            onChange={(event) => setTakesNewIdentifier(event.target.value as boolean)}
          >
            <div className="flex flex-wrap items-center">
              <Radio value disabled={!identifier}>
                Take the new one:
              </Radio>
              {suggested && identifier ? (
                <IdentifierField key={suggested} suggested={suggested} value={identifier} onChange={setIdentifier} />
              ) : (
                'none'
              )}
            </div>
            <Radio value={false}>Keep {machine.identifier}</Radio>
          </Radio.Group>
        </Form.Item>
      )}
      {isDifferent && identifierProblem && <Alert className="mb-4" type="warning" showIcon title={identifierProblem} />}
      <Button
        type="primary"
        htmlType="submit"
        disabled={!isDifferent || (hasIdentifier && takesNewIdentifier && !identifier)}
      >
        Review changes
      </Button>
    </Form>
  );
}
