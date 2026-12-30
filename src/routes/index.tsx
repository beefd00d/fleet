import { useSuspenseQuery } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import { MachineCards } from '../components/machines/MachineCards';
import { MachineTable } from '../components/machines/MachineTable';
import { machinesQuery } from '../functions/machines';

export const Route = createFileRoute('/')({
  loader: ({ context }) => context.queryClient.query({ ...machinesQuery(), staleTime: 'static' }),
  component: Dashboard,
});

// Both lists are in the page and the stylesheet shows one, because the server does not know the width of the screen.
function Dashboard() {
  const { data: machines } = useSuspenseQuery(machinesQuery());
  return (
    <>
      <div className="hidden md:block">
        <MachineTable machines={machines} />
      </div>
      <div className="md:hidden">
        <MachineCards machines={machines} />
      </div>
    </>
  );
}
