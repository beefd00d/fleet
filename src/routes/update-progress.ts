import { createFileRoute } from '@tanstack/react-router';
import { getDatabase } from '../server/database';
import { getWebSettings } from '../server/settings';
import { getUpdateState } from '../server/updates/updates';

// Not a server function, because the address of one can change with the version. The page that watches an update asks
// both the old and the new version.
export const Route = createFileRoute('/update-progress')({
  server: {
    handlers: { GET: () => Response.json(getUpdateState(getDatabase(), getWebSettings().FLEET_HOST_DIRECTORY)) },
  },
});
