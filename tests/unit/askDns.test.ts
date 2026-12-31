import { createSocket } from 'node:dgram';
import { expect, it, onTestFinished } from 'vitest';
import { askDnsServer } from '../../src/worker/domains/askDns';

const headerBytes = 12;
const refused = 5;
const missing = 3;

/**
 * A DNS server that answers each question with this address, or with an error. `delays` are the milliseconds before the answer
 * to the first question, the second and so on, and null for none.
 */
async function serve(answer: { address: string } | { code: number }, delays: (number | null)[] = []) {
  const server = createSocket('udp4');
  let count = 0;
  server.on('message', (question, { port, address }) => {
    const delay = delays[count] === undefined ? 0 : delays[count];
    count += 1;
    if (delay === null) return;
    const [code, bytes] = 'code' in answer ? [answer.code, []] : [0, answer.address.split('.').map(Number)];
    const header = Buffer.from(question.subarray(0, headerBytes));
    header.writeUInt16BE(0x8180 + code, 2);
    header.writeUInt16BE(bytes.length > 0 ? 1 : 0, 6);
    header.writeUInt32BE(0, 8);
    // The name and the type of the question, without what comes after it.
    const asked = question.subarray(headerBytes, question.indexOf(0, headerBytes) + 5);
    const record = bytes.length > 0 ? Buffer.from([0xc0, headerBytes, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, ...bytes]) : [];
    const whole = Buffer.concat([header, asked, Buffer.from(record)]);
    setTimeout(() => server.send(whole, port, address), delay);
  });
  await new Promise<void>((resolve) => server.bind(0, '127.0.0.1', resolve));
  onTestFinished(() => void server.close());
  return `127.0.0.1:${server.address().port}`;
}
const address = '203.0.113.30';
const question = { name: 'photos.example.com', type: 'A' } as const;
const { signal } = new AbortController();

it('tells an address, no record and no answer apart', async () => {
  expect(await askDnsServer(await serve({ address: '203.0.113.30' }), question, signal)).toEqual(['203.0.113.30']);
  expect(await askDnsServer(await serve({ code: missing }), question, signal)).toEqual([]);
  expect(await askDnsServer(await serve({ code: refused }), question, signal)).toBeNull();
});

it('asks once more when a packet is lost', async () => {
  expect(await askDnsServer(await serve({ address }, [null, 0]), question, signal)).toEqual([address]);
});

it('takes an answer that needs 1.7 seconds, and waits no longer than 2', async () => {
  expect(await askDnsServer(await serve({ address }, [1700, null]), question, signal)).toEqual([address]);
  const askedAt = Date.now();
  expect(await askDnsServer(await serve({ address }, [null, null]), question, signal)).toBeNull();
  expect(Date.now() - askedAt).toBeLessThan(2500);
});

it('stops with the job', async () => {
  const silent = createSocket('udp4');
  await new Promise<void>((resolve) => silent.bind(0, '127.0.0.1', resolve));
  onTestFinished(() => void silent.close());
  const stopping = new AbortController();
  const asking = askDnsServer(`127.0.0.1:${silent.address().port}`, question, stopping.signal);
  stopping.abort(new Error('Stopping'));
  await expect(asking).rejects.toThrow('Stopping');
});
