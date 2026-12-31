import { PageContainer } from '@ant-design/pro-components';
import { useSuspenseQuery } from '@tanstack/react-query';
import { createFileRoute, Link, notFound } from '@tanstack/react-router';
import { z } from 'zod';
import { PointName } from '../../components/domains/PointName';
import { domainQuery, pointTargetsQuery } from '../../functions/domains';
import { domainNameSchema, idSchema, reachKindSchema } from '../../shared';

const searchSchema = z.object({
  /** A record of the name to edit. Without it the page is for a new name. */
  record: idSchema.optional().catch(undefined),
  /** Suggestions for a new name. */
  name: z.string().optional().catch(undefined),
  machine: idSchema.optional().catch(undefined),
  reach: reachKindSchema.optional().catch(undefined),
});

export const Route = createFileRoute('/domains/$name_/point')({
  validateSearch: searchSchema,
  loader: async ({ context: { queryClient }, params: { name } }) => {
    if (!domainNameSchema.safeParse({ name }).success) throw notFound();
    const [domain] = await Promise.all([
      queryClient.query({ ...domainQuery(name), staleTime: 'static' }),
      queryClient.query({ ...pointTargetsQuery(), staleTime: 'static' }),
    ]);
    if (!domain?.managed) throw notFound();
  },
  component: Point,
});

function Point() {
  const { name: domainName } = Route.useParams();
  const { record, ...suggested } = Route.useSearch();
  const { data: domain } = useSuspenseQuery(domainQuery(domainName));
  const { data: targets } = useSuspenseQuery(pointTargetsQuery());
  if (!domain) return null;
  const entry = domain.names.find(({ records }) => records.some(({ id }) => id === record));
  const isGone = record !== undefined && (entry?.owner !== 'fleet' || entry.isMachineName);
  return (
    <PageContainer
      title={<span className="break-all">{entry ? `Edit ${entry.name}` : 'Point a name at a machine'}</span>}
      content={
        <Link to="/domains/$name" params={{ name: domainName }}>
          Back to {domainName}
        </Link>
      }
    >
      {isGone ? (
        <p>This name is not in Fleet any more, or cannot be edited here.</p>
      ) : (
        <PointName key={record ?? ''} domain={domain} entry={entry ?? null} targets={targets} suggested={suggested} />
      )}
    </PageContainer>
  );
}
