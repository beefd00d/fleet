import { useSuspenseQuery } from '@tanstack/react-query';
import { Radio, Tag } from 'antd';
import { rolesQuery } from '../../functions/catalog';
import { centralRoleCode } from '../../shared';
import { RoleHintsButton } from './RoleHints';

interface RolePickerProps {
  /** The id of the chosen role. A form fills in both. */
  value?: string;
  onChange?: (roleId: string) => void;
}

/** Every role except the one for the machine that Fleet runs on, with what matters when buying a machine for it. */
export function RolePicker({ value, onChange }: RolePickerProps) {
  const { data: roles } = useSuspenseQuery(rolesQuery());
  return (
    <Radio.Group
      name="role"
      className="w-full"
      aria-label="Role"
      value={value}
      onChange={(event) => onChange?.(event.target.value as string)}
    >
      <ul className="m-0 flex list-none flex-col gap-2 p-0" aria-label="Roles">
        {roles
          .filter(({ code }) => code !== centralRoleCode)
          .map((role) => (
            <li key={role.id} className="flex items-start justify-between rounded-lg border border-border p-2">
              <Radio value={role.id} className="flex-1">
                <span className="font-semibold">{role.name}</span> <Tag color={role.color}>{role.code}</Tag>
                <span className="block text-text-secondary">{role.summary}</span>
              </Radio>
              <RoleHintsButton role={role} />
            </li>
          ))}
      </ul>
    </Radio.Group>
  );
}
