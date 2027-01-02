import { useSuspenseQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Alert, Popconfirm, Button } from 'antd';
import { trueNasQuery, trustCertificateOfTrueNas } from '../../../functions/trueNas';
import type { TrueNasPage } from '../../../server/trueNas/describeTrueNas';
import { trueNasSources } from '../../../shared';
import { LinkedText } from '../../common/LinkedText';
import { useChange } from '../../common/useChange';
import { GuideLink } from '../../guides/GuideLink';
import { guideLinks } from '../../guides/guideLinks';
import { TrueNasAccessForm } from './TrueNasAccessForm';
import { TrueNasDetails } from './TrueNasDetails';
import { TrueNasSetup } from './TrueNasSetup';

/** What Pulse, or TrueNAS itself, says about the system. Only the setup changes anything there. */
export function TrueNasTab({ machineId }: { machineId: string }) {
  const { data } = useSuspenseQuery(trueNasQuery(machineId));
  if (!data) return null;
  const { access, problem, reading, isReading } = data;
  return (
    <div className="flex flex-col gap-6 pt-2">
      {!reading && access.state === 'missing' && (
        <Alert
          type="info"
          showIcon
          title="Pulse does not read this TrueNAS system yet"
          description={
            <>
              Fleet shows its pools, disks and apps here as soon as Pulse reads it. Set it up below with a temporary
              key, or connect it in Pulse manually. If Pulse already has it, open the{' '}
              <Link to="/discovered">Discovered</Link> page and choose this machine.{' '}
              <GuideLink to={guideLinks.trueNasInPulse}>How to connect it manually</GuideLink>
            </>
          }
        />
      )}
      {problem && <Problem machineId={machineId} problem={problem} />}
      {!problem && !reading && access.state === 'set' && (
        <Alert
          type="info"
          showIcon
          title={isReading ? 'Fleet is reading TrueNAS' : 'Fleet reads TrueNAS within 5 minutes'}
        />
      )}
      {reading && !reading.isCurrent && (
        <Alert
          type="warning"
          showIcon
          title={`Outdated data, read by ${trueNasSources[reading.source]} ${reading.readAt}`}
        />
      )}
      {reading && <TrueNasDetails reading={reading} />}
      <TrueNasSetup machineId={machineId} addresses={data.addresses} isRead={reading !== null} />
      <TrueNasAccessForm machineId={machineId} page={data} />
    </div>
  );
}

function Problem({ machineId, problem }: { machineId: string; problem: NonNullable<TrueNasPage['problem']> }) {
  const { kind, text, failedAt, fingerprint } = problem;
  const change = useChange();
  const isCertificate = kind === 'certificate' && fingerprint !== null;
  return (
    <Alert
      type="warning"
      showIcon
      title={isCertificate ? 'Review the TrueNAS certificate' : 'Fleet cannot read TrueNAS'}
      description={
        <>
          <p className="mt-0 mb-2 break-words">
            <LinkedText text={text} />.
          </p>
          {isCertificate && (
            <>
              <p className="mt-0 mb-1">Its fingerprint (SHA-256):</p>
              <code className="mb-2 block break-all">{fingerprint}</code>
              <p className="mt-0 mb-2">
                <GuideLink to={guideLinks.trueNasCertificate}>Where to find the fingerprint</GuideLink>
              </p>
              <Popconfirm
                title="Is this the fingerprint that TrueNAS shows?"
                description="Fleet only sends the API key to the system that has this certificate."
                okText="Trust it"
                onConfirm={() =>
                  void change(
                    () => trustCertificateOfTrueNas({ data: { machineId, fingerprint } }),
                    'Saved. Fleet reads TrueNAS within a minute',
                  )
                }
              >
                <Button type="primary">Trust this certificate</Button>
              </Popconfirm>
            </>
          )}
          <p className="mt-2 mb-0 text-text-secondary">Last tried {failedAt}</p>
        </>
      }
    />
  );
}
