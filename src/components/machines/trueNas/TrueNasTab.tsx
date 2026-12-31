import { useSuspenseQuery } from '@tanstack/react-query';
import { Alert, Popconfirm, Button } from 'antd';
import { trueNasQuery, trustCertificateOfTrueNas } from '../../../functions/trueNas';
import type { TrueNasPage } from '../../../server/trueNas/describeTrueNas';
import { useChange } from '../../common/useChange';
import { GuideLink } from '../../guides/GuideLink';
import { guideLinks } from '../../guides/guideLinks';
import { TrueNasAccessForm } from './TrueNasAccessForm';
import { TrueNasDetails } from './TrueNasDetails';

/** What TrueNAS says about itself, and the key that Fleet asks it with. Nothing here changes anything there. */
export function TrueNasTab({ machineId }: { machineId: string }) {
  const { data } = useSuspenseQuery(trueNasQuery(machineId));
  if (!data) return null;
  const { access, problem, reading, isReading } = data;
  return (
    <div className="flex flex-col gap-6 pt-2">
      {access.state === 'missing' && (
        <p className="m-0">
          Fleet only watches this system. It needs an API key of a user who may only look.{' '}
          <GuideLink to={guideLinks.trueNasKey}>How to make the key</GuideLink>
        </p>
      )}
      {problem && <Problem machineId={machineId} problem={problem} />}
      {!problem && !reading && access.state === 'set' && (
        <Alert
          type="info"
          showIcon
          title={isReading ? 'Fleet asks TrueNAS now' : 'Fleet asks TrueNAS within 5 minutes'}
        />
      )}
      {reading && !reading.isCurrent && (
        <Alert type="warning" showIcon title={`Old data, read from TrueNAS ${reading.readAt}`} />
      )}
      {reading && <TrueNasDetails reading={reading} />}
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
      title={isCertificate ? 'The certificate of TrueNAS needs your look' : 'Fleet cannot read TrueNAS'}
      description={
        <>
          <p className="mt-0 mb-2 break-words">{text}.</p>
          {isCertificate && (
            <>
              <p className="mt-0 mb-1">Its fingerprint (SHA-256):</p>
              <code className="mb-2 block break-all">{fingerprint}</code>
              <p className="mt-0 mb-2">
                <GuideLink to={guideLinks.trueNasCertificate}>Where to compare it</GuideLink>
              </p>
              <Popconfirm
                title="Is this the fingerprint that TrueNAS shows?"
                description="Fleet sends the API key to whoever has this certificate."
                okText="Trust it"
                onConfirm={() =>
                  void change(
                    () => trustCertificateOfTrueNas({ data: { machineId, fingerprint } }),
                    'Saved. Fleet asks TrueNAS within a minute',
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
