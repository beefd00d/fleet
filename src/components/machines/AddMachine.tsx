import { keepPreviousData, useQuery, useSuspenseQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { Alert, Button, Card, Checkbox, Descriptions, Form, Space, Steps } from 'antd';
import { useState } from 'react';
import { rolesQuery } from '../../functions/catalog';
import { addNewMachine } from '../../functions/machines';
import { suggestLocationForAddress } from '../../functions/locations';
import { homeLocationQuery } from '../../functions/locationsQuery';
import { discoveredQuery, linkDiscovered } from '../../functions/monitoring';
import type { DiscoveredDevice } from '../../server/matching/discovered';
import {
  describeHosting,
  detailLabel,
  describeReservedOrder,
  isServer,
  machineKindLabels,
  machineNameSchema,
  needsPublicAddress,
  storageRoleCode,
  type HostingKind,
  type LocationChoice,
  type NewMachine,
} from '../../shared';
import { useChange } from '../common/useChange';
import { useHeldPage } from '../connection/heldPage';
import { NewMachineForm, type FirstAnswers } from './NewMachineForm';
import { LocationSelect } from '../locations/LocationSelect';
import { locationText } from '../locations/locationText';
import { IdentifierField } from '../naming/IdentifierField';
import { NamePicker } from '../naming/NamePicker';
import { useIdentifier, useNameProblem, useReservation } from '../naming/useIdentifier';
import { LookupSourceLink } from '../locations/LookupSourceLink';
import { DetailInput } from './DetailInput';
import { DetectedLocation } from '../locations/DetectedLocation';

const steps = [{ title: 'Machine' }, { title: 'Location' }, { title: 'Name' }];

/** Asks for one thing at a time. Nothing is saved before the last step. */
export function AddMachine({ discoveredId }: { discoveredId?: string | undefined }) {
  const { data: device } = useQuery({
    ...discoveredQuery(),
    enabled: discoveredId !== undefined,
    select: ({ found, ignored }) => [...found, ...ignored].find(({ id }) => id === discoveredId),
  });
  const [step, setStep] = useState(0);
  const [answers, setAnswers] = useState<FirstAnswers | null>(null);
  const [chosenLocation, setChosenLocation] = useState<LocationChoice | null>(null);
  const [providerName, setProviderName] = useState<string | null>();
  useHeldPage(step > 0);

  return (
    <Card>
      {device && (
        <Alert
          type="info"
          showIcon
          className="mb-6"
          title={`This adds ${device.name}, which ${device.service} knows. Fleet links the two`}
        />
      )}
      <Steps current={step} items={steps} size="small" titlePlacement="vertical" responsive={false} className="mb-6" />
      {/* Kept while hidden, so that going back shows what was filled in. */}
      <div hidden={step !== 0}>
        <NewMachineForm
          onDone={(values) => {
            // Another address can be in another place, so the owner confirms the location again.
            if (values.address !== answers?.address || values.hosting !== answers.hosting) {
              setChosenLocation(null);
              setProviderName(undefined);
            }
            setAnswers(values);
            setStep(1);
          }}
        />
      </div>
      {answers && step === 1 && (
        <LocationStep
          address={answers.address}
          hosting={answers.hosting}
          asksForProvider={needsPublicAddress(answers)}
          value={chosenLocation}
          providerName={providerName}
          onBack={() => setStep(0)}
          onDone={(location, provider) => {
            setChosenLocation(location);
            setProviderName(provider);
            setStep(2);
          }}
        />
      )}
      {answers && chosenLocation && step === 2 && (
        <NameStep
          answers={{ ...answers, ...(needsPublicAddress(answers) && { providerName: providerName ?? null }) }}
          location={chosenLocation}
          device={device ?? null}
          onBack={() => setStep(1)}
        />
      )}
    </Card>
  );
}

interface LocationStepProps {
  address: string | null;
  hosting: HostingKind;
  /** Only for a rented server. The form of storage has asked already. */
  asksForProvider: boolean;
  value: LocationChoice | null;
  /** Undefined as long as the owner has not confirmed it. */
  providerName: string | null | undefined;
  onBack: () => void;
  onDone: (location: LocationChoice, providerName: string | null | undefined) => void;
}

function LocationStep(props: LocationStepProps) {
  const { address, hosting, asksForProvider, value, onBack, onDone } = props;
  // Null as long as the owner has not touched the field. It then shows the suggestion.
  const [picked, setPicked] = useState(value);
  // The same for the provider, where null means that the owner left it empty.
  const [enteredProvider, setEnteredProvider] = useState(props.providerName);
  const chosenLocationId = picked?.id;
  const isHome = hosting === 'home';
  // A lookup would only find the internet provider.
  const isLookedUp = address !== null && !isHome;
  const homeLocation = useQuery({ ...homeLocationQuery(), enabled: isHome });
  const {
    data: suggestion,
    isLoading,
    isPlaceholderData,
  } = useQuery({
    queryKey: ['locations', 'suggestion', address, chosenLocationId],
    queryFn: () => suggestLocationForAddress({ data: { address: address ?? '', chosenLocationId } }),
    enabled: isLookedUp,
    retry: false,
    // The step starts again for another address, so this is only ever about the same one.
    placeholderData: keepPreviousData,
  });
  const shown = picked ?? suggestion?.location ?? (isHome ? homeLocation.data : null) ?? null;
  const suggestedProvider = suggestion?.hostingProvider ?? null;
  const shownProvider = enteredProvider === undefined ? suggestedProvider : enteredProvider;
  return (
    <Form layout="vertical" onFinish={() => shown && onDone(shown, isLoading ? enteredProvider : shownProvider)}>
      <Form.Item label="Where is it?" htmlFor="location">
        <LocationSelect id="location" value={shown} onChange={setPicked} />
      </Form.Item>
      {isLookedUp && (
        <DetectedLocation
          suggestion={suggestion ?? null}
          isLoading={isLoading}
          disagreement={isPlaceholderData ? null : (suggestion?.disagreement ?? null)}
        />
      )}
      {asksForProvider && (
        <Form.Item
          label={detailLabel('providerName')}
          htmlFor="provider"
          extra={
            suggestedProvider !== null && shownProvider === suggestedProvider ? (
              <>
                A suggestion, <LookupSourceLink source="iplocate" />. Change it if you rent the machine from somebody
                else.
              </>
            ) : (
              'Optional. The company that you rent the machine from.'
            )
          }
        >
          <DetailInput
            field="providerName"
            draft={{ providerName: shownProvider }}
            isReadOnly={false}
            onChange={({ providerName = null }) => setEnteredProvider(providerName)}
            inputProps={{ id: 'provider', 'aria-label': detailLabel('providerName') }}
          />
        </Form.Item>
      )}
      <p className="mb-4 text-text-secondary">
        {isHome
          ? 'Choose the nearest city. Fleet does not look up your home address, and suggests the city of your last machine at home.'
          : 'The location becomes part of the identifier. Check it with your provider, because a lookup can be wrong.'}
      </p>
      <Space>
        <Button onClick={onBack}>Back</Button>
        <Button type="primary" htmlType="submit" disabled={!shown || isLoading || homeLocation.isLoading}>
          {shown ? `Confirm ${shown.city}` : 'Confirm'}
        </Button>
      </Space>
    </Form>
  );
}

type Labels = Pick<NewMachine, 'locationId' | 'name' | 'usesReservedName'> & { identifier: string | null };

/** What the server gets: only what belongs to this kind. Null while the role or the identifier is missing. */
function describeNewMachine(answers: FirstAnswers, { identifier, ...labels }: Labels): NewMachine | null {
  const { hosting, kind, address, alwaysOn = true, primaryRoleId, providerName = null, notes = null } = answers;
  if (kind === 'network_device') {
    return address === null
      ? null
      : { ...labels, hosting, kind, address, productName: answers.productName ?? null, notes };
  }
  if (identifier === null) return null;
  if (kind === 'sftp') {
    const { priceCents = null, termMonths = null, renewalDate = null } = answers;
    return { ...labels, hosting, kind, identifier, providerName, priceCents, termMonths, renewalDate, notes };
  }
  return primaryRoleId === undefined
    ? null
    : {
        ...labels,
        hosting,
        kind,
        identifier,
        address,
        primaryRoleId,
        alwaysOn: hosting !== 'home' || alwaysOn,
        ...(providerName !== null && { providerName }),
      };
}

interface NameStepProps {
  answers: FirstAnswers;
  location: LocationChoice;
  /** What an outside service calls the machine already. */
  device: DiscoveredDevice | null;
  onBack: () => void;
}

function NameStep({ answers, location, device, onBack }: NameStepProps) {
  const { kind, address } = answers;
  const [name, setName] = useState(machineNameSchema.safeParse(device?.name).data ?? '');
  const [isSaving, setIsSaving] = useState(false);
  const { data: roles } = useSuspenseQuery(rolesQuery());
  const navigate = useNavigate();
  const change = useChange();
  const reservation = useReservation(name);
  // The name for which the owner said so, because it does not count for another one.
  const [confirmedName, setConfirmedName] = useState<string | null>(null);
  const isForOrder = needsPublicAddress(answers) && address === null;
  const usesReservedName = reservation !== null && !isForOrder && confirmedName === name;
  const nameProblem = useNameProblem(name, { mayBeReserved: true });
  const problem = nameProblem ?? (reservation && isForOrder ? describeReservedOrder(name) : null);
  const needsConfirmation = reservation !== null && !usesReservedName;
  const hasIdentifier = kind !== 'network_device';
  const mainRole = isServer(kind)
    ? roles.find(({ id }) => id === answers.primaryRoleId)
    : kind === 'sftp'
      ? roles.find(({ code }) => code === storageRoleCode)
      : undefined;
  const chosenRoles = mainRole ? [mainRole.id] : [];
  const { suggested, identifier, identifierProblem, setIdentifier } = useIdentifier({
    roles: chosenRoles,
    locationId: location.id,
    name,
    usesReservedName,
  });
  const newMachine = machineNameSchema.safeParse(name).success
    ? describeNewMachine(answers, { locationId: location.id, name, usesReservedName, identifier })
    : null;

  const save = async () => {
    if (!newMachine || needsConfirmation) return;
    setIsSaving(true);
    const result = await change(
      () => addNewMachine({ data: newMachine }),
      isForOrder ? `Reserved ${name}` : `Added ${name}`,
    );
    // When this fails the machine is there all the same, and the device stays on the page Discovered.
    if (result && device) {
      await change(
        () => linkDiscovered({ data: { itemId: device.id, machineId: result.machineId } }),
        `Added ${name} and linked it to ${device.service}`,
      );
    }
    setIsSaving(false);
    if (result) await navigate({ to: '/machines/$machineId', params: { machineId: result.machineId } });
  };

  return (
    <Form layout="vertical" onFinish={() => void save()}>
      <Form.Item
        label="Choose a name"
        htmlFor="name"
        validateStatus={problem ? 'error' : ''}
        help={problem}
        extra={`${isServer(kind) ? 'The name is also the hostname. It' : 'The name'} stays the same for as long as the machine exists.`}
      >
        <NamePicker id="name" roles={chosenRoles} locationId={location.id} value={name} onChange={setName} />
      </Form.Item>
      {reservation && !isForOrder && (
        <Alert
          type="info"
          showIcon
          className="mb-6"
          title={`${name} is on your list of reserved names`}
          description={
            <>
              <p>The list is for machines that have their name already. Is this that machine?</p>
              <Checkbox
                checked={usesReservedName}
                onChange={({ target }) => setConfirmedName(target.checked ? name : null)}
              >
                Yes, this is {name}
              </Checkbox>
              {usesReservedName && reservation.identifier && (
                <ReservedIdentifier
                  reserved={reservation.identifier}
                  identifier={identifier}
                  hasIdentifier={hasIdentifier}
                />
              )}
            </>
          }
        />
      )}
      <Descriptions
        size="small"
        column={1}
        bordered
        className="mb-6"
        items={[
          { key: 'name', label: 'Name', children: name || 'Choose one above' },
          ...(hasIdentifier
            ? [
                {
                  key: 'identifier',
                  label: 'Identifier',
                  children:
                    // The number of a machine that has this name already would only confuse.
                    suggested && identifier && !problem && !needsConfirmation ? (
                      <IdentifierField
                        key={suggested}
                        suggested={suggested}
                        value={identifier}
                        onChange={setIdentifier}
                      />
                    ) : (
                      (!problem && !needsConfirmation && identifierProblem) ||
                      'Follows from the role, the location and the next free number'
                    ),
                },
                { key: 'role', label: 'Role', children: mainRole?.name },
              ]
            : []),
          {
            key: 'kind',
            label: 'Kind',
            children: `${machineKindLabels[kind]}, ${describeHosting(answers).toLowerCase()}`,
          },
          { key: 'location', label: 'Location', children: locationText(location) },
          ...(kind === 'sftp'
            ? []
            : [
                { key: 'address', label: 'IP address', children: address ?? (isForOrder ? 'Not ordered yet' : 'None') },
              ]),
        ]}
      />
      <Space>
        <Button onClick={onBack}>Back</Button>
        <Button
          type="primary"
          htmlType="submit"
          loading={isSaving}
          disabled={!newMachine || Boolean(problem) || needsConfirmation}
        >
          {isForOrder ? 'Reserve this name' : 'Add this machine'}
        </Button>
      </Space>
    </Form>
  );
}

interface ReservedIdentifierProps {
  reserved: string;
  identifier: string | null;
  hasIdentifier: boolean;
}

/** What becomes of the identifier that is on the list of reserved names together with the name. */
function ReservedIdentifier({ reserved, identifier, hasIdentifier }: ReservedIdentifierProps) {
  const text = () => {
    if (!hasIdentifier)
      return `It gets no identifier. ${reserved}, which is reserved with the name, is then never given to another machine.`;
    if (identifier === null) return null;
    return identifier === reserved
      ? `It gets ${identifier}, which is reserved with the name.`
      : `It gets ${identifier}, and not ${reserved}, which is reserved with the name. That one is then never given to another machine.`;
  };
  return <p className="mt-2 mb-0">{text()}</p>;
}
