import {
  ProForm,
  ProFormDependency,
  ProFormRadio,
  ProFormText,
  type ProFormInstance,
} from '@ant-design/pro-components';
import { keepPreviousData, useQuery, useSuspenseQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { Alert, Button, Card, Checkbox, Descriptions, Form, Space, Steps } from 'antd';
import { useRef, useState } from 'react';
import { rolesQuery } from '../../functions/catalog';
import { addNewMachine, checkNewAddress } from '../../functions/machines';
import { suggestLocationForAddress } from '../../functions/locations';
import { addressSchema, describeReservedOrder, kindsToAdd, type NewMachine, type LocationChoice } from '../../shared';
import { useChange } from '../common/useChange';
import { useHeldPage } from '../connection/heldPage';
import { KindSelect } from './KindSelect';
import { LocationSelect } from '../locations/LocationSelect';
import { locationText } from '../locations/locationText';
import { IdentifierField } from '../naming/IdentifierField';
import { NamePicker } from '../naming/NamePicker';
import { useIdentifier, useNameProblem, useReservation } from '../naming/useIdentifier';
import { RolePicker } from '../roles/RolePicker';
import { DetectedLocation } from '../locations/DetectedLocation';

interface FirstAnswers {
  hasAddress: boolean;
  address?: string;
  kind: NewMachine['kind'];
  primaryRoleId: string;
}

const steps = [{ title: 'Machine' }, { title: 'Location' }, { title: 'Name' }];

/** Asks for one thing at a time. Nothing is saved before the last step. */
export function AddMachine() {
  const [step, setStep] = useState(0);
  const [answers, setAnswers] = useState<FirstAnswers | null>(null);
  const [chosenLocation, setChosenLocation] = useState<LocationChoice | null>(null);
  const address = answers?.hasAddress ? (answers.address ?? null) : null;
  useHeldPage(step > 0);

  return (
    <Card>
      <Steps current={step} items={steps} size="small" titlePlacement="vertical" responsive={false} className="mb-6" />
      {/* Kept while hidden, so that going back shows what was filled in. */}
      <div hidden={step !== 0}>
        <FirstStep
          onDone={(values) => {
            // Another address can be in another place, so the owner confirms the location again.
            if (values.address !== answers?.address || values.hasAddress !== answers?.hasAddress) {
              setChosenLocation(null);
            }
            setAnswers(values);
            setStep(1);
          }}
        />
      </div>
      {answers && step === 1 && (
        <LocationStep
          address={address}
          value={chosenLocation}
          onBack={() => setStep(0)}
          onDone={(location) => {
            setChosenLocation(location);
            setStep(2);
          }}
        />
      )}
      {answers && chosenLocation && step === 2 && (
        <NameStep answers={answers} address={address} location={chosenLocation} onBack={() => setStep(1)} />
      )}
    </Card>
  );
}

function FirstStep({ onDone }: { onDone: (answers: FirstAnswers) => void }) {
  const form = useRef<ProFormInstance<FirstAnswers>>(undefined);
  return (
    <ProForm<FirstAnswers>
      formRef={form}
      name="new-machine"
      initialValues={{ hasAddress: true, kind: 'vps' }}
      submitter={{ searchConfig: { submitText: 'Continue' }, resetButtonProps: false }}
      onFinish={async (values) => {
        const address = values.address?.trim();
        if (values.hasAddress && address) {
          // Now, and not only when everything else is filled in. A check that fails is repeated by the last step.
          const { problem } = await checkNewAddress({ data: { address } }).catch(() => ({ problem: null }));
          if (problem) {
            form.current?.setFields([{ name: 'address', errors: [problem] }]);
            return false;
          }
        }
        onDone({ ...values, address });
        return true;
      }}
    >
      <ProFormRadio.Group
        name="hasAddress"
        label="Do you have the machine already?"
        fieldProps={{ name: 'hasAddress' }}
        options={[
          { value: true, label: 'Yes, I have its IP address' },
          { value: false, label: "I haven't ordered it yet" },
        ]}
      />
      <ProFormDependency name={['hasAddress']}>
        {({ hasAddress }: Partial<FirstAnswers>) =>
          hasAddress ? (
            <ProFormText
              name="address"
              label="IP address"
              placeholder="192.0.2.10"
              extra="The public IPv4 or IPv6 address that the provider shows."
              fieldProps={{ autoComplete: 'off', inputMode: 'text' }}
              rules={[
                {
                  validator: (_, address: string | undefined) => {
                    const { success, error } = addressSchema.safeParse((address ?? '').trim());
                    return success ? Promise.resolve() : Promise.reject(new Error(error.issues[0]?.message));
                  },
                },
              ]}
            />
          ) : (
            <Alert
              type="info"
              showIcon
              className="mb-6"
              title="Fleet reserves a name first, and then shows what to fill in on the provider's order form."
            />
          )
        }
      </ProFormDependency>
      <ProForm.Item
        name="kind"
        label="What is it?"
        extra="The machine itself. What runs on it, such as Proxmox or TrueNAS, is the next question."
      >
        <KindSelect kinds={kindsToAdd} />
      </ProForm.Item>
      <ProForm.Item
        name="primaryRoleId"
        label="What is it for?"
        rules={[{ required: true, message: 'Choose what the machine is for' }]}
      >
        <RolePicker />
      </ProForm.Item>
    </ProForm>
  );
}

interface LocationStepProps {
  address: string | null;
  value: LocationChoice | null;
  onBack: () => void;
  onDone: (location: LocationChoice) => void;
}

function LocationStep({ address, value, onBack, onDone }: LocationStepProps) {
  // Null as long as the owner has not touched the field. It then shows the suggestion.
  const [picked, setPicked] = useState(value);
  const chosenLocationId = picked?.id;
  const {
    data: suggestion,
    isLoading,
    isPlaceholderData,
  } = useQuery({
    queryKey: ['locations', 'suggestion', address, chosenLocationId],
    queryFn: () => suggestLocationForAddress({ data: { address: address ?? '', chosenLocationId } }),
    enabled: address !== null,
    retry: false,
    // The step starts again for another address, so this is only ever about the same one.
    placeholderData: keepPreviousData,
  });
  const shown = picked ?? suggestion?.location ?? null;
  return (
    <Form layout="vertical" onFinish={() => shown && onDone(shown)}>
      <Form.Item label="Where is it?" htmlFor="location">
        <LocationSelect id="location" value={shown} onChange={setPicked} />
      </Form.Item>
      {address !== null && (
        <DetectedLocation
          suggestion={suggestion ?? null}
          isLoading={isLoading}
          disagreement={isPlaceholderData ? null : (suggestion?.disagreement ?? null)}
        />
      )}
      <p className="mb-4 text-text-secondary">
        The location becomes part of the identifier. Check it with your provider, because a lookup can be wrong.
      </p>
      <Space>
        <Button onClick={onBack}>Back</Button>
        <Button type="primary" htmlType="submit" disabled={!shown || isLoading}>
          {shown ? `Confirm ${shown.city}` : 'Confirm'}
        </Button>
      </Space>
    </Form>
  );
}

interface NameStepProps {
  answers: FirstAnswers;
  address: string | null;
  location: LocationChoice;
  onBack: () => void;
}

function NameStep({ answers, address, location, onBack }: NameStepProps) {
  const [name, setName] = useState('');
  const [isSaving, setIsSaving] = useState(false);
  const { data: roles } = useSuspenseQuery(rolesQuery());
  const navigate = useNavigate();
  const change = useChange();
  const reservation = useReservation(name);
  // The name for which the owner said so, because it does not count for another one.
  const [confirmedName, setConfirmedName] = useState<string | null>(null);
  const usesReservedName = reservation !== null && address !== null && confirmedName === name;
  const nameProblem = useNameProblem(name, { mayBeReserved: true });
  const problem = nameProblem ?? (reservation && address === null ? describeReservedOrder(name) : null);
  const needsConfirmation = reservation !== null && !usesReservedName;
  const chosenRoles = [answers.primaryRoleId];
  const { suggested, identifier, identifierProblem, setIdentifier } = useIdentifier({
    roles: chosenRoles,
    locationId: location.id,
    name,
    usesReservedName,
  });

  const save = async () => {
    if (!identifier || needsConfirmation) return;
    setIsSaving(true);
    const result = await change(
      () =>
        addNewMachine({
          data: {
            address,
            kind: answers.kind,
            primaryRoleId: answers.primaryRoleId,
            locationId: location.id,
            name,
            usesReservedName,
            identifier,
          },
        }),
      address === null ? `Reserved ${name}` : `Added ${name}`,
    );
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
        extra="The name is also the hostname. It stays the same for as long as the machine exists."
      >
        <NamePicker id="name" roles={chosenRoles} locationId={location.id} value={name} onChange={setName} />
      </Form.Item>
      {reservation && address !== null && (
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
              {usesReservedName && identifier && reservation.identifier && (
                <p className="mt-2 mb-0">
                  {identifier === reservation.identifier
                    ? `It gets ${identifier}, which is reserved with the name.`
                    : `It gets ${identifier}, and not ${reservation.identifier}, which is reserved with the name. That one is then never given to another machine.`}
                </p>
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
          {
            key: 'identifier',
            label: 'Identifier',
            children:
              // The number of a machine that has this name already would only confuse.
              suggested && identifier && !problem && !needsConfirmation ? (
                <IdentifierField key={suggested} suggested={suggested} value={identifier} onChange={setIdentifier} />
              ) : (
                (!problem && !needsConfirmation && identifierProblem) ||
                'Follows from the role, the location and the next free number'
              ),
          },
          { key: 'role', label: 'Role', children: roles.find(({ id }) => id === answers.primaryRoleId)?.name },
          { key: 'location', label: 'Location', children: locationText(location) },
          { key: 'address', label: 'IP address', children: address ?? 'Not ordered yet' },
        ]}
      />
      <Space>
        <Button onClick={onBack}>Back</Button>
        <Button
          type="primary"
          htmlType="submit"
          loading={isSaving}
          disabled={!identifier || Boolean(problem) || needsConfirmation}
        >
          {address === null ? 'Reserve this name' : 'Add this machine'}
        </Button>
      </Space>
    </Form>
  );
}
