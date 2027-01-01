import * as Token from 'token-types';
import { Mp4ContentError } from './AtomToken.js';

/** Map a simple, unit-rate edit list to its presentation interval in chapter media ticks. */
export function chapterEditBounds(
  data: Uint8Array | null,
  movieScale: number,
  mediaScale: number
): { start: number; endTick: number; endRemainder: number } {
  if (
    !data ||
    data.length < 8 ||
    !Number.isSafeInteger(movieScale) ||
    movieScale <= 0 ||
    !Number.isSafeInteger(mediaScale) ||
    mediaScale <= 0
  ) {
    throw new Mp4ContentError('Unsupported chapter edit list');
  }
  const version = data[0];
  const wide = version === 1;
  const width = wide ? 8 : 4;
  const entrySize = 2 * width + 4;
  const count = Token.UINT32_BE.get(data, 4);
  if (
    version > 1 ||
    Token.UINT24_BE.get(data, 1) !== 0 ||
    count < 1 ||
    count > 2 ||
    data.length !== 8 + count * entrySize
  ) {
    throw new Mp4ContentError('Unsupported chapter edit list');
  }
  let delay = 0;
  let endTick = 0;
  let endRemainder = 0;
  for (let i = 0; i < count; i++) {
    const offset = 8 + i * entrySize;
    const duration = wide ? Token.UINT64_BE.get(data, offset) : BigInt(Token.UINT32_BE.get(data, offset));
    const mediaTime = wide
      ? Number(Token.INT64_BE.get(data, offset + width))
      : Token.INT32_BE.get(data, offset + width);
    if (Token.UINT32_BE.get(data, offset + 2 * width) !== 0x10000) {
      throw new Mp4ContentError('Unsupported chapter edit list');
    }
    if (count === 2 && i === 0 && mediaTime === -1) {
      const product = duration * BigInt(mediaScale);
      const divisor = BigInt(movieScale);
      const ticks = product / divisor;
      if (product % divisor !== 0n || ticks > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new Mp4ContentError('Unsafe chapter edit timestamp');
      }
      delay = Number(ticks);
    } else if (i !== count - 1 || mediaTime !== 0) {
      throw new Mp4ContentError('Unsupported chapter edit list');
    } else {
      const divisor = BigInt(movieScale);
      const product = BigInt(delay) * divisor + duration * BigInt(mediaScale);
      if (product > BigInt(Number.MAX_SAFE_INTEGER) * divisor) {
        throw new Mp4ContentError('Unsafe chapter edit timestamp');
      }
      endTick = Number(product / divisor);
      endRemainder = Number(product % divisor);
    }
  }
  return { start: delay, endTick, endRemainder };
}

/**
 * The time a track is presented, in seconds: the sum of the edits of a unit-rate edit list, without the empty edits.
 * @returns undefined when the edit list is not supported, or when an edit lasts until the end of the media
 */
export function editedDuration(data: Uint8Array, movieScale: number): number | undefined {
  return sumEdits(data, movieScale, false);
}

/**
 * The time before a track starts, in seconds: the sum of the leading empty edits of a unit-rate edit list.
 * @returns undefined when the edit list is not supported, when an edit lasts until the end of the media,
 * or when an empty edit follows the media: a gap in the track, or time after it
 */
export function editedDelay(data: Uint8Array, movieScale: number): number | undefined {
  return sumEdits(data, movieScale, true);
}

function sumEdits(data: Uint8Array, movieScale: number, empty: boolean): number | undefined {
  const wide = data[0] === 1;
  const width = wide ? 8 : 4;
  const entrySize = 2 * width + 4;
  if (
    data.length < 8 ||
    data[0] > 1 ||
    Token.UINT24_BE.get(data, 1) !== 0 ||
    data.length !== 8 + Token.UINT32_BE.get(data, 4) * entrySize
  ) {
    return undefined;
  }
  let ticks = 0;
  let media = false;
  for (let offset = 8; offset < data.length; offset += entrySize) {
    const duration = wide ? Number(Token.UINT64_BE.get(data, offset)) : Token.UINT32_BE.get(data, offset);
    const mediaTime = wide
      ? Number(Token.INT64_BE.get(data, offset + width))
      : Token.INT32_BE.get(data, offset + width);
    if (duration === 0 || Token.UINT32_BE.get(data, offset + 2 * width) !== 0x10000) {
      return undefined;
    }
    if (empty && mediaTime === -1 && media) {
      return undefined;
    }
    media ||= mediaTime !== -1;
    if ((mediaTime === -1) === empty) {
      ticks += duration;
    }
  }
  return (ticks > 0 || empty) && movieScale > 0 ? ticks / movieScale : undefined;
}
