import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface FakeEntry {
  /** One character for each byte. */
  name: string;
  type?: 'file' | 'folder' | 'link';
  size?: number;
  /** Seconds since 1970. */
  time?: number;
  mode?: number;
  owner?: string;
}

interface FakeStorage {
  /** By path, as Fleet asks for it. */
  folders: Record<string, FakeEntry[]>;
  forbidden?: string[];
  extensions?: string[];
  /** Blocks of 1 GiB: all, free, and free for the login. */
  space?: [all: number, free: number, usable: number];
  isReadOnly?: boolean;
  /** What ssh itself writes into its log. It starts `LocalCommand` when this has `Authenticated to`. */
  messages?: string[];
  /** What the server says before the login, which ssh shows apart from its log. */
  greeting?: string;
  /** The server sends this again and again beside its answers: to ssh's log as debug messages, or to standard error. */
  flood?: 'log' | 'greeting';
  /** ssh ends with this code, and no SFTP begins. */
  endsWith?: number;
  /** The connection ends at the first request to read a folder. */
  hangsUp?: boolean;
  /** Nothing is ever answered. */
  hangs?: boolean;
}

export const spaceExtension = 'statvfs@openssh.com';

/** Stands in for ssh and for the SFTP server behind it, and writes down what it was given. */
const server = String.raw`
const { appendFileSync, readFileSync, writeSync } = require('node:fs');
const { execSync } = require('node:child_process');
const { join } = require('node:path');
const here = __dirname;
appendFileSync(join(here, 'ssh.log'), JSON.stringify(process.argv.slice(2)) + '\n');
const known = process.argv.find((one) => one.startsWith('UserKnownHostsFile=')).split('=')[1];
appendFileSync(join(here, 'known.log'), readFileSync(known, 'utf8'));
const storage = JSON.parse(readFileSync(join(here, 'storage.json'), 'utf8'));
const option = (name) => process.argv.find((one) => one.startsWith(name + '=')).slice(name.length + 1);
const log = process.argv[process.argv.indexOf('-E') + 1];
if (storage.greeting) writeSync(2, storage.greeting + '\n');
for (const line of storage.messages ?? ['Authenticated to storage.example.dev ([192.0.2.9]:22) using "password".']) {
  appendFileSync(log, line + '\n');
  if (line.startsWith('Authenticated to ') && option('PermitLocalCommand') === 'yes') execSync(option('LocalCommand'));
}
if (storage.flood) {
  const part = 'x\n'.repeat(8000);
  setInterval(() => (storage.flood === 'log' ? appendFileSync(log, part) : process.stderr.write(part)), 1);
}
if (storage.endsWith !== undefined) process.exit(storage.endsWith);
const number = (value) => { const bytes = Buffer.alloc(4); bytes.writeUInt32BE(value); return bytes; };
const long = (value) => { const bytes = Buffer.alloc(8); bytes.writeBigUInt64BE(BigInt(value)); return bytes; };
const text = (value) => Buffer.concat([number(Buffer.from(value, 'latin1').length), Buffer.from(value, 'latin1')]);
const send = (...parts) => {
  const body = Buffer.concat(parts);
  process.stdout.write(Buffer.concat([number(body.length), body]));
};
const types = { folder: 0o040000, file: 0o100000, link: 0o120000 };
const describe = ({ name, type = 'file', size = 0, time = 0, mode = 0o644, owner = 'root' }) => Buffer.concat([
  text(name),
  text('-rw-r--r--    1 ' + owner + '     root     ' + size + ' Dec 31 12:00 ' + name),
  number(0xd), long(size), number(types[type] | mode), number(time), number(time),
]);
let waiting = Buffer.alloc(0);
const open = [];
process.stdin.on('data', (part) => {
  waiting = Buffer.concat([waiting, part]);
  while (waiting.length >= 4 && waiting.length >= 4 + waiting.readUInt32BE()) {
    const packet = waiting.subarray(4, 4 + waiting.readUInt32BE());
    waiting = waiting.subarray(4 + packet.length);
    answer(packet);
  }
});
process.stdin.on('end', () => process.exit(0));
function answer(packet) {
  const type = packet[0];
  const first = type === 1 ? '' : packet.subarray(9, 9 + packet.readUInt32BE(5)).toString('latin1');
  appendFileSync(join(here, 'packets.log'), type + ' ' + JSON.stringify(first) + '\n');
  if (storage.hangs) return;
  if (type === 1) {
    return send(Buffer.from([2]), number(3), ...(storage.extensions ?? []).flatMap((name) => [text(name), text('1')]));
  }
  const id = packet.subarray(1, 5);
  const status = (code) => send(Buffer.from([101]), id, number(code), text('a message of the server'), text(''));
  if (type === 11) {
    if (storage.forbidden?.includes(first)) return status(3);
    const entries = storage.folders[first];
    if (!entries) return status(2);
    open.push([...entries]);
    return send(Buffer.from([102]), id, text(String(open.length - 1)));
  }
  if (type === 12) {
    if (storage.hangsUp) process.exit(255);
    const part = open[Number(first)].splice(0, 100);
    if (part.length === 0) return status(1);
    return send(Buffer.from([104]), id, number(part.length), ...part.map(describe));
  }
  if (type === 4) return status(0);
  if (type === 200 && storage.space) {
    const [all, free, usable] = storage.space;
    const size = 1024 ** 3;
    return send(Buffer.from([201]), id, ...[size, size, all, free, usable, 0, 0, 0, 1, storage.isReadOnly ? 1 : 0, 255].map(long));
  }
  return status(8);
}
`;

/** Writes the programs into a folder that the test puts first in PATH. */
export function createFakeSftp(folder: string) {
  const write = (name: string, content: string) => {
    writeFileSync(join(folder, name), content);
    chmodSync(join(folder, name), 0o700);
  };
  write('ssh', `#!${process.execPath}\n${server}`);
  write('sshpass', `#!/bin/sh\ncat <&3 >> "$(dirname "$0")/password.log"\nshift 2\nexec "$@"\n`);
  const readLog = (name: string) => {
    const file = join(folder, name);
    return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
  };
  return {
    set: (storage: FakeStorage) => writeFileSync(join(folder, 'storage.json'), JSON.stringify(storage)),
    /** The arguments of each call of ssh. */
    logins: () => readLog('ssh.log').map((line) => JSON.parse(line) as string[]),
    passwords: () => readLog('password.log'),
    knownHosts: () => readLog('known.log'),
    /** Everything that Fleet asked the server for, by the number of its type. */
    requests: () =>
      readLog('packets.log').map((line) => {
        const [type = '', ...rest] = line.split(' ');
        return { type: Number(type), about: JSON.parse(rest.join(' ')) as string };
      }),
  };
}
