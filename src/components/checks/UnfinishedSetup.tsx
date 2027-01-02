import { useSuspenseQuery } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { publicSshQuery } from '../../functions/publicSsh';
import type { MachinePage } from '../../server/machines/readMachine';
import { listPorts, type PublicSsh } from '../../shared';

/** At home the router keeps the internet away, and the setup leaves SSH open there. */
function describeSsh(hosting: MachinePage['hosting'], publicSsh: PublicSsh | null) {
  if (hosting === 'home' || publicSsh?.state.startsWith('closed')) return '';
  return publicSsh?.state === 'open'
    ? `SSH is open to the internet, on ${listPorts(publicSsh.openPorts)}. `
    : 'SSH may be open to the internet until a setup closes it. ';
}

interface UnfinishedSetupProps {
  machine: Pick<MachinePage, 'id' | 'hosting'>;
  jobsLink: ReactNode;
}

/** For a machine whose setup failed. No check tells the owner later that it is still open. */
export function UnfinishedSetup({ machine: { id, hosting }, jobsLink }: UnfinishedSetupProps) {
  const { data: publicSsh } = useSuspenseQuery(publicSshQuery(id));
  return (
    <>
      The setup of this machine failed, so Fleet does not check it. {describeSsh(hosting, publicSsh)}The {jobsLink} tab
      says what went wrong. To run the setup again, press <strong>Set up</strong>.
    </>
  );
}
