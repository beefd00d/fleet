import { Link } from '@tanstack/react-router';
import { createContext, useContext, type MouseEvent } from 'react';
import { splitPageReferences, type PageReference } from '../../shared';

/** The ID of the machine that the texts inside are about. Without it, a tab that a text names stays text. */
export const MachineOfTexts = createContext<string | null>(null);

interface LinkedTextProps {
  text: string;
  /** Closes the dialog that shows the text, because it would cover a tab of the same page. */
  onFollow?: () => void;
}

/**
 * A text of Fleet, in which each page that it names is a link. Everything else stays text, whatever is in it: see
 * `src/shared/pageReferences.ts` for what counts as the name of a page.
 */
export function LinkedText({ text, onFollow }: LinkedTextProps) {
  const machineId = useContext(MachineOfTexts);
  const follow = ({ ctrlKey, metaKey, shiftKey, altKey }: MouseEvent) => {
    // The page then opens somewhere else, and the dialog is not in its way.
    if (!ctrlKey && !metaKey && !shiftKey && !altKey) onFollow?.();
  };
  return splitPageReferences(text).map(({ text: part, reference }, index) => {
    // Two parts can read the same.
    const key = `${index} ${part}`;
    return reference ? (
      <ReferenceLink key={key} text={part} reference={reference} machineId={machineId} onClick={follow} />
    ) : (
      part
    );
  });
}

interface ReferenceLinkProps {
  text: string;
  reference: PageReference;
  machineId: string | null;
  onClick: (event: MouseEvent) => void;
}

function ReferenceLink({ text, reference, machineId, onClick }: ReferenceLinkProps) {
  if ('path' in reference) {
    return (
      <Link to={reference.path} onClick={onClick}>
        {text}
      </Link>
    );
  }
  if (machineId === null) return text;
  return (
    <Link to="/machines/$machineId" params={{ machineId }} search={{ tab: reference.tab }} onClick={onClick}>
      {text}
    </Link>
  );
}
