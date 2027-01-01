import { InfoCircleOutlined } from '@ant-design/icons';
import { Button, Drawer } from 'antd';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { findGuide } from './guides';
import { GuideText } from './GuideText';
import type { GuidePlace } from './readGuide';

type GuideLinkProps = { to: GuidePlace } & (
  | { children: ReactNode; iconLabel?: never }
  /** Shows an icon instead of a text, and this is its name. */
  | { iconLabel: string; children?: never }
);

/** Opens a guide over the page, so that nobody has to leave what they are filling in. */
export function GuideLink({ to, children, iconLabel }: GuideLinkProps) {
  const [place, setPlace] = useState(to);
  const [isOpen, setIsOpen] = useState(false);
  const guide = findGuide(place.guide);
  const open = () => {
    setPlace(to);
    setIsOpen(true);
  };
  return (
    <>
      {iconLabel === undefined ? (
        <Button type="link" size="small" className="h-auto px-0 text-start whitespace-normal" onClick={open}>
          {children}
        </Button>
      ) : (
        <Button
          type="text"
          icon={<InfoCircleOutlined />}
          aria-label={iconLabel}
          className="shrink-0 max-md:size-11"
          onClick={open}
        />
      )}
      <Drawer title={guide?.title} open={isOpen} onClose={() => setIsOpen(false)} size="large" destroyOnHidden>
        {guide && <OpenGuide key={`${place.guide} ${place.heading}`} place={place} onOpen={setPlace} />}
      </Drawer>
    </>
  );
}

function OpenGuide({ place, onOpen }: { place: GuidePlace; onOpen: (place: GuidePlace) => void }) {
  const content = useRef<HTMLDivElement>(null);
  const guide = findGuide(place.guide);
  useEffect(() => {
    // Looked for in here only, because the page below can have a part with the same id.
    const heading = place.heading && content.current?.querySelector(`#${place.heading}`);
    // The link that was pressed can be gone, and a keyboard or a screen reader would start again at the top of the page.
    content.current?.focus({ preventScroll: true });
    (heading || content.current)?.scrollIntoView({ block: 'start' });
  }, [place]);
  if (!guide) return null;
  return (
    // The space below lets a heading near the end of the guide come to the top too.
    <div ref={content} tabIndex={-1} className={`outline-none ${place.heading ? 'pb-[100dvh]' : ''}`}>
      <GuideText
        guide={guide}
        renderLink={(target, text) => (
          <Button type="link" className="h-auto p-0 whitespace-normal" onClick={() => onOpen(target)}>
            {text}
          </Button>
        )}
      />
    </div>
  );
}
