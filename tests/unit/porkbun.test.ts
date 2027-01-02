import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectToPorkbun } from '../../src/server/integrations/porkbun';
import { exampleKeys } from '../fakePorkbun';
import recorded from '../recorded/porkbun.json' with { type: 'json' };

const pause = vi.hoisted(() => vi.fn((_milliseconds: number) => Promise.resolve()));
vi.mock('node:timers/promises', () => ({ setTimeout: pause }));

const domain = 'example.dev';
const porkbun = (signal?: AbortSignal) =>
  connectToPorkbun({ address: 'https://porkbun.example.dev', keys: exampleKeys, signal });
const answer = (content: unknown, status = 200, headers = {}) =>
  new Response(typeof content === 'string' ? content : JSON.stringify(content), { status, headers });

const send = vi.fn<typeof fetch>();
const sentHeaders = (call: number) => new Headers(send.mock.calls[call]?.[1]?.headers);

beforeEach(() => {
  vi.stubGlobal('fetch', send);
});
afterEach(() => {
  send.mockReset();
  vi.unstubAllGlobals();
  pause.mockClear();
});

describe('the client of Porkbun', () => {
  it('reads recorded answers', async () => {
    send.mockResolvedValueOnce(answer(recorded.ping));
    expect(await porkbun().checkKeys()).toEqual({ seenFrom: '192.0.2.10', canChangeDns: true });
    expect(sentHeaders(0).get('x-secret-api-key')).toBe(exampleKeys.secretKey);
    send.mockResolvedValueOnce(answer(recorded.listAll));
    expect(await porkbun().listDomains()).toEqual([{ name: domain, isApiAccessOn: true }]);
    send.mockResolvedValueOnce(answer(recorded.preflight));
    expect(await porkbun().checkDomain(domain)).toEqual({ areNameserversOk: true, problems: [] });
    send.mockResolvedValueOnce(answer(recorded.retrieve));
    expect(await porkbun().list(domain)).toEqual([
      {
        externalId: '100000001',
        type: 'AAAA',
        name: 'atlas',
        content: '2001:0db8:0:0::0010',
        ttl: 900,
        prio: null,
        note: '',
      },
      {
        externalId: '100000002',
        type: 'NS',
        name: '',
        content: 'maceio.porkbun.com',
        ttl: 86_400,
        prio: null,
        note: '',
      },
    ]);
  });

  it('says what it sent when Porkbun refuses without a reason', async () => {
    send.mockImplementation(() => Promise.resolve(answer(recorded.duplicate, 400)));
    const record = { type: 'SRV', name: '_sip._tcp', content: '5 5060 sip.example.net', ttl: 600, prio: 10, note: '' };
    await expect(porkbun().create(domain, record)).rejects.toThrow(
      `Porkbun refused this without giving a reason. Fleet sent the SRV record of _sip._tcp.${domain} with the value 5 5060 sip.example.net, ` +
        'priority 10, TTL 600',
    );
    await expect(porkbun().delete(domain, '1')).rejects.toThrow(/^Porkbun refused this without giving a reason$/);
  });

  it('asks for more when there are over 1000 domains', async () => {
    const [first] = recorded.listAll.domains;
    send.mockResolvedValueOnce(answer({ ...recorded.listAll, domains: Array.from({ length: 1000 }, () => first) }));
    send.mockResolvedValueOnce(answer(recorded.listAll));
    expect(await porkbun().listDomains()).toHaveLength(1001);
    expect(send.mock.calls[1]?.[0]).toMatch(/start=1000$/);
  });

  it('sends changes and passes on warnings', async () => {
    const record = { type: 'A', name: 'atlas', content: '192.0.2.10' };
    send.mockResolvedValueOnce(answer({ ...recorded.created, warnings: ['Nameservers point elsewhere'] }));
    expect(await porkbun().create(domain, { ...record, ttl: 600, prio: null, note: 'Created by Fleet' })).toEqual({
      externalId: '100000001',
      warnings: ['Nameservers point elsewhere'],
    });
    expect(send.mock.calls[0]?.[1]).toMatchObject({ redirect: 'error' });
    send.mockResolvedValueOnce(answer(recorded.changed));
    expect(await porkbun().edit(domain, '100000001', { ...record, ttl: null, prio: null })).toEqual({ warnings: [] });
    // Without a TTL, so that Porkbun keeps the one it has.
    expect(JSON.parse(send.mock.calls[1]?.[1]?.body as string)).toEqual(record);
    send.mockResolvedValueOnce(answer(recorded.changed));
    await porkbun().delete(domain, '100000001');
    expect(send.mock.calls[2]?.[0]).toBe('https://porkbun.example.dev/dns/delete/example.dev/100000001');
  });

  it.each([
    [recorded.wrongKeys, 'Porkbun does not accept this API key and secret'],
    [recorded.wrongDomain, 'This key may not be used for the domain'],
    [recorded.wrongContent, 'Porkbun refused: Edit error: Content for AAAA record must be a valid IPv6 address.'],
  ])('says in plain words what Porkbun refused: $code', async (content, message) => {
    send.mockResolvedValueOnce(answer(content, 400));
    const error: unknown = await porkbun()
      .list(domain)
      .catch((reason: unknown) => reason);
    expect(error).toMatchObject({ message: expect.stringContaining(message) as string, wasRefused: true });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('repeats a change that got no answer with the same key, so that it is made once', async () => {
    send.mockRejectedValueOnce(new TypeError('fetch failed'));
    send.mockResolvedValueOnce(answer('<html>', 502));
    send.mockResolvedValueOnce(answer(recorded.changed));
    await porkbun().delete(domain, '100000001');
    expect(sentHeaders(0).get('idempotency-key')).toMatch(/^[0-9a-f-]{36}$/);
    expect(sentHeaders(2).get('idempotency-key')).toBe(sentHeaders(0).get('idempotency-key'));
  });

  it('gives up after three attempts and does not claim that nothing changed', async () => {
    send.mockRejectedValueOnce(new TypeError('fetch failed'));
    send.mockImplementation(async () => answer(recorded.wrongRecord, 400));
    await expect(porkbun().delete(domain, '1')).rejects.toMatchObject({ wasRefused: false });
    send.mockReset();
    send.mockRejectedValue(new TypeError('fetch failed'));
    await expect(porkbun().list(domain)).rejects.toThrow('Porkbun cannot be reached');
    expect(send).toHaveBeenCalledTimes(3);
  });

  it('waits as long as Porkbun asks, but not longer than half a minute', async () => {
    const tooMany = { status: 'ERROR', code: 'RATE_LIMIT_EXCEEDED', message: 'Too many requests' };
    send.mockResolvedValueOnce(answer(tooMany, 429, { 'Retry-After': '7' }));
    send.mockResolvedValueOnce(answer(recorded.retrieve));
    expect(await porkbun().list(domain)).toHaveLength(2);
    expect(pause.mock.calls.map(([milliseconds]) => milliseconds)).toEqual([7000]);
    send.mockResolvedValueOnce(answer(tooMany, 429, { 'Retry-After': '3600' }));
    await expect(porkbun().list(domain)).rejects.toThrow('Too many requests');
    expect(pause).toHaveBeenCalledTimes(1);
  });

  it('names the wrong field of an answer it does not understand, and never its content', async () => {
    send.mockResolvedValueOnce(answer({ status: 'SUCCESS', records: [{ ...recorded.retrieve.records[0], id: 5 }] }));
    await expect(porkbun().list(domain)).rejects.toThrow(/does not understand: records\.0\.id$/);
    send.mockResolvedValueOnce(answer('<html>private</html>'));
    await expect(porkbun().list(domain)).rejects.toThrow(/does not understand: the whole response$/);
  });

  it('never takes an error for a success, whatever its form', async () => {
    send.mockResolvedValueOnce(answer({ status: 'ERROR', message: 'No', next_action: null }));
    await expect(porkbun().delete(domain, '1')).rejects.toThrow('Porkbun refused: No');
    send.mockResolvedValueOnce(answer({ message: 'Something else' }));
    await expect(porkbun().delete(domain, '1')).rejects.toThrow(/does not understand: status$/);
  });

  it('tries again when Porkbun says that it can help', async () => {
    const busy = { status: 'ERROR', code: 'IDEMPOTENCY_KEY_IN_USE', message: 'Busy', next_action: { retryable: true } };
    send.mockResolvedValueOnce(answer(busy, 409));
    send.mockResolvedValueOnce(answer(recorded.changed));
    await porkbun().delete(domain, '1');
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('stops when it is asked to', async () => {
    const stopping = new AbortController();
    send.mockImplementation(async () => {
      stopping.abort(new Error('stopped'));
      throw new TypeError('fetch failed');
    });
    await expect(porkbun(stopping.signal).list(domain)).rejects.toThrow('stopped');
    expect(send).toHaveBeenCalledTimes(1);
  });
});
