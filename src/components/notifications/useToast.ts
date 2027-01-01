import { App } from 'antd';
import { addToSession } from './sessionLog';

/** A problem has to be read, and a success shows on the page too. */
const problemSeconds = 10;
let lastKey = 0;
let successKey = 0;

/** Short messages over the page. Each one is also in the panel **Notifications** until the page is loaded again. */
export function useToast() {
  const { message } = App.useApp();
  const showProblem = (kind: 'warning' | 'error') => (text: string) => {
    addToSession(kind, text);
    lastKey += 1;
    const key = lastKey;
    // On a phone it can cover the title bar.
    message[kind]({ key, content: text, duration: problemSeconds, onClick: () => message.destroy(key) });
  };
  return {
    success: (text: string) => {
      addToSession('success', text);
      // The last one makes room, so that quick changes do not pile up. Not with the same key again: antd would keep the time of the old
      // message, and the new one could vanish at once.
      message.destroy(successKey);
      lastKey += 1;
      successKey = lastKey;
      message.success({ key: successKey, content: text });
    },
    /** A success that says more than that it worked. No other one takes its place. */
    longSuccess: (text: string, seconds: number) => {
      addToSession('success', text);
      message.success(text, seconds);
    },
    warning: showProblem('warning'),
    error: showProblem('error'),
  };
}
