import { Alert, Button, Radio, Space } from 'antd';
import { useState } from 'react';
import { createJoinKey, findOnTailnet } from '../../functions/jobs';
import type { AddressRow, MachinePage } from '../../server/machines/readMachine';
import type { JoinKey } from '../../shared';
import { Command } from '../common/Command';
import { useChange } from '../common/useChange';
import { GuideLink } from '../guides/GuideLink';
import { guideLinks } from '../guides/guideLinks';
import { useHeldPage } from '../connection/heldPage';
import { AddressForm } from '../machines/AddressList';
import { joinCommand, joinCommandsToType } from './setupCommands';

const minutesPerHour = 60;
const validityText = (minutes: number) => (minutes === minutesPerHour ? 'an hour' : `${minutes} minutes`);

interface JoinTailnetProps {
  machine: MachinePage;
  canUseTailscale: boolean;
  /** The Tailscale addresses that Fleet knows. After a reinstall an old one can still be there. */
  addresses: AddressRow[];
  onDone: (addressId: string) => void;
  /** Null when there is no other way in. */
  onBack: (() => void) | null;
}

/** The way in without public SSH: the owner runs one command on the machine, and Fleet continues over Tailscale. */
export function JoinTailnet({ machine, canUseTailscale, addresses, onDone, onBack }: JoinTailnetProps) {
  // Only here, so that it is gone when the owner leaves the page.
  const [joinKey, setJoinKey] = useState<JoinKey | null>(null);
  const [pickedId, setPickedId] = useState<string | null>(null);
  const [isCreating, setIsCreating] = useState(false);
  const [isLooking, setIsLooking] = useState(false);
  const change = useChange();
  useHeldPage(joinKey !== null);
  const picked = addresses.find(({ id }) => id === pickedId) ?? (addresses.length === 1 ? addresses[0] : undefined);
  const isHome = machine.hosting === 'home';
  // Tailscale SSH fits every other machine.
  const isProxmoxNode = !canUseTailscale;
  const joining = { name: machine.name ?? '', isProxmoxNode };
  const where = isHome ? 'On the machine itself' : "In the provider's console";
  const consoleUrl = machine.details.consoleUrl;
  const data = { machineId: machine.id };

  const create = async () => {
    setIsCreating(true);
    const created = await change(() => createJoinKey({ data }), 'The command is ready');
    // The one before still works when this failed.
    if (created) setJoinKey(created);
    setIsCreating(false);
  };
  const find = async () => {
    setIsLooking(true);
    const found = await change(() => findOnTailnet({ data }), 'The machine is on your tailnet');
    setIsLooking(false);
    if (found) onDone(found.addressId);
  };

  return (
    <>
      <p className="mb-4">
        {isHome
          ? 'Fleet runs outside your home and cannot reach this machine directly. Run one command on it, and Fleet does the rest over Tailscale.'
          : "Open the provider's console, often called VNC, noVNC or KVM, and log in with the provider's user and password. Run one command there, and Fleet continues over Tailscale."}
      </p>
      {!isHome && consoleUrl && (
        <p className="mb-4">
          <a href={consoleUrl} target="_blank" rel="noreferrer">
            Open the console
          </a>
        </p>
      )}
      <div className="mb-4">
        <GuideLink to={guideLinks.withoutSsh}>Guide to machines without SSH</GuideLink>
      </div>
      <section aria-label="Join your tailnet" className="mb-6">
        <h3 className="mt-0 mb-2 text-base font-semibold">1. Join your tailnet</h3>
        {isProxmoxNode && (
          <p className="mb-4">
            On a node without a subscription, this prints 401 errors from enterprise.proxmox.com. They are normal, and the command continues.
          </p>
        )}
        {joinKey && (
          <>
            <Command where={where} text={joinCommand(joining, joinKey.authKey)} />
            <Alert
              className="mb-4"
              type="info"
              showIcon
              title={`The key in this command works once and expires in ${validityText(joinKey.validMinutes)}. Fleet does not show it again.`}
            />
          </>
        )}
        <Button
          className="mb-4"
          type={joinKey ? 'default' : 'primary'}
          loading={isCreating}
          onClick={() => void create()}
        >
          {joinKey ? 'Create another command' : 'Create the command'}
        </Button>
        <details>
          <summary className="cursor-pointer">The console does not support pasting, or the command fails</summary>
          <div className="pt-3">
            <p className="mb-2">Type these two commands instead, without sudo if you are root. The second one prints a link. Open it on your own computer. If curl is missing, install it first with apt-get install curl.</p>
            {joinCommandsToType(joining).map((text) => (
              <Command key={text} where={where} text={text} />
            ))}
            <p className="mb-2">
              If the machine cannot reach the internet, its network is not working. Send the output of these commands to your provider.
            </p>
            <Command where={where} text={'ip addr\nping -c 3 1.1.1.1'} />
          </div>
        </details>
      </section>
      <section aria-label="Find the machine" className="mb-6">
        <h3 className="mt-0 mb-2 text-base font-semibold">2. Find the machine</h3>
        <Button type="primary" className="mb-4" loading={isLooking} onClick={() => void find()}>
          Find it on the tailnet
        </Button>
        <details open={addresses.length > 0}>
          <summary className="cursor-pointer">Use an address instead</summary>
          <div className="pt-3">
            <p className="mb-2">This command shows the Tailscale address. A reinstalled machine gets a new one.</p>
            <Command where={where} text="tailscale ip -4" />
            {addresses.length > 0 && (
              <Radio.Group
                name="tailnet-address"
                className="mb-3 flex flex-col gap-2"
                value={picked?.id}
                onChange={(event) => setPickedId(event.target.value as string)}
                options={addresses.map(({ id, address }) => ({ value: id, label: address }))}
              />
            )}
            <Space wrap>
              <AddressForm machineId={machine.id} trigger={<Button>Enter the Tailscale address</Button>} />
              {picked && <Button onClick={() => onDone(picked.id)}>Use {picked.address}</Button>}
            </Space>
          </div>
        </details>
      </section>
      {onBack && <Button onClick={onBack}>Back</Button>}
    </>
  );
}
