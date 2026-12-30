import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { checkName, previewIdentifier } from '../../functions/naming';
import { machineNameSchema } from '../../shared';

interface Wanted {
  roles: string[];
  locationId: string | null;
  name: string;
  usesReservedName?: boolean;
}

/** What a machine with this name, role and location would be called. Everything is null until all three are there. */
export function useIdentifier({ roles, locationId, name, usesReservedName = false }: Wanted) {
  const [override, setOverride] = useState<{ suggested: string; identifier: string } | null>(null);
  const isComplete = roles.length > 0 && locationId !== null && machineNameSchema.safeParse(name).success;
  const { data: preview } = useQuery({
    queryKey: ['identifier', roles, locationId, name, usesReservedName],
    queryFn: () => previewIdentifier({ data: { roles, locationId: locationId ?? '', name, usesReservedName } }),
    enabled: isComplete,
  });
  const suggested = preview?.identifier ?? null;
  return {
    suggested,
    /** Why there is no identifier for this name, role and location, or null. */
    identifierProblem: preview?.problem ?? null,
    // An override belongs to one suggestion. With another role or location it would be wrong.
    identifier: override && override.suggested === suggested ? override.identifier : suggested,
    setIdentifier: (identifier: string) => suggested && setOverride({ suggested, identifier }),
  };
}

function useNameCheck(name: string) {
  const parsed = machineNameSchema.safeParse(name);
  const { data } = useQuery({
    queryKey: ['name', name],
    queryFn: () => checkName({ data: { name } }),
    enabled: parsed.success,
  });
  return { parsed, data };
}

/** The entry of the name on the list of reserved names, or null. */
export function useReservation(name: string): { identifier: string | null } | null {
  const { data } = useNameCheck(name);
  return data?.status === 'reserved' ? data : null;
}

/** Why the name cannot be used, or null. A machine that exists already may have its own name from the reserved names. */
export function useNameProblem(name: string, { mayBeReserved = false } = {}): string | null {
  const { parsed, data } = useNameCheck(name);
  if (name === '' || (mayBeReserved && data?.status === 'reserved')) return null;
  return parsed.success ? (data?.problem ?? null) : (parsed.error.issues[0]?.message ?? null);
}
