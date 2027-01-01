import { Alert } from 'antd';
import type { ReactNode } from 'react';
import type { Components, ExtraProps } from 'react-markdown';
import { Command } from '../common/Command';
import { LinkedText } from '../common/LinkedText';
import { Markdown } from '../common/Markdown';
import { testedText, type NamedGuide } from './guides';
import { headingId, readGuideLink, type GuidePlace } from './readGuide';

interface GuideTextProps {
  guide: NamedGuide;
  /** Shows a link to another guide, which a page and a drawer open in different ways. */
  renderLink: (place: GuidePlace, text: ReactNode) => ReactNode;
}

type GuideNode = NonNullable<ExtraProps['node']>;

const textOf = (node: GuideNode): string =>
  node.children
    .map((child) => (child.type === 'text' ? child.value : 'children' in child ? textOf(child) : ''))
    .join('');

/** One guide with what is known about it. Its commands can be copied and say where to run them. */
export function GuideText({ guide, renderLink }: GuideTextProps) {
  const components: Components = {
    h2: ({ node, children }) => (
      <h2 id={node && headingId(textOf(node))} className="mt-6 text-base">
        {children}
      </h2>
    ),
    // The word after the language of a block, such as "sh On your computer".
    pre: ({ node }) => {
      const [code] = node?.children ?? [];
      if (code?.type !== 'element') return null;
      return <Command where={code.data?.meta ?? ''} text={textOf(code).trimEnd()} />;
    },
    // Guides write the names of pages in bold.
    strong: ({ node, children }) => (
      <strong>
        {node?.children.every(({ type }) => type === 'text') ? <LinkedText text={textOf(node)} /> : children}
      </strong>
    ),
    a: ({ href = '', children }) => {
      const place = readGuideLink(href, guide.name);
      return place ? (
        renderLink(place, children)
      ) : (
        <a href={href} target="_blank" rel="noreferrer">
          {children}
        </a>
      );
    },
  };
  return (
    <>
      {guide.unavailable && (
        <Alert type="warning" showIcon className="mb-4" title="Not available" description={guide.unavailable} />
      )}
      {!guide.unavailable && guide.tested === '' && (
        <Alert type="info" showIcon className="mb-4" title="Not tested yet. Nobody has followed this guide so far." />
      )}
      {guide.tested !== '' && (
        <p className="mt-0 mb-4 text-text-secondary">
          {testedText(guide)}. {guide.tested_limits}
        </p>
      )}
      <Markdown text={guide.text} components={components} />
    </>
  );
}
