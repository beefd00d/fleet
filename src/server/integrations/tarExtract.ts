import { Transform } from 'node:stream';

const blockBytes = 512;
const nameBytes = 100;
const sizeStart = 124;
const sizeEnd = 136;
const typeAt = 156;
/** Of a plain file, in the present form of the format and the old one. Others can have the same name, such as its extra header. */
const fileTypes = ['0', '\0'];
const octal = 8;

/** Gives only the content of the first file in a tar archive whose name ends with `suffix`. Its path is never used, so it can point nowhere. */
export function extractFromTar(suffix: string): Transform {
  let header = Buffer.alloc(0);
  /** What is left of the present entry, with the zeros that fill its last block. */
  let contentLeft = 0;
  let paddingLeft = 0;
  let state: 'searching' | 'wanted' | 'done' = 'searching';
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      let rest = chunk;
      while (rest.length > 0 && state !== 'done') {
        if (contentLeft > 0) {
          const part = rest.subarray(0, contentLeft);
          if (state === 'wanted') this.push(part);
          contentLeft -= part.length;
          rest = rest.subarray(part.length);
          if (contentLeft === 0 && state === 'wanted') state = 'done';
        } else if (paddingLeft > 0) {
          const skipped = Math.min(paddingLeft, rest.length);
          paddingLeft -= skipped;
          rest = rest.subarray(skipped);
        } else {
          const missing = blockBytes - header.length;
          header = Buffer.concat([header, rest.subarray(0, missing)]);
          rest = rest.subarray(missing);
          if (header.length < blockBytes) break;
          const name = header.toString('latin1', 0, nameBytes).replace(/\0.*$/s, '');
          const size = parseInt(header.toString('latin1', sizeStart, sizeEnd), octal) || 0;
          const isFile = fileTypes.includes(header.toString('latin1', typeAt, typeAt + 1));
          header = Buffer.alloc(0);
          contentLeft = size;
          paddingLeft = (blockBytes - (size % blockBytes)) % blockBytes;
          if (isFile && size > 0 && name.endsWith(suffix)) state = 'wanted';
        }
      }
      done();
    },
    flush(done) {
      done(state === 'done' ? null : new Error(`The archive has no complete file ${suffix}`));
    },
  });
}
