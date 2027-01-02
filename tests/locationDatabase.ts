import { writeFileSync } from 'node:fs';
import { locationDatabaseFileIn } from '../src/server/integrations/dbIpCityLite';
import recorded from './recorded/dbIpCityLite.json' with { type: 'json' };

/** Records as DB-IP City Lite of December 2026 has them, by a name for each. */
export const recordedPlaces = recorded.records;

type Value = string | number | boolean | Value[] | { [key: string]: Value };
type Entry = [ipv4Address: string, record: Value];

const recordBytes = 3;
const nodeBits = 24;
const bitsBeforeIpv4 = 96;
const separatorBytes = 16;
const metadataMarker = Buffer.concat([Buffer.from([0xab, 0xcd, 0xef]), Buffer.from('MaxMind.com')]);

const types = { string: 2, double: 3, unsigned32: 6, map: 7, array: 11, boolean: 14 };
const largestDirectType = 7;
const sizeInOneByte = 29;
const sizeInTwoBytes = 285;

function control(type: number, size: number): Buffer {
  const [sizeBits, extra] =
    size < sizeInOneByte
      ? [size, []]
      : size < sizeInTwoBytes
        ? [sizeInOneByte, [size - sizeInOneByte]]
        : [sizeInOneByte + 1, [(size - sizeInTwoBytes) >> 8, (size - sizeInTwoBytes) & 0xff]];
  return Buffer.from(
    type > largestDirectType ? [sizeBits, type - largestDirectType, ...extra] : [(type << 5) | sizeBits, ...extra],
  );
}

function encode(value: Value): Buffer {
  if (typeof value === 'string')
    return Buffer.concat([control(types.string, Buffer.byteLength(value)), Buffer.from(value)]);
  if (typeof value === 'boolean') return control(types.boolean, Number(value));
  if (typeof value === 'number') {
    const isWhole = Number.isInteger(value);
    const bytes = Buffer.alloc(isWhole ? 4 : 8);
    if (isWhole) bytes.writeUInt32BE(value);
    else bytes.writeDoubleBE(value);
    return Buffer.concat([control(isWhole ? types.unsigned32 : types.double, bytes.length), bytes]);
  }
  if (Array.isArray(value)) return Buffer.concat([control(types.array, value.length), ...value.map(encode)]);
  const entries = Object.entries(value);
  return Buffer.concat([control(types.map, entries.length), ...entries.flatMap((entry) => entry.map(encode))]);
}

/**
 * A small file in the format of the real one (https://maxmind.github.io/MaxMind-DB/), so that tests can place example
 * addresses. The real file is over 100 MB and may not be asked for anything in a test.
 */
export function buildLocationDatabase(
  entries: Entry[],
  databaseType: string = recorded.databaseType,
  builtAt = new Date(recorded.buildEpoch),
): Buffer {
  type Node = [Node | number | null, Node | number | null];
  const root: Node = [null, null];
  const data: Buffer[] = [];
  let dataSize = 0;
  for (const [address, record] of entries) {
    const bits =
      '0'.repeat(bitsBeforeIpv4) +
      address
        .split('.')
        .map((part) => Number(part).toString(2).padStart(8, '0'))
        .join('');
    let node = root;
    for (const bit of bits.slice(0, -1)) {
      const side = Number(bit);
      const next = node[side];
      if (Array.isArray(next)) node = next;
      else {
        const added: Node = [null, null];
        node[side] = added;
        node = added;
      }
    }
    node[Number(bits.at(-1))] = dataSize;
    const encoded = encode(record);
    data.push(encoded);
    dataSize += encoded.length;
  }

  const nodes: Node[] = [];
  const visit = (node: Node) => {
    nodes.push(node);
    node.forEach((next) => Array.isArray(next) && visit(next));
  };
  visit(root);
  const tree = Buffer.alloc(nodes.length * recordBytes * 2);
  nodes.flat().forEach((next, index) => {
    const value =
      next === null ? nodes.length : Array.isArray(next) ? nodes.indexOf(next) : nodes.length + separatorBytes + next;
    tree.writeUIntBE(value, index * recordBytes, recordBytes);
  });
  const metadata = {
    binary_format_major_version: 2,
    binary_format_minor_version: 0,
    build_epoch: Math.floor(builtAt.getTime() / 1000),
    database_type: databaseType,
    description: { en: 'Test' },
    ip_version: recorded.ipVersion,
    languages: ['en'],
    node_count: nodes.length,
    record_size: nodeBits,
  };
  return Buffer.concat([tree, Buffer.alloc(separatorBytes), ...data, metadataMarker, encode(metadata)]);
}

/** What the lookup answers in the browser tests: only these two addresses have a place. */
export const writeExampleLookups = (dataDirectory: string) =>
  writeFileSync(
    locationDatabaseFileIn(dataDirectory),
    buildLocationDatabase([
      ['192.0.2.30', recordedPlaces.newYork],
      ['198.51.100.20', recordedPlaces.frankfurt],
    ]),
  );
