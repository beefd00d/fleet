import { Select, type SelectProps } from 'antd';
import { machineKindHints, machineKindLabels, type MachineKind } from '../../shared';

interface KindSelectProps<Kind extends MachineKind> extends Omit<SelectProps<Kind>, 'options' | 'optionRender'> {
  kinds?: readonly Kind[];
}

/** The answers to "What is it?", some with a line that says what belongs to them. */
export function KindSelect<Kind extends MachineKind>({ kinds = [], ...props }: KindSelectProps<Kind>) {
  return (
    <Select<Kind>
      {...props}
      options={kinds.map((kind) => ({ value: kind, label: machineKindLabels[kind], hint: machineKindHints[kind] }))}
      optionRender={({ label, data }) => (
        <div className="whitespace-normal">
          {label}
          {data.hint && <div className="text-text-secondary">{data.hint}</div>}
        </div>
      )}
    />
  );
}
