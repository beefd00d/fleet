import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { SftpClient, SftpError, sftpRequests, type SftpEntry } from '../../src/worker/sftp/sftpClient';
import { summarizeFolder } from '../../src/worker/sftp/walkFolder';

const number = (value: number) => {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(value);
  return bytes;
};
const text = (value: Buffer | string) => Buffer.concat([number(Buffer.from(value).length), Buffer.from(value)]);
const packet = (...parts: Buffer[]) => {
  const body = Buffer.concat(parts);
  return Buffer.concat([number(body.length), body]);
};
const version = packet(Buffer.from([2]), number(3));
const sizeAndMode = 0x5;
const entry = (name: Buffer | string, mode = 0o100_644, size = 1n) => {
  const length = Buffer.alloc(8);
  length.writeBigUInt64BE(size);
  return Buffer.concat([text(name), text('whatever the server likes'), number(sizeAndMode), length, number(mode)]);
};
const names = (id: number, ...entries: Buffer[]) =>
  packet(Buffer.from([104]), number(id), number(entries.length), ...entries);
const handle = (id: number) => packet(Buffer.from([102]), number(id), text('h'));
const status = (id: number, code: number) => packet(Buffer.from([101]), number(id), number(code), text('x'), text(''));

/** A server that answers each request with the next of these bytes, whatever was asked. */
function play(...answers: Buffer[]) {
  const input = new PassThrough();
  const output = new PassThrough();
  input.on('data', () => {
    const answer = answers.shift();
    if (answer) output.write(answer);
    else output.end();
  });
  return { client: new SftpClient(input, output), output };
}

async function listAll(client: SftpClient): Promise<SftpEntry[]> {
  await client.begin();
  const found: SftpEntry[] = [];
  for await (const part of client.list(Buffer.from('.'))) found.push(...part);
  return found;
}
const isStrange = (error: unknown) => error instanceof SftpError && error.kind === 'answer';

it('can send nothing that changes a file', () => {
  // Opening a file (3) is not among them, and neither is a write, a removal, a rename or a change of rights.
  expect(sftpRequests).toEqual({ init: 1, close: 4, openDirectory: 11, readDirectory: 12, extended: 200 });
});

describe('a hostile answer', () => {
  it('keeps a name with a line break as one name', async () => {
    const forged = 'a\n-rw-r--r-- 1 0 0 5 Dec 31 12:00 forged';
    const { client } = play(version, handle(1), names(2, entry(forged)), status(3, 1), status(4, 0));
    expect((await listAll(client)).map(({ name }) => name.toString())).toEqual([forged]);
  });

  it.each([
    ['a slash', '../../etc/passwd'],
    ['a zero', 'a\0b'],
    ['nothing in it', ''],
  ])('is refused when a name has %s', async (_what, name) => {
    await expect(listAll(play(version, handle(1), names(2, entry(name))).client)).rejects.toSatisfy(isStrange);
  });

  it.each([
    ['says that it is far too long', number(0xffff_ffff)],
    ['is empty', number(0)],
    ['ends in the middle of a name', packet(Buffer.from([104]), number(2), number(1), number(500), Buffer.from('a'))],
    ['has more entries than it holds', packet(Buffer.from([104]), number(2), number(0xffff_ffff))],
    ['has no entry, so that the list never ends', packet(Buffer.from([104]), number(2), number(0))],
    ['is for another request', names(77, entry('a'))],
    ['has a name that is longer than a name can be', names(2, entry('x'.repeat(2000)))],
  ])('is refused when it %s', async (_what, answer) => {
    await expect(listAll(play(version, handle(1), answer).client)).rejects.toSatisfy(isStrange);
  });

  it('can have a size that cannot be counted, which is then not known', async () => {
    const [found] = await listAll(
      play(version, handle(1), names(2, entry('a', 0o100_644, 2n ** 64n - 1n)), status(3, 1), status(4, 0)).client,
    );
    expect(found).toMatchObject({ sizeBytes: null });
  });

  it('that never stops is ended', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const filler = Buffer.alloc(200 * 1024);
    let id = 0;
    let answers = 0;
    input.on('data', () => {
      if (id === 0) output.write(version);
      else if (id === 1) output.write(handle(id));
      else {
        answers += 1;
        // A list of one name, and behind it what nobody asked for.
        output.write(packet(names(id, entry('a')).subarray(4), filler));
      }
      id += 1;
    });
    await expect(listAll(new SftpClient(input, output))).rejects.toBeInstanceOf(SftpError);
    expect(answers).toBeGreaterThan(300);
    expect(answers).toBeLessThan(400);
  });
});

describe('a folder without an end', () => {
  /** Every folder has one more folder in it. */
  function playEndless(name: string) {
    const input = new PassThrough();
    const output = new PassThrough();
    const opened: string[] = [];
    let hasListed = false;
    input.on('data', (request: Buffer) => {
      const type = request[4];
      const id = request.length > 9 ? request.readUInt32BE(5) : 0;
      if (type === sftpRequests.init) output.write(version);
      else if (type === sftpRequests.openDirectory) {
        hasListed = false;
        opened.push(request.subarray(13).toString());
        output.write(handle(id));
      } else if (type === sftpRequests.readDirectory) {
        output.write(hasListed ? status(id, 1) : names(id, entry(name, 0o040_755)));
        hasListed = true;
      } else output.write(status(id, 0));
    });
    return { client: new SftpClient(input, output), opened };
  }
  const now = new Date();

  it('ends at the longest path', async () => {
    const { client, opened } = playEndless('n'.repeat(200));
    await client.begin();
    const summary = await summarizeFolder(client, Buffer.from('.'), { until: Date.now() + 60_000, now });
    expect(summary).toMatchObject({ isComplete: false, newestChange: null });
    expect(Math.max(...opened.map((path) => path.length))).toBeLessThanOrEqual(4096);
  });

  it('keeps only so much of the folders that wait', async () => {
    let id = 0;
    const input = new PassThrough();
    const output = new PassThrough();
    let listed = 0;
    input.on('data', (request: Buffer) => {
      const type = request[4];
      id = request.length > 9 ? request.readUInt32BE(5) : 0;
      if (type === sftpRequests.init) output.write(version);
      else if (type === sftpRequests.openDirectory) output.write(handle(id));
      else if (type === sftpRequests.readDirectory && listed < 50) {
        listed += 1;
        const many = Array.from({ length: 200 }, (_, index) =>
          entry(`${listed}-${index}-`.padEnd(1000, 'n'), 0o040_755),
        );
        output.write(names(id, ...many));
      } else output.write(status(id, type === sftpRequests.readDirectory ? 1 : 0));
    });
    const client = new SftpClient(input, output);
    await client.begin();
    const summary = await summarizeFolder(client, Buffer.from('.'), { until: Date.now() + 60_000, now });
    // 10 MB of names, of which 4 MB may wait.
    expect(summary).toMatchObject({ isComplete: false });
    expect(client.receivedBytes).toBeGreaterThan(10_000_000);
  });

  it('saves what it found when the names take too much', async () => {
    const { client, opened } = playEndless('a');
    await client.begin();
    const limits = { until: Date.now() + 60_000, now, byteLimit: 1000 };
    expect(await summarizeFolder(client, Buffer.from('.'), limits)).toMatchObject({ isComplete: false });
    expect(opened.length).toBeLessThan(20);
  });

  it('ends when its time is over', async () => {
    const { client, opened } = playEndless('a');
    await client.begin();
    const summary = await summarizeFolder(client, Buffer.from('.'), { until: Date.now() - 1, now });
    expect(summary.isComplete).toBe(false);
    expect(opened).toHaveLength(1);
  });
});
