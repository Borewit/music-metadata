import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { BufferSizeError, EndOfStreamError, fromBuffer, fromStream } from 'strtok3';
import * as Token from 'token-types';
import { expect } from 'vitest';
import {
  getMaxMetadataEntries,
  getTokenizerOptions,
  readBuffer,
  readToken,
  validateAllocation
} from '../lib/common/Allocation.js';
import { FourCcToken } from '../lib/common/FourCC.js';
import { MetadataCollector } from '../lib/common/MetadataCollector.js';
import { parseFromTokenizer } from '../lib/core.js';
import { ChunkHeader64 } from '../lib/dsdiff/DsdiffToken.js';
import { type Chapter, FrameParser } from '../lib/id3v2/FrameParser.js';
import * as mm from '../lib/index.js';
import { CouldNotDetermineFileTypeError, UnexpectedFileContentError, UnsupportedFileTypeError } from '../lib/index.js';
import { OggStreamMetadata } from '../lib/ogg/OggStreamMetadata.js';
import type { IPageHeader } from '../lib/ogg/OggToken.js';
import { VorbisStream } from '../lib/ogg/vorbis/VorbisStream.js';
import { dff, dffChunk } from './helpers/dsdiff-util.js';

function iff(id: string, size: number, payload = Buffer.alloc(0), littleEndian = false): Buffer {
  const header = Buffer.alloc(8);
  header.write(id);
  if (littleEndian) {
    header.writeUInt32LE(size, 4);
  } else {
    header.writeUInt32BE(size, 4);
  }
  return Buffer.concat([header, payload]);
}

async function runAllocationWorker(mode: string, sizeText: string, limitText?: string): Promise<void> {
  const size = BigInt(sizeText);
  const options = limitText === undefined ? {} : { maxMemoryAllocation: Number(limitText) };
  const sample = new Uint8Array(28);
  const view = new DataView(sample.buffer);
  sample.set([0x46, 0x52, 0x4d, 0x38]); // FRM8
  view.setBigInt64(4, size <= BigInt(Number.MAX_SAFE_INTEGER) ? size + 16n : 256n);
  sample.set([0x44, 0x53, 0x44, 0x20], 12); // DSD form
  sample.set([0x49, 0x44, 0x33, 0x20], 16); // ID3 chunk
  view.setBigInt64(20, size);

  class OversizedAllocationError extends Error {
    constructor(size: number) {
      super(`Attempted allocation of ${size} bytes`);
      this.name = 'OversizedAllocationError';
    }
  }

  // A broken guard must fail the regression without attempting a real multi-gigabyte allocation.
  const originalUint8Array = globalThis.Uint8Array;
  let largestAllocation = 0;
  globalThis.Uint8Array = new Proxy(originalUint8Array, {
    construct(target, args, newTarget) {
      if (typeof args[0] === 'number') {
        largestAllocation = Math.max(largestAllocation, args[0]);
        if (args[0] > 1024 * 1024) {
          throw new OversizedAllocationError(args[0]);
        }
      }
      return Reflect.construct(target, args, newTarget);
    }
  });

  let directory: string | undefined;
  let result: { error: string; message?: string; requestedSize?: number; maxBufferSize?: number };
  try {
    if (mode === 'tokenizer' || mode === 'uncapped-tokenizer') {
      const tokenizer = await fromStream(
        Readable.from([sample], { objectMode: false }),
        mode === 'tokenizer' ? getTokenizerOptions(options) : undefined
      );
      try {
        await tokenizer.readToken(ChunkHeader64);
        await tokenizer.readToken(FourCcToken);
        const header = await tokenizer.readToken(ChunkHeader64);
        // Replay the advisory's original allocation sink, without music-metadata's chunk/allocation guards.
        await tokenizer.readToken(new Token.Uint8ArrayType(Number(header.chunkSize)));
      } finally {
        await tokenizer.close();
      }
    } else if (mode === 'buffer') {
      await mm.parseBuffer(sample, 'audio/dsd', options);
    } else if (mode === 'blob') {
      await mm.parseBlob(new Blob([sample], { type: 'audio/dsd' }), options);
    } else if (mode === 'file') {
      directory = await mkdtemp(path.join(tmpdir(), 'music-metadata-dsdiff-worker-'));
      const filePath = path.join(directory, 'advisory.dff');
      await writeFile(filePath, sample);
      await mm.parseFile(filePath, options);
    } else if (mode === 'stream' || mode === 'advertised-stream') {
      await mm.parseStream(
        Readable.from([sample], { objectMode: false }),
        { mimeType: 'audio/dsd', size: mode === 'advertised-stream' ? Number(size + 28n) : undefined },
        options
      );
    } else if (mode === 'web-stream' || mode === 'BYOB-web-stream') {
      const blob = new Blob([sample]);
      const stream =
        mode === 'BYOB-web-stream'
          ? blob.stream()
          : new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(sample);
                controller.close();
              }
            });
      await mm.parseWebStream(stream, 'audio/dsd', options);
    } else {
      throw new Error(`Unknown regression mode: ${mode}`);
    }
    result = { error: 'none' };
  } catch (error) {
    result = {
      error: error instanceof Error ? error.name : String(error),
      message: error instanceof Error ? error.message : undefined,
      requestedSize: error instanceof BufferSizeError ? error.requestedSize : undefined,
      maxBufferSize: error instanceof BufferSizeError ? error.maxBufferSize : undefined
    };
  } finally {
    globalThis.Uint8Array = originalUint8Array;
    if (directory) {
      await rm(directory, { recursive: true, force: true });
    }
  }
  console.log(JSON.stringify({ ...result, largestAllocation }));
}

if (process.argv[2] === '--dsdiff-allocation-worker') {
  await runAllocationWorker(process.argv[3], process.argv[4], process.argv[5]);
  process.exit(0);
}

describe('Shared metadata allocation limits', () => {
  it('defaults to 64 MiB and permits the exact limit', () => {
    expect(() => validateAllocation(64 * 1024 * 1024, {})).not.toThrow();
    expect(() => validateAllocation(64 * 1024 * 1024 + 1, {})).to.throw(UnexpectedFileContentError, 'allocation limit');
  });

  it('does not account for collected metadata bytes or record counts', async () => {
    const collector = new MetadataCollector({ maxMemoryAllocation: 256, maxMetadataEntries: 1 });
    for (let index = 0; index < 3; ++index) {
      collector.addWarning(`warning ${index}`);
      collector.addStreamInfo({ id: index });
      await collector.addTag('ID3v2.4', 'GEOB', { data: new Uint8Array(1024) });
    }
    expect(collector.quality.warnings).toHaveLength(3);
    expect(collector.format.trackInfo).toHaveLength(3);
    expect(collector.native['ID3v2.4']).toHaveLength(3);
  });

  describe('Entries of all lists together', () => {
    const uint32LE = (value: number): Buffer => {
      const buffer = Buffer.alloc(4);
      buffer.writeUInt32LE(value);
      return buffer;
    };
    const uint64LE = (value: number): Buffer => Buffer.concat([uint32LE(value), uint32LE(0)]);
    const repeat = (data: Uint8Array, count: number): Buffer => Buffer.alloc(data.length * count, data);

    /** FLAC blocks, with the last one flagged as such */
    const flac = (type: number, body: Uint8Array, count: number): Buffer => {
      const block = Buffer.concat([Buffer.alloc(4), body]);
      block.writeUInt32BE(body.length);
      block[0] = type;
      const blocks = repeat(block, count);
      blocks[block.length * (count - 1)] |= 0x80;
      return Buffer.concat([Buffer.from('fLaC'), blocks]);
    };
    const emptyComments = (count: number): Buffer =>
      Buffer.concat([uint32LE(0), uint32LE(count), Buffer.alloc(count * 4)]);

    const id3v2 = (id: string, body: Uint8Array, count: number): Buffer => {
      const frame = Buffer.concat([Buffer.from(id), Buffer.alloc(6), body]);
      frame.writeUInt32BE(body.length, 4);
      const size = frame.length * count;
      const sizeBytes = [21, 14, 7, 0].map(shift => (size >> shift) & 0x7f);
      return Buffer.concat([Buffer.from('ID3'), Buffer.from([3, 0, 0, ...sizeBytes]), repeat(frame, count)]);
    };

    const asf = (guid: string, body: Uint8Array, count: number): Buffer => {
      const object = Buffer.concat([Buffer.from(guid, 'hex'), uint64LE(24 + body.length), body]);
      const objects = repeat(object, count);
      return Buffer.concat([
        Buffer.from('3026b2758e66cf11a6d900aa0062ce6c', 'hex'),
        uint64LE(30 + objects.length),
        uint32LE(count),
        Buffer.from([1, 2]),
        objects
      ]);
    };

    it('limits the tags of repeated FLAC Vorbis comments', async () => {
      const half = await mm.parseBuffer(flac(4, emptyComments(50_000), 2), 'audio/flac');
      expect(half.native.vorbis).toHaveLength(100_000);
      await expect(mm.parseBuffer(flac(4, emptyComments(50_001), 2), 'audio/flac')).rejects.toThrow(
        'Total metadata entry count exceeds limit 100000'
      );
    });

    it('raises the total with maxMetadataEntries, and does not lower it', async () => {
      const raised = await mm.parseBuffer(flac(4, emptyComments(50_001), 2), 'audio/flac', {
        maxMetadataEntries: 150_000
      });
      expect(raised.native.vorbis).toHaveLength(100_002);
      const lowered = await mm.parseBuffer(flac(4, emptyComments(2), 3), 'audio/flac', { maxMetadataEntries: 2 });
      expect(lowered.native.vorbis).toHaveLength(6);
    });

    it('accepts a nested list at the limit', async () => {
      const lyrics = new MetadataCollector();
      await lyrics.addTag('vorbis', 'LYRICS', repeat(Buffer.from('[00:01]a\n'), 100_000).toString().trimEnd());
      expect(lyrics.common.lyrics?.[0].syncText ?? []).toHaveLength(100_000);
      const syncText = new Array(100_000).fill({ text: 'a', timestamp: 0 });
      const collector = new MetadataCollector();
      await collector.addTag('ID3v2.3', 'SYLT', { syncText });
      await expect(collector.addTag('ID3v2.3', 'TIT2', 'a')).rejects.toThrow('Total metadata entry count');
    });

    it('counts the lines of synchronized lyrics', async () => {
      const collector = new MetadataCollector();
      const lines = repeat(Buffer.from('[00:01]a\n'), 60_000).toString();
      await collector.addTag('vorbis', 'LYRICS', lines);
      await expect(collector.addTag('vorbis', 'LYRICS', lines)).rejects.toThrow('Total metadata entry count');
      const uslt = new MetadataCollector();
      await uslt.addTag('ID3v2.3', 'USLT', { text: lines });
      await expect(uslt.addTag('ID3v2.3', 'USLT', { text: lines })).rejects.toThrow('Total metadata entry count');
    });

    it('counts the names in ID3v2 people lists', async () => {
      const people = Buffer.concat([Buffer.from('\0producer\0', 'latin1'), Buffer.alloc(60_000, ',')]);
      await expect(mm.parseBuffer(id3v2('IPLS', people, 2), 'audio/mpeg')).rejects.toThrow(
        'Total frame value count exceeds limit'
      );
    });

    it('counts the lists of frames which are embedded in ID3v2 chapters', async () => {
      const people = Buffer.concat([Buffer.from('\0producer\0', 'latin1'), Buffer.alloc(60_000, ',')]);
      const embedded = Buffer.concat([Buffer.from('IPLS'), Buffer.alloc(6), people]);
      embedded.writeUInt32BE(people.length, 4);
      const chapter = Buffer.concat([Buffer.from('c\0'), Buffer.alloc(16), embedded]);
      await expect(mm.parseBuffer(id3v2('CHAP', chapter, 2), 'audio/mpeg')).rejects.toThrow(
        'Total frame value count exceeds limit'
      );
    });

    it('counts the frames which are embedded in an ID3v2 chapter while reading it', async () => {
      const people = Buffer.concat([Buffer.from('\0producer\0', 'latin1'), Buffer.alloc(60_000, ',')]);
      const embedded = ['IPLS', 'TIPL'].map(id => {
        const frame = Buffer.concat([Buffer.from(id), Buffer.alloc(6), people]);
        frame.writeUInt32BE(people.length, 4);
        return frame;
      });
      const chapter = Buffer.concat([Buffer.from('c\0'), Buffer.alloc(16), ...embedded]);
      await expect(mm.parseBuffer(id3v2('CHAP', chapter, 1), 'audio/mpeg')).rejects.toThrow(
        'Embedded frame value count exceeds limit 100000'
      );
    });

    it('counts the names of an embedded people list of which the role is named as a property of a chapter', async () => {
      const people = Buffer.concat([Buffer.from('\0frames\0', 'latin1'), Buffer.alloc(60_000, ',')]);
      const embedded = ['IPLS', 'TIPL'].map(id => {
        const frame = Buffer.concat([Buffer.from(id), Buffer.alloc(6), people]);
        frame.writeUInt32BE(people.length, 4);
        return frame;
      });
      const chapter = Buffer.concat([Buffer.from('c\0'), Buffer.alloc(16), ...embedded]);
      await expect(mm.parseBuffer(id3v2('CHAP', chapter, 1), 'audio/mpeg')).rejects.toThrow(
        'Embedded frame value count exceeds limit 100000'
      );
    });

    it('counts embedded frames of which the value is an empty list', async () => {
      const unknown = Buffer.concat(
        Array.from({ length: 40_000 }, (_, n) => {
          const frame = Buffer.concat([
            Buffer.from(`X${n.toString(36).toUpperCase().padStart(3, '0')}`),
            Buffer.alloc(7)
          ]);
          frame.writeUInt32BE(1, 4);
          return frame;
        })
      );
      const chapter = Buffer.concat([Buffer.from('c\0'), Buffer.alloc(16), unknown]);
      await expect(mm.parseBuffer(id3v2('CHAP', chapter, 3), 'audio/mpeg')).rejects.toThrow(
        'Total frame value count exceeds limit'
      );
    });

    it('counts the frames of a chapter which is embedded in a chapter once', () => {
      const people = Buffer.concat([Buffer.from('\0producer\0', 'latin1'), Buffer.alloc(60_000, ',')]);
      const frame = (id: string, body: Uint8Array) => {
        const header = Buffer.concat([Buffer.from(id), Buffer.alloc(6)]);
        header.writeUInt32BE(body.length, 4);
        return Buffer.concat([header, body]);
      };
      const inner = Buffer.concat([Buffer.from('i\0'), Buffer.alloc(16), frame('IPLS', people)]);
      const outer = Buffer.concat([Buffer.from('c\0'), Buffer.alloc(16), frame('CHAP', inner)]);
      const chapter = new FrameParser(3, new MetadataCollector()).readData(outer, 'CHAP', true) as Chapter;
      expect((chapter.frames.get('CHAP') as Chapter).label).toBe('i');
    });

    it('counts the embedded frames of each frame which a parser reads apart', () => {
      const people = Buffer.concat([Buffer.from('\0producer\0', 'latin1'), Buffer.alloc(60_000, ',')]);
      const embedded = Buffer.concat([Buffer.from('IPLS'), Buffer.alloc(6), people]);
      embedded.writeUInt32BE(people.length, 4);
      const chapter = Buffer.concat([Buffer.from('c\0'), Buffer.alloc(16), embedded]);
      const parser = new FrameParser(3, new MetadataCollector());
      for (let n = 0; n < 2; n++) {
        expect((parser.readData(chapter, 'CHAP', true) as Chapter).label).toBe('c');
      }
    });

    it('counts the child IDs of a table of contents which is embedded in an ID3v2 chapter', async () => {
      const toc = Buffer.concat([Buffer.from('t\0'), Buffer.from([1, 255]), repeat(Buffer.from('a\0'), 255)]);
      const embedded = Buffer.concat([Buffer.from('CTOC'), Buffer.alloc(6), toc]);
      embedded.writeUInt32BE(toc.length, 4);
      const chapter = Buffer.concat([Buffer.from('c\0'), Buffer.alloc(16), repeat(embedded, 400)]);
      await expect(mm.parseBuffer(id3v2('CHAP', chapter, 1), 'audio/mpeg')).rejects.toThrow(
        'Embedded frame value count exceeds limit 100000'
      );
    });

    it('limits the tags of repeated ASF Metadata Library Objects while reading them', async () => {
      const library = (records: number): Buffer => {
        const count = Buffer.alloc(2);
        count.writeUInt16LE(records);
        // Each record has an empty Unicode value, for a field which holds a list
        const name = Buffer.from('WM/ISRC\0', 'utf16le');
        const record = Buffer.concat([Buffer.alloc(12), name]);
        record.writeUInt16LE(name.length, 4);
        const object = Buffer.concat([
          Buffer.from('941c23449894d149a1411d134e457054', 'hex'),
          uint64LE(24 + 2 + records * record.length),
          count,
          Buffer.alloc(records * record.length, record)
        ]);
        const extension = Buffer.concat([Buffer.alloc(18), uint32LE(object.length), object]);
        return asf('b503bf5f2ea9cf118ee300c00c205365', extension, 2);
      };
      const { native } = await mm.parseBuffer(library(50_000), 'audio/x-ms-wma');
      expect(native.asf).toHaveLength(100_000);
      await expect(mm.parseBuffer(library(50_001), 'audio/x-ms-wma')).rejects.toThrow(
        'Metadata Library entry count exceeds limit 100000'
      );
    });

    it('limits native tags which are not mapped', () => {
      const collector = new MetadataCollector();
      const value = new Array(100_000).fill('');
      collector.addNativeTag('matroska', 'track:ALBUM', value);
      expect(() => collector.addNativeTag('matroska', 'track:ALBUM', 'a')).toThrow('Total metadata entry count');
    });

    it('shares the total between the tags of the file and the tags of a track', () => {
      const collector = new MetadataCollector();
      collector.addNativeTag('matroska', 'track:ALBUM', new Array(50_000).fill(''));
      collector.reserveTagValue(new Array(50_000).fill(''));
      expect(() => collector.reserveTagValue('a')).toThrow('Total metadata entry count');
    });

    it('shares the total between the logical streams of an Ogg file', () => {
      const parent = new MetadataCollector();
      new OggStreamMetadata(parent).addNativeTag('vorbis', 'TITLE', new Array(100_000).fill(''));
      expect(parent.native.vorbis).toHaveLength(1);
      const other = new OggStreamMetadata(parent);
      expect(() => other.addNativeTag('vorbis', 'TITLE', 'a')).toThrow('Total metadata entry count');
    });

    it('limits the number of tracks', () => {
      const collector = new MetadataCollector();
      collector.format.trackInfo.length = 100_000;
      expect(() => collector.addStreamInfo({})).toThrow('Track count exceeds limit 100000');
    });

    it('limits the frames of successive ID3v2 tags before they are merged', async () => {
      const tag = id3v2('TXYZ', Buffer.from([0]), 50_001);
      await expect(mm.parseBuffer(Buffer.concat([tag, tag]), 'audio/mpeg')).rejects.toThrow(
        'Total frame value count exceeds limit'
      );
    });

    it('limits the codecs of repeated ASF Codec List objects', async () => {
      const codecs = Buffer.concat([Buffer.alloc(16), uint32LE(50_001), Buffer.alloc(50_001 * 8)]);
      await expect(
        mm.parseBuffer(asf('4052d1861d31d011a3a400a0c90348f6', codecs, 2), 'audio/x-ms-wma')
      ).rejects.toThrow('ASF Codec List entry count 50001 exceeds entry limit 49999');
    });

    const riff = Buffer.concat([
      Buffer.from('RIFF'),
      uint32LE(4 + 5_000 * 8),
      Buffer.from('WAVE'),
      repeat(Buffer.concat([Buffer.from('junq'), uint32LE(0)]), 5_000)
    ]);
    for (const [name, data, mimeType] of [
      ['FLAC', flac(127, Buffer.alloc(0), 5_000), 'audio/flac'],
      ['WAVE', riff, 'audio/wav'],
      ['ASF', asf('00112233445566778899aabbccddeeff', Buffer.alloc(0), 5_000), 'audio/x-ms-wma']
    ] as const) {
      it(`keeps at most 1000 warnings of a ${name} file, and says so`, async () => {
        const { warnings } = (await mm.parseBuffer(data, mimeType)).quality;
        expect(warnings).toHaveLength(1_001);
        expect(warnings[1_000].message).toBe('Warning limit of 1000 exceeded, further warnings are omitted');
      });
    }

    it('keeps the number of warnings given by maxWarnings', async () => {
      const options = { maxWarnings: 3 };
      const { warnings } = (await mm.parseBuffer(riff, 'audio/wav', options)).quality;
      expect(warnings).toHaveLength(4);
      expect(warnings[3].message).toBe('Warning limit of 3 exceeded, further warnings are omitted');
      expect((await mm.parseBuffer(riff, 'audio/wav', { maxWarnings: 5_000 })).quality.warnings).toHaveLength(5_000);
    });

    it('adds no warning of the limit when the limit is met, not exceeded', () => {
      const collector = new MetadataCollector({ maxWarnings: 2 });
      collector.addWarning('First');
      collector.addWarning('Second');
      expect(collector.quality.warnings).toStrictEqual([{ message: 'First' }, { message: 'Second' }]);
    });
  });

  it('parses lyrics with default limits when collector options are omitted', async () => {
    const collector = new MetadataCollector();
    await collector.addTag('vorbis', 'LYRICS', '[00:00.00]First');
    expect(collector.common.lyrics?.[0].syncText).toStrictEqual([{ timestamp: 0, text: 'First' }]);
  });

  it('limits decoded lyric lines per tag rather than across the collector', async () => {
    const collector = new MetadataCollector({ maxMetadataEntries: 2 });
    await collector.addTag('vorbis', 'LYRICS', '[00:00.00]First\n[00:01.00]Second');
    await collector.addTag('vorbis', 'LYRICS', '[00:02.00]Third\n[00:03.00]Fourth');
    expect(collector.common.lyrics).toHaveLength(2);
    await expect(collector.addTag('vorbis', 'LYRICS', '[00:00.00]A\n[00:01.00]B\n[00:02.00]C')).rejects.toThrowError({
      asymmetricMatch: (error: Error) =>
        error instanceof UnexpectedFileContentError &&
        expect.stringContaining('Line count 3 exceeds entry limit 2').asymmetricMatch(error.message)
    });
  });

  it('defaults to 100000 entries independently of the byte-buffer limit', () => {
    expect(getMaxMetadataEntries({})).toBe(100_000);
    expect(getMaxMetadataEntries({ maxMemoryAllocation: 1 })).toBe(100_000);
    expect(getMaxMetadataEntries({ maxMetadataEntries: 200_000 })).toBe(200_000);
  });

  for (const maxMetadataEntries of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
    it(`rejects invalid entry limit ${maxMetadataEntries} through the public API`, async () => {
      await expect(mm.parseBuffer(new Uint8Array(0), 'audio/wav', { maxMetadataEntries })).rejects.toThrowError({
        asymmetricMatch: (error: Error) =>
          error instanceof RangeError &&
          expect.stringContaining('maxMetadataEntries must be a positive safe integer').asymmetricMatch(error.message)
      });
    });
  }

  for (const size of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN, Number.POSITIVE_INFINITY]) {
    it(`rejects invalid allocation size ${size} before asking the tokenizer to read`, async () => {
      const tokenizer = fromBuffer(new Uint8Array(0));
      tokenizer.readToken = async () => expect.fail('must validate before allocation');
      await expect(readToken(tokenizer, new Token.Uint8ArrayType(size), {})).rejects.toThrowError({
        asymmetricMatch: (error: Error) =>
          error instanceof UnexpectedFileContentError &&
          expect.stringContaining('Invalid allocation size').asymmetricMatch(error.message)
      });
    });
  }

  for (const maxWarnings of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
    it(`rejects invalid warning limit ${maxWarnings} through the public API`, async () => {
      await expect(mm.parseBuffer(new Uint8Array(0), 'audio/wav', { maxWarnings })).rejects.toThrowError({
        asymmetricMatch: (error: Error) =>
          error instanceof RangeError &&
          expect.stringContaining('maxWarnings must be a positive safe integer').asymmetricMatch(error.message)
      });
    });
  }

  for (const maxChapterCount of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
    it(`rejects invalid chapter limit ${maxChapterCount} through the public API`, async () => {
      await expect(mm.parseBuffer(new Uint8Array(0), 'audio/wav', { maxChapterCount })).rejects.toThrowError({
        asymmetricMatch: (error: Error) =>
          error instanceof RangeError &&
          expect.stringContaining('maxChapterCount must be a positive safe integer').asymmetricMatch(error.message)
      });
    });
  }

  for (const maxMemoryAllocation of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
    it(`rejects invalid option ${maxMemoryAllocation} through the public API`, async () => {
      await expect(mm.parseBuffer(new Uint8Array(0), 'audio/wav', { maxMemoryAllocation })).rejects.toThrowError({
        asymmetricMatch: (error: Error) =>
          error instanceof RangeError &&
          expect.stringContaining('maxMemoryAllocation must be a positive safe integer').asymmetricMatch(error.message)
      });
    });
  }

  it('checks remaining input at an explicit position before allocating', async () => {
    const tokenizer = fromBuffer(new Uint8Array(128));
    tokenizer.readBuffer = async () => expect.fail('must reject before allocation');
    await expect(readBuffer(tokenizer, 100, {}, 32)).rejects.toThrowError(EndOfStreamError);
  });

  for (const size of [undefined, 1024 * 1024]) {
    it(`preserves multibyte text and the following token using bounded stream reads (size=${size})`, async () => {
      const payload = Buffer.alloc(65539, 0x61);
      payload.set([0xe2, 0x82, 0xac], 65535);
      const tokenizer = await fromStream(Readable.from([payload, Buffer.from([42])], { objectMode: false }), {
        fileInfo: { size }
      });
      const originalRead = tokenizer.readBuffer.bind(tokenizer);
      tokenizer.readBuffer = (buffer, options) => {
        expect(buffer.length).toBeLessThanOrEqual(64 * 1024);
        return originalRead(buffer, options);
      };
      try {
        expect(
          await readToken(tokenizer, new Token.StringType(payload.length, 'utf-8'), {
            maxMemoryAllocation: payload.length
          })
        ).toBe(`${'a'.repeat(65535)}€a`);
        expect(await tokenizer.readNumber(Token.UINT8)).toBe(42);
      } finally {
        await tokenizer.close();
      }
    });
  }

  it('reads a truncated below-limit stream without a full payload allocation', async () => {
    const tokenizer = await fromStream(Readable.from([Buffer.alloc(1)], { objectMode: false }));
    const originalRead = tokenizer.readBuffer.bind(tokenizer);
    tokenizer.readBuffer = (buffer, options) => {
      expect(buffer.length).toBeLessThanOrEqual(64 * 1024);
      return originalRead(buffer, options);
    };
    try {
      await expect(readBuffer(tokenizer, 32 * 1024 * 1024, {})).rejects.toThrowError(EndOfStreamError);
    } finally {
      await tokenizer.close();
    }
  });

  for (const length of [32, 64 * 1024 + 1]) {
    it(`rejects a short custom tokenizer read for a ${length}-byte payload`, async () => {
      const tokenizer = await fromStream(Readable.from([Buffer.from([42])], { objectMode: false }));
      const originalRead = tokenizer.readBuffer.bind(tokenizer);
      tokenizer.readBuffer = (buffer, options) => originalRead(buffer, { ...options, mayBeLess: true });
      try {
        await expect(readBuffer(tokenizer, length, {})).rejects.toThrowError(EndOfStreamError);
      } finally {
        await tokenizer.close();
      }
    });
  }

  for (const [name, sample, mimeType] of [
    [
      'WAV fmt',
      iff('RIFF', 104, Buffer.concat([Buffer.from('WAVE'), iff('fmt ', 92, Buffer.alloc(0), true)]), true),
      'audio/wav'
    ],
    [
      'WAV ID3',
      iff('RIFF', 104, Buffer.concat([Buffer.from('WAVE'), iff('id3 ', 92, Buffer.alloc(0), true)]), true),
      'audio/wav'
    ],
    ['AIFF text', iff('FORM', 104, Buffer.concat([Buffer.from('AIFF'), iff('NAME', 92)])), 'audio/aiff'],
    ['AIFF ID3', iff('FORM', 104, Buffer.concat([Buffer.from('AIFF'), iff('ID3 ', 92)])), 'audio/aiff'],
    ['DSDIFF ID3', dff(dffChunk('ID3 ', 92n), 108n), 'audio/dsd'],
    ['MP4 date', Buffer.from([0, 0, 0, 100, 0x64, 0x61, 0x74, 0x65]), 'audio/mp4']
  ] as const) {
    it(`applies a configured cap before reading ${name} from an unknown-size stream`, async () => {
      const tokenizer = await fromStream(Readable.from([sample], { objectMode: false }), {
        fileInfo: { mimeType }
      });
      const originalRead = tokenizer.readBuffer.bind(tokenizer);
      tokenizer.readBuffer = (buffer, options) => {
        expect(buffer.length, 'no oversized allocation may reach the tokenizer').toBeLessThanOrEqual(64);
        return originalRead(buffer, options);
      };
      try {
        await expect(mm.parseFromTokenizer(tokenizer, { maxMemoryAllocation: 64 })).rejects.toThrowError({
          asymmetricMatch: (error: Error) =>
            error instanceof UnexpectedFileContentError &&
            expect.stringContaining('allocation limit 64').asymmetricMatch(error.message)
        });
      } finally {
        await tokenizer.close();
      }
    });
  }

  it('applies the configured cap to a standalone ID3v2 tag on an unknown-size stream', async () => {
    const sample = Buffer.from([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 100]);
    await expect(
      mm.parseStream(Readable.from([sample], { objectMode: false }), 'audio/mpeg', { maxMemoryAllocation: 64 })
    ).rejects.toThrowError({
      asymmetricMatch: (error: Error) =>
        error instanceof UnexpectedFileContentError &&
        expect.stringContaining('allocation limit 64').asymmetricMatch(error.message)
    });
  });

  it('can raise the limit for legitimate metadata', async () => {
    const sample = iff('FORM', 112, Buffer.concat([Buffer.from('AIFF'), iff('NAME', 100, Buffer.alloc(100, 0x61))]));
    await expect(mm.parseBuffer(sample, 'audio/aiff', { maxMemoryAllocation: 64 })).rejects.toThrowError({
      asymmetricMatch: (error: Error) =>
        error instanceof UnexpectedFileContentError &&
        expect.stringContaining('allocation limit 64').asymmetricMatch(error.message)
    });
    const metadata = await mm.parseBuffer(sample, 'audio/aiff', { maxMemoryAllocation: 100 });
    expect(metadata.common.title).toBe('a'.repeat(100));
  });

  it('bounds a WavPack metadata sub-block by its enclosing block', async () => {
    const sample = Buffer.alloc(36);
    sample.write('wvpk');
    sample.writeUInt32LE(28, 4);
    sample[32] = 0x80;
    sample.writeUIntLE(0xffffff, 33, 3);
    await expect(mm.parseBuffer(sample, 'audio/wavpack')).rejects.toThrowError({
      asymmetricMatch: (error: Error) =>
        error instanceof UnexpectedFileContentError &&
        expect.stringContaining('Metadata sub-block exceeds its enclosing block').asymmetricMatch(error.message)
    });
  });

  it('rejects a forged FLAC comment count without allocating an array from it', async () => {
    const sample = Buffer.alloc(16);
    sample.write('fLaC');
    sample[4] = 0x84; // Last block, VORBIS_COMMENT
    sample.writeUIntBE(8, 5, 3);
    sample.writeUInt32LE(0xffffffff, 12);
    await expect(mm.parseBuffer(sample, 'audio/flac')).rejects.toThrowError({
      asymmetricMatch: (error: Error) =>
        error instanceof UnexpectedFileContentError &&
        expect.stringContaining('Vorbis comment count 4294967295 exceeds remaining data').asymmetricMatch(error.message)
    });
  });

  it('rejects a valid-sized FLAC comment list exceeding the decoded-entry allocation limit', async () => {
    const comments = Buffer.alloc(16);
    comments.writeUInt32LE(2, 4);
    const sample = Buffer.concat([Buffer.from([0x66, 0x4c, 0x61, 0x43, 0x84, 0, 0, 16]), comments]);
    await expect(mm.parseBuffer(sample, 'audio/flac', { maxMetadataEntries: 1 })).rejects.toThrowError({
      asymmetricMatch: (error: Error) =>
        error instanceof UnexpectedFileContentError &&
        expect.stringContaining('Vorbis comment count 2 exceeds entry limit 1').asymmetricMatch(error.message)
    });
  });

  for (const [name, payload, message] of [
    ['vendor length', [0, 0, 0], 'Truncated Vorbis comment length'],
    ['vendor string', [5, 0, 0, 0, 0x61], 'Vorbis comment length 5 exceeds remaining data 1'],
    ['user comment', [0, 0, 0, 0, 1, 0, 0, 0, 5, 0, 0, 0], 'Vorbis comment length 5 exceeds remaining data 0']
  ] as const) {
    it(`rejects a truncated FLAC Vorbis ${name}`, async () => {
      const sample = Buffer.alloc(8 + payload.length);
      sample.write('fLaC');
      sample[4] = 0x84; // Last block, VORBIS_COMMENT
      sample.writeUIntBE(payload.length, 5, 3);
      sample.set(payload, 8);
      await expect(mm.parseBuffer(sample, 'audio/flac')).rejects.toThrowError({
        asymmetricMatch: (error: Error) =>
          error instanceof UnexpectedFileContentError && expect.stringContaining(message).asymmetricMatch(error.message)
      });
    });
  }

  it('caps continued Ogg pages before retaining and merging the payload', async () => {
    const consumer = new VorbisStream(new MetadataCollector({}), { maxMemoryAllocation: 64 });
    const header = {
      headerType: { firstPage: false, lastPage: false, continued: false }
    } as IPageHeader;
    await consumer.parsePage(header, new Uint8Array(32));
    header.headerType.continued = true;
    await consumer.parsePage(header, new Uint8Array(32));
    await expect(consumer.parsePage(header, new Uint8Array(1))).rejects.toThrowError({
      asymmetricMatch: (error: Error) =>
        error instanceof UnexpectedFileContentError &&
        expect.stringContaining('allocation limit 64').asymmetricMatch(error.message)
    });
  });

  it('caps retained empty Ogg page segments independently of their byte length', async () => {
    const consumer = new VorbisStream(new MetadataCollector({}), { maxMetadataEntries: 16 });
    const header = {
      headerType: { firstPage: false, lastPage: false, continued: false }
    } as IPageHeader;
    await consumer.parsePage(header, new Uint8Array(0));
    header.headerType.continued = true;
    for (let index = 1; index < 16; ++index) {
      await consumer.parsePage(header, new Uint8Array(0));
    }
    await expect(consumer.parsePage(header, new Uint8Array(0))).rejects.toThrowError({
      asymmetricMatch: (error: Error) =>
        error instanceof Error &&
        expect.stringContaining('Buffered Ogg page count exceeds entry limit').asymmetricMatch(error.message)
    });
  });

  describe('local media detection allocations', () => {
    const png = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);

    it('bounds media lookahead even for a caller-supplied tokenizer', async () => {
      const tokenizer = fromBuffer(png);
      const peek = tokenizer.peekBuffer.bind(tokenizer);
      tokenizer.peekBuffer = async (buffer, options) => {
        expect(buffer.length).toBeLessThanOrEqual(2);
        return peek(buffer, options);
      };
      await expect(parseFromTokenizer(tokenizer, { maxMemoryAllocation: 2 })).rejects.toThrowError(
        CouldNotDetermineFileTypeError
      );
      expect(tokenizer.position).toBe(0);
      await expect(parseFromTokenizer(fromBuffer(png), { maxMemoryAllocation: 8 })).rejects.toThrowError({
        asymmetricMatch: (error: Error) =>
          error instanceof UnsupportedFileTypeError &&
          expect.stringContaining('image/png').asymmetricMatch(error.message)
      });
    });

    it('detects cover art directly without allocating another image buffer', async () => {
      for (const options of [undefined, { maxMemoryAllocation: 2 }]) {
        const metadata = new MetadataCollector(options);
        await metadata.addTag('ID3v2.3', 'APIC', { data: png, format: '' });
        expect(metadata.common.picture?.[0].format).toBe('image/png');
        expect(metadata.common.picture?.[0].data).toBe(png);
      }
    });
  });

  describe('Tokenizer allocation limits (GHSA-5pwx-m48f-hw27)', () => {
    interface WorkerResult {
      error: string;
      message?: string;
      requestedSize?: number;
      maxBufferSize?: number;
      largestAllocation: number;
    }

    function regression(mode: string, size: bigint, limit?: number): WorkerResult {
      const args = [fileURLToPath(import.meta.url), '--dsdiff-allocation-worker', mode, String(size)];
      if (limit !== undefined) {
        args.push(String(limit));
      }
      const child = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 10000 });
      expect(child.error, child.error?.message).toBeUndefined();
      expect(child.signal, `Worker terminated by ${child.signal}: ${child.stderr}`).toBeNull();
      expect(child.status, child.stderr).toBe(0);
      return JSON.parse(child.stdout.trim()) as WorkerResult;
    }

    const id3Header = new Uint8Array([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0]);
    let directory: string;
    let filePath: string;

    beforeAll(async () => {
      directory = await mkdtemp(path.join(tmpdir(), 'music-metadata-tokenizer-cap-'));
      filePath = path.join(directory, 'header.mp3');
      await writeFile(filePath, id3Header);
    });

    afterAll(async () => {
      await rm(directory, { recursive: true, force: true });
    });

    for (const size of [2n * 1024n ** 3n, 4n * 1024n ** 3n]) {
      it(`rejects the original ID3 allocation sink of ${size} bytes using only the tokenizer cap`, () => {
        const result = regression('tokenizer', size);
        expect(result.error).toBe('BufferSizeError');
        expect(result.requestedSize).toBe(Number(size));
        expect(result.maxBufferSize).toBe(64 * 1024 * 1024);
        expect(result.largestAllocation, 'no oversized allocation was attempted').toBeLessThanOrEqual(64 * 1024);
      });

      it(`detects the unsafe ${size}-byte allocation when the tokenizer cap is disabled`, () => {
        const result = regression('uncapped-tokenizer', size);
        expect(result.error).toBe('OversizedAllocationError');
        expect(result.largestAllocation).toBe(Number(size));
      });

      for (const mode of ['buffer', 'file', 'blob', 'stream', 'advertised-stream', 'web-stream', 'BYOB-web-stream']) {
        it(`rejects the ${size}-byte advisory payload through ${mode} before attempting an oversized allocation`, () => {
          const result = regression(mode, size);
          expect(result.error).toBe('UnexpectedFileContentError');
          expect(result.largestAllocation, 'no oversized allocation was attempted').toBeLessThanOrEqual(64 * 1024);
        });
      }
    }

    it('rejects the advisory 64-bit size at the original sink before attempting an allocation', () => {
      const result = regression('tokenizer', 0x7fffffffffffffffn);
      expect(result.error).toBe('RangeError');
      expect(result.message).toContain('non-negative safe integer');
      expect(result.largestAllocation).toBeLessThanOrEqual(64 * 1024);
    });

    it('uses the configured music-metadata limit for the tokenizer safety net', () => {
      const result = regression('tokenizer', 1024n * 1024n, 64 * 1024);
      expect(result.error).toBe('BufferSizeError');
      expect(result.requestedSize).toBe(1024 * 1024);
      expect(result.maxBufferSize).toBe(64 * 1024);
      expect(result.largestAllocation).toBeLessThanOrEqual(64 * 1024);
    });

    it('raises the tokenizer limit once for successive legitimate reads and peeks', async () => {
      const payload = Uint8Array.from({ length: 128 }, (_, index) => index);
      const tokenizer = fromBuffer(payload, getTokenizerOptions({ maxMemoryAllocation: 64 }));
      await expect(tokenizer.readToken(new Token.Uint8ArrayType(65))).rejects.toThrowError(BufferSizeError);
      const raised = fromBuffer(payload, getTokenizerOptions({ maxMemoryAllocation: 128 }));
      expect(await raised.peekToken(new Token.Uint8ArrayType(128))).toStrictEqual(payload);
      expect(await raised.readToken(new Token.Uint8ArrayType(128))).toStrictEqual(payload);
    });

    it('caps distant stream peeks, including with mayBeLess enabled', async () => {
      const tokenizer = await fromStream(
        Readable.from([new Uint8Array(128)], { objectMode: false }),
        getTokenizerOptions({ maxMemoryAllocation: 64 })
      );
      try {
        await expect(tokenizer.peekToken(Token.UINT8, 64)).rejects.toThrowError(BufferSizeError);
        await expect(tokenizer.peekBuffer(new Uint8Array(1), { position: 64, mayBeLess: true })).rejects.toThrowError(
          BufferSizeError
        );
        expect(tokenizer.position).toBe(0);
      } finally {
        await tokenizer.close();
      }
    });

    for (const parse of ['buffer', 'file', 'blob', 'stream', 'web-stream'] as const) {
      it(`enables the cap on the public ${parse} tokenizer, including token reads outside parser allocation helpers`, async () => {
        // The MPEG parser peeks at the 10-byte ID3 header directly through the tokenizer.
        const options = { maxMemoryAllocation: 8 };
        const parsers = {
          buffer: () => mm.parseBuffer(id3Header, 'audio/mpeg', options),
          file: () => mm.parseFile(filePath, options),
          blob: () => mm.parseBlob(new Blob([id3Header], { type: 'audio/mpeg' }), options),
          stream: () => mm.parseStream(Readable.from([id3Header], { objectMode: false }), 'audio/mpeg', options),
          'web-stream': () => mm.parseWebStream(new Blob([id3Header]).stream(), 'audio/mpeg', options)
        };
        await expect(parsers[parse]()).rejects.toThrowError({
          asymmetricMatch: (error: Error) =>
            error instanceof BufferSizeError &&
            expect.stringContaining('maxBufferSize 8').asymmetricMatch(error.message)
        });
      });
    }

    it('rejects invalid limits before locking a web stream', async () => {
      const stream = new Blob([id3Header]).stream();
      await expect(mm.parseWebStream(stream, 'audio/mpeg', { maxMemoryAllocation: 0 })).rejects.toThrowError({
        asymmetricMatch: (error: Error) =>
          error instanceof RangeError &&
          expect.stringContaining('maxMemoryAllocation must be a positive safe integer').asymmetricMatch(error.message)
      });
      expect(stream.locked).toBe(false);
    });

    it('rejects invalid limits before opening a file', async () => {
      await expect(mm.parseFile(path.join(directory, 'missing.mp3'), { maxMemoryAllocation: 0 })).rejects.toThrowError({
        asymmetricMatch: (error: Error) =>
          error instanceof RangeError &&
          expect.stringContaining('maxMemoryAllocation must be a positive safe integer').asymmetricMatch(error.message)
      });
    });
  });
});
