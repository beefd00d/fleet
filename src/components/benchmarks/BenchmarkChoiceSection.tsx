import { Button, Form, Switch } from 'antd';
import { useState, type ReactNode } from 'react';
import { chooseForBenchmarks } from '../../functions/benchmarks';
import type { BenchmarkChoice } from '../../shared';
import { useChange } from '../common/useChange';
import { useHeldPage } from '../connection/heldPage';

interface BenchmarkChoiceSectionProps {
  machineId: string;
  choice: keyof BenchmarkChoice;
  title: string;
  /** Of the switch. */
  label: string;
  isOn: boolean;
  canChange: boolean;
  /** What counts now. */
  children: ReactNode;
}

/** Something that the owner turns on or off for one machine. It is changed in a form that opens below what counts now. */
export function BenchmarkChoiceSection({ title, canChange, children, ...form }: BenchmarkChoiceSectionProps) {
  const [isEditing, setIsEditing] = useState(false);
  return (
    <section aria-label={title}>
      <h3 className="mt-0 mb-2 text-base font-semibold">{title}</h3>
      <p className="mt-0 mb-2">{children}</p>
      {canChange &&
        (isEditing ? (
          <ChoiceForm {...form} onClose={() => setIsEditing(false)} />
        ) : (
          <Button onClick={() => setIsEditing(true)}>Change</Button>
        ))}
    </section>
  );
}

type ChoiceFormProps = Pick<BenchmarkChoiceSectionProps, 'machineId' | 'choice' | 'label' | 'isOn'> & {
  onClose: () => void;
};

function ChoiceForm({ machineId, choice, label, isOn, onClose }: ChoiceFormProps) {
  const change = useChange();
  const [wanted, setWanted] = useState(isOn);
  const [isSaving, setIsSaving] = useState(false);
  const isChanged = wanted !== isOn;
  useHeldPage(isChanged);
  const save = async () => {
    setIsSaving(true);
    const result = await change(() => chooseForBenchmarks({ data: { machineId, key: choice, isOn: wanted } }), 'Saved');
    setIsSaving(false);
    if (result) onClose();
  };
  const id = `benchmark-choice-${choice}`;
  return (
    <Form layout="vertical" aria-label={label} onFinish={() => void save()}>
      <Form.Item label={label} htmlFor={id}>
        <Switch id={id} checked={wanted} onChange={setWanted} />
      </Form.Item>
      <div className="flex gap-2">
        <Button type="primary" htmlType="submit" loading={isSaving} disabled={!isChanged}>
          Save
        </Button>
        <Button onClick={onClose}>Cancel</Button>
      </div>
    </Form>
  );
}
