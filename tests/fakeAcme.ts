import { createHash, createPublicKey, verify, type JsonWebKey } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { text } from 'node:stream/consumers';
import { createTestAuthority, renewalIdOf } from './testCertificates';

type Call =
  | 'directory'
  | 'nonce'
  | 'account'
  | 'new-order'
  | 'order'
  | 'authorization'
  | 'challenge'
  | 'finalize'
  | 'certificate'
  | 'renewal-info';

interface Authorization {
  accountId: string;
  /** Without the star of a wildcard. */
  name: string;
  isWildcard: boolean;
  token: string;
  status: 'pending' | 'processing' | 'valid' | 'invalid';
}
interface Order {
  accountId: string;
  names: string[];
  authorizations: number[];
  /** The renewal ID of the certificate that this one is for. */
  replaces: string | undefined;
  status: 'pending' | 'processing' | 'valid';
  certificate: string | null;
}
interface Answer {
  status?: number;
  location?: string;
  retryAfter?: string;
  body: unknown;
}
interface SignedRequest {
  protected: { alg: string; nonce: string; url: string; jwk?: JsonWebKey; kid?: string };
  payload: Record<string, unknown> | null;
}

/** An error as the service itself sends it. */
export class AcmeProblem extends Error {
  constructor(
    readonly type: string,
    detail: string,
    readonly status = 400,
    readonly headers: Record<string, string> = {},
  ) {
    super(detail);
  }
}
/** What Let's Encrypt says when it was asked too often. */
export const tooManyCertificates = new AcmeProblem(
  'rateLimited',
  'too many certificates (5) already issued for this exact set of identifiers in the last 168h0m0s',
  429,
  { 'retry-after': '3600' },
);

const sha256 = (content: string) => createHash('sha256').update(content).digest('base64url');
const decode = (part: string) => Buffer.from(part, 'base64url').toString();
/** The name of a key in ACME (RFC 7638). */
const thumbprintOf = ({ kty, crv, x, y, e, n }: JsonWebKey) =>
  sha256(JSON.stringify(kty === 'EC' ? { crv, kty, x, y } : { e, kty, n }));

/**
 * Plays an ACME service such as Let's Encrypt: it checks every signature and nonce, and the DNS challenge through `readText`, which gives the
 * values of the TXT records of a name. Its answers have the form of those of Pebble 2.8.0. It offers no other challenge.
 */
export async function startFakeAcme(readText: (name: string) => string[]) {
  const authority = createTestAuthority();
  const accounts = new Map<string, JsonWebKey>();
  /** By the renewal IDs of certificates that an order has replaced. */
  const replaced = new Set<string>();
  const authorizations: Authorization[] = [];
  const orders: Order[] = [];
  const nonces = new Set<string>();
  const state = {
    /** What was asked for, in its order. */
    calls: [] as Call[],
    /** By call: refuses it while it is there. */
    problems: new Map<Call, AcmeProblem>(),
    /** How long the next certificates are valid. */
    days: 90,
    /** When the service wants a certificate renewed. Null is a service that cannot say it. */
    renewalWindow: null as { start: Date; end: Date } | null,
    /** As Let's Encrypt does for 30 days: a name that was proved needs no new proof by the same account. */
    remembersProofs: false,
    /** All that were signed, the newest last. */
    certificates: [] as string[],
  };

  const linkTo = (call: Call, id: number | string = '') => `${address}/${call}${id === '' ? '' : `/${id}`}`;
  const readAt = <Item>(items: Item[], id: string): Item => {
    const item = items[Number(id)];
    if (!item) throw new AcmeProblem('malformed', 'There is nothing with this ID', 404);
    return item;
  };

  function readSigned(body: string, url: string): SignedRequest & { accountId: string } {
    const sent = JSON.parse(body) as Record<'protected' | 'payload' | 'signature', string>;
    const head = JSON.parse(decode(sent.protected)) as SignedRequest['protected'];
    if (!nonces.delete(head.nonce)) throw new AcmeProblem('badNonce', 'This nonce is unknown or was used');
    if (head.url !== url) throw new AcmeProblem('unauthorized', 'The signed address is another one', 403);
    const key = head.jwk ?? accounts.get(head.kid ?? '');
    if (!key) throw new AcmeProblem('accountDoesNotExist', 'There is no such account');
    const isRight = verify(
      'sha256',
      Buffer.from(`${sent.protected}.${sent.payload}`),
      { key: createPublicKey({ key, format: 'jwk' }), dsaEncoding: 'ieee-p1363' },
      Buffer.from(sent.signature, 'base64url'),
    );
    if (!isRight) throw new AcmeProblem('malformed', 'The signature is wrong');
    const payload = sent.payload === '' ? null : (JSON.parse(decode(sent.payload)) as Record<string, unknown>);
    return { protected: head, payload, accountId: linkTo('account', thumbprintOf(key)) };
  }

  const statusOf = ({ status, authorizations: wanted }: Order) => {
    const proofs = wanted.map((id) => authorizations[id]?.status);
    if (proofs.includes('invalid')) return 'invalid';
    return status === 'pending' && proofs.every((proof) => proof === 'valid') ? 'ready' : status;
  };
  const describeOrder = (order: Order) => {
    const id = orders.indexOf(order);
    return {
      status: statusOf(order),
      identifiers: order.names.map((value) => ({ type: 'dns', value })),
      authorizations: order.authorizations.map((authorizationId) => linkTo('authorization', authorizationId)),
      finalize: linkTo('finalize', id),
      ...(order.replaces && { replaces: order.replaces }),
      ...(order.status === 'valid' && { certificate: linkTo('certificate', id) }),
    };
  };
  const describeChallenge = (authorization: Authorization) => ({
    type: 'dns-01',
    url: linkTo('challenge', authorizations.indexOf(authorization)),
    token: authorization.token,
    status: authorization.status,
    ...(authorization.status === 'invalid' && {
      error: {
        type: 'urn:ietf:params:acme:error:unauthorized',
        detail: `No TXT record with the right value found at _acme-challenge.${authorization.name}`,
        status: 403,
      },
    }),
  });

  /** Looks at DNS when it is asked for the result, so that the first answer is never the last. */
  function look(authorization: Authorization, accountId: string) {
    if (authorization.status !== 'processing') return;
    const key = accounts.get(accountId);
    const expected = key && sha256(`${authorization.token}.${thumbprintOf(key)}`);
    const values = readText(`_acme-challenge.${authorization.name}`);
    authorization.status = expected && values.includes(expected) ? 'valid' : 'invalid';
  }

  const isKnownCertificate = (renewalId: string) =>
    state.certificates.some((certificate) => renewalIdOf(certificate) === renewalId);

  function addOrder(names: string[], accountId: string, replaces: string | undefined): Order {
    const redundant = names.find((name) => !name.startsWith('*.') && names.includes(name.replace(/^[^.]+/, '*')));
    if (redundant) {
      throw new AcmeProblem(
        'malformed',
        `Domain name "${redundant}" is redundant with a wildcard domain in the same request`,
      );
    }
    if (replaces !== undefined) {
      if (!isKnownCertificate(replaces))
        throw new AcmeProblem('malformed', 'The replaced certificate was not found', 404);
      if (replaced.has(replaces))
        throw new AcmeProblem('alreadyReplaced', 'This certificate was replaced already', 409);
      replaced.add(replaces);
    }
    const wanted = names.map((identifier) => {
      const name = identifier.replace(/^\*\./, '');
      const isWildcard = name !== identifier;
      const isSame = (known: Authorization) =>
        known.accountId === accountId && known.name === name && known.isWildcard === isWildcard;
      const proved = state.remembersProofs
        ? authorizations.findIndex((known) => isSame(known) && known.status === 'valid')
        : -1;
      if (proved !== -1) return proved;
      const token = sha256(`token ${authorizations.length}`);
      return authorizations.push({ accountId, name, isWildcard, token, status: 'pending' }) - 1;
    });
    const order: Order = { accountId, names, authorizations: wanted, replaces, status: 'pending', certificate: null };
    orders.push(order);
    return order;
  }

  function finalize(order: Order, csr: string) {
    if (statusOf(order) !== 'ready') throw new AcmeProblem('orderNotReady', 'The order is not ready', 403);
    const request = Buffer.from(csr, 'base64url');
    const requested = authority.readRequestedNames(request);
    if (requested.toSorted().join() !== order.names.toSorted().join()) {
      throw new AcmeProblem('badCSR', 'The request has other names than the order');
    }
    order.certificate = authority.sign(request, state.days);
    order.status = 'processing';
    state.certificates.push(order.certificate);
  }

  function answerSigned(
    call: Call,
    id: string,
    { protected: head, payload, accountId }: ReturnType<typeof readSigned>,
  ) {
    if (call === 'account') {
      if (!head.jwk) throw new AcmeProblem('malformed', 'A new account needs its key');
      const isNew = !accounts.has(accountId);
      if (isNew && payload?.onlyReturnExisting)
        throw new AcmeProblem('accountDoesNotExist', 'There is no such account');
      if (isNew && !payload?.termsOfServiceAgreed) {
        throw new AcmeProblem('userActionRequired', 'The terms of service must be agreed to', 403);
      }
      accounts.set(accountId, head.jwk);
      return { status: isNew ? 201 : 200, location: accountId, body: { status: 'valid' } };
    }
    if (call === 'new-order') {
      const { identifiers, replaces } = payload as { identifiers: { value: string }[]; replaces?: string };
      const order = addOrder(
        identifiers.map(({ value }) => value),
        accountId,
        replaces,
      );
      return { status: 201, location: linkTo('order', orders.length - 1), body: describeOrder(order) };
    }
    if (call === 'authorization' || call === 'challenge') {
      const authorization = readAt(authorizations, id);
      if (authorization.accountId !== accountId) {
        throw new AcmeProblem('unauthorized', 'This is the authorization of another account', 403);
      }
      const isStart = call === 'challenge' && payload !== null && authorization.status === 'pending';
      if (isStart) authorization.status = 'processing';
      else look(authorization, accountId);
      const challenge = describeChallenge(authorization);
      if (call === 'challenge') return { body: challenge };
      const { name, status, isWildcard } = authorization;
      const shown = status === 'processing' ? 'pending' : status;
      const identifier = { type: 'dns', value: name };
      return { body: { status: shown, identifier, challenges: [challenge], ...(isWildcard && { wildcard: true }) } };
    }
    const order = readAt(orders, id);
    if (order.accountId !== accountId)
      throw new AcmeProblem('unauthorized', 'This is the order of another account', 403);
    if (call === 'certificate') return { body: order.certificate ?? '' };
    if (call === 'finalize') finalize(order, String(payload?.csr));
    else {
      for (const wanted of order.authorizations) look(readAt(authorizations, String(wanted)), accountId);
      if (order.status === 'processing') order.status = 'valid';
    }
    return { location: linkTo('order', id), body: describeOrder(order) };
  }

  function answer(call: Call, id: string, body: string): Answer {
    if (call === 'directory') {
      const links = { newNonce: 'nonce', newAccount: 'account', newOrder: 'new-order' } as const;
      const addresses = Object.entries(links).map(([name, linked]) => [name, linkTo(linked)]);
      return {
        body: {
          ...Object.fromEntries(addresses),
          ...(state.renewalWindow && { renewalInfo: linkTo('renewal-info') }),
          meta: { termsOfService: linkTo('directory') },
        },
      };
    }
    if (call === 'nonce') return { body: '' };
    if (call === 'renewal-info') {
      if (!isKnownCertificate(id) || !state.renewalWindow)
        throw new AcmeProblem('malformed', 'Certificate not found', 404);
      return { retryAfter: '21600', body: { suggestedWindow: state.renewalWindow } };
    }
    return answerSigned(call, id, readSigned(body, linkTo(call, id)));
  }

  const answerRequest = async (request: IncomingMessage, response: ServerResponse) => {
    const [call, id = ''] = (request.url ?? '').slice(1).split('/') as [Call, string?];
    const sent = await text(request);
    state.calls.push(call);
    const nonce = sha256(`nonce ${state.calls.length}`);
    nonces.add(nonce);
    response.setHeader('replay-nonce', nonce);
    try {
      const problem = state.problems.get(call);
      if (problem) throw problem;
      const { status = 200, location, retryAfter, body } = answer(call, id, sent);
      if (retryAfter) response.setHeader('retry-after', retryAfter);
      if (location) response.setHeader('location', location);
      const isText = typeof body === 'string';
      response.writeHead(status, { 'content-type': isText ? 'application/pem-certificate-chain' : 'application/json' });
      response.end(isText ? body : JSON.stringify(body));
    } catch (error) {
      const { type, message, status, headers } =
        error instanceof AcmeProblem ? error : new AcmeProblem('malformed', 'The request cannot be read');
      response.writeHead(status, { ...headers, 'content-type': 'application/problem+json' });
      response.end(JSON.stringify({ type: `urn:ietf:params:acme:error:${type}`, detail: message, status }));
    }
  };

  const server = createServer((request, response) => void answerRequest(request, response));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    /** For `FLEET_ACME_DIRECTORY`. */
    directory: linkTo('directory'),
    authority,
    state,
    stop: () => {
      server.closeAllConnections();
      server.close();
      authority.remove();
    },
  };
}
export type FakeAcme = Awaited<ReturnType<typeof startFakeAcme>>;
