import { Alert, Button, Radio, Space } from 'antd';
import { useState } from 'react';
import { createJoinKey } from '../../functions/jobs';
import type { AddressRow, MachinePage } from '../../server/machines/readMachine';
import type { JoinKey } from '../../shared';
import { Command } from '../common/Command';
import { useChange } from '../common/useChange';
import { AddressForm } from '../machines/AddressList';
import { joinCommand, joinCommandsToType } from './setupCommands';

const minutesPerHour = 60;
const validityText = (minutes: number) =>
  minutes === minutesPerHour ? 'an hour' : `${minutes} minutes`;

interface JoinTailnetProps {
  machine: MachinePage;
  /** The Tailscale addresses that Fleet knows. After a reinstall an old one can still be there. */
  addresses: AddressRow[];
  isBusy: boolean;
  onDone: (address: AddressRow) => Promise<void>;
  /** Null when there is no other way in. */
  onBack: (() => void) | null;
}

/** The way in without SSH: the owner runs one command on the machine, and Fleet continues over Tailscale. */
export function JoinTailnet({ machine, addresses, isBusy, onDone, onBack }: JoinTailnetProps) {
  // Only here, so that it is gone when the owner leaves the page.
  const [joinKey, setJoinKey] = useState<JoinKey | null>(null);
  const [pickedId, setPickedId] = useState<string | null>(null);
  const address = addresses.find(({ id }) => id === pickedId) ?? (addresses.length === 1 ? addresses[0] : undefined);
  const [isCreating, setIsCreating] = useState(false);
  const change = useChange();
  const isHome = machine.hosting === 'home';
  const name = machine.name ?? '';
  const where = isHome ? 'On the machine itself' : "In the provider's console";
  const consoleUrl = machine.details.consoleUrl;

  const create = async () => {
    setIsCreating(true);
    setJoinKey(await change(() => createJoinKey({ data: { machineId: machine.id } }), 'The command is ready'));
    setIsCreating(false);
  };

  return (
    <>
      <p className="mb-4">
        {isHome
          ? 'Fleet runs outside your home and cannot reach this machine by itself. Run one command on it, and Fleet does the rest over Tailscale.'
          : "Open the console of the provider, often called VNC, noVNC or KVM, and log in with the provider's user and password. One command then connects the machine over Tailscale, so SSH does not have to be repaired."}
      </p>
      {!isHome && consoleUrl && (
        <p className="mb-4">
          <a href={consoleUrl} target="_blank" rel="noreferrer">
            Open the console
          </a>
        </p>
      )}
      {joinKey && (
        <>
          <Command where={where} text={joinCommand(name, joinKey.authKey)} />
          <Alert
            className="mb-4"
            type="info"
            showIcon
            title={`The key in this command works once and expires in ${validityText(joinKey.validMinutes)}. Fleet does not show it again.`}
          />
        </>
      )}
      <Button className="mb-4" type={joinKey ? 'default' : 'primary'} loading={isCreating} onClick={() => void create()}>
        {joinKey ? 'Make another command' : 'Make the command'}
      </Button>
      <details className="mb-4">
        <summary className="cursor-pointer">The console cannot paste, or the command fails</summary>
        <div className="pt-3">
          <p className="mb-2">Type these two instead. The second one prints a link. Open it on your own computer.</p>
          {joinCommandsToType(name).map((text) => (
            <Command key={text} where={where} text={text} />
          ))}
          <p className="mb-2">
            When the machine cannot reach the internet, its network is broken. Send your provider what these print.
          </p>
          <Command where={where} text={'ip addr\nping -c 3 1.1.1.1'} />
        </div>
      </details>
      <section aria-label="Tailscale address" className="mb-4">
        <p className="mb-2">
          When the command has finished, Fleet needs the Tailscale address of the machine. A reinstalled machine gets a new
          one. This shows it:
        </p>
        <Command where={where} text="tailscale ip -4" />
        {addresses.length > 0 && (
          <Radio.Group
            name="tailnet-address"
            className="mb-3 flex flex-col gap-2"
            value={address?.id}
            onChange={(event) => setPickedId(event.target.value as string)}
            options={addresses.map(({ id, address: text }) => ({ value: id, label: text }))}
          />
        )}
        <AddressForm machineId={machine.id} trigger={<Button>Enter the Tailscale address</Button>} />
      </section>
      <Space wrap>
        {onBack && <Button onClick={onBack}>Back</Button>}
        <Button
          type="primary"
          disabled={!address}
          loading={isBusy}
          onClick={() => address && void onDone(address)}
        >
          Continue
        </Button>
      </Space>
    </>
  );
}
