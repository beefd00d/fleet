import { useSuspenseQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { Button, Popconfirm } from 'antd';
import { useState } from 'react';
import { publicSshQuery, turnOffFirstLogin } from '../../functions/publicSsh';
import type { MachinePage } from '../../server/machines/readMachine';
import { listPorts, type FirstLogin as FirstLoginState, type PublicSsh as PublicSshState } from '../../shared';
import { CopyableText } from '../common/CopyableText';
import { LinkedText } from '../common/LinkedText';
import { useChange } from '../common/useChange';
import { GuideLink } from '../guides/GuideLink';
import { guideLinks } from '../guides/guideLinks';
import { ClosePublicSsh } from './ClosePublicSsh';

const stateTexts: Record<PublicSshState['state'], string> = {
  closed: 'SSH is closed to the internet',
  closed_unseen: 'The machine has closed SSH, but Fleet has not been able to confirm all of it from outside',
  open: 'SSH is open to the internet',
  unknown: 'Fleet does not know whether SSH is open to the internet.',
};

const openAtHomeText =
  'SSH is open on ports 22 and 5822. At home, the router usually blocks access from the internet, and SSH there is a way back in.';

/** Whether the internet reaches SSH on this machine, and the ways to change that. */
export function PublicSsh({ machine }: { machine: MachinePage }) {
  const { data: publicSsh } = useSuspenseQuery(publicSshQuery(machine.id));
  if (!publicSsh) return null;
  const { state, closedSince, checkedAt, problem, command, firstLogins, openPorts, finding } = publicSsh;
  const isClosed = state === 'closed' || state === 'closed_unseen';
  return (
    <section aria-label="Public SSH" className="mb-4">
      <h3 className="mt-0 mb-2 text-base font-semibold">Public SSH</h3>
      <p className="mb-2">
        {state === 'open' && machine.hosting === 'home' ? openAtHomeText : stateTexts[state]}
        {state === 'open' && machine.hosting !== 'home' && `, on ${listPorts(openPorts)}. Logging in needs a key.`}
        {isClosed && (closedSince ? `, since ${closedSince}.` : '.')}
        {checkedAt && <span className="text-text-secondary"> Last checked: {checkedAt}.</span>}
      </p>
      {finding && (
        <p className="mb-2">
          <LinkedText text={finding} />
        </p>
      )}
      {state === 'unknown' && !finding && !problem && (
        <p className="mb-2">
          Close it to find out. Settings that are already correct are not changed. If a job has tried this before, that
          job says what it found.
        </p>
      )}
      {!isClosed && (command ? <CentralCommand command={command} problem={problem} /> : null)}
      {!isClosed && !command && problem && (
        <p className="mb-2 text-text-secondary">
          <LinkedText text={problem} />.
        </p>
      )}
      {!command && !problem && (
        <ClosePublicSsh
          machine={machine}
          adminUser={publicSsh.adminUser}
          homeNetwork={publicSsh.homeNetwork}
          isClosed={isClosed}
        />
      )}
      {firstLogins.map((login) => (
        <FirstLogin key={login.username} machineId={machine.id} login={login} adminUser={publicSsh.adminUser} />
      ))}
    </section>
  );
}

/** Fleet cannot prove from its own machine that others still get in, so the owner's workstation does it. */
function CentralCommand({ command, problem }: { command: string; problem: string | null }) {
  return (
    <>
      <p className="mb-2">
        {problem && <LinkedText text={problem} />}. First close SSH on another machine from here, to see that it works.
        Then run this command on the workstation that installed Fleet, in the same folder:
      </p>
      <p className="mb-2">
        <CopyableText text={command} />
      </p>
      <p className="mb-2">
        If you installed Fleet with <code>--ssh-identity</code> or <code>--ssh-option</code>, add the same options
        again.
      </p>
      <p className="mb-2">
        If this machine is at home, first set <code>fleet_hosting: home</code> and <code>fleet_home_network</code> in{' '}
        <code>/etc/fleet/bootstrap.yml</code> on it. Without them, SSH from your home network is closed too.
      </p>
      <p className="mb-2 text-text-secondary">
        It tests a login over Tailscale before and after, and the machine undoes everything if that fails. The machine
        restarts once, so Fleet is unavailable for a few minutes. This page shows the result a few minutes later.
      </p>
      <GuideLink to={guideLinks.closeCentralSsh}>Guide to closing SSH on the Fleet host</GuideLink>
    </>
  );
}

interface FirstLoginProperties {
  machineId: string;
  login: FirstLoginState;
  adminUser: string | null;
}

/** The setup leaves this user alone, because turning off an account without being asked could lock the owner out. */
function FirstLogin({ machineId, login: { username, problem, commands }, adminUser }: FirstLoginProperties) {
  const change = useChange();
  const navigate = useNavigate();
  const [isStarting, setIsStarting] = useState(false);
  const turnOff = async () => {
    setIsStarting(true);
    const result = await change(() => turnOffFirstLogin({ data: { machineId, username } }), 'The job is in the queue');
    setIsStarting(false);
    if (result) await navigate({ to: '/jobs/$jobId', params: { jobId: result.jobId } });
  };
  if (!commands) {
    return (
      <section aria-label={`The user ${username}`} className="mt-4">
        <p className="mb-2">
          The setup started with the user <strong>{username}</strong>. It can still log in with its key and use sudo.
          Keep it for now: {problem}.
        </p>
      </section>
    );
  }
  return (
    <section aria-label={`The user ${username}`} className="mt-4">
      <p className="mb-2">
        The setup started with the user <strong>{username}</strong>. It can still log in with its key and use sudo. Once
        you have logged in as {adminUser} yourself, turn it off here, or with these commands on the machine. The second
        command ends its sessions and its own services:
      </p>
      <p className="mb-2">
        <CopyableText text={commands.turnOff} />
      </p>
      <p className="mb-2">
        <CopyableText text={commands.stopPrograms} />
      </p>
      <p className="mb-2 text-text-secondary">
        SFTP and port forwarding through Tailscale SSH remain possible for anyone your Tailscale policy lets log in as{' '}
        {username}. Only deleting the user ends that. To turn it back on: <code>{commands.turnOn}</code>. If its own
        services used to run without a login, also run: <code>{commands.turnLingeringOn}</code>
      </p>
      <p className="mb-2">
        <GuideLink to={guideLinks.firstLogin}>Guide to turning off this user</GuideLink>
      </p>
      <Popconfirm
        title={`Turn off ${username}?`}
        description={`Fleet first verifies that it can log in as ${adminUser}. The files of ${username} stay. Its sessions, programs and scheduled commands stop, but system services that run programs as ${username} keep running.`}
        okText={`Turn off ${username}`}
        cancelText="Keep it"
        onConfirm={() => void turnOff()}
      >
        <Button loading={isStarting}>Turn off {username}</Button>
      </Popconfirm>
    </section>
  );
}
