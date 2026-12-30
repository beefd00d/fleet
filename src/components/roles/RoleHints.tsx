import { InfoCircleOutlined } from '@ant-design/icons';
import { Button, Popover } from 'antd';
import type { RoleChoice } from '../../server/catalog/listRoles';
import { GuideLink } from '../guides/GuideLink';
import { guideLinks } from '../guides/guideLinks';

/** Everything a machine with this role needs, for reading before buying one. */
export function RoleHintList({ role }: { role: RoleChoice }) {
  const hints = [
    { label: 'Matters most', text: role.mattersMost },
    { label: 'Matters less', text: role.mattersLess },
    { label: 'Starting point', text: role.startingPoint },
  ].filter(({ text }) => text);
  return (
    <div className="max-w-md">
      <dl className="m-0">
        {hints.map(({ label, text }) => (
          <div key={label} className="mb-2">
            <dt className="text-text-secondary">{label}</dt>
            <dd className="m-0">{text}</dd>
          </div>
        ))}
      </dl>
      <p className="m-0">These are starting points, not rules.</p>
      <GuideLink to={guideLinks.buying}>Read the full buying guide</GuideLink>
    </div>
  );
}

/** Opens when the mouse is over it, and with a tap on a phone. */
export function RoleHintsButton({ role }: { role: RoleChoice }) {
  return (
    <Popover
      trigger={['hover', 'click']}
      placement="bottomRight"
      title={role.name}
      content={<RoleHintList role={role} />}
      styles={{ root: { maxWidth: 'min(28rem, calc(100vw - 32px))' } }}
    >
      <Button type="text" icon={<InfoCircleOutlined />} aria-label={`What ${role.name} needs`} />
    </Popover>
  );
}
