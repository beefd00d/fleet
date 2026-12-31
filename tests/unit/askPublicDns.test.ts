import { createSocket } from 'node:dgram';
import { expect, it, onTestFinished } from 'vitest';
import { askPublicDns } from '../../src/worker/domains/askPublicDns';

const headerBytes = 12;
const refused = 5;
const missing = 3;

/** A DNS server that answers each question with this address, or with an error. */
async function serve(answer: { address: string } | { code: number }) {
  const server = createSocket('udp4');
  server.on('message', (question, { port, address }) => {
    const [code, bytes] = 'code' in answer ? [answer.code, []] : [0, answer.address.split('.').map(Number)];
    const header = Buffer.from(question.subarray(0, headerBytes));
    header.writeUInt16BE(0x8180 + code, 2);
    header.writeUInt16BE(bytes.length > 0 ? 1 : 0, 6);
    header.writeUInt32BE(0, 8);
    // The name and the type of the question, without what comes after it.
    const asked = question.subarray(headerBytes, question.indexOf(0, headerBytes) + 5);
    const record = bytes.length > 0 ? Buffer.from([0xc0, headerBytes, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, ...bytes]) : [];
    server.send(Buffer.concat([header, asked, Buffer.from(record)]), port, address);
  });
  await new Promise<void>((resolve) => server.bind(0, '127.0.0.1', resolve));
  onTestFinished(() => void server.close());
  return `127.0.0.1:${server.address().port}`;
}
const question = { name: 'photos.example.com', type: 'A' } as const;
const { signal } = new AbortController();

it('tells an address, no record and no answer apart', async () => {
  expect(await askPublicDns(await serve({ address: '203.0.113.30' }), question, signal)).toEqual(['203.0.113.30']);
  expect(await askPublicDns(await serve({ code: missing }), question, signal)).toEqual([]);
  expect(await askPublicDns(await serve({ code: refused }), question, signal)).toBeNull();
});

it('stops with the job', async () => {
  const silent = createSocket('udp4');
  await new Promise<void>((resolve) => silent.bind(0, '127.0.0.1', resolve));
  onTestFinished(() => void silent.close());
  const stopping = new AbortController();
  const asking = askPublicDns(`127.0.0.1:${silent.address().port}`, question, stopping.signal);
  stopping.abort(new Error('Stopping'));
  await expect(asking).rejects.toThrow('Stopping');
});
