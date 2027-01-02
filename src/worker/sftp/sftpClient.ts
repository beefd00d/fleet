import type { Readable, Writable } from 'node:stream';

// Version 3 of the SFTP protocol, as far as looking needs it: https://datatracker.ietf.org/doc/html/draft-ietf-secsh-filexfer-02.
// The program `sftp` is not used, because it prints a line break in a file name as it is, so a name could pass for other files.

/**
 * Everything that Fleet can send. None of these can change anything on the server, and a request that is not in this list cannot be made:
 * `send` takes no other. `extended` is only ever `statvfs@openssh.com`, which asks for the free space.
 */
export const sftpRequests = { init: 1, close: 4, openDirectory: 11, readDirectory: 12, extended: 200 } as const;
type SftpRequest = keyof typeof sftpRequests;

const answers = { version: 2, status: 101, handle: 102, name: 104, extendedReply: 201 } as const;
const protocolVersion = 3;
const spaceExtension = 'statvfs@openssh.com';
/** OpenSSH has it since 8.5, and since then does not offer `renameExtension` to a login that may only read. */
const limitsExtension = 'limits@openssh.com';
const renameExtension = 'posix-rename@openssh.com';

const endOfList = 1;
const noSuchFile = 2;
const permissionDenied = 3;
const mostPacketBytes = 256 * 1024;
export const mostSessionBytes = 64 * 1024 * 1024;
/** Far more than any filesystem takes. */
const longestNameBytes = 1024;
/** The long form of an entry begins with its kind and its owner. */
const longFormStartBytes = 200;
const mostExtensions = 100;
const lengthBytes = 4;

const attributeFlags = { size: 0x1, owner: 0x2, permissions: 0x4, times: 0x8, extended: 0x8000_0000 } as const;
const fileTypeMask = 0o170_000;
const fileTypes: Readonly<Record<number, SftpEntry['kind']>> = { 0o040_000: 'folder', 0o100_000: 'file' };
const kindsOfLongName: Readonly<Record<string, SftpEntry['kind']>> = { d: 'folder', '-': 'file' };
const readOnlyFilesystem = 1n;

export interface SftpEntry {
  /** As the server sent it. It can have any byte but a slash and zero, and is never shown without a check. */
  name: Buffer;
  kind: 'file' | 'folder' | 'other';
  sizeBytes: number | null;
  changedAt: Date | null;
  permissions: number | null;
  /** The user as the server writes it into its long form of the entry, or null. */
  owner: string | null;
}

export interface SftpServerSpace {
  usedBytes: number;
  /** What this login can still use. */
  freeBytes: number;
  totalBytes: number;
  isReadOnly: boolean;
}

/**
 * `missing` and `forbidden` are about one folder. `answer` is one that no SFTP server gives, and `closed` the end of the connection.
 * No text here has words of the server.
 */
export class SftpError extends Error {
  constructor(
    readonly kind: 'missing' | 'forbidden' | 'failed' | 'answer' | 'closed',
    message: string,
  ) {
    super(message);
  }
}

const strangeAnswer = () => new SftpError('answer', 'The server sent a response that Fleet does not understand');
const isAbout = (name: Buffer, text: string) => name.equals(Buffer.from(text));
export const isOwnFolder = ({ name }: SftpEntry) => isAbout(name, '.');
const isParentFolder = ({ name }: SftpEntry) => isAbout(name, '..');

/** Reads one packet from its start to its end. The server chose every length in it. */
class PacketReader {
  #position = 0;

  constructor(private readonly packet: Buffer) {}

  #take(length: number): Buffer {
    const end = this.#position + length;
    if (end > this.packet.length) throw strangeAnswer();
    const part = this.packet.subarray(this.#position, end);
    this.#position = end;
    return part;
  }

  byte = () => this.#take(1).readUInt8();
  number = () => this.#take(4).readUInt32BE();
  long = () => this.#take(8).readBigUInt64BE();
  text = () => this.#take(this.number());
  hasMore = () => this.#position < this.packet.length;

  /** One that JavaScript cannot count is no size of a file. */
  size(): number | null {
    const size = Number(this.long());
    return Number.isSafeInteger(size) ? size : null;
  }
}

const numberOf = (value: number) => {
  const bytes = Buffer.alloc(lengthBytes);
  bytes.writeUInt32BE(value);
  return bytes;
};
const textOf = (value: Buffer) => Buffer.concat([numberOf(value.length), value]);

/** One session. It asks one thing at a time. */
export class SftpClient {
  readonly #packets: AsyncGenerator<PacketReader, undefined>;
  #extensions = new Set<string>();
  #lastId = 0;
  #receivedBytes = 0;
  #receivedEntries = 0;

  constructor(
    private readonly input: Writable,
    output: Readable,
  ) {
    this.#packets = this.#readPackets(output);
  }

  /** Of the whole session. Whoever looks through folders stops long before the limit. */
  get receivedBytes(): number {
    return this.#receivedBytes;
  }

  get receivedEntries(): number {
    return this.#receivedEntries;
  }

  async *#readPackets(output: Readable): AsyncGenerator<PacketReader, undefined> {
    let received = Buffer.alloc(0);
    try {
      for await (const part of output as AsyncIterable<Buffer>) {
        this.#receivedBytes += part.length;
        if (this.#receivedBytes > mostSessionBytes)
          throw new SftpError('answer', 'The server sent far more data than a file list');
        received = Buffer.concat([received, part]);
        while (received.length >= lengthBytes) {
          const length = received.readUInt32BE();
          if (length === 0 || length > mostPacketBytes) throw strangeAnswer();
          if (received.length < lengthBytes + length) break;
          yield new PacketReader(received.subarray(lengthBytes, lengthBytes + length));
          received = received.subarray(lengthBytes + length);
        }
      }
    } catch (error) {
      if (error instanceof SftpError) throw error;
    }
    return undefined;
  }

  /** The first thing that both sides say. */
  async begin() {
    this.#send('init', numberOf(protocolVersion));
    const packet = await this.#nextPacket();
    if (packet.byte() !== answers.version || packet.number() !== protocolVersion) throw strangeAnswer();
    for (let count = 0; packet.hasMore() && count < mostExtensions; count += 1) {
      const name = packet.text().toString('latin1');
      packet.text();
      this.#extensions.add(name);
    }
  }

  /**
   * Whether the server lets this login change files, as far as it says so: true, false, or null where it does not. Only a newer OpenSSH
   * tells the two apart.
   */
  get offersChanges(): boolean | null {
    return this.#extensions.has(limitsExtension) ? this.#extensions.has(renameExtension) : null;
  }

  /** What is in a folder, in the parts in which the server sends it, without the folder above. */
  async *list(path: Buffer): AsyncGenerator<SftpEntry[], undefined> {
    const handle = await this.#openDirectory(path);
    let canClose = true;
    try {
      for (;;) {
        const entries = await this.#readDirectory(handle);
        if (!entries) break;
        yield entries.filter((entry) => !isParentFolder(entry));
      }
    } catch (error) {
      canClose = error instanceof SftpError && error.kind !== 'closed' && error.kind !== 'answer';
      throw error;
    } finally {
      // Also when whoever asked has seen enough.
      if (canClose) await this.#close(handle);
    }
    return undefined;
  }

  get offersSpace(): boolean {
    return this.#extensions.has(spaceExtension);
  }

  /** Null when the server does not say it. */
  async readSpace(path: Buffer): Promise<SftpServerSpace | null> {
    if (!this.offersSpace) return null;
    const { type, packet } = await this.#ask('extended', textOf(Buffer.from(spaceExtension)), textOf(path));
    if (type === answers.status) {
      packet.number();
      return null;
    }
    if (type !== answers.extendedReply) throw strangeAnswer();
    const [, blockBytes, blocks, freeBlocks, usableBlocks, , , , , flags] = Array.from({ length: 11 }, packet.long);
    if (blockBytes === undefined || blocks === undefined || freeBlocks === undefined || usableBlocks === undefined) {
      throw strangeAnswer();
    }
    const total = blocks * blockBytes;
    // A server that knows nothing about its space can answer with zeros.
    if (total === 0n || freeBlocks > blocks || usableBlocks > freeBlocks) return null;
    if (total > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    return {
      usedBytes: Number((blocks - freeBlocks) * blockBytes),
      freeBytes: Number(usableBlocks * blockBytes),
      totalBytes: Number(total),
      isReadOnly: ((flags ?? 0n) & readOnlyFilesystem) !== 0n,
    };
  }

  async #openDirectory(path: Buffer): Promise<Buffer> {
    const { type, packet } = await this.#ask('openDirectory', textOf(path));
    if (type === answers.handle) return packet.text();
    if (type !== answers.status) throw strangeAnswer();
    throw explainStatus(packet.number());
  }

  /** Null at the end of the list. */
  async #readDirectory(handle: Buffer): Promise<SftpEntry[] | null> {
    const { type, packet } = await this.#ask('readDirectory', textOf(handle));
    if (type === answers.status) {
      const status = packet.number();
      if (status === endOfList) return null;
      throw explainStatus(status);
    }
    if (type !== answers.name) throw strangeAnswer();
    const count = packet.number();
    // Without an entry the list would never end.
    if (count === 0) throw strangeAnswer();
    const entries: SftpEntry[] = [];
    while (entries.length < count) entries.push(readEntry(packet));
    this.#receivedEntries += count;
    return entries;
  }

  async #close(handle: Buffer) {
    await this.#ask('close', textOf(handle));
  }

  async #ask(request: Exclude<SftpRequest, 'init'>, ...content: Buffer[]) {
    this.#lastId += 1;
    this.#send(request, numberOf(this.#lastId), ...content);
    const packet = await this.#nextPacket();
    const type = packet.byte();
    if (packet.number() !== this.#lastId) throw strangeAnswer();
    return { type, packet };
  }

  #send(request: SftpRequest, ...content: Buffer[]) {
    const body = Buffer.concat([Buffer.from([sftpRequests[request]]), ...content]);
    this.input.write(Buffer.concat([numberOf(body.length), body]));
  }

  async #nextPacket(): Promise<PacketReader> {
    const { value } = await this.#packets.next();
    if (!value) throw new SftpError('closed', 'The server ended the connection');
    return value;
  }
}

function explainStatus(status: number): SftpError {
  if (status === noSuchFile) return new SftpError('missing', 'is not there');
  if (status === permissionDenied) return new SftpError('forbidden', 'cannot be opened by this login');
  return new SftpError('failed', 'cannot be read');
}

function readEntry(packet: PacketReader): SftpEntry {
  const name = packet.text();
  const longName = packet.text().toString('latin1', 0, longFormStartBytes);
  const flags = packet.number();
  const has = (flag: keyof typeof attributeFlags) => (flags & attributeFlags[flag]) !== 0;
  const sizeBytes = has('size') ? packet.size() : null;
  if (has('owner')) {
    packet.number();
    packet.number();
  }
  const permissions = has('permissions') ? packet.number() : null;
  let changedAt: Date | null = null;
  if (has('times')) {
    packet.number();
    changedAt = new Date(packet.number() * 1000);
  }
  if (has('extended')) {
    for (let left = packet.number(); left > 0; left -= 1) {
      packet.text();
      packet.text();
    }
  }
  // It would lead out of the folder, and no server that works has one.
  if (name.length === 0 || name.length > longestNameBytes || name.includes(0) || name.includes('/'))
    throw strangeAnswer();
  const kind = permissions === null ? kindsOfLongName[longName.charAt(0)] : fileTypes[permissions & fileTypeMask];
  return {
    name: Buffer.from(name),
    kind: kind ?? 'other',
    sizeBytes,
    changedAt,
    permissions,
    owner: /^\S+\s+\S+\s+(\S+)\s/.exec(longName)?.[1] ?? null,
  };
}
