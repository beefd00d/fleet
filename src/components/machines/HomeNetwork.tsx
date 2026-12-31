import { Link } from '@tanstack/react-router';
import { Alert } from 'antd';
import type { MachinePage } from '../../server/machines/readMachine';
import { httpsPort } from '../../shared';
import { GuideLink } from '../guides/GuideLink';
import { guideLinks } from '../guides/guideLinks';

const fastestShown = 1;
const describeTime = (milliseconds: number) =>
  milliseconds < fastestShown ? 'less than 1 ms' : `${Math.round(milliseconds)} ms`;

/** Whether a network device, or a home machine without Tailscale, answers. */
export function NetworkCheck({ machine: { networkCheck } }: { machine: MachinePage }) {
  if (!networkCheck) return null;
  const { isUp, responseMs, pagePort, lastUpAt, problem, readAt } = networkCheck;
  const state = isUp === null ? 'Not known' : isUp ? 'Online' : 'Offline';
  const time = responseMs === null ? 'It does not answer a ping' : `It answers in ${describeTime(responseMs)}`;
  return (
    <section aria-label="Network check" className="mb-4">
      <h3 className="mt-0 mb-2 text-base font-semibold">Network check</h3>
      <p className="mb-1">
        {state}
        {isUp && `. ${time}`}
        {isUp &&
          (pagePort ? `. Its ${pagePort === httpsPort ? 'https' : 'http'} page answers` : '. No page of it answers')}
      </p>
      {problem && <p className="mb-1">{problem}.</p>}
      <p className="mb-0 text-text-secondary">
        Asked {readAt}
        {!isUp && lastUpAt && `. It answered last ${lastUpAt}`}
      </p>
    </section>
  );
}

/** Which ports of the home the internet reaches. Never its address, which nobody needs to see here. */
export function HomePorts({ machine: { id: machineId, homePorts } }: { machine: MachinePage }) {
  if (!homePorts) return null;
  const { openPorts, askedPorts, checkedAt, problem } = homePorts;
  return (
    <section aria-label="Open ports at home" className="mb-4">
      <h3 className="mt-0 mb-2 text-base font-semibold">Open ports at home</h3>
      {problem && (
        <Alert className="mb-2" type="warning" showIcon title={`The last look did not get to its end. ${problem}`} />
      )}
      {checkedAt && openPorts.length === 0 && (
        <p className="mb-1">None of the {askedPorts} usual ports answers at the public address of this home.</p>
      )}
      {openPorts.length > 0 && (
        <>
          <p className="mb-1">These ports answer at the public address of this home:</p>
          <ul className="mb-1 list-disc ps-5">
            {openPorts.map(({ port, since }) => (
              <li key={port}>
                Port {port}, first seen {since}
              </li>
            ))}
          </ul>
          <p className="mb-1">
            If you did not open them, look for forwarded ports and UPnP in the settings of your router. When your
            internet provider shares one address among its customers, they can belong to somebody else.
          </p>
          <p className="mb-1">
            Those that you did not accept yet are findings under{' '}
            <Link to="/machines/$machineId" params={{ machineId }} search={{ tab: 'checks' }}>
              Checks
            </Link>
            . Accept there what you opened on purpose.
          </p>
        </>
      )}
      <GuideLink to={guideLinks.openHomePorts}>Guide for the open ports at home</GuideLink>
      {checkedAt && (
        <p className="mt-1 mb-0 text-text-secondary">
          Looked from the central machine {checkedAt}. Fleet asks {askedPorts} ports, not all of them, and only over
          IPv4.
        </p>
      )}
    </section>
  );
}
