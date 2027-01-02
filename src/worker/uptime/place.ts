import { randomBytes } from 'node:crypto';
import type { AddressFamily } from '../../shared';

/** An address as a place sees it. `own` is the place itself, and `no_route` is one that it has no way to. */
export interface SeenAddress {
  address: string;
  family: AddressFamily;
  route: 'usable' | 'own' | 'no_route';
}

/** What a place found for a name. */
export interface Lookup {
  addresses: SeenAddress[];
  /**
   * The families for which no name server gave an answer, which is something else than the answer that there is no such address. With all of
   * them here the name servers of the name are at fault, because this place can look up others.
   */
  unanswered: readonly AddressFamily[];
  /** Then a missing IPv6 address says nothing about the name. */
  isWithoutIpv6?: boolean;
  /** The name has an IPv6 address, which the system of a machine without IPv6 does not give out. */
  hasHiddenIpv6?: boolean;
}

/**
 * One question to one address that was looked at before. No place looks up a name again between that look and the question. The time is in
 * whole milliseconds, because the limits of Node take nothing else.
 */
export type Probe = { address: string; timeoutMilliseconds: number } & (
  { type: 'tcp'; port: number } | { type: 'ping' } | { type: 'http'; url: URL; verifyTls: boolean }
);

export type ProbeAnswer =
  /** Something answered. */
  | {
      kind: 'answered';
      responseMs: number | null;
      statusCode?: number;
      redirectTo?: string | null;
      certificateExpiresAt?: Date | null;
    }
  /** Nothing usable came back, which is about the target. */
  | { kind: 'failed'; reason: string }
  /** This place could not ask now, which says nothing about the target. */
  | { kind: 'unknown'; reason: string }
  /** This place can never ask, such as without the program for it. */
  | { kind: 'excluded'; reason: string };

/**
 * A machine that checks. Both functions throw a `PlaceProblem` when the machine itself is the reason. Any other error is a fault of Fleet, and
 * is reported to the owner as one.
 */
export interface Place {
  machineId: string;
  name: string;
  /** Of the machine, as far as Fleet knows them. */
  ownAddresses: ReadonlySet<string>;
  resolve: (host: string, signal: AbortSignal) => Promise<Lookup>;
  ask: (probe: Probe, signal: AbortSignal) => Promise<ProbeAnswer>;
  close: () => void;
}

export const cannotLookUp = 'This machine currently cannot look up names';

/** The name ends in a place where nobody can have it, and no name server can have the answer from before. */
export const createUnusedName = () => `fleet-${randomBytes(8).toString('hex')}.com`;

/** The place cannot check anything now, or never without the owner (`isLasting`). The message is for the owner. */
export class PlaceProblem extends Error {
  constructor(
    message: string,
    readonly isLasting = false,
  ) {
    super(message);
  }
}
