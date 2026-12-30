import { Button, Drawer } from 'antd';
import { useState } from 'react';
import buyingGuideFile from '../../../guides/choosing-what-to-buy.md?raw';
import { Markdown } from '../common/Markdown';
import { readGuide } from './readGuide';

const guide = readGuide(buyingGuideFile);

/** Opens over the page, so that nobody has to leave what they are filling in. */
export function BuyingGuideButton() {
  const [isOpen, setIsOpen] = useState(false);
  return (
    <>
      <Button type="link" size="small" className="px-0" onClick={() => setIsOpen(true)}>
        Read the full buying guide
      </Button>
      <Drawer title={guide.title} open={isOpen} onClose={() => setIsOpen(false)} size="large">
        <Markdown text={guide.text} />
      </Drawer>
    </>
  );
}
