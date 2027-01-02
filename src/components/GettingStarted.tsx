import { useSuspenseQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Button, Card, Tag } from 'antd';
import { useState } from 'react';
import { gettingStartedQuery, skipItem, unskipItem } from '../functions/gettingStarted';
import type { GettingStartedItem } from '../server/setup/gettingStarted';
import { LinkedText } from './common/LinkedText';
import { useChange } from './common/useChange';
import { GuideLink } from './guides/GuideLink';
import { guideLinks } from './guides/guideLinks';

const stateTags: Record<GettingStartedItem['state'], { color: string; text: string }> = {
  missing: { color: 'default', text: 'Not set up' },
  untested: { color: 'warning', text: 'Not tested yet' },
  failing: { color: 'error', text: 'Not working' },
  withheld: { color: 'warning', text: 'Last signal not sent' },
};

/** What is not set up yet, with a link to the page where it is entered. Gone as soon as nothing is left but what Fleet works without. */
export function GettingStarted() {
  const { data: items } = useSuspenseQuery(gettingStartedQuery());
  const open = items.filter(({ isSkipped }) => !isSkipped);
  const skipped = items.filter(({ isSkipped }) => isSkipped);
  if (open.every(({ isOptional, state }) => isOptional && state === 'missing')) return null;
  return (
    <Card
      size="small"
      className="mb-4"
      title="Getting started"
      data-testid="getting-started"
      extra={<GuideLink to={guideLinks.gettingStarted}>Guide</GuideLink>}
    >
      <ul className="m-0 flex list-none flex-col gap-3 p-0" aria-label="Not set up yet">
        {open.map((item) => (
          <ItemLine key={item.key} item={item} />
        ))}
      </ul>
      {skipped.length > 0 && <SkippedItems items={skipped} />}
    </Card>
  );
}

function SkippedItems({ items }: { items: GettingStartedItem[] }) {
  const [isShown, setIsShown] = useState(false);
  return (
    <>
      <Button
        type="link"
        size="small"
        className="mt-2 px-0"
        aria-expanded={isShown}
        onClick={() => setIsShown(!isShown)}
      >
        {isShown ? 'Hide skipped' : 'Show skipped'}
      </Button>
      {isShown && (
        <ul className="m-0 mt-2 flex list-none flex-col gap-3 p-0" aria-label="Skipped">
          {items.map((item) => (
            <ItemLine key={item.key} item={item} />
          ))}
        </ul>
      )}
    </>
  );
}

function ItemLine({ item: { key, title, purpose, page, state, problem, isSkipped } }: { item: GettingStartedItem }) {
  const change = useChange();
  const [isSaving, setIsSaving] = useState(false);
  const turn = async () => {
    setIsSaving(true);
    await change(() => (isSkipped ? unskipItem : skipItem)({ data: { key } }));
    setIsSaving(false);
  };
  return (
    <li className="flex items-start justify-between gap-x-4">
      <div className="min-w-0">
        <span className="flex flex-wrap items-baseline gap-x-2">
          <Link to={page.to} hash={page.hash} className="font-medium">
            {title}
          </Link>
          <Tag color={stateTags[state].color} className="me-0">
            {stateTags[state].text}
          </Tag>
        </span>
        <span className="text-text-secondary">{purpose}</span>
        {problem && (
          <div>
            <LinkedText text={problem} />
          </div>
        )}
      </div>
      <Button
        size="small"
        loading={isSaving}
        aria-label={isSkipped ? `Bring back ${title}` : `Skip ${title}`}
        onClick={() => void turn()}
      >
        {isSkipped ? 'Bring back' : 'Skip'}
      </Button>
    </li>
  );
}
