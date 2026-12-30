import { useSuspenseQuery } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import { MachineCards } from '../components/machines/MachineCards';
import { MachineTable } from '../components/machines/MachineTable';
import { UpdateNotice } from '../components/updates/UpdateNotice';
import { machinesQuery } from '../functions/machines';
import { updateStateQuery } from '../functions/updates';

export const Route = createFileRoute('/')({
  loader: ({ context: { queryClient } }) =>
    Promise.all([
      queryClient.query({ ...machinesQuery(), staleTime: 'static' }),
      queryClient.query({ ...updateStateQuery(), staleTime: 'static' }),
    ]),
  component: Dashboard,
});

// Both lists are in the page and the stylesheet shows one, because the server does not know the width of the screen.
function Dashboard() {
  const { data: machines } = useSuspenseQuery(machinesQuery());
  return (
    <>
      <UpdateNotice />
      <div className="hidden md:block">
        <MachineTable machines={machines} />
      </div>
      <div className="md:hidden">
        <MachineCards machines={machines} />
      </div>
    </>
  );
}
