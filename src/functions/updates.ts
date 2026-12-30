import { queryOptions } from '@tanstack/react-query';
import { createServerFn } from '@tanstack/react-start';
import { z } from 'zod';
import { signInMiddleware } from '../middleware/signIn';
import { getDatabase } from '../server/database';
import { getWebSettings } from '../server/settings';
import { actorOf } from '../server/signIn/actorOf';
import { checkForReleases } from '../server/updates/releases';
import { getUpdateState, startUpdate } from '../server/updates/updates';
import { noInputSchema, versionSchema } from '../shared';

export const fetchUpdateState = createServerFn({ method: 'GET' })
  .validator(noInputSchema)
  .handler(() => getUpdateState(getDatabase(), getWebSettings().FLEET_HOST_DIRECTORY));

export const updateStateQuery = () => queryOptions({ queryKey: ['updateState'], queryFn: () => fetchUpdateState() });

export const lookForReleases = createServerFn({ method: 'POST' })
  .validator(noInputSchema)
  .handler(async () => {
    const { FLEET_RELEASES_ADDRESS: address, FLEET_HOST_DIRECTORY: hostDirectory } = getWebSettings();
    if (address) {
      await checkForReleases(getDatabase(), address);
    }
    return getUpdateState(getDatabase(), hostDirectory);
  });

/** For a newer release, and for going back to the version from before. */
export const requestVersion = createServerFn({ method: 'POST' })
  .middleware([signInMiddleware])
  .validator(z.object({ version: versionSchema }))
  .handler(({ data, context }) =>
    startUpdate(getDatabase(), getWebSettings().FLEET_HOST_DIRECTORY, {
      version: data.version,
      actor: actorOf(context),
    }),
  );
