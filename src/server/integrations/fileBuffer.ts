import { closeSync, fstatSync, openSync, readSync } from 'node:fs';

const longestNumberBytes = 8;

/**
 * Lets `work` read a large file as if all of it were in memory, for a library that takes only a `Buffer`. Each access
 * reads just its bytes. It has only what `mmdb-lib` calls, so compare that when its version changes: any other
 * property fails instead of answering for an empty buffer.
 */
export function withFileBuffer<Answer>(file: string, work: (content: Buffer) => Answer): Answer {
  const descriptor = openSync(file, 'r');
  try {
    const { size } = fstatSync(descriptor);
    const read = (offset: number, length: number): Buffer => {
      const bytes = Buffer.alloc(length);
      return bytes.subarray(0, readSync(descriptor, bytes, 0, length, offset));
    };
    const readNumberAt = (offset: number) => read(offset, longestNumberBytes);
    const methods: Partial<Record<keyof Buffer, unknown>> = {
      length: size,
      subarray: (start: number, end: number) => read(start, end - start),
      toString: (encoding: BufferEncoding, start: number, end: number) => read(start, end - start).toString(encoding),
      readUInt8: (offset: number) => readNumberAt(offset).readUInt8(),
      readUInt16BE: (offset: number) => readNumberAt(offset).readUInt16BE(),
      readUInt32BE: (offset: number) => readNumberAt(offset).readUInt32BE(),
      readInt32BE: (offset: number) => readNumberAt(offset).readInt32BE(),
      readUIntBE: (offset: number, length: number) => readNumberAt(offset).readUIntBE(0, length),
      readFloatBE: (offset: number) => readNumberAt(offset).readFloatBE(),
      readDoubleBE: (offset: number) => readNumberAt(offset).readDoubleBE(),
    };
    const content = new Proxy(Buffer.alloc(0), {
      get: (_, key) => {
        if (typeof key === 'string' && /^\d+$/.test(key)) return read(Number(key), 1)[0];
        if (key in methods) return methods[key as keyof Buffer];
        throw new Error(`A file cannot be read with ${String(key)}`);
      },
    });
    return work(content);
  } finally {
    closeSync(descriptor);
  }
}
