import { PageContainer } from '@ant-design/pro-components';
import { useSuspenseQuery } from '@tanstack/react-query';
import { createFileRoute, Link } from '@tanstack/react-router';
import { z } from 'zod';
import { PointName } from '../../components/domains/PointName';
import { domainsQuery, pointTargetsQuery } from '../../functions/domains';
import { idSchema, reachKindSchema } from '../../shared';

const searchSchema = z.object({
  /** A record of the name to edit. Without it the page is for a new name. */
  record: idSchema.optional().catch(undefined),
  /** The domains that the page before was limited to. */
  from: z.string().optional().catch(undefined),
  /** Suggestions for a new name. */
  domain: z.string().optional().catch(undefined),
  name: z.string().optional().catch(undefined),
  machine: idSchema.optional().catch(undefined),
  reach: reachKindSchema.optional().catch(undefined),
});

export const Route = createFileRoute('/domains/point')({
  validateSearch: searchSchema,
  loader: ({ context: { queryClient } }) =>
    Promise.all([
      queryClient.query({ ...domainsQuery(), staleTime: 'static' }),
      queryClient.query({ ...pointTargetsQuery(), staleTime: 'static' }),
    ]),
  component: Point,
});

function Point() {
  const { record, from, ...suggested } = Route.useSearch();
  const { data: list } = useSuspenseQuery(domainsQuery());
  const { data: targets } = useSuspenseQuery(pointTargetsQuery());
  const domains = list.domains.filter(({ managed }) => managed);
  const [edited] = domains.flatMap((domain) =>
    domain.names
      .filter(({ records }) => records.some(({ id }) => id === record))
      .map((entry) => ({ domainId: domain.id, entry })),
  );
  const isGone = record !== undefined && (edited?.entry.owner !== 'fleet' || edited.entry.isMachineName);
  return (
    <PageContainer
      title={<span className="break-all">{edited ? `Edit ${edited.entry.name}` : 'Point a name at a machine'}</span>}
      content={
        <Link to="/domains" search={{ domains: from }}>
          Back to Domains
        </Link>
      }
    >
      {isGone ? (
        <p>This name is not in Fleet any more, or cannot be edited here.</p>
      ) : domains.length === 0 ? (
        <p>
          Fleet manages no domain yet. Turn on <strong>Managed</strong> for one under{' '}
          <Link to="/domains" search={{ tab: 'domains' }}>
            Domains
          </Link>
          .
        </p>
      ) : (
        <PointName
          key={record ?? ''}
          domains={domains}
          edited={edited ?? null}
          targets={targets}
          suggested={suggested}
        />
      )}
    </PageContainer>
  );
}
