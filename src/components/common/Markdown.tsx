import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';

const plugins = [remarkGfm];

/** Safe for text from anywhere: HTML in it is not used, and links can only be ordinary ones. */
export function Markdown({ text, components }: { text: string; components?: Components }) {
  return (
    <div className="markdown">
      <ReactMarkdown remarkPlugins={plugins} {...(components && { components })}>
        {text}
      </ReactMarkdown>
    </div>
  );
}
