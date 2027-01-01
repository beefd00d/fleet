import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { z } from 'zod';
import type { PorkbunKeys } from '../../shared';
import { typesWithPriority } from '../../shared';
import { DnsProviderError, type DnsProvider } from './dnsProvider';

const answerLimitMilliseconds = 10_000;
const largestAttempts = 3;
const firstPauseMilliseconds = 1000;
/** A longer wait than this fails instead, because it would hold up everything after it. */
const longestPauseMilliseconds = 30_000;
const domainsPerAnswer = 1000;
const longestReason = 300;
const tooManyRequests = 429;
const serverErrors = 500;

const failureSchema = z.object({
  status: z.literal('ERROR'),
  // An error in another form is still an error.
  message: z.string().catch(''),
  code: z.string().catch(''),
  next_action: z.object({ retryable: z.boolean() }).optional().catch(undefined),
});
const answerSchema = z.object({ status: z.literal('SUCCESS') });
const warningsSchema = z.array(z.string()).default([]);
const pingSchema = answerSchema.extend({
  yourIp: z.string(),
  credentialsValid: z.literal(true),
  scopes: z.array(z.string()).default([]),
});
const domainsSchema = answerSchema.extend({
  domains: z.array(z.object({ domain: z.string().toLowerCase(), apiAccess: z.coerce.number().default(0) })),
});
const checksSchema = answerSchema.extend({
  checks: z.array(z.object({ id: z.string(), ok: z.boolean(), severity: z.string(), title: z.string() })),
});
const recordsSchema = answerSchema.extend({
  records: z.array(
    z.object({
      id: z.string(),
      name: z.string().toLowerCase(),
      type: z.string(),
      content: z.string(),
      ttl: z.coerce.number().int(),
      prio: z.coerce.number().int().nullish(),
      notes: z.string().nullish(),
    }),
  ),
});
// The only place where Porkbun sends an ID as a number.
const createdSchema = answerSchema.extend({
  id: z.union([z.number(), z.string()]).transform(String),
  warnings: warningsSchema,
});
const changedSchema = answerSchema.extend({ warnings: warningsSchema });

const nameserverCheck = 'nameservers-ours';
const blockingSeverity = 'blocker';

/** What the owner can do about the refusals that are likely. For any other, Porkbun's own message is shown. */
const explanations: Readonly<Record<string, string>> = {
  INVALID_API_KEYS: 'Porkbun does not accept this API key and secret',
  INVALID_API_KEYS_001: 'Porkbun does not accept this API key and secret',
  IP_NOT_ALLOWED:
    'Porkbun does not accept this key from the address of the Fleet host. Add the address to the key at Porkbun',
  DOMAIN_NOT_ALLOWED: 'This key may not be used for the domain. Add the domain to the key at Porkbun',
  API_ACCESS_DISABLED: "API access is off for this domain. Turn it on in the domain's settings at Porkbun",
  INSUFFICIENT_SCOPE: 'This key may not change DNS records. Give it the DNS permission at Porkbun',
};

const noReasonProblem = 'Porkbun refused this without giving a reason';
/** Porkbun says this about many things, such as a value that it does not accept. */
const emptyRefusal = /unable to \w+ the DNS record\.?$/i;

interface PorkbunOptions {
  /** Without a slash at the end. */
  address: string;
  keys: PorkbunKeys;
  signal?: AbortSignal | undefined;
}

export interface PorkbunKeyDetails {
  /** The address from which Porkbun sees Fleet. A key can be limited to it. */
  seenFrom: string;
  canChangeDns: boolean;
}

/** Porkbun's API v3. Endpoints, limits and surprises are in `docs/integrations.md`. */
export function connectToPorkbun(options: PorkbunOptions): DnsProvider & { checkKeys(): Promise<PorkbunKeyDetails> } {
  const read = <Schema extends z.ZodType>(path: string, schema: Schema) => request(options, path, schema);
  const change = <Schema extends z.ZodType>(
    path: ['create'] | ['edit' | 'delete', externalId: string],
    schema: Schema,
    { domain, body = {} }: { domain: string; body?: Record<string, string | number> },
  ) => {
    const [action, ...externalId] = path;
    const parts = ['dns', action, domain, ...externalId].map(encodeURIComponent);
    return request(options, parts.join('/'), schema, { domain, body });
  };
  return {
    key: 'porkbun',

    async checkKeys() {
      const { yourIp, scopes } = await read('ping', pingSchema);
      return { seenFrom: yourIp, canChangeDns: scopes.includes('dns') || scopes.includes('full') };
    },

    async listDomains() {
      const domains: z.infer<typeof domainsSchema>['domains'] = [];
      let page: typeof domains;
      do {
        ({ domains: page } = await read(`domain/listAll?start=${domains.length}`, domainsSchema));
        domains.push(...page);
      } while (page.length === domainsPerAnswer);
      return domains.map(({ domain, apiAccess }) => ({ name: domain, isApiAccessOn: apiAccess === 1 }));
    },

    async checkDomain(domain) {
      const { checks } = await read(`dns/preflight/${encodeURIComponent(domain)}`, checksSchema);
      return {
        areNameserversOk: checks.find(({ id }) => id === nameserverCheck)?.ok ?? null,
        problems: checks
          .filter(({ id, ok, severity }) => !ok && severity === blockingSeverity && id !== nameserverCheck)
          .map(({ title }) => title),
      };
    },

    async list(domain) {
      const { records } = await read(`dns/retrieve/${encodeURIComponent(domain)}`, recordsSchema);
      return records.map(({ id, name, notes, prio, ...values }) => ({
        ...values,
        externalId: id,
        name: nameWithin(domain, name),
        // Porkbun answers with 0 for some types without one, and with null for others.
        prio: typesWithPriority.includes(values.type) ? (prio ?? 0) : null,
        note: notes ?? '',
      }));
    },

    async create(domain, { type, name, content, ttl, prio, note }) {
      const body = { type, name, content, ttl, notes: note, ...(prio !== null && { prio }) };
      const { id, warnings } = await change(['create'], createdSchema, { domain, body });
      return { externalId: id, warnings };
    },

    async edit(domain, externalId, { type, name, content, ttl, prio }) {
      const body = { type, name, content, ...(ttl !== null && { ttl }), ...(prio !== null && { prio }) };
      const { warnings } = await change(['edit', externalId], changedSchema, { domain, body });
      return { warnings };
    },

    async delete(domain, externalId) {
      const { warnings } = await change(['delete', externalId], changedSchema, { domain });
      return { warnings };
    },
  };
}

/** Porkbun answers with the whole name and expects only the part before the domain. */
const nameWithin = (domain: string, name: string) => (name === domain ? '' : name.slice(0, -`.${domain}`.length));

/** Sends a request, and again after a pause when that can help. A repeated change is made only once. */
async function request<Schema extends z.ZodType>(
  { address, keys, signal }: PorkbunOptions,
  path: string,
  schema: Schema,
  changed?: { domain: string; body: Record<string, string | number> },
): Promise<z.infer<Schema>> {
  const headers = {
    'X-API-Key': keys.apiKey,
    'X-Secret-API-Key': keys.secretKey,
    ...(changed && { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() }),
  };
  // Once an attempt has ended without an answer, a later refusal does not prove that nothing changed.
  let isOutcomeUnknown = false;
  for (let attempt = 1; ; attempt += 1) {
    signal?.throwIfAborted();
    const outcome = await send(`${address}/${path}`, schema, {
      headers,
      signal: AbortSignal.any([AbortSignal.timeout(answerLimitMilliseconds), ...(signal ? [signal] : [])]),
      ...(changed && { method: 'POST', body: JSON.stringify(changed.body) }),
    });
    if ('answer' in outcome) return outcome.answer;
    signal?.throwIfAborted();
    isOutcomeUnknown ||= !outcome.wasRefused;
    const pause = outcome.pauseMilliseconds ?? firstPauseMilliseconds * 2 ** (attempt - 1);
    if (!outcome.canRepeat || attempt === largestAttempts || pause > longestPauseMilliseconds) {
      const sent =
        outcome.problem === noReasonProblem && changed?.body.content ? `. Fleet sent ${describeSent(changed)}` : '';
      throw new DnsProviderError(`${outcome.problem}${sent}`, {
        wasRefused: !isOutcomeUnknown,
        isTemporary: outcome.canRepeat,
        cause: outcome.cause,
      });
    }
    await wait(pause, undefined, { signal });
  }
}

interface Failure {
  problem: string;
  wasRefused: boolean;
  canRepeat: boolean;
  pauseMilliseconds?: number | undefined;
  cause?: unknown;
}

async function send<Schema extends z.ZodType>(
  address: string,
  schema: Schema,
  options: RequestInit,
): Promise<{ answer: z.infer<Schema> } | Failure> {
  let response: Response;
  let text: string;
  try {
    // A redirect would take the keys to another address.
    response = await fetch(address, { ...options, redirect: 'error' });
    text = await response.text();
  } catch (cause) {
    return { problem: 'Porkbun cannot be reached', wasRefused: false, canRepeat: true, cause };
  }
  const content = parseJson(text);
  const failure = failureSchema.safeParse(content);
  if (response.ok && !failure.success) {
    const answer = schema.safeParse(content);
    if (answer.success) return { answer: answer.data };
    // The answer itself is not repeated, only which fields are wrong.
    const fields = answer.error.issues.map(({ path }) => path.join('.') || 'the whole response').join(', ');
    const problem = `Porkbun sent a response that Fleet does not understand: ${fields}`;
    return { problem, wasRefused: false, canRepeat: false };
  }
  const pauseSeconds = Number(response.headers.get('retry-after') ?? Number.NaN);
  const details = failure.data;
  const isServerError = response.status >= serverErrors;
  return {
    problem: details ? explainRefusal(details) : `Porkbun responded with HTTP ${response.status}`,
    wasRefused: !isServerError,
    canRepeat: response.status === tooManyRequests || isServerError || Boolean(details?.next_action?.retryable),
    pauseMilliseconds: Number.isFinite(pauseSeconds) ? pauseSeconds * 1000 : undefined,
  };
}

function explainRefusal({ code, message }: z.infer<typeof failureSchema>): string {
  if (emptyRefusal.test(message)) return explanations[code] ?? noReasonProblem;
  return explanations[code] ?? `Porkbun refused: ${message.slice(0, longestReason) || code}`;
}

/** The keys are in the headers, and the note is for Fleet itself. */
function describeSent({ domain, body }: { domain: string; body: Record<string, string | number> }): string {
  const { type, name, content, prio, ttl } = body;
  const extras = [...(prio === undefined ? [] : [`priority ${prio}`]), ...(ttl === undefined ? [] : [`TTL ${ttl}`])];
  return [
    `the ${type} record of ${[name, domain].filter(Boolean).join('.')} with the value ${content}`,
    ...extras,
  ].join(', ');
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
