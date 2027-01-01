import type { AddressFamily } from '../../shared';

/** An address as a place sees it. `own` is the place itself, and `no_route` is one that it has no way to. */
export interface SeenAddress {
  address: string;
  family: AddressFamily;
  route: 'usable' | 'own' | 'no_route';
}

/** One question to one address that was looked at before. No place looks up a name again between that look and the question. */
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

/** A machine that checks. Both functions throw a `PlaceProblem` when the machine itself is the reason. */
export interface Place {
  machineId: string;
  name: string;
  /** Of the machine, as far as Fleet knows them. */
  ownAddresses: ReadonlySet<string>;
  /** Empty for a name without an address. */
  resolve: (host: string, signal: AbortSignal) => Promise<SeenAddress[]>;
  ask: (probe: Probe, signal: AbortSignal) => Promise<ProbeAnswer>;
  close: () => void;
}

/** The place cannot check anything now, or never without the owner (`isLasting`). The message is for the owner. */
export class PlaceProblem extends Error {
  constructor(
    message: string,
    readonly isLasting = false,
  ) {
    super(message);
  }
}
