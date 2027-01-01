import { Alert, Button, Form, Input, Switch } from 'antd';
import { useState } from 'react';
import { applyAutomaticUpdates, saveAutomaticUpdates } from '../../functions/machineUpdates';
import { shiftTimeOfDay, timeOfDaySchema, type MachineUpdates } from '../../shared';
import { LinkedText } from '../common/LinkedText';
import { useChange } from '../common/useChange';
import { useStartJob } from './useStartJob';

type Automatic = NonNullable<MachineUpdates['automatic']>;

/** Whether the machine installs security updates by itself, and when. The machine keeps this time, so a job brings it there. */
export function AutomaticUpdates({ machineId, automatic }: { machineId: string; automatic: Automatic }) {
  const { wanted, timezone, offsetMinutes, notApplied, isOnThere } = automatic;
  const [isEditing, setIsEditing] = useState(false);
  const { isStarting, start } = useStartJob();
  const contradicts = !notApplied && isOnThere !== null && isOnThere !== wanted.isOn;
  return (
    <section aria-label="Automatic security updates" className="mb-4">
      <h3 className="mt-0 mb-2 text-base font-semibold">Automatic security updates</h3>
      <p className="mb-2">
        {wanted.isOn
          ? `On, daily ${wanted.time ? `at ${shiftTimeOfDay(wanted.time, offsetMinutes)} (${timezone})` : 'at a time chosen by the system'}. `
          : 'Off. Security updates wait until someone installs them. '}
        {wanted.isOn && 'Docker, containerd and Tailscale are excluded, and the machine is never restarted.'}
      </p>
      {(notApplied !== null || contradicts) && (
        <Alert
          className="mb-2"
          type="warning"
          showIcon
          title="The machine does not use this setting yet"
          description={
            notApplied ??
            `The machine reports that they are ${isOnThere ? 'on' : 'off'}. Someone changed this on the machine`
          }
          action={
            <Button
              size="small"
              loading={isStarting}
              onClick={() => void start(() => applyAutomaticUpdates({ data: { machineId } }))}
            >
              Apply to the machine
            </Button>
          }
        />
      )}
      {isEditing ? (
        <AutomaticUpdatesForm machineId={machineId} automatic={automatic} onClose={() => setIsEditing(false)} />
      ) : (
        <Button onClick={() => setIsEditing(true)}>Change</Button>
      )}
    </section>
  );
}

interface FormProperties {
  machineId: string;
  automatic: Automatic;
  onClose: () => void;
}

function AutomaticUpdatesForm({ machineId, automatic, onClose }: FormProperties) {
  // As it was when the form opened. What is typed is a time in that timezone, also when another one is chosen meanwhile.
  const [{ wanted, timezone, offsetMinutes }] = useState(automatic);
  const change = useChange();
  const [isOn, setIsOn] = useState(wanted.isOn);
  const [time, setTime] = useState(wanted.time ? shiftTimeOfDay(wanted.time, offsetMinutes) : '');
  const [isSaving, setIsSaving] = useState(false);
  const isValid = time === '' || timeOfDaySchema.safeParse(time).success;
  const save = async () => {
    setIsSaving(true);
    const result = await change(
      () =>
        saveAutomaticUpdates({ data: { machineId, isOn, time: time ? shiftTimeOfDay(time, -offsetMinutes) : null } }),
      'Saved. Fleet applies it to the machine',
    );
    setIsSaving(false);
    if (result) onClose();
  };
  return (
    <Form layout="vertical" aria-label="Automatic security updates" onFinish={() => void save()}>
      <Form.Item label="Install security updates automatically" htmlFor="automatic-updates-on">
        <Switch id="automatic-updates-on" checked={isOn} onChange={setIsOn} />
      </Form.Item>
      <Form.Item
        label={`Time of day (${timezone})`}
        htmlFor="automatic-updates-time"
        validateStatus={isValid ? '' : 'error'}
        help={isValid ? undefined : 'Enter a time such as 03:40'}
        extra={
          <LinkedText text="Leave it empty to let the system choose a time, which differs for each machine. The timezone is set in Settings > General" />
        }
      >
        <Input
          id="automatic-updates-time"
          className="max-w-32"
          value={time}
          placeholder="03:40"
          onChange={(event) => setTime(event.target.value.trim())}
        />
      </Form.Item>
      <div className="flex gap-2">
        <Button type="primary" htmlType="submit" loading={isSaving} disabled={!isValid}>
          Save
        </Button>
        <Button onClick={onClose}>Cancel</Button>
      </div>
    </Form>
  );
}
