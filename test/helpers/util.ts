// Utilities for testing

import { createReadStream, openAsBlob, type ReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

const filename = fileURLToPath(import.meta.url);
const dirname = path.dirname(filename);

/**
 * A mock readable-stream, using string to read from
 */
export class SourceStream extends Readable {
  private buf: Uint8Array;

  constructor(buf: Uint8Array) {
    super();
    this.buf = buf;
  }

  public _read() {
    this.push(this.buf);
    this.push(null); // push the EOF-signaling `null` chunk
  }
}

export async function makeByteReadableStreamFromFile(filename: string) {
  const blob = await openAsBlob(filename);

  return {
    fileSize: blob.size,
    stream: blob.stream()
  };
}

export async function makeDefaultReadableStreamFromFile(filename: string) {
  const fileInfo = await stat(filename);
  const nodeStream = createReadStream(filename);

  return {
    fileSize: fileInfo.size,
    stream: Readable.toWeb(nodeStream)
  };
}

export const samplePath = path.join(dirname, '../samples');

/** Path of a file in `test/samples`, such as `sampleFile('mp3/id3v2.3.mp3')` */
export const sampleFile = (name: string) => path.join(samplePath, name);

/** The bytes of a file in `test/samples` */
export const readSample = (name: string): Promise<Buffer> => readFile(sampleFile(name));

/** Wait for the file descriptor to close, including when parsing stops before EOF. */
export async function closeReadStream(stream: ReadStream): Promise<void> {
  if (stream.closed) {
    return;
  }
  const closed = new Promise<void>(resolve => {
    const ignoreError = () => undefined;
    stream.on('error', ignoreError);
    stream.once('close', () => {
      stream.off('error', ignoreError);
      resolve();
    });
  });
  stream.destroy();
  await closed;
}
