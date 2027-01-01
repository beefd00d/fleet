import { Link, useNavigate } from '@tanstack/react-router';
import { Button, Checkbox, Descriptions, Space } from 'antd';
import { useEffect, useRef, useState } from 'react';
import { startLockdown } from '../../functions/publicSsh';
import type { MachinePage } from '../../server/machines/readMachine';
import { fleetSshPort, type HomeNetwork } from '../../shared';
import { useChange } from '../common/useChange';
import { GuideLink } from '../guides/GuideLink';
import { guideLinks } from '../guides/guideLinks';

interface ClosePublicSshProperties {
  machine: MachinePage;
  adminUser: string | null;
  /** Null for a rented machine. */
  homeNetwork: HomeNetwork | null;
}

/** Closes public SSH after the owner has read what that means. */
export function ClosePublicSsh({
  machine,
  adminUser,
  homeNetwork,
  isClosed,
}: ClosePublicSshProperties & { isClosed: boolean }) {
  const [isOpen, setIsOpen] = useState(false);
  const shownOpen = useRef(isOpen);
  const openButton = useRef<HTMLButtonElement>(null);
  const review = useRef<HTMLElement>(null);
  // The button that was pressed is gone, and the keyboard would start again at the top of the page.
  useEffect(() => {
    if (shownOpen.current === isOpen) return;
    shownOpen.current = isOpen;
    (isOpen ? review : openButton).current?.focus();
  }, [isOpen]);
  if (!isOpen) {
    return (
      <Button ref={openButton} type={isClosed ? 'default' : 'primary'} onClick={() => setIsOpen(true)}>
        {isClosed ? 'Check it now' : 'Close public SSH'}
      </Button>
    );
  }
  return (
    <section ref={review} tabIndex={-1} aria-label="Before it is closed" className="max-w-3xl outline-none">
      {isClosed && (
        <p className="mt-0 mb-4">
          It was closed at the last check. If it still is{homeNetwork && ' and the home network is the same'}, nothing
          is changed and nothing restarts.
        </p>
      )}
      <Review machine={machine} adminUser={adminUser} homeNetwork={homeNetwork} onBack={() => setIsOpen(false)} />
    </section>
  );
}

const steps = [
  'Logs in twice over Tailscale. If that fails, nothing is changed.',
  'Starts a timer on the machine that restores the current firewall and SSH settings. It needs neither Fleet nor the network.',
  'Closes ports 22 and 5822 to the internet.',
  'Logs in over Tailscale once more. If the machine has a public address, also checks from outside whether the ports are closed.',
  'Cancels the timer only if all of that worked. Otherwise the machine reopens SSH by itself a few minutes later.',
];

function Review({ machine, adminUser, homeNetwork, onBack }: ClosePublicSshProperties & { onBack: () => void }) {
  const change = useChange();
  const navigate = useNavigate();
  const [mayRestart, setMayRestart] = useState(false);
  const [isStarting, setIsStarting] = useState(false);
  const publicAddresses = machine.addresses
    .filter(({ scope, status }) => scope === 'public' && status === 'active')
    .map(({ address }) => address);

  const start = async () => {
    setIsStarting(true);
    const result = await change(
      () => startLockdown({ data: { machineId: machine.id, mayRestart, homeNetwork: homeNetwork?.network ?? null } }),
      'The job is in the queue',
    );
    setIsStarting(false);
    if (result) await navigate({ to: '/jobs/$jobId', params: { jobId: result.jobId } });
  };

  return (
    <>
      <Descriptions
        size="small"
        column={1}
        bordered
        className="mb-6"
        items={[
          { key: 'machine', label: 'Machine', children: `${machine.name ?? ''} (${machine.identifier ?? '-'})` },
          {
            key: 'closes',
            label: 'Closes',
            children: `SSH on ports 22 and 5822${publicAddresses.length > 0 ? ` of ${publicAddresses.join(' and ')}` : ''}`,
          },
          {
            key: 'stays',
            label: 'Stays open',
            children: 'Everything over Tailscale, and web ports that are currently open',
          },
          ...(homeNetwork
            ? [
                {
                  key: 'home',
                  label: 'Home network',
                  children: (
                    <>
                      {homeNetwork.network}. SSH on port {fleetSshPort} stays open from there. Fleet found this network
                      on the machine, with the address {homeNetwork.address}. If it is not your home network, first make
                      the correct address the primary one on the{' '}
                      <Link to="/machines/$machineId" params={{ machineId: machine.id }} search={{ tab: 'addresses' }}>
                        Addresses{' '}
                      </Link>{' '}
                      tab.
                    </>
                  ),
                },
              ]
            : []),
        ]}
      />
      <p className="mb-4">
        <GuideLink to={guideLinks.closeSsh}>Guide to closing public SSH</GuideLink>
      </p>
      <h4 className="mt-0 mb-2 text-sm font-semibold">What Fleet will do</h4>
      <ol className="m-0 mb-6 flex list-decimal flex-col gap-2 ps-5" aria-label="Steps">
        {steps.map((text) => (
          <li key={text}>{text}</li>
        ))}
      </ol>
      <section aria-label="How to get back in">
        <h4 className="mt-0 mb-2 text-sm font-semibold">How to get back in</h4>
        <ul className="m-0 mb-6 list-disc ps-5">
          <li>
            Over Tailscale: <code>{machine.sshCommand ?? `ssh ${adminUser}@<tailnet name>`}</code>
          </li>
          {homeNetwork && (
            <li>
              From your home network:{' '}
              <code>
                ssh -p {fleetSshPort} {adminUser}@{homeNetwork.address}
              </code>
            </li>
          )}
          <li>
            If {homeNetwork ? 'neither works' : 'Tailscale does not work'}: open the{' '}
            {homeNetwork ? 'console of the machine' : 'console of the provider'}, log in as {adminUser} with the console
            password and run <code>sudo fleet-restore-ssh</code>. If you do not have that password yet, set it now:{' '}
            <code>sudo passwd {adminUser}</code>
          </li>
          <li>
            <GuideLink to={guideLinks.lockedOut}>What to do if you are locked out</GuideLink>. Keep a copy outside
            Fleet.
          </li>
        </ul>
      </section>
      <Checkbox className="mb-2" checked={mayRestart} onChange={({ target }) => setMayRestart(target.checked)}>
        Restart the machine once
      </Checkbox>
      <p className="mb-6 text-text-secondary">
        This proves that Tailscale comes back by itself while the timer is still running. Services on the machine stop
        for about a minute. Without this restart, a problem would only show up at the next one, when nothing undoes the
        change.
      </p>
      <Space wrap>
        <Button disabled={isStarting} onClick={onBack}>
          Back
        </Button>
        <Button type="primary" loading={isStarting} onClick={() => void start()}>
          Close public SSH
        </Button>
      </Space>
    </>
  );
}
