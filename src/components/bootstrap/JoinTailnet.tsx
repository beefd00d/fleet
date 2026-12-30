import { Alert, Button, Space } from 'antd';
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
  /** The Tailscale address of the machine, once Fleet knows it. */
  address: AddressRow | undefined;
  isBusy: boolean;
  onDone: (address: AddressRow) => Promise<void>;
  /** Null when there is no other way in. */
  onBack: (() => void) | null;
}

/** The way in without SSH: the owner runs one command on the machine, and Fleet continues over Tailscale. */
export function JoinTailnet({ machine, address, isBusy, onDone, onBack }: JoinTailnetProps) {
  // Only here, so that it is gone when the owner leaves the page.
  const [joinKey, setJoinKey] = useState<JoinKey | null>(null);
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
      {joinKey ? (
        <>
          <Command where={where} text={joinCommand(name, joinKey.authKey)} />
          <Alert
            className="mb-4"
            type="info"
            showIcon
            title={`The key in this command works once and expires in ${validityText(joinKey.validMinutes)}. Fleet does not show it again.`}
          />
        </>
      ) : (
        <Button className="mb-4" type={address ? 'default' : 'primary'} loading={isCreating} onClick={() => void create()}>
          Make the command
        </Button>
      )}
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
      {address ? (
        <Alert className="mb-4" type="success" showIcon title={`${name} is on Tailscale as ${address.address}`} />
      ) : (
        <div className="mb-4">
          <p className="mb-2">
            When the command has finished, enter the Tailscale address of the machine. This shows it:
          </p>
          <Command where={where} text="tailscale ip -4" />
          <AddressForm machineId={machine.id} trigger={<Button>Enter the Tailscale address</Button>} />
        </div>
      )}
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
