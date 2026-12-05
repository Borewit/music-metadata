import { InvalidFileError } from './errors.js';
import type { ByteSource } from './source.shared.js';

export type WriteChunk =
  | Uint8Array
  | {
      source: ByteSource;
      offset: number;
      length: number;
    };

export interface BufferWriteOptions {
  /** Build the update and return the expected byte count without writing. */
  dryRun?: boolean;
}

export interface BufferWriteResult {
  bytesWritten: number;
}

/**
 * Write chunks to a new Uint8Array buffer.
 *
 * The input chunks may include Uint8Array values and source ranges that are
 * read lazily. The output is assembled in memory: a source range is read
 * directly into the output, which shares no memory with the chunks.
 */
export async function writeBuffer(
  chunks: readonly WriteChunk[],
  options: BufferWriteOptions = {}
): Promise<Uint8Array> {
  const totalBytes = chunks.reduce((sum, chunk) => sum + chunk.length, 0);

  if (options.dryRun) {
    return new Uint8Array(totalBytes);
  }

  const output = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    if (chunk instanceof Uint8Array) {
      output.set(chunk, offset);
    } else {
      // Read a source range into its place in the output, rather than into a buffer of its own
      const destination = output.subarray(offset, offset + chunk.length);
      const bytes = await chunk.source.read(chunk.offset, chunk.length, destination);
      if (bytes.length !== chunk.length) {
        throw new InvalidFileError(
          `Unexpected end of file: need ${chunk.length} byte(s) at offset ${chunk.offset}, but read ${bytes.length}`
        );
      }
      if (bytes.buffer !== output.buffer || bytes.byteOffset !== destination.byteOffset) {
        // The source did not read into the destination
        output.set(bytes, offset);
      }
    }
    offset += chunk.length;
  }
  return output;
}
