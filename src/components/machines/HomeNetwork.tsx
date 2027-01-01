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
  const state = isUp === null ? 'Unknown' : isUp ? 'Online' : 'Offline';
  const time = responseMs === null ? 'It does not respond to ping' : `It responds in ${describeTime(responseMs)}`;
  return (
    <section aria-label="Network check" className="mb-4">
      <h3 className="mt-0 mb-2 text-base font-semibold">Network check</h3>
      <p className="mb-1">
        {state}
        {isUp && `. ${time}`}
        {isUp &&
          (pagePort
            ? `. Its ${pagePort === httpsPort ? 'https' : 'http'} page responds`
            : '. It has no web page that responds')}
      </p>
      {problem && <p className="mb-1">{problem}.</p>}
      <p className="mb-0 text-text-secondary">
        Checked {readAt} {!isUp && lastUpAt && `. Last response ${lastUpAt}`}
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
        <Alert className="mb-2" type="warning" showIcon title={`The last check did not finish. ${problem}`} />
      )}
      {checkedAt && openPorts.length === 0 && (
        <p className="mb-1">
          None of the {askedPorts} commonly used ports responds at the public address of this home.
        </p>
      )}
      {openPorts.length > 0 && (
        <>
          <p className="mb-1">These ports respond at the public address of this home:</p>
          <ul className="mb-1 list-disc ps-5">
            {openPorts.map(({ port, since }) => (
              <li key={port}>
                Port {port}, first seen {since}
              </li>
            ))}
          </ul>
          <p className="mb-1">
            If you did not open them, look for port forwarding and UPnP in your router settings. If your internet
            provider shares one address among several customers (CGNAT), they can belong to someone else.
          </p>
          <p className="mb-1">
            Ports that you have not accepted yet are findings on the{' '}
            <Link to="/machines/$machineId" params={{ machineId }} search={{ tab: 'checks' }}>
              Checks
            </Link>{' '}
            tab. Accept the ones you opened on purpose there.
          </p>
        </>
      )}
      <GuideLink to={guideLinks.openHomePorts}>Guide to open ports at home</GuideLink>
      {checkedAt && (
        <p className="mt-1 mb-0 text-text-secondary">
          Checked from the Fleet host {checkedAt}. Fleet tries {askedPorts} ports, not all of them, and only over IPv4.
        </p>
      )}
    </section>
  );
}
