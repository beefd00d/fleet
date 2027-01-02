import { useQuery, useQueryErrorResetBoundary, useSuspenseQuery } from '@tanstack/react-query';
import { CatchBoundary, Link } from '@tanstack/react-router';
import { Alert, Button, Popconfirm, Space } from 'antd';
import { suggestLocationForAddress } from '../../functions/locations';
import { confirmFingerprintOfSftp, readFingerprintOfSftp, sftpQuery, testLoginToSftp } from '../../functions/sftp';
import type { SftpStorage } from '../../server/sftp/describeSftp';
import { LinkedText } from '../common/LinkedText';
import { useChange } from '../common/useChange';
import { GuideLink } from '../guides/GuideLink';
import { guideLinks } from '../guides/guideLinks';
import { DetectedLocation } from '../locations/DetectedLocation';
import { RemoveLogin, SftpAccessForm } from './SftpAccessForm';
import { StorageDetails } from './StorageDetails';
import { WatchedFolders } from './WatchedFolders';

/** The login to SFTP storage, and what Fleet sees there. Fleet never changes anything on it. */
export const StorageTab = ({ machineId }: { machineId: string }) => (
  <CatchBoundary
    getResetKey={() => machineId}
    errorComponent={({ reset }) => <UnreadableStorage machineId={machineId} onRetry={reset} />}
  >
    <Storage machineId={machineId} />
  </CatchBoundary>
);

/** What is shown there comes from the storage. So the way to remove it must not need that it can be shown. */
function UnreadableStorage({ machineId, onRetry }: { machineId: string; onRetry: () => void }) {
  const { reset } = useQueryErrorResetBoundary();
  const tryAgain = () => {
    reset();
    onRetry();
  };
  return (
    <Alert
      className="mt-2"
      type="error"
      showIcon
      title="Fleet cannot show this storage"
      description={
        <>
          <p className="mt-0 mb-2">
            Only if trying again does not help, remove the login and enter it again. This also removes the watched
            folders from Fleet.
          </p>
          <Space wrap>
            <Button onClick={tryAgain}>Try again</Button>
            <RemoveLogin machineId={machineId} onRemoved={tryAgain} />
          </Space>
        </>
      }
    />
  );
}

function Storage({ machineId }: { machineId: string }) {
  const { data } = useSuspenseQuery(sftpQuery(machineId));
  if (!data) return null;
  const { storage, publicKeys } = data;
  return (
    <div className="flex flex-col gap-6 pt-2">
      {storage ? (
        <>
          <LoginState machineId={machineId} storage={storage} />
          <StorageDetails machineId={machineId} storage={storage} />
          <WatchedFolders machineId={machineId} storage={storage} />
        </>
      ) : (
        <p className="m-0">
          Fleet logs in to check that the storage responds, how full it is, and that new backups arrive. It only reads,
          and never changes or deletes a file. <GuideLink to={guideLinks.sftpStorage}>How to get a login</GuideLink>
        </p>
      )}
      <SftpAccessForm machineId={machineId} access={storage?.access ?? null} publicKeys={publicKeys} />
    </div>
  );
}

interface LoginStateProps {
  machineId: string;
  storage: SftpStorage;
}

/** What the owner has to do now, or that the login works. */
function LoginState({ machineId, storage }: LoginStateProps) {
  const { job, status, shownFingerprint, fingerprint, problem, lastLogin, isPasswordMissing } = storage;
  const change = useChange();
  const test = (
    <Button
      disabled={job?.isActive}
      onClick={() => void change(() => testLoginToSftp({ data: { machineId } }), 'Fleet is logging in')}
    >
      Test again
    </Button>
  );
  const readFingerprint = (
    <Button
      disabled={job?.isActive}
      onClick={() =>
        void change(() => readFingerprintOfSftp({ data: { machineId } }), 'Fleet is contacting the storage')
      }
    >
      Read the fingerprint again
    </Button>
  );
  if (job?.isActive) {
    return (
      <Alert
        type="info"
        showIcon
        title={job.isTest ? 'Fleet is logging in' : 'Fleet is reading the storage fingerprint'}
        action={<JobLink jobId={job.id} />}
      />
    );
  }
  if (isPasswordMissing) {
    return <Alert type="error" showIcon title="Fleet cannot decrypt the password. Enter the login again below" />;
  }
  if (shownFingerprint && shownFingerprint !== fingerprint) {
    return <Fingerprint machineId={machineId} storage={storage} shownFingerprint={shownFingerprint} />;
  }
  if (!fingerprint) {
    return (
      <Alert
        type="warning"
        showIcon
        title="Fleet does not know the storage fingerprint yet"
        description={
          <>
            {job?.problem && (
              <p className="mt-0 mb-2 wrap-anywhere">
                <LinkedText text={job.problem} />.
              </p>
            )}
            <Space wrap>
              {readFingerprint}
              {job && <JobLink jobId={job.id} />}
            </Space>
          </>
        }
      />
    );
  }
  if (problem) {
    const isChanged = status === 'host_key_changed';
    return (
      <Alert
        type={status === 'unreachable' ? 'warning' : 'error'}
        showIcon
        title={
          isChanged
            ? 'The storage fingerprint changed'
            : status === 'refused'
              ? 'The storage refused the login'
              : status === 'unreachable'
                ? 'The storage does not respond'
                : 'Fleet cannot read the storage'
        }
        description={
          <>
            <p className="mt-0 mb-2 wrap-anywhere">
              <LinkedText text={problem.text} />.
            </p>
            {isChanged && (
              <p className="mt-0 mb-2">
                Fleet sent neither the password nor the key, and no longer logs in automatically. Ask the provider
                whether the server was replaced. Then read the fingerprint again and compare it.
              </p>
            )}
            {isChanged && !job?.isTest && job?.problem && (
              <p className="mt-0 mb-2 wrap-anywhere">
                The fingerprint could not be read: <LinkedText text={job.problem} />.
              </p>
            )}
            {status === 'refused' && (
              <p className="mt-0 mb-2">
                Fleet does not try again automatically, because a provider can lock an account after too many refused
                logins. Check the login at the provider first.
              </p>
            )}
            <Space wrap>
              {isChanged && readFingerprint}
              {test}
            </Space>
            <p className="mt-2 mb-0 text-text-secondary">
              Last tried {problem.at}
              {lastLogin && `, last success ${lastLogin.at}`}
            </p>
          </>
        }
      />
    );
  }
  if (!lastLogin) {
    return <Alert type="warning" showIcon title="The login has not been tested yet" action={test} />;
  }
  return <Alert type="success" showIcon title={`The login works, last tested ${lastLogin.at}`} action={test} />;
}

const JobLink = ({ jobId }: { jobId: string }) => (
  <Link to="/jobs/$jobId" params={{ jobId }}>
    Show the job
  </Link>
);

function Fingerprint({ machineId, storage, shownFingerprint }: LoginStateProps & { shownFingerprint: string }) {
  const { fingerprint, place } = storage;
  const change = useChange();
  const confirm = () =>
    void change(
      () => confirmFingerprintOfSftp({ data: { machineId, fingerprint: shownFingerprint } }),
      'Saved. Fleet is logging in',
    );
  return (
    <Alert
      type="warning"
      showIcon
      title={fingerprint ? 'Compare the new fingerprint' : 'Compare the storage fingerprint'}
      description={
        <>
          <p className="mt-0 mb-1">The storage shows:</p>
          <code className="mb-2 block break-all">{shownFingerprint}</code>
          {fingerprint && (
            <>
              <p className="mt-0 mb-1">You previously confirmed:</p>
              <code className="mb-2 block break-all">{fingerprint}</code>
            </>
          )}
          <p className="mt-0 mb-2">
            The provider shows its fingerprint in its panel or help pages. Fleet sends the password or key only to a
            server with this fingerprint.{' '}
            <GuideLink to={guideLinks.sftpStorage}>Where to find the fingerprint</GuideLink>
          </p>
          {place?.address && <Place address={place.address} locationId={place.locationId} />}
          <Popconfirm
            title="Does it match the one from the provider?"
            description="Fleet then logs in there."
            okText="Yes, it matches"
            onConfirm={confirm}
          >
            <Button type="primary">Confirm the fingerprint</Button>
          </Popconfirm>
        </>
      }
    />
  );
}

function Place({ address, locationId }: { address: string; locationId: string | null }) {
  const chosenLocationId = locationId ?? undefined;
  const { data, isLoading } = useQuery({
    queryKey: ['locations', 'suggestion', address, chosenLocationId, 'saved'],
    queryFn: () => suggestLocationForAddress({ data: { address, chosenLocationId, savedOnly: true } }),
    retry: false,
  });
  return <DetectedLocation suggestion={data ?? null} isLoading={isLoading} disagreement={data?.disagreement ?? null} />;
}
