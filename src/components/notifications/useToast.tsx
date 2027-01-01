import { App } from 'antd';
import { useContext } from 'react';
import { LinkedText, MachineOfTexts } from '../common/LinkedText';
import { addToSession } from './sessionLog';

/** A problem has to be read, and a success shows on the page too. */
const problemSeconds = 10;
let lastKey = 0;
let successKey = 0;

/**
 * Short messages over the page. Each one is also in the panel **Notifications** until the page is loaded again.
 * `onFollow` runs when the owner follows a link in a problem, to close the dialog that it is about.
 */
export function useToast({ onFollow }: { onFollow?: () => void } = {}) {
  const { message } = App.useApp();
  const machineId = useContext(MachineOfTexts);
  const showProblem = (kind: 'warning' | 'error') => (text: string) => {
    addToSession(kind, text, machineId);
    lastKey += 1;
    const key = lastKey;
    message[kind]({
      key,
      content: (
        // A message is drawn outside the page, so it has to be told.
        <MachineOfTexts value={machineId}>
          <LinkedText text={text} onFollow={onFollow} />
        </MachineOfTexts>
      ),
      duration: problemSeconds,
      // On a phone it can cover the title bar.
      onClick: () => message.destroy(key),
    });
  };
  return {
    success: (text: string) => {
      addToSession('success', text, machineId);
      // The last one makes room, so that quick changes do not pile up. Not with the same key again: antd would keep the time of the old
      // message, and the new one could vanish at once.
      message.destroy(successKey);
      lastKey += 1;
      successKey = lastKey;
      message.success({ key: successKey, content: text });
    },
    /** A success that says more than that it worked. No other one takes its place. */
    longSuccess: (text: string, seconds: number) => {
      addToSession('success', text, machineId);
      message.success(text, seconds);
    },
    warning: showProblem('warning'),
    error: showProblem('error'),
  };
}
