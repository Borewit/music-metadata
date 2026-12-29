import { getLength, maxPieceSize, type WriteChunk } from './chunks.js';
import type { ByteSource } from './source.shared.js';
import type { UpdatePart, UpdatePlan } from './types.js';

type ChunkPlan = Pick<UpdatePlan, 'action' | 'size' | 'parts'>;

/**
 * Determine what has to be written to turn the source into the output which the chunks describe.
 * @param source - The original, to which every range of the chunks refers
 * @param chunks - Output of a container writer, with its ranges in the order of the original
 */
export async function planChunks(source: ByteSource, chunks: readonly WriteChunk[]): Promise<ChunkPlan> {
  const size = getLength(chunks);
  // An output of another size is written anyhow: do not read the original to compare it
  const parts = toParts(size === source.size ? await keepUnchanged(source, chunks) : chunks);
  if (parts.some(part => 'offset' in part && part.offset !== part.position)) {
    // Without the unchanged bytes as ranges, which could precede a range that moves back
    return { action: 'rewrite', size, parts: toParts(chunks) };
  }
  const unchanged = size === source.size && !parts.some(part => 'data' in part);
  return { action: unchanged ? 'none' : 'patch', size, parts };
}

/** Give each chunk its position, leave out empty ones and join ranges which continue each other. */
function toParts(chunks: readonly WriteChunk[]): UpdatePart[] {
  const parts: UpdatePart[] = [];
  let position = 0;
  for (const chunk of chunks) {
    const { length } = chunk;
    const last = parts[parts.length - 1];
    if (length === 0) {
      continue;
    }
    if (chunk instanceof Uint8Array) {
      parts.push({ position, data: chunk });
    } else if (last !== undefined && 'offset' in last && last.offset + last.length === chunk.offset) {
      last.length += length;
    } else {
      parts.push({ position, offset: chunk.offset, length });
    }
    position += length;
  }
  return parts;
}

/** Replace the chunks which the source already holds at their position in the output by ranges. */
async function keepUnchanged(source: ByteSource, chunks: readonly WriteChunk[]): Promise<WriteChunk[]> {
  const result: WriteChunk[] = [];
  let position = 0;
  for (const chunk of chunks) {
    const { length } = chunk;
    result.push((await isInPlace(source, chunk, position)) ? { source, offset: position, length } : chunk);
    position += length;
  }
  return result;
}

/**
 * Compare from both ends, in pieces of increasing size: a change is usually near the start or the end of the metadata,
 * with a large picture in between.
 */
async function isInPlace(source: ByteSource, chunk: WriteChunk, position: number): Promise<boolean> {
  if (!(chunk instanceof Uint8Array) && chunk.offset === position) {
    return true;
  }
  let start = 0;
  let end = chunk.length;
  for (let pieceSize = 4096; start < end; pieceSize = Math.min(2 * pieceSize, maxPieceSize)) {
    const head = Math.min(pieceSize, end - start);
    if (!(await isEqual(source, chunk, position, start, head))) {
      return false;
    }
    start += head;
    const tail = Math.min(pieceSize, end - start);
    if (!(await isEqual(source, chunk, position, end - tail, tail))) {
      return false;
    }
    end -= tail;
  }
  return true;
}

/** Compare a piece of a chunk with what the source holds at the position of the chunk in the output. */
async function isEqual(
  source: ByteSource,
  chunk: WriteChunk,
  position: number,
  start: number,
  length: number
): Promise<boolean> {
  if (length === 0) {
    return true;
  }
  const planned =
    chunk instanceof Uint8Array
      ? chunk.subarray(start, start + length)
      : await source.read(chunk.offset + start, length);
  const current = await source.read(position + start, length);
  for (let index = 0; index < length; ++index) {
    if (planned[index] !== current[index]) {
      return false;
    }
  }
  return true;
}
