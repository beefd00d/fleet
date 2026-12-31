import { describeError, writeLog } from '../log';

export interface DnsRecordValues {
  type: string;
  /** The part before the domain. Empty for the bare domain. */
  name: string;
  content: string;
}

/** The types whose records have a priority. */
export const typesWithPriority: readonly string[] = ['MX', 'SRV'];

export interface PresentDnsRecord extends DnsRecordValues {
  externalId: string;
  ttl: number;
  /** Null for a type that has none. */
  prio: number | null;
  /** Text that is kept with the record and not served in DNS. */
  note: string;
}

export interface ProviderDomain {
  name: string;
  isApiAccessOn: boolean;
}

export interface DomainCheck {
  /** Null when the provider does not say. When false, changes are accepted and have no effect. */
  areNameserversOk: boolean | null;
  problems: string[];
}

/** What Fleet needs from a DNS provider. Every function throws a `DnsProviderError` when it fails. */
export interface DnsProvider {
  /** Its name in `domain.provider`. */
  key: string;
  listDomains(): Promise<ProviderDomain[]>;
  /** Only reads. Call it before the first change to a domain. */
  checkDomain(domain: string): Promise<DomainCheck>;
  list(domain: string): Promise<PresentDnsRecord[]>;
  /** `warnings` are sentences of the provider for the owner. The change was made all the same. */
  create(
    domain: string,
    record: DnsRecordValues & { ttl: number; prio: number | null; note: string },
  ): Promise<{ externalId: string; warnings: string[] }>;
  /** Changes a record in place. A null TTL or priority stays as it is. */
  edit(
    domain: string,
    externalId: string,
    record: DnsRecordValues & { ttl: number | null; prio: number | null },
  ): Promise<{ warnings: string[] }>;
  delete(domain: string, externalId: string): Promise<{ warnings: string[] }>;
}

/** The message is a sentence for the owner, without secrets. */
export class DnsProviderError extends Error {
  /** True when the provider answered with a refusal, so nothing changed. False when a change may have been made. */
  readonly wasRefused: boolean;
  /** True when the same request can work later, such as after a rate limit. */
  readonly isTemporary: boolean;

  constructor(
    message: string,
    { wasRefused, isTemporary, cause }: { wasRefused: boolean; isTemporary: boolean; cause?: unknown },
  ) {
    super(message, { cause });
    this.wasRefused = wasRefused;
    this.isTemporary = isTemporary;
  }
}

export function logProviderFailure(message: string, { message: error, cause }: DnsProviderError) {
  writeLog('warning', message, { error, ...(cause !== undefined && { cause: describeError(cause) }) });
}
