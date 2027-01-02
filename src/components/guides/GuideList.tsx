import { Link } from '@tanstack/react-router';
import { Button, Card, Empty, Input, Tag } from 'antd';
import { useState } from 'react';
import { guides, joinGuides, searchGuides, testedText } from './guides';

const downloadName = 'fleet-guides.md';

function download() {
  const address = URL.createObjectURL(new Blob([joinGuides()], { type: 'text/markdown' }));
  const link = document.createElement('a');
  link.href = address;
  link.download = downloadName;
  link.click();
  URL.revokeObjectURL(address);
}

/** All guides, with a search in their titles and texts. */
export function GuideList() {
  const [search, setSearch] = useState('');
  const found = searchGuides(search);
  return (
    <Card>
      <div className="mb-4 flex flex-wrap gap-2">
        <Input
          type="search"
          aria-label="Search the guides"
          placeholder={`Search ${guides.length} guides`}
          className="max-w-md"
          allowClear
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
        <Button onClick={download}>Download all guides</Button>
      </div>
      {found.length === 0 ? (
        <Empty description="No guides contain all of these words" />
      ) : (
        <ul className="m-0 flex list-none flex-col gap-3 p-0" aria-label="Guides">
          {found.map((guide) => (
            <li key={guide.name} className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
              <Link to="/guides/$guide" params={{ guide: guide.name }}>
                {guide.title}
              </Link>
              {guide.unavailable ? (
                <Tag color="warning">Not available</Tag>
              ) : (
                <span className="text-text-secondary">{testedText(guide)}</span>
              )}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
