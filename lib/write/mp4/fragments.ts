import * as Token from 'token-types';
import type { WriteChunk } from '../core/chunks.js';
import { InvalidFileError, UnsupportedFeatureError } from '../core/errors.js';
import type { ByteSource } from '../core/source.shared.js';
import { type AtomBudget, type Box, boxes, limit, maxAtoms } from './atoms.js';

/** Bytes which replace the bytes of the source at a file offset */
export interface Replacement {
  offset: number;
  bytes: Uint8Array;
}

async function readBox(source: ByteSource, box: Box): Promise<Uint8Array> {
  const length = box.end - box.start;
  if (length > limit) {
    throw new UnsupportedFeatureError(`MP4 ${box.type} exceeds 64 MiB`);
  }
  return source.read(box.start, length);
}

function moved(offset: bigint, movieEnd: number, delta: number): bigint {
  if (offset > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new UnsupportedFeatureError('MP4 offset exceeds safe range');
  }
  return offset >= BigInt(movieEnd) ? offset + BigInt(delta) : offset;
}

/** Where the base of a track fragment is: its file offset if known, and whether it follows the movie */
interface Base {
  offset?: number;
  follows: boolean;
}

/**
 * Whether the data at a data offset from the base follows the movie.
 * A base without a known offset is the end of the data of the preceding track fragment, which is on one side of the movie.
 */
function followsMovie(base: Base, dataOffset: number, movieEnd: number): boolean {
  if (base.offset !== undefined) {
    return base.offset + dataOffset >= movieEnd;
  }
  if (base.follows ? dataOffset < 0 : dataOffset > 0) {
    throw new UnsupportedFeatureError('MP4 track fragment with data which cannot be located');
  }
  return base.follows;
}

/** The offsets of the auxiliary information of a track fragment (saio), which are relative to its base */
function auxiliaryOffsets(bytes: Uint8Array, box: Box): number[] {
  const body = box.start + box.header;
  // Flag 0x000001: an auxiliary information type and its parameter precede the entry count
  const count = body + 4 + (box.end - body >= 4 && bytes[body + 3] & 1 ? 8 : 0);
  if (box.end - count < 4) {
    throw new InvalidFileError('Invalid MP4 auxiliary information offsets');
  }
  if (bytes[body] > 1) {
    throw new UnsupportedFeatureError('Unsupported MP4 auxiliary information offsets version');
  }
  const width = bytes[body] === 1 ? 8 : 4;
  const entries = Token.UINT32_BE.get(bytes, count);
  if (entries > (box.end - count - 4) / width) {
    throw new InvalidFileError('Truncated MP4 auxiliary information offsets');
  }
  return Array.from({ length: entries }, (_, i) => {
    const position = count + 4 + i * width;
    if (width === 4) {
      return Token.UINT32_BE.get(bytes, position);
    }
    const offset = Token.UINT64_BE.get(bytes, position);
    if (offset > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new UnsupportedFeatureError('MP4 offset exceeds safe range');
    }
    return Number(offset);
  });
}

/**
 * The replacement of the base data offset of a track fragment, if the data it locates moves.
 * The runs (trun) and the auxiliary information offsets (saio) locate their data relative to the base of the track fragment.
 * The base is the base data offset of the header (tfhd), or else the start of the movie fragment.
 * Without a base data offset and without the default-base-is-moof flag, the base of a track fragment
 * which is not the first of its movie fragment is the end of the data of the preceding one.
 * Only the base data offset is rewritten: a track fragment which would need another change is rejected.
 * https://developer.apple.com/documentation/quicktime-file-format/track_fragment_header_atom
 * @returns The replacement, if any, and whether the data of the track fragment follows the movie
 */
function relocateTrackFragment(
  bytes: Uint8Array,
  moof: Box,
  children: readonly Box[],
  previous: Base | undefined,
  movieEnd: number,
  delta: number
): { replacement?: Replacement; data: Base } {
  const moofBase: Base = { offset: moof.start, follows: moof.start >= movieEnd };
  const head = children.find(b => b.type === 'tfhd');
  if (!head) {
    return { data: previous ?? moofBase };
  }
  const body = head.start + head.header;
  if (head.end - body < 8) {
    throw new InvalidFileError('Invalid MP4 track fragment header');
  }
  // tf_flags 0x000001: base-data-offset-present
  const explicit = (bytes[body + 3] & 1) !== 0;
  let base: Base;
  if (explicit) {
    if (head.end - body < 16) {
      throw new InvalidFileError('Invalid MP4 track fragment header');
    }
    const offset = Token.UINT64_BE.get(bytes, body + 8);
    if (offset > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new UnsupportedFeatureError('MP4 offset exceeds safe range');
    }
    // A run locates its samples by its data offset from the base: the base may be any offset, such as zero
    base = { offset: Number(offset), follows: Number(offset) >= movieEnd };
  } else if (bytes[body + 1] & 2 || !previous) {
    // tf_flags 0x020000: default-base-is-moof
    base = moofBase;
  } else {
    base = previous;
  }
  const sides: boolean[] = [];
  children
    .filter(b => b.type === 'trun')
    .forEach((run, i) => {
      const start = run.start + run.header;
      if (run.end - start < 8) {
        throw new InvalidFileError('Invalid MP4 track fragment run');
      }
      // tr_flags 0x000001: data-offset-present
      if (bytes[start + 3] & 1) {
        if (run.end - start < 12) {
          throw new InvalidFileError('Invalid MP4 track fragment run');
        }
        sides.push(followsMovie(base, Token.INT32_BE.get(bytes, start + 8), movieEnd));
      } else if (i === 0) {
        // Without a data offset the first run starts at the base, and a later run continues the preceding run
        sides.push(followsMovie(base, 0, movieEnd));
      }
    });
  if (sides.some(follows => follows !== sides[0])) {
    throw new UnsupportedFeatureError('MP4 track fragment with samples on both sides of the movie');
  }
  const follows = sides.length ? sides[0] : base.follows;
  for (const box of children.filter(b => b.type === 'saio')) {
    if (auxiliaryOffsets(bytes, box).some(offset => followsMovie(base, offset, movieEnd) !== follows)) {
      throw new UnsupportedFeatureError(
        'MP4 track fragment with samples and auxiliary information on both sides of the movie'
      );
    }
  }
  // A track fragment without runs defines no data: the next one is still located by the data preceding this one
  const data: Base = sides.length ? { follows } : (previous ?? moofBase);
  if (!explicit) {
    // The base moves along with its movie fragment, or with the data of the preceding track fragment
    if (follows !== base.follows) {
      throw new UnsupportedFeatureError('MP4 track fragment with samples on the other side of the movie');
    }
    return { data };
  }
  if (!follows) {
    return { data };
  }
  const updated = BigInt(base.offset as number) + BigInt(delta);
  if (updated < 0n) {
    throw new UnsupportedFeatureError('MP4 track fragment base data offset would precede the file');
  }
  const value = new Uint8Array(8);
  Token.UINT64_BE.put(value, 0, updated);
  return { replacement: { offset: moof.start + body + 8, bytes: value }, data };
}

/**
 * The file offsets stored in the fragments, moved along with the data following the rebuilt movie.
 * A track fragment locates its data relative to its base, see relocateTrackFragment.
 * The random access index (mfra/tfra) locates each movie fragment by its file offset.
 */
export async function relocateFragments(
  source: ByteSource,
  top: readonly Box[],
  movieEnd: number,
  delta: number
): Promise<Replacement[]> {
  const replacements: Replacement[] = [];
  for (const box of top) {
    // Each box is limited in size, which bounds the work of its own atom budget
    const budget: AtomBudget = { remaining: maxAtoms };
    if (box.type === 'moof') {
      const bytes = await readBox(source, box);
      let previous: Base | undefined;
      for (const fragment of boxes(bytes, box.header, bytes.length, budget).filter(b => b.type === 'traf')) {
        const children = boxes(bytes, fragment.start + fragment.header, fragment.end, budget);
        const { replacement, data } = relocateTrackFragment(bytes, box, children, previous, movieEnd, delta);
        if (replacement) {
          replacements.push(replacement);
        }
        previous = data;
      }
    } else if (box.type === 'mfra') {
      // A source may return a view on the bytes of the caller: write into a copy.
      // Not slice(), which gives a view for a Node.js Buffer.
      const bytes = new Uint8Array(await readBox(source, box));
      let changed = false;
      for (const index of boxes(bytes, box.header, bytes.length, budget).filter(b => b.type === 'tfra')) {
        const body = index.start + index.header;
        if (index.end - body < 16) {
          throw new InvalidFileError('Invalid MP4 track fragment random access table');
        }
        const wide = bytes[body] === 1;
        if (bytes[body] > 1) {
          throw new UnsupportedFeatureError('Unsupported MP4 track fragment random access version');
        }
        // Byte lengths, less one, of the traf, trun and sample number of an entry
        const lengths = bytes[body + 11];
        const numbers = ((lengths >> 4) & 3) + ((lengths >> 2) & 3) + (lengths & 3) + 3;
        const width = wide ? 8 : 4;
        const entry = 2 * width + numbers;
        const count = Token.UINT32_BE.get(bytes, body + 12);
        if (count > (index.end - body - 16) / entry) {
          throw new InvalidFileError('Truncated MP4 track fragment random access table');
        }
        for (let i = 0; i < count; i++) {
          // An entry holds a time followed by the offset of its movie fragment
          const position = body + 16 + i * entry + width;
          const offset = wide ? Token.UINT64_BE.get(bytes, position) : BigInt(Token.UINT32_BE.get(bytes, position));
          const updated = moved(offset, movieEnd, delta);
          if (updated === offset) {
            continue;
          }
          changed = true;
          if (wide) {
            Token.UINT64_BE.put(bytes, position, updated);
          } else if (updated > 0xffffffffn) {
            throw new UnsupportedFeatureError('MP4 movie fragment offset exceeds 32 bits');
          } else {
            Token.UINT32_BE.put(bytes, position, Number(updated));
          }
        }
      }
      if (changed) {
        replacements.push({ offset: box.start, bytes });
      }
    }
  }
  return replacements.sort((a, b) => a.offset - b.offset);
}

/** A range of the source as write chunks, with the replacements inside the range applied */
export function replacedRange(
  source: ByteSource,
  start: number,
  end: number,
  replacements: readonly Replacement[]
): WriteChunk[] {
  const chunks: WriteChunk[] = [];
  let position = start;
  for (const replacement of replacements) {
    if (replacement.offset < start || replacement.offset >= end) {
      continue;
    }
    if (replacement.offset > position) {
      chunks.push({ source, offset: position, length: replacement.offset - position });
    }
    chunks.push(replacement.bytes);
    position = replacement.offset + replacement.bytes.length;
  }
  if (end > position) {
    chunks.push({ source, offset: position, length: end - position });
  }
  return chunks;
}
