import { PageContainer } from '@ant-design/pro-components';
import { useSuspenseQuery } from '@tanstack/react-query';
import { createFileRoute, Link } from '@tanstack/react-router';
import { Alert } from 'antd';
import { useState } from 'react';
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
      queryClient.query({ ...domainsQuery(), staleTime: Infinity }),
      queryClient.query({ ...pointTargetsQuery(), staleTime: Infinity }),
    ]),
  component: Point,
});

function Point() {
  const { record } = Route.useSearch();
  return <PointPage key={record ?? ''} />;
}

function PointPage() {
  const { record, from, ...suggested } = Route.useSearch();
  const { data: list } = useSuspenseQuery(domainsQuery());
  const { data: targets } = useSuspenseQuery(pointTargetsQuery());
  const domains = list.domains.filter(({ managed }) => managed);
  const [present] = domains.flatMap((domain) =>
    domain.names
      .filter(({ records }) => records.some(({ id }) => id === record))
      .map((entry) => ({ domainId: domain.id, entry })),
  );
  const found = present?.entry.owner === 'fleet' && !present.entry.isMachineName ? present : undefined;
  // A form that is open stays when its name goes away, so that what was entered is not lost.
  const [opened] = useState(found);
  const edited = found ?? opened;
  const isGone = record !== undefined && !found;
  return (
    <PageContainer
      title={<span className="break-all">{edited ? `Edit ${edited.entry.name}` : 'Point a name at a machine'}</span>}
      content={
        <Link to="/domains" search={{ domains: from }}>
          Back to Domains
        </Link>
      }
    >
      {isGone && edited && (
        <Alert
          className="mb-4"
          type="warning"
          showIcon
          title="This name has been deleted in the meantime, or can no longer be edited here"
          description="This form cannot be saved. Your input is still here, so you can copy it."
        />
      )}
      {isGone && !edited ? (
        <p>This name is no longer in Fleet, or cannot be edited here.</p>
      ) : domains.length === 0 && !edited ? (
        <p>
          Fleet does not manage any domains yet. Turn on <strong>Managed</strong> for a domain on the{' '}
          <Link to="/domains" search={{ tab: 'domains' }}>
            Domains{' '}
          </Link>{' '}
          tab.
        </p>
      ) : (
        <PointName domains={domains} edited={edited ?? null} targets={targets} suggested={suggested} />
      )}
    </PageContainer>
  );
}
