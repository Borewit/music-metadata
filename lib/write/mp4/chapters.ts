import * as Token from 'token-types';
import type { IChapter } from '../../type.js';
import { concatBytes, encodeUtf8 } from '../core/bytes.js';
import { InvalidFileError, InvalidPatchError, UnsupportedFeatureError } from '../core/errors.js';
import { type AtomBudget, atom, type Box, boxes, fourcc, maxAtoms, u32 } from './atoms.js';
import { quickTimeTrack } from './quicktime.js';

export interface ChapterUpdate {
  removedTrackStarts: Set<number>;
  list?: Uint8Array;
  quickTime?: ReturnType<typeof quickTimeTrack> & {
    ownerStarts: Set<number>;
    referenceStarts: Set<number>;
    ownersWithReferences: Set<number>;
    nextTrackIdOffset: number;
    nextTrackId: number;
    reference: Uint8Array;
  };
}

interface ExistingTrack {
  box: Box;
  children: Box[];
  flags: number;
}

function trackHeader(bytes: Uint8Array, children: Box[]): { id: number; flags: number } {
  const headers = children.filter(b => b.type === 'tkhd');
  if (headers.length !== 1) {
    throw new InvalidFileError('MP4 track requires one header');
  }
  const header = headers[0];
  const start = header.start + header.header;
  const version = bytes[start];
  const offset = version === 0 ? 12 : version === 1 ? 20 : -1;
  if (offset < 0 || header.end - start < (version === 1 ? 50 : 38)) {
    throw new InvalidFileError('Invalid MP4 track header');
  }
  const id = Token.UINT32_BE.get(bytes, start + offset);
  if (id === 0) {
    throw new InvalidFileError('Invalid MP4 track ID');
  }
  return { id, flags: Token.UINT24_BE.get(bytes, start + 1) };
}

/** Retire the old chapter representation and prepare its replacement, if any. */
export function chapterUpdate(
  bytes: Uint8Array,
  root: Box,
  chapters: readonly IChapter[] | null,
  format: 'nero' | 'quicktime'
): ChapterUpdate {
  if (chapters !== null && !Array.isArray(chapters)) {
    throw new InvalidPatchError('MP4 chapters must be an array');
  }
  // A Nero list stores the count and title lengths in one byte; a QuickTime title sample has a 16-bit length.
  if (chapters !== null && format === 'nero' && chapters.length > 255) {
    throw new InvalidPatchError('MP4 chapter lists support an array of at most 255 chapters');
  }
  const maxTitleBytes = format === 'nero' ? 255 : 0xffff;
  const budget: AtomBudget = { remaining: maxAtoms };
  const children = boxes(bytes, root.start + root.header, root.end, budget);
  const tracks = children.filter(box => box.type === 'trak');
  const removedTracks = new Set<number>();
  const nonChapterTargets = new Set<number>();
  const ids = new Map<number, ExistingTrack>();
  for (const track of tracks) {
    const trackChildren = boxes(bytes, track.start + track.header, track.end, budget);
    const { id, flags } = trackHeader(bytes, trackChildren);
    if (ids.has(id)) {
      throw new InvalidFileError('Duplicate MP4 track ID');
    }
    ids.set(id, { box: track, children: trackChildren, flags });
    for (const ref of trackChildren.filter(b => b.type === 'tref')) {
      for (const group of boxes(bytes, ref.start + ref.header, ref.end, budget)) {
        if ((group.end - group.start - group.header) % 4) {
          throw new InvalidFileError('Invalid MP4 track reference');
        }
        for (let p = group.start + group.header; p < group.end; p += 4) {
          if (--budget.remaining < 0) {
            throw new UnsupportedFeatureError('MP4 chapter reference count exceeds limit');
          }
          const target = Token.UINT32_BE.get(bytes, p);
          if (group.type === 'chap') {
            removedTracks.add(target);
          } else {
            nonChapterTargets.add(target);
          }
        }
      }
    }
  }
  const removedTrackStarts = new Set<number>();
  for (const id of removedTracks) {
    const track = ids.get(id);
    if (!track) {
      throw new InvalidFileError('Missing referenced chapter track');
    }
    const media = track.children.filter(b => b.type === 'mdia');
    const handlers =
      media.length === 1
        ? boxes(bytes, media[0].start + media[0].header, media[0].end, budget).filter(b => b.type === 'hdlr')
        : [];
    const handler = handlers[0];
    if (handlers.length !== 1 || handler.end - handler.start < handler.header + 12) {
      throw new InvalidFileError('Invalid chapter track handler');
    }
    const type = fourcc(bytes, handler.start + handler.header + 8);
    // Dedicated chapter tracks are disabled; an enabled text track can also be used for playback.
    if (!['text', 'sbtl'].includes(type) || nonChapterTargets.has(id) || (track.flags & 0x000001) !== 0) {
      throw new UnsupportedFeatureError('Chapter track is shared with a non-chapter purpose');
    }
    removedTrackStarts.add(track.box.start);
  }
  if (chapters === null || chapters.length === 0) {
    return { removedTrackStarts };
  }
  const movieHeaders = children.filter(box => box.type === 'mvhd');
  if (movieHeaders.length !== 1) {
    throw new InvalidFileError('MP4 movie requires one duration header');
  }
  const movieHeader = movieHeaders[0];
  const start = movieHeader.start + movieHeader.header;
  const version = bytes[start];
  const wide = version === 1;
  if ((version !== 0 && version !== 1) || movieHeader.end - start < (wide ? 112 : 100)) {
    throw new InvalidFileError('Invalid MP4 movie header');
  }
  const timeScale = Token.UINT32_BE.get(bytes, start + (wide ? 20 : 12));
  if (timeScale === 0) {
    throw new InvalidFileError('Invalid MP4 movie timescale');
  }
  const duration = wide ? Token.UINT64_BE.get(bytes, start + 24) : BigInt(Token.UINT32_BE.get(bytes, start + 16));
  if (duration === (wide ? 0xffffffffffffffffn : 0xffffffffn)) {
    throw new UnsupportedFeatureError('MP4 movie duration is unknown');
  }
  if (duration > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new UnsupportedFeatureError('Movie duration exceeds safe range');
  }
  const quickTime = format === 'quicktime';
  const chapterScale = quickTime ? timeScale : 10_000_000;
  /**
   * A time in units of the chapter scale: value * chapterScale / scale, calculated exactly and rounded half up.
   * Equal times give the same tick, whatever the time scale they are expressed in.
   */
  const ticks = (value: number, scale: number): number => {
    // A fractional value is a binary fraction: doubling it is exact, and gives its numerator over a power of two
    let numerator = value;
    let denominator = BigInt(scale);
    while (!Number.isInteger(numerator)) {
      numerator *= 2;
      denominator *= 2n;
    }
    return Number((2n * BigInt(numerator) * BigInt(chapterScale) + denominator) / (2n * denominator));
  };
  const movieEnd = quickTime ? Number(duration) : ticks(Number(duration), timeScale);
  if (!Number.isSafeInteger(movieEnd)) {
    throw new UnsupportedFeatureError('Movie duration exceeds safe Nero timestamp range');
  }
  const timestamp = (value: number, scale: number) => {
    if (!Number.isFinite(value) || value < 0 || !Number.isSafeInteger(scale) || scale <= 0) {
      throw new InvalidPatchError('Invalid chapter timestamp or timescale');
    }
    const time = ticks(value, scale);
    if (!Number.isSafeInteger(time)) {
      throw new InvalidPatchError('Chapter timestamp exceeds safe range');
    }
    return time;
  };
  const starts = Array.from(chapters, chapter => {
    if (typeof chapter !== 'object' || chapter === null || Array.isArray(chapter)) {
      throw new InvalidPatchError('Chapter must be an object');
    }
    return timestamp(chapter.start, chapter.timeScale ?? 1);
  });
  for (const [i, time] of starts.entries()) {
    if ((i > 0 && time <= starts[i - 1]) || time >= movieEnd) {
      throw new InvalidPatchError('Chapters must have increasing starts before the movie ends');
    }
  }
  const entries = chapters.map((chapter, i) => {
    const time = starts[i];
    if (chapter.url !== undefined || chapter.image !== undefined) {
      throw new UnsupportedFeatureError('MP4 chapters do not support URLs or pictures');
    }
    if (chapter.subtitles !== undefined || chapter.comments !== undefined) {
      throw new UnsupportedFeatureError('MP4 chapters do not support subtitles or comments');
    }
    const next = starts[i + 1];
    const limit = next ?? movieEnd;
    let end = chapter.end === undefined ? limit : timestamp(chapter.end, chapter.timeScale ?? 1);
    if (quickTime && end > time && (end === limit + 1 || (next !== undefined && end === limit - 1))) {
      // An end in another time scale can be rounded to the tick next to it
      end = limit;
    }
    if (quickTime && (end <= time || end > movieEnd || (next !== undefined && end !== next))) {
      throw new UnsupportedFeatureError('QuickTime chapter ends must match the next start or end within the movie');
    }
    if (!quickTime && (end <= time || Math.abs(end - (next ?? movieEnd)) > 1)) {
      throw new UnsupportedFeatureError('Nero chapter ends must match the next start or movie duration');
    }
    if (typeof chapter.title !== 'string') {
      throw new InvalidPatchError('Chapter title must be a string');
    }
    const title = chapter.title.length > maxTitleBytes ? undefined : encodeUtf8(chapter.title);
    if (title === undefined || title.length > maxTitleBytes) {
      throw new InvalidPatchError(`MP4 chapter titles support at most ${maxTitleBytes} UTF-8 bytes`);
    }
    return { start: time, end, title };
  });
  if (quickTime) {
    const ownerStarts = new Set<number>();
    const referenceStarts = new Set<number>();
    const ownersWithReferences = new Set<number>();
    let lastId = 0;
    for (const [id, track] of ids) {
      if (!removedTracks.has(id)) {
        lastId = Math.max(lastId, id);
        if ((track.flags & 1) !== 0) {
          const media = track.children.filter(box => box.type === 'mdia');
          const handlers = media.flatMap(box =>
            boxes(bytes, box.start + box.header, box.end, budget).filter(child => child.type === 'hdlr')
          );
          const handler = handlers[0];
          if (media.length !== 1 || handlers.length !== 1 || handler.end - handler.start < handler.header + 12) {
            throw new InvalidFileError('Invalid MP4 media track handler');
          }
          if (['soun', 'audi', 'vide'].includes(fourcc(bytes, handler.start + handler.header + 8))) {
            ownerStarts.add(track.box.start);
            const reference = track.children.find(box => box.type === 'tref');
            if (reference) {
              referenceStarts.add(reference.start);
              ownersWithReferences.add(track.box.start);
            }
          }
        }
      }
    }
    if (!ownerStarts.size) {
      throw new UnsupportedFeatureError('QuickTime chapters require an enabled audio or video track');
    }
    let trackId = lastId + 1;
    while (nonChapterTargets.has(trackId)) {
      trackId++;
    }
    if (trackId >= 0xffffffff) {
      throw new UnsupportedFeatureError('No available QuickTime chapter track ID');
    }
    const nextTrackIdOffset = start + (wide ? 108 : 96);
    return {
      removedTrackStarts,
      quickTime: {
        ...quickTimeTrack(entries, trackId, timeScale),
        ownerStarts,
        referenceStarts,
        ownersWithReferences,
        nextTrackIdOffset,
        nextTrackId: Math.max(trackId + 1, Token.UINT32_BE.get(bytes, nextTrackIdOffset)),
        reference: atom('chap', u32(trackId))
      }
    };
  }
  const listEntries = entries.map(({ start, title }) => {
    const prefix = new Uint8Array(9);
    Token.UINT64_BE.put(prefix, 0, BigInt(start));
    prefix[8] = title.length;
    return concatBytes(prefix, title);
  });
  const prefix = new Uint8Array(9);
  prefix[0] = 1;
  prefix[8] = chapters.length;
  return { removedTrackStarts, list: atom('chpl', prefix, ...listEntries) };
}
