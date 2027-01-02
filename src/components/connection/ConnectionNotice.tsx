import { App, Button } from 'antd';
import { useEffect } from 'react';
import { addToSession } from '../notifications/sessionLog';
import { reloadForUpdate, useConnection, wasReloadedForUpdate, watchMissingFiles } from './connection';
import { isPageHeld, watchTypedFields } from './heldPage';

const awayKey = 'fleet-is-away';
const updatedKey = 'fleet-was-updated';
const refusedKey = 'fleet-refuses';
const checkMilliseconds = 1000;

/** On every page. Follows Fleet across a restart, and loads the page again when another build answers. */
export function ConnectionNotice() {
  const { notification } = App.useApp();
  const { isAway, otherBuild, refusal } = useConnection();

  useEffect(watchMissingFiles, []);
  useEffect(watchTypedFields, []);

  useEffect(() => {
    if (!wasReloadedForUpdate()) return;
    const title = 'Fleet is now running a different version';
    const description = 'This page has been reloaded. If you had just pressed a button, check whether it worked.';
    addToSession('info', `${title}. ${description}`, null);
    notification.info({ title, description });
  }, [notification]);

  useEffect(() => {
    if (!isAway) return undefined;
    notification.warning({
      key: awayKey,
      title: 'Fleet is restarting or cannot be reached',
      description: 'This page reconnects automatically.',
      duration: false,
      closable: false,
    });
    return () => notification.destroy(awayKey);
  }, [isAway, notification]);

  useEffect(() => {
    if (refusal === null) return undefined;
    notification.warning({
      key: refusedKey,
      title: 'You are no longer signed in to Fleet',
      description: `${refusal} The information on this page may be out of date.`,
      duration: false,
      closable: false,
      actions: (
        <Button type="primary" onClick={() => window.location.reload()}>
          Reload
        </Button>
      ),
    });
    return () => notification.destroy(refusedKey);
  }, [refusal, notification]);

  useEffect(() => {
    if (otherBuild === null || isAway) return undefined;
    // Not at once, so that the answer which brought the news can still close its form or open another page.
    const timer = setInterval(() => {
      if (!isPageHeld() && reloadForUpdate(otherBuild)) {
        clearInterval(timer);
        return;
      }
      notification.info({
        key: updatedKey,
        title: 'Fleet is now running a different version',
        description: isPageHeld()
          ? 'Reload to continue. Anything you have entered here but not saved will be lost.'
          : 'Reload to continue.',
        duration: false,
        closable: false,
        actions: (
          <Button type="primary" onClick={() => window.location.reload()}>
            Reload
          </Button>
        ),
      });
    }, checkMilliseconds);
    return () => {
      clearInterval(timer);
      notification.destroy(updatedKey);
    };
  }, [otherBuild, isAway, notification]);

  return null;
}
