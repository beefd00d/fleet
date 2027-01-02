import { useSuspenseQuery } from '@tanstack/react-query';
import { Alert, Button, Descriptions, Empty, Tag } from 'antd';
import { useState, type ReactNode } from 'react';
import { firewallQuery, previewFirewallChange } from '../../functions/firewall';
import type { FirewallPage, FixStart, OwnerRule, ShownPort, ShownRule } from '../../shared';
import { LinkedText } from '../common/LinkedText';
import { useChange } from '../common/useChange';
import { PreviewDialog } from '../fixes/PreviewDialog';
import { RuleForm } from './RuleForm';

const typeNames: Record<FirewallPage['type'], string> = {
  ufw: 'UFW',
  proxmox: 'Proxmox firewall',
  none: 'No firewall',
};
const unknown = 'Unknown';
const describeFlag = (value: boolean | null, yes: string, no: string) => (value === null ? unknown : value ? yes : no);

/** Those of UFW and of Proxmox. */
const policies: Readonly<Record<string, string>> = {
  allow: 'Allowed',
  accept: 'Allowed',
  deny: 'Dropped',
  drop: 'Dropped',
  reject: 'Rejected',
};
const describePolicy = (policy: string | null) =>
  policy === null ? unknown : (policies[policy.toLowerCase()] ?? policy);

/** What the firewall of a machine lets in, beside what listens there, with the rules of the owner to change. */
export function FirewallTab({ machineId }: { machineId: string }) {
  const { data: firewall } = useSuspenseQuery(firewallQuery(machineId));
  if (!firewall) return <Empty description="Fleet has not read the firewall of this machine yet" />;
  const { type, isActive, rules, ports, problem, hasCommands, checkedAt, isChecking } = firewall;
  return (
    <>
      {isActive === false && (
        <Alert
          className="mb-4"
          type="error"
          showIcon
          title={type === 'none' ? 'This machine has no firewall' : 'The firewall is off'}
          description="Every listening program on this machine is open to anyone who can reach the machine."
        />
      )}
      <Descriptions size="small" column={{ xs: 1, sm: 2, lg: 3 }} className="mb-4" items={listSettings(firewall)} />
      <p className="mb-4 text-text-secondary">
        Last read {checkedAt}.{isChecking && ' Fleet is checking this machine now.'}
      </p>
      <div className="grid gap-6 xl:grid-cols-2">
        <Rules
          machineId={machineId}
          rules={rules}
          note={problem}
          canChange={type === 'ufw' && (problem === null || hasCommands)}
          isByHand={hasCommands}
        />
        <Ports ports={ports} />
      </div>
    </>
  );
}

function listSettings(firewall: FirewallPage): { key: string; label: string; children: ReactNode }[] {
  const { type, isActive, startsAtBoot, defaultIn, defaultOut, logging, coversIpv6, hasDockerRules } = firewall;
  const shown = [
    { key: 'type', label: 'Firewall', children: `${typeNames[type]}, ${describeFlag(isActive, 'on', 'off')}` },
    { key: 'boot', label: 'Starts at boot', children: describeFlag(startsAtBoot, 'Yes', 'No') },
    { key: 'in', label: 'Incoming, no matching rule', children: describePolicy(defaultIn) },
    { key: 'out', label: 'Outgoing, no matching rule', children: describePolicy(defaultOut) },
  ];
  if (type !== 'ufw') return shown;
  return [
    ...shown,
    { key: 'ipv6', label: 'IPv6', children: describeFlag(coversIpv6, 'Covered', 'Not covered') },
    {
      key: 'docker',
      label: 'Rules for Docker',
      children: hasDockerRules === null ? 'Not needed or unknown' : hasDockerRules ? 'In place' : 'Missing or changed',
    },
    { key: 'logging', label: 'Logging', children: logging ?? unknown },
  ];
}

const makers: Record<ShownRule['madeBy'], { text: string; color: string }> = {
  fleet: { text: 'Fleet', color: 'blue' },
  owner: { text: 'You, in Fleet', color: 'green' },
  other: { text: 'Not from Fleet', color: 'default' },
};

interface RulesProps {
  machineId: string;
  rules: ShownRule[];
  /** Why they cannot be changed here. */
  note: string | null;
  canChange: boolean;
  isByHand: boolean;
}

function Rules({ machineId, rules, note, canChange, isByHand }: RulesProps) {
  const [form, setForm] = useState<{ edited: { mark: string; rule: OwnerRule } | null } | null>(null);
  const [start, setStart] = useState<FixStart | null>(null);
  const [asked, setAsked] = useState<string | null>(null);
  const change = useChange();
  const remove = async (mark: string) => {
    setAsked(mark);
    const result = await change(
      () => previewFirewallChange({ data: { machineId, add: null, remove: mark } }),
      undefined,
      // A refusal names the rule that is in the way, which takes longer to read than a message stays.
      (reason) => setStart({ kind: 'by_hand', reason, commands: [] }),
    );
    setAsked(null);
    if (result) setStart(result.start);
  };
  return (
    <section aria-label="Rules">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h3 className="m-0 text-base font-semibold">Rules</h3>
        {canChange && <Button onClick={() => setForm({ edited: null })}>Add a rule</Button>}
      </div>
      {note && (
        <p className="mb-2 text-text-secondary">
          <LinkedText text={note} />.
        </p>
      )}
      {rules.length === 0 && <Empty description="No rules" />}
      <ul className="m-0 list-none p-0">
        {rules.map(({ mark, text, comment, madeBy, isUnused, problem, form: rule }) => (
          <li key={mark} className="border-0 border-t border-solid border-border py-2 first:border-t-0">
            <div className="wrap-anywhere">{text}</div>
            <div className="mt-1 flex flex-wrap items-center gap-2">
              <Tag color={makers[madeBy].color}>{makers[madeBy].text}</Tag>
              {isUnused && <Tag color="warning">Not used by any program</Tag>}
              {comment && madeBy === 'other' && (
                <span className="wrap-anywhere text-text-secondary">Comment: {comment}</span>
              )}
              {canChange && !problem && (
                <>
                  {rule && !isByHand && (
                    <Button size="small" onClick={() => setForm({ edited: { mark, rule } })}>
                      Edit
                    </Button>
                  )}
                  <Button size="small" danger loading={asked === mark} onClick={() => void remove(mark)}>
                    Remove
                  </Button>
                </>
              )}
              {canChange && problem && (
                <span className="text-text-secondary">
                  <LinkedText text={problem} />
                </span>
              )}
            </div>
          </li>
        ))}
      </ul>
      {form && (
        <RuleForm
          machineId={machineId}
          edited={form.edited}
          isByHand={isByHand}
          onClose={() => setForm(null)}
          onStart={(next) => {
            setForm(null);
            setStart(next);
          }}
        />
      )}
      <PreviewDialog title="Change the firewall" start={start} onClose={() => setStart(null)} />
    </section>
  );
}

const answers: Record<ShownPort['answered'], string> = {
  yes: 'Responded from outside',
  no: 'No response from outside',
  not_checked: 'Not tried from outside',
};

function Ports({ ports }: { ports: ShownPort[] | null }) {
  return (
    <section aria-label="Listening ports">
      <h3 className="mt-0 mb-2 text-base font-semibold">Listening ports</h3>
      {ports === null && <Empty description="The machine did not report its listening ports" />}
      <ul className="m-0 list-none p-0">
        {(ports ?? []).map((entry) => (
          <li key={entry.key} className="border-0 border-t border-solid border-border py-2 first:border-t-0">
            <div className="wrap-anywhere">
              <strong>
                {entry.protocol} {entry.port}
              </strong>{' '}
              {entry.program}
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-2">
              {entry.isUnexpected && <Tag color="error">Reachable, but not expected</Tag>}
              <Tag color={entry.isOpenToEverybody ? 'warning' : 'default'}>{entry.allowed}</Tag>
              <span className="text-text-secondary">
                {entry.place}. {entry.place === 'Only the machine itself' ? '' : answers[entry.answered]}
              </span>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
