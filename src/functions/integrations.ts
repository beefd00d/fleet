import { queryOptions } from '@tanstack/react-query';
import { createServerFn } from '@tanstack/react-start';
import { getDatabase } from '../server/database';
import { formatMoment } from '../server/formatMoment';
import {
  readHeartbeatAccess,
  removeHeartbeat,
  saveHeartbeat,
  testHeartbeat,
} from '../server/integrations/heartbeatAccess';
import {
  readPorkbunAccess,
  removePorkbunKeys,
  savePorkbunKeys,
  testPorkbunKeys,
} from '../server/integrations/porkbunAccess';
import {
  readTailscaleAccess,
  removeTailscaleClient,
  saveTailscaleClient,
  testTailscaleClient,
} from '../server/integrations/tailscaleAccess';
import { getWebSettings } from '../server/settings';
import { actorOf } from '../server/signIn/actorOf';
import { noInputSchema, porkbunKeysSchema, saveHeartbeatSchema, tailscaleClientSchema } from '../shared';
import { refreshMilliseconds } from './monitoring';

export const fetchPorkbunAccess = createServerFn({ method: 'GET' })
  .validator(noInputSchema)
  .handler(() => {
    return withShownMoment(readPorkbunAccess(getDatabase(), getWebSettings()));
  });

const withShownMoment = <Check extends { checkedAt: string }, Access extends { check: Check | null }>(
  access: Access,
) => ({
  ...access,
  check: access.check && { ...access.check, checkedAt: formatMoment(new Date(access.check.checkedAt)) },
});

export const porkbunQuery = () =>
  queryOptions({ queryKey: ['integrations', 'porkbun'], queryFn: () => fetchPorkbunAccess() });

export const saveKeysOfPorkbun = createServerFn({ method: 'POST' })
  .validator(porkbunKeysSchema)
  .handler(({ data, context }) => savePorkbunKeys(getDatabase(), getWebSettings(), data, actorOf(context)));

export const testKeysOfPorkbun = createServerFn({ method: 'POST' })
  .validator(noInputSchema)
  .handler(() => testPorkbunKeys(getDatabase(), getWebSettings()));

export const removeKeysOfPorkbun = createServerFn({ method: 'POST' })
  .validator(noInputSchema)
  .handler(({ context }) => removePorkbunKeys(getDatabase(), getWebSettings(), actorOf(context)));

/** Never has the secret. */
export const fetchTailscaleAccess = createServerFn({ method: 'GET' })
  .validator(noInputSchema)
  .handler(() => withShownMoment(readTailscaleAccess(getDatabase(), getWebSettings())));

export const tailscaleQuery = () =>
  queryOptions({ queryKey: ['integrations', 'tailscale'], queryFn: () => fetchTailscaleAccess() });

export const saveClientOfTailscale = createServerFn({ method: 'POST' })
  .validator(tailscaleClientSchema)
  .handler(({ data, context }) => saveTailscaleClient(getDatabase(), getWebSettings(), data, actorOf(context)));

export const testClientOfTailscale = createServerFn({ method: 'POST' })
  .validator(noInputSchema)
  .handler(() => testTailscaleClient(getDatabase(), getWebSettings()));

export const removeClientOfTailscale = createServerFn({ method: 'POST' })
  .validator(noInputSchema)
  .handler(({ context }) => removeTailscaleClient(getDatabase(), getWebSettings(), actorOf(context)));

/** Never has the address. */
export const fetchHeartbeat = createServerFn({ method: 'GET' })
  .validator(noInputSchema)
  .handler(() => {
    const settings = getWebSettings();
    const access = withShownMoment(readHeartbeatAccess(getDatabase(), settings));
    return {
      ...access,
      lastSentAt: access.lastSentAt && formatMoment(access.lastSentAt, 'medium'),
      isWebAppChecked: Boolean(settings.FLEET_SOCKET_DIRECTORY),
    };
  });

export const heartbeatQuery = () =>
  queryOptions({
    queryKey: ['integrations', 'heartbeat'],
    queryFn: () => fetchHeartbeat(),
    refetchInterval: refreshMilliseconds,
  });

export const saveHeartbeatAddress = createServerFn({ method: 'POST' })
  .validator(saveHeartbeatSchema)
  .handler(({ data, context }) => saveHeartbeat(getDatabase(), getWebSettings(), data.address, actorOf(context)));

export const testHeartbeatAddress = createServerFn({ method: 'POST' })
  .validator(noInputSchema)
  .handler(() => testHeartbeat(getDatabase(), getWebSettings()));

export const removeHeartbeatAddress = createServerFn({ method: 'POST' })
  .validator(noInputSchema)
  .handler(({ context }) => removeHeartbeat(getDatabase(), getWebSettings(), actorOf(context)));
