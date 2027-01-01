import { EditOutlined } from '@ant-design/icons';
import { useQuery, useSuspenseQuery } from '@tanstack/react-query';
import { Alert, Button, Drawer, Form } from 'antd';
import { useState } from 'react';
import { rolesQuery } from '../../functions/catalog';
import { homeLocationQuery, locationsQuery } from '../../functions/locationsQuery';
import { saveHosting } from '../../functions/machines';
import type { MachinePage } from '../../server/machines/readMachine';
import {
  describeHosting,
  detailLabel,
  isRented,
  listKindsAt,
  machineKindLabels,
  publicWebRoles,
  type FieldChange,
  type HostingKind,
  type LocationChoice,
} from '../../shared';
import { useChange, useConfirmChanges } from '../common/useChange';
import { useHeldPage } from '../connection/heldPage';
import { LocationSelect } from '../locations/LocationSelect';
import { locationText } from '../locations/locationText';
import { IdentifierChoice } from '../naming/IdentifierChoice';
import { useIdentifier } from '../naming/useIdentifier';
import { KindSelect } from './KindSelect';

type PlacedMachine = MachinePage & { locationId: string };

/** The answer to "Is it rented or at home?", which can be corrected until Fleet has done something with the machine. */
export function ChangeHosting({ machine }: { machine: PlacedMachine }) {
  const [isOpen, setIsOpen] = useState(false);
  const title = machine.hosting === 'home' ? 'This machine is not at home' : 'This machine is at home';
  return (
    <div className="flex min-w-0 items-start gap-1">
      <div className="min-w-0 wrap-anywhere">
        {describeHosting({ kind: machine.details.kind, hosting: machine.hosting })}
      </div>
      <Button
        type="text"
        size="small"
        icon={<EditOutlined />}
        aria-label="Edit Hosting"
        onClick={() => setIsOpen(true)}
      />
      <Drawer
        title={title}
        open={isOpen}
        onClose={() => setIsOpen(false)}
        size={560}
        styles={{ wrapper: { maxWidth: '100vw' } }}
        destroyOnHidden
      >
        {machine.hostingProblem ? (
          <Alert type="warning" showIcon title="This cannot be changed" description={`${machine.hostingProblem}.`} />
        ) : (
          <HostingForm machine={machine} onDone={() => setIsOpen(false)} />
        )}
      </Drawer>
    </div>
  );
}

/** What the owner does not enter here, and what still becomes different. */
function listEffects(machine: MachinePage, hosting: HostingKind, roleCodes: string[]): FieldChange[] {
  const { addresses, details, detectedLocation, setupExclusion } = machine;
  const { kind } = details;
  const describe = (label: string, rented: string, home: string): FieldChange =>
    hosting === 'home' ? { label, before: rented, after: home } : { label, before: home, after: rented };
  const privateAddresses = addresses.filter(({ scope }) => scope === 'private' || scope === 'lan');
  return [
    ...(setupExclusion
      ? []
      : [
          describe('Names in DNS', 'Made by the setup', 'None. It has only its name on your tailnet'),
          describe('SSH from the internet', 'Closed by the setup', 'Left to your router'),
          ...(roleCodes.some((code) => publicWebRoles.includes(code))
            ? [describe('Web ports 80 and 443', 'Open to the internet', 'Closed')]
            : []),
        ]),
    ...privateAddresses.map(({ address }) => describe(address, "In the provider's network", 'In your home network')),
    ...(hosting === 'home' && detectedLocation
      ? [{ label: 'Detected from IP', before: detectedLocation, after: 'none' }]
      : []),
    ...(isRented({ kind, hosting: 'provider' })
      ? [describe('Provider, price and renewal', 'Always shown', 'Hidden while they are empty')]
      : []),
  ];
}

function HostingForm({ machine: current, onDone }: { machine: PlacedMachine; onDone: () => void }) {
  // As it was when the drawer opened, so that the server notices a change in the meantime.
  const [machine] = useState(current);
  const { details, primaryRoleId } = machine;
  const hosting = machine.hosting === 'home' ? 'provider' : 'home';
  const { data: roles } = useSuspenseQuery(rolesQuery());
  const { data: places } = useSuspenseQuery(locationsQuery());
  const homeLocation = useQuery({ ...homeLocationQuery(), enabled: hosting === 'home' });
  const oldLocation = places.find(({ id }) => id === machine.locationId) ?? null;
  // Null as long as the owner has not touched the field. It then shows the suggestion.
  const [pickedLocation, setPickedLocation] = useState<LocationChoice | null>(null);
  const location = pickedLocation ?? (hosting === 'home' ? homeLocation.data : null) ?? oldLocation;
  const kinds = listKindsAt(hosting, details.kind);
  const [kind, setKind] = useState(kinds.includes(details.kind) ? details.kind : kinds[0]);
  const [takesNewIdentifier, setTakesNewIdentifier] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const change = useChange({ onFollow: onDone });
  useHeldPage();
  const confirmChanges = useConfirmChanges();
  const hasIdentifier = primaryRoleId !== null;
  const identifierState = useIdentifier({
    roles: primaryRoleId === null ? [] : [primaryRoleId],
    locationId: location?.id ?? null,
    name: machine.name ?? '',
  });
  const isMoving = location !== null && location.id !== machine.locationId;
  const takesNew = isMoving && hasIdentifier && takesNewIdentifier;

  const save = async () => {
    if (!location || !kind) return;
    const newIdentifier = takesNew ? identifierState.identifier : null;
    const mainRoleCode = roles.find(({ id }) => id === primaryRoleId)?.code;
    const roleCodes = [...(mainRoleCode ? [mainRoleCode] : []), ...details.additionalRoleCodes];
    const changes: FieldChange[] = [
      {
        label: 'Hosting',
        before: describeHosting({ kind: details.kind, hosting: machine.hosting }),
        after: describeHosting({ kind, hosting }),
      },
      { label: detailLabel('kind'), before: machineKindLabels[details.kind], after: machineKindLabels[kind] },
      { label: 'Location', before: oldLocation ? locationText(oldLocation) : '', after: locationText(location) },
      {
        label: 'Identifier. The old one is never used again',
        before: machine.identifier ?? 'none',
        after: newIdentifier ?? machine.identifier ?? 'none',
      },
      ...listEffects(machine, hosting, roleCodes),
    ].filter(({ before, after }) => before !== after);
    if (!(await confirmChanges(`Change ${machine.name ?? 'this machine'}?`, changes))) return;
    setIsSaving(true);
    const data = {
      machineId: machine.id,
      seenUpdatedAt: machine.seenUpdatedAt,
      hosting,
      kind,
      locationId: location.id,
      newIdentifier,
    } as const;
    const result = await change(() => saveHosting({ data }), 'Saved');
    setIsSaving(false);
    if (result) onDone();
  };

  return (
    <Form layout="vertical" onFinish={() => void save()}>
      <p className="mt-0 mb-4">
        {hosting === 'home'
          ? 'For a machine that was entered as rented by mistake. The setup treats a machine at home differently, so this can only be corrected before it.'
          : 'For a machine that was entered as one at home by mistake. The setup treats the others differently, so this can only be corrected before it.'}
      </p>
      {kinds.length > 1 && (
        <Form.Item label="What is it?" htmlFor="new-kind">
          <KindSelect id="new-kind" kinds={kinds} value={kind} onChange={setKind} />
        </Form.Item>
      )}
      <Form.Item label="Where is it?" htmlFor="new-place">
        <LocationSelect id="new-place" value={location} onChange={setPickedLocation} />
      </Form.Item>
      {isMoving && hasIdentifier && (
        <IdentifierChoice
          {...identifierState}
          current={machine.identifier}
          takesNew={takesNewIdentifier}
          onTakesNew={setTakesNewIdentifier}
        />
      )}
      <Button
        type="primary"
        htmlType="submit"
        loading={isSaving}
        disabled={!location || homeLocation.isLoading || (takesNew && !identifierState.identifier)}
      >
        Review changes
      </Button>
    </Form>
  );
}
