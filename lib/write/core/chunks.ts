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

/** Maximum number of bytes read at once, to copy or to compare */
export const maxPieceSize = 1024 * 1024;

export function getLength(chunks: readonly WriteChunk[]): number {
  return chunks.reduce((sum, chunk) => sum + chunk.length, 0);
}

/**
 * Read the output which the chunks describe, in consecutive pieces.
 * Every way to write the output uses it. Each piece is in the same buffer: use it before reading the next one.
 * @param chunks - Bytes, and ranges of the source which are read directly into the piece
 * @param pieceSize - Length of each piece, except for the last one
 */
export async function* readPieces(
  chunks: readonly WriteChunk[],
  pieceSize = maxPieceSize
): AsyncGenerator<Uint8Array, void> {
  const piece = new Uint8Array(Math.min(pieceSize, getLength(chunks)));
  let filled = 0;
  for (const chunk of chunks) {
    for (let start = 0; start < chunk.length; ) {
      const length = Math.min(chunk.length - start, piece.length - filled);
      const target = piece.subarray(filled, filled + length);
      if (chunk instanceof Uint8Array) {
        target.set(chunk.subarray(start, start + length));
      } else {
        await readRange(chunk.source, chunk.offset + start, target);
      }
      start += length;
      filled += length;
      if (filled === piece.length) {
        yield piece;
        filled = 0;
      }
    }
  }
  if (filled > 0) {
    yield piece.subarray(0, filled);
  }
}

async function readRange(source: ByteSource, offset: number, target: Uint8Array): Promise<void> {
  const bytes = await source.read(offset, target.length, target);
  if (bytes.length !== target.length) {
    throw new InvalidFileError(
      `Unexpected end of file: need ${target.length} byte(s) at offset ${offset}, but read ${bytes.length}`
    );
  }
  if (bytes.buffer !== target.buffer || bytes.byteOffset !== target.byteOffset) {
    // The source did not read into the target
    target.set(bytes);
  }
}

/** Write chunks to a new Uint8Array, which shares no memory with the chunks. */
export async function writeBuffer(
  chunks: readonly WriteChunk[],
  options: BufferWriteOptions = {}
): Promise<Uint8Array> {
  const size = getLength(chunks);
  if (!options.dryRun) {
    for await (const output of readPieces(chunks, size)) {
      return output;
    }
  }
  return new Uint8Array(size);
}
