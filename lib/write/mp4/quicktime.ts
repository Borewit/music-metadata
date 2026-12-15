import * as Token from 'token-types';
import { encodeUtf8 } from '../core/bytes.js';
import { UnsupportedFeatureError } from '../core/errors.js';
import { atom, u32, zeros } from './atoms.js';

const identityMatrix = new Uint8Array(36);
Token.UINT32_BE.put(identityMatrix, 0, 0x10000);
Token.UINT32_BE.put(identityMatrix, 16, 0x10000);
Token.UINT32_BE.put(identityMatrix, 32, 0x40000000);

interface ChapterSample {
  start: number;
  end: number;
  title: Uint8Array;
}

/** Create a disabled QuickTime text track and a self-contained chunk of chapter samples. */
export function quickTimeTrack(chapters: ChapterSample[], id: number, timeScale: number) {
  const firstStart = chapters[0].start;
  const trackDuration = chapters[chapters.length - 1].end;
  const mediaDuration = trackDuration - firstStart;
  const wide = trackDuration >= 0xffffffff;
  const timeWidth = wide ? 8 : 4;
  const idOffset = wide ? 20 : 12;
  const putTime = (bytes: Uint8Array, offset: number, time: number) => {
    if (wide) {
      Token.INT64_BE.put(bytes, offset, BigInt(time));
    } else if (time === -1) {
      Token.UINT32_BE.put(bytes, offset, 0xffffffff);
    } else {
      Token.UINT32_BE.put(bytes, offset, time);
    }
  };
  const trackHeader = new Uint8Array(wide ? 96 : 84);
  trackHeader[0] = wide ? 1 : 0;
  trackHeader[3] = 2; // In the movie, with the track-enabled flag clear.
  Token.UINT32_BE.put(trackHeader, idOffset, id);
  putTime(trackHeader, idOffset + 8, trackDuration);
  trackHeader.set(identityMatrix, wide ? 52 : 40);

  const mediaHeader = new Uint8Array(wide ? 36 : 24);
  mediaHeader[0] = trackHeader[0];
  Token.UINT32_BE.put(mediaHeader, idOffset, timeScale);
  putTime(mediaHeader, idOffset + 4, mediaDuration);
  Token.UINT16_BE.put(mediaHeader, idOffset + 4 + timeWidth, 0x55c4); // Language: und.

  // An empty edit delays the first sample without creating an untitled chapter.
  const edits: Uint8Array[] = [];
  if (firstStart > 0) {
    const entryWidth = 2 * timeWidth + 4;
    const list = new Uint8Array(8 + 2 * entryWidth);
    list[0] = trackHeader[0];
    Token.UINT32_BE.put(list, 4, 2);
    putTime(list, 8, firstStart);
    putTime(list, 8 + timeWidth, -1);
    Token.UINT32_BE.put(list, 8 + 2 * timeWidth, 0x10000);
    putTime(list, 8 + entryWidth, mediaDuration);
    Token.UINT32_BE.put(list, 8 + entryWidth + 2 * timeWidth, 0x10000);
    edits.push(atom('edts', atom('elst', list)));
  }

  // Reserve a QuickTime text description and mark each title sample as UTF-8.
  const textEntry = new Uint8Array(58);
  Token.UINT16_BE.put(textEntry, 6, 1); // Self-contained data reference.
  Token.UINT32_BE.put(textEntry, 8, 1);
  Token.UINT16_BE.put(textEntry, 38, 3); // Geneva font number.
  textEntry.set(encodeUtf8('\x06Geneva'), 51); // Pascal font name.
  const encoding = atom('encd', u32(0x100));
  const timing = new Uint8Array(8 * chapters.length);
  const samples = chapters.map(({ start, end, title }, index) => {
    const duration = end - start;
    if (duration > 0xffffffff) {
      throw new UnsupportedFeatureError('QuickTime chapter duration exceeds the sample timing range');
    }
    Token.UINT32_BE.put(timing, 8 * index, 1);
    Token.UINT32_BE.put(timing, 8 * index + 4, duration);
    const sample = new Uint8Array(2 + title.length + encoding.length);
    Token.UINT16_BE.put(sample, 0, title.length);
    sample.set(title, 2);
    sample.set(encoding, 2 + title.length);
    return sample;
  });
  const count = u32(samples.length);
  // One array each, rather than an argument per sample: the number of chapters is not limited
  const sampleData = new Uint8Array(samples.reduce((length, sample) => length + sample.length, 0));
  const sampleSizes = new Uint8Array(4 * samples.length);
  let position = 0;
  for (const [index, sample] of samples.entries()) {
    sampleData.set(sample, position);
    position += sample.length;
    Token.UINT32_BE.put(sampleSizes, 4 * index, sample.length);
  }
  const dataReference = atom('dinf', atom('dref', zeros, u32(1), atom('url ', u32(1))));
  const graphicsMode = atom('gmin', zeros, u32(0x408000), u32(0x80008000), zeros);
  const mediaInfo = atom('gmhd', graphicsMode, atom('text', identityMatrix));
  const mediaHandler = atom('hdlr', zeros, zeros, encodeUtf8('text'), new Uint8Array(12), encodeUtf8('Chapters\0'));
  const description = atom('stsd', zeros, u32(1), atom('text', textEntry));
  const sampleTiming = atom('stts', zeros, count, timing);
  const sampleToChunk = atom('stsc', zeros, u32(1), u32(1), count, u32(1));
  const sampleSizeTable = atom('stsz', zeros, zeros, count, sampleSizes);

  return {
    media: atom('mdat', sampleData),
    buildTrack(offset: number) {
      // Use a fixed-width chunk offset so the track size never depends on its placement.
      const chunkOffset = new Uint8Array(8);
      Token.UINT64_BE.put(chunkOffset, 0, BigInt(offset));
      const table = atom(
        'stbl',
        description,
        sampleTiming,
        sampleToChunk,
        sampleSizeTable,
        atom('co64', zeros, u32(1), chunkOffset)
      );
      const media = atom(
        'mdia',
        atom('mdhd', mediaHeader),
        mediaHandler,
        atom('minf', mediaInfo, dataReference, table)
      );
      return atom('trak', atom('tkhd', trackHeader), ...edits, media);
    }
  };
}
