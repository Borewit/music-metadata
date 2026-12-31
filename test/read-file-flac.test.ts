import fs from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { EndOfStreamError, fromBuffer, fromStream } from 'strtok3';
import { MetadataCollector } from '../lib/common/MetadataCollector.js';
import { FlacParser } from '../lib/flac/FlacParser.js';
import {
  BlockStreamInfo,
  flacChannelCount,
  parseFlacFrameHeader,
  validateFlacFrameCrc8
} from '../lib/flac/FlacToken.js';
import * as mm from '../lib/index.js';
import {
  LyricsContentType,
  parseBuffer,
  parseStream,
  parseWebStream,
  TimestampFormat,
  UnexpectedFileContentError,
  updateBuffer
} from '../lib/index.js';
import { type IVorbisPicture, VorbisPictureToken } from '../lib/ogg/vorbis/Vorbis.js';
import * as flacTokens from '../lib/tokens/flac.js';
import { BlockType } from '../lib/tokens/flac.js';
import * as tokens from '../lib/tokens/index.js';
import type { IOptions } from '../lib/type.js';
import { makeFlac } from './helpers/flac.js';
import { cueSheetBlock, type ICueTrack } from './helpers/flac-cuesheet.js';
import { Parsers } from './helpers/metadata-parsers.js';
import { readSample, samplePath } from './helpers/util.js';

describe('Read synthetic FLAC metadata', () => {
  it('reads Vorbis Comments and common tags', async () => {
    const input = makeFlac({
      comments: [
        { key: 'TITLE', value: 'Original title' },
        { key: 'ARTIST', value: 'First artist' },
        { key: 'ARTIST', value: 'Second artist' },
        { key: 'ALBUM', value: 'An album' },
        { key: 'DATE', value: '2024-01-02' },
        { key: 'TRACKNUMBER', value: '3' },
        { key: 'TRACKTOTAL', value: '12' },
        { key: 'DISCNUMBER', value: '1' },
        { key: 'DISCTOTAL', value: '2' },
        { key: 'GENRE', value: 'Rock' },
        { key: 'GENRE', value: 'Pop' },
        { key: 'MUSICBRAINZ_TRACKID', value: 'recording-id' },
        { key: 'MUSICBRAINZ_RELEASETRACKID', value: 'release-track-id' }
      ]
    });

    const result = await mm.parseBuffer(input, { mimeType: 'audio/flac' });

    expect(result.format.container).toBe('FLAC');
    expect(result.common.title).toBe('Original title');
    expect(result.common.artist).toBe('First artist');
    expect(result.common.artists).toEqual(['First artist', 'Second artist']);
    expect(result.common.album).toBe('An album');
    expect(result.common.date).toBe('2024-01-02');
    expect(result.common.trackNumber).toBe(3);
    expect(result.common.trackTotal).toBe(12);
    expect(result.common.discNumber).toBe(1);
    expect(result.common.discTotal).toBe(2);
    expect(result.common.genres).toEqual(['Rock', 'Pop']);
    expect(result.common.mbRecordingId).toBe('recording-id');
    expect(result.common.mbReleaseTrackId).toBe('release-track-id');
    expect(mm.orderTags(result.native.vorbis).TITLE).toEqual(['Original title']);
    expect(mm.orderTags(result.native.vorbis).ARTIST).toEqual(['First artist', 'Second artist']);
  });

  it('handles files without a Vorbis Comment block', async () => {
    const input = makeFlac({ withVorbisComment: false });
    const result = await mm.parseBuffer(input, { mimeType: 'audio/flac' });
    expect(result.native.vorbis).toBeUndefined();
    expect(result.common.trackNumber).toBeUndefined();
    expect(result.common.trackTotal).toBeUndefined();
    expect(result.common.discNumber).toBeUndefined();
    expect(result.common.discTotal).toBeUndefined();
  });

  it('reads native FLAC PICTURE blocks', async () => {
    const input = makeFlac({
      pictures: [
        {
          format: 'image/png',
          type: 'Cover (front)',
          description: 'front',
          data: Uint8Array.from([1, 2, 3, 4])
        }
      ]
    });

    const result = await mm.parseBuffer(input, { mimeType: 'audio/flac' });
    expect(result.common.picture).toHaveLength(1);
    expect(result.common.picture?.[0]?.format).toBe('image/png');
    expect(result.common.picture?.[0]?.type).toBe('Cover (front)');
    expect(result.common.picture?.[0]?.description).toBe('front');
    expect(result.common.picture?.[0]?.data).toEqual(Uint8Array.from([1, 2, 3, 4]));
  });
});

describe('Parse FLAC Vorbis comment', () => {
  const flacFilePath = path.join(samplePath, 'flac');

  it('decodes STREAMINFO block sizes in samples at a nonzero offset', () => {
    const data = fs.readFileSync(path.join(samplePath, "flac/MusicBrainz - Beth Hart - Sinner's Prayer.flac"));
    expect(data.toString('ascii', 0, 4)).toBe('fLaC');
    expect(data[4] & 0x7f, 'first metadata block is STREAMINFO').toBe(0);
    const info = BlockStreamInfo.get(data, 8);
    expect(info.minimumBlockSize).toBe(4096);
    expect(info.maximumBlockSize).toBe(4096);
  });

  it('decodes a STREAMINFO total sample count above 2^31', () => {
    // RFC 9639 section 8.2: the total number of samples is a 36-bit field,
    // after the 20-bit sample rate, 3-bit channel count and 5-bit sample size.
    // 3,456,000,000 samples is 20 hours at 48 kHz.
    const data = Buffer.alloc(BlockStreamInfo.len);
    data.writeBigUInt64BE((48000n << 44n) | (1n << 41n) | (15n << 36n) | 3_456_000_000n, 10);
    const info = BlockStreamInfo.get(data, 0);
    expect(info.sampleRate).toBe(48000);
    expect(info.channels).toBe(2);
    expect(info.bitsPerSample).toBe(16);
    expect(info.totalSamples).toBe(3_456_000_000);
  });

  describe('maps Vorbis UNSYNCEDLYRICS to common lyrics (issue #2651)', () => {
    // Fixture: 0.1 seconds of generated silence with a multiline UTF-8 UNSYNCEDLYRICS tag.
    const filePath = path.join(flacFilePath, 'issue-2651-unsyncedlyrics.flac');
    const text = 'First line\nDeuxième ligne';

    for (const parser of Parsers) {
      it(parser.description, async () => {
        const { common, native } = await parser.parse(filePath, 'audio/flac');

        expect(mm.orderTags(native.vorbis).UNSYNCEDLYRICS).toStrictEqual([text]);
        expect(common.lyrics).toStrictEqual([
          {
            contentType: LyricsContentType.lyrics,
            timeStampFormat: TimestampFormat.notSynchronized,
            text,
            syncText: []
          }
        ]);
      });
    }
  });

  describe('standard recording date precedence over Discogs aliases', () => {
    const cases = [
      ['flac/date-precedence-standard-first.flac', '2009-10-05'],
      ['flac/date-precedence-standard-last.flac', '2009-10-05'],
      ['flac/date-precedence-year.flac', '2009'],
      ['flac/date-precedence-alias.flac', '2009-10-05'],
      ['flac/date-precedence-empty.flac', '2009-10-05'],
      ['flac/date-precedence-duplicate.flac', '2010-02-03'],
      ['flac/Discogs - Yasmin Levy - Mi Korasón.flac', '2009-10-05']
    ];
    for (const [name, date] of cases) {
      for (const parser of Parsers) {
        it(`${name} (${parser.description})`, async () => {
          const { common, native, format } = await parser.parse(path.join(samplePath, name), 'audio/flac');
          expect(common.date).toBe(date);
          expect(common.year).toBe(Number(date.slice(0, 4)));
          expect(format.duration ?? 0).toBeGreaterThan(0);
          expect(format.hasAudio).toBe(true);
          const tags = mm.orderTags(native.vorbis);
          expect(tags.DISCOGS_RELEASED, 'native alias remains available').toBeDefined();
          if (name.includes('standard-')) {
            expect(tags.DATE).toStrictEqual(['2009-10-05']);
            expect(tags.DISCOGS_RELEASED).toStrictEqual(['2009']);
          }
          if (name.includes('empty')) {
            expect(tags.DATE).toStrictEqual(['', '   ']);
          }
          if (name.includes('duplicate')) {
            expect(tags.DATE).toStrictEqual(['2009-10-05', '2010-02-03']);
          }
        });
      }
    }
  });

  function checkFormat(format: mm.IFormat) {
    expect(format.container, 'format.container').toBe('FLAC');
    expect(format.audioCodec?.name, 'format.audioCodec.name').toBe('flac');
    expect(format.tagTypes, 'format.tagTypes').toStrictEqual(['vorbis']);
    expect(format.duration, 'format.duration').toBe(271.7733333333333);
    expect(format.sampleRate, 'format.sampleRate = 44.1 kHz').toBe(44100);
    expect(format.bitsPerSample, 'format.bitsPerSample = 16 bit').toBe(16);
    expect(format.numberOfChannels, 'format.numberOfChannels 2 (stereo)').toBe(2);
    expect(format.hasAudio, 'format.hasAudio').toBe(true);
    expect(format.hasVideo, 'format.hasVideo').toBe(false);
  }

  function checkCommon(common: mm.ICommonTagsResult) {
    expect(common.title, 'common.title').toBe('Brian Eno');
    expect(common.artist, 'common.artists').toBe('MGMT');
    expect(common.artists, 'a display credit is not an artist list').toBeUndefined();
    expect(common.albumArtist, 'common.albumartist').toBe(undefined);
    expect(common.album, 'common.album').toBe('Congratulations');
    expect(common.year, 'common.year').toBe(2010);
    expect(common.trackNumber, 'common.track').toStrictEqual(7);
    expect(common.discNumber, 'common.disk').toStrictEqual(undefined);
    expect(common.genres, 'genres').toStrictEqual(['Alt. Rock']);
    expect(common.picture![0].format, 'common.picture format').toBe('image/jpeg');
    expect(common.picture![0].data.length, 'common.picture length').toBe(175668);
  }

  function checkNative(vorbis: mm.INativeTagDict) {
    // Compare expectedCommonTags with result.common
    expect(vorbis.TITLE, 'vorbis.TITLE').toStrictEqual(['Brian Eno']);
    expect(vorbis.ARTIST, 'vorbis.ARTIST').toStrictEqual(['MGMT']);
    expect(vorbis.DATE, 'vorbis.DATE').toStrictEqual(['2010']);
    expect(vorbis.TRACKNUMBER, 'vorbis.TRACKNUMBER').toStrictEqual(['07']);
    expect(vorbis.GENRE, 'vorbis.GENRE').toStrictEqual(['Alt. Rock']);
    expect(vorbis.COMMENT, 'vorbis.COMMENT').toStrictEqual(['EAC-Secure Mode=should ignore equal sign']);
    const pic = vorbis.METADATA_BLOCK_PICTURE[0] as IVorbisPicture;

    expect(pic.type, 'raw METADATA_BLOCK_PICTUREtype').toBe('Cover (front)');
    expect(pic.format, 'raw METADATA_BLOCK_PICTURE format').toBe('image/jpeg');
    expect(pic.description, 'raw METADATA_BLOCK_PICTURE description').toBe('');
    expect(pic.width, 'raw METADATA_BLOCK_PICTURE width').toBe(450);
    expect(pic.height, 'raw METADATA_BLOCK_PICTURE height').toBe(450);
    expect(pic.colour_depth, 'raw METADATA_BLOCK_PICTURE colour depth').toBe(24);
    expect(pic.indexed_color, 'raw METADATA_BLOCK_PICTURE indexed_color').toBe(0);
    expect(pic.data.length, 'raw METADATA_BLOCK_PICTURE length').toBe(175668);
  }

  describe('decode flac.flac', () => {
    for (const parser of Parsers) {
      it(parser.description, async () => {
        const { format, common, native } = await parser.parse(path.join(samplePath, 'flac/flac.flac'), 'audio/flac');
        checkFormat(format);
        checkCommon(common);
        checkNative(mm.orderTags(native.vorbis));
      });
    }
  });

  it('supports multiple album artists (separate Vorbis tags)', async () => {
    const filePath = path.join(samplePath, 'flac/flac-multiple-album-artists-tags.flac');
    const { common } = await mm.parseFile(filePath);

    expect(common.albumArtist, 'common.albumartist').toBe('Album Artist One');
    expect(common.albumArtists, 'common.albumartists').toStrictEqual(['Album Artist One', 'Album Artist Two']);
  });

  describe('recognizes an ID3v2 tag header prefixing a FLAC file', () => {
    const filePath = path.join(samplePath, 'flac/a kind of magic.flac');

    for (const parser of Parsers) {
      it(parser.description, async () => {
        const { format } = await parser.parse(filePath, 'audio/flac');
        expect(format.tagTypes, 'File has 3 tag types: "vorbis", "ID3v2.3" & "ID3v1"').toStrictEqual([
          'ID3v2.3',
          'vorbis',
          'ID3v1'
        ]);
      });
    }
  });

  describe('determines the bit-rate', () => {
    const filePath = path.join(samplePath, 'flac/04 Long Drive.flac');

    for (const parser of Parsers) {
      it(parser.description, async () => {
        const { format } = await parser.parse(filePath, 'audio/flac');
        expect(496000).closeTo(format.bitrate!, 500);
      });
    }
  });

  describe('handle corrupt FLAC data', () => {
    for (const parser of Parsers) {
      it(parser.description, async () => {
        const directory = await mkdtemp(path.join(tmpdir(), 'music-metadata-flac-'));
        const filePath = path.join(directory, 'zeroes.flac');
        try {
          await writeFile(filePath, new Uint8Array(10 * 1024));
          await expect(parser.parse(filePath, 'audio/flac')).rejects.toThrow(/^FourCC contains invalid characters:/);
        } finally {
          await rm(directory, { recursive: true, force: true });
        }
      });
    }
  });

  /**
   * Issue: https://github.com/Borewit/music-metadata/issues/266
   */
  it('supports Vorbis METADATA_BLOCK_PICTURE tags', async () => {
    const filePath = path.join(samplePath, 'flac/issue-266.flac');

    const metadata = await mm.parseFile(filePath);
    const { format, common } = metadata;

    expect(format.container).toBe('FLAC');
    expect(format.tagTypes).toStrictEqual(['vorbis']);
    expect(format.hasAudio, 'format.hasAudio').toBe(true);
    expect(format.hasVideo, 'format.hasVideo').toBe(false);

    const vorbis = mm.orderTags(metadata.native.vorbis);
    expect(vorbis.METADATA_BLOCK_PICTURE, 'expect a Vorbis METADATA_BLOCK_PICTURE tag').toBeDefined();
    expect(vorbis.METADATA_BLOCK_PICTURE.length, 'expect 2 Vorbis METADATA_BLOCK_PICTURE tags').toStrictEqual(2);

    expect(common.picture, 'common.picture').toBeDefined();
    expect(common.picture.length, 'common.picture.length').toStrictEqual(2);
    expect(common.picture[0].format, 'ommon.picture[0].format').toStrictEqual('image/jpeg');
    expect(common.picture[0].data.length, 'ommon.picture[0].data.length').toStrictEqual(107402);
    expect(common.picture[1].format, 'ommon.picture[1].format').toStrictEqual('image/jpeg');
    expect(common.picture[1].data.length, 'ommon.picture[1].data.length').toStrictEqual(215889);
  });

  it('handles FLAC with an undefined duration (number of samples == 0)', async () => {
    const filePath = path.join(flacFilePath, 'test-unknown-duration.flac');

    const { format } = await mm.parseFile(filePath);

    expect(format.duration, 'format.duration').toBeUndefined();
    expect(format.numberOfSamples).toBeUndefined();
  });

  it('recovers the duration via a frame scan when totalSamples is zero (duration: true)', async () => {
    const filePath = path.join(flacFilePath, 'test-unknown-duration.flac');

    const { format } = await mm.parseFile(filePath, { duration: true });

    expect(format.duration, 'format.duration').toBeTypeOf('number');
    expect(format.numberOfSamples).toBe(220500);
    expect(format.duration).toBe(5);
    expect(format.bitrate).toBe((8 * (fs.statSync(filePath).size - 8288)) / format.duration);
  });

  describe('parseFlacFrameHeader', () => {
    const data = fs.readFileSync(path.join(flacFilePath, 'test-unknown-duration.flac'));

    it('parses a valid fixed-blocksize FLAC frame header (frame 0)', () => {
      const header = parseFlacFrameHeader(data, 8288);

      expect(header.blockingStrategy).toBe(false);
      expect(header.blockSize).toBe(4608);
      expect(header.sampleRate).toBe(44100);
      expect(header.channelAssignment).toBe(0);
      expect(header.sampleSizeBits).toBe(4);
      expect(header.number).toBe(0);
      expect(header.crc8Position).toBe(8293);
      expect(header.storedCrc8).toBe(data[8293]);
      expect(header.headerBytes).toBe(6);
    });

    it('parses a valid fixed-blocksize FLAC frame header (frame 1)', () => {
      const header = parseFlacFrameHeader(data, 9605);

      expect(header.blockingStrategy).toBe(false);
      expect(header.blockSize).toBe(4608);
      expect(header.sampleRate).toBe(44100);
      expect(header.channelAssignment).toBe(0);
      expect(header.sampleSizeBits).toBe(4);
      expect(header.number).toBe(1);
    });

    it('parses the last valid FLAC frame header (frame 47)', () => {
      const header = parseFlacFrameHeader(data, 69564);

      expect(header.blockingStrategy).toBe(false);
      expect(header.number).toBe(47);
      expect(header.blockSize).toBe(3924);
    });

    it('throws on invalid sync byte', () => {
      expect(() => parseFlacFrameHeader(data, 8287)).toThrow();
    });

    it('throws on reserved bit set in byte 1', () => {
      const buf = new Uint8Array([0xff, 0xfa, 0x59, 0x08, 0x00]);
      expect(() => parseFlacFrameHeader(buf, 0)).toThrow();
    });

    it('throws on reserved block size bits (0x00)', () => {
      const buf = new Uint8Array([0xff, 0xf8, 0x00, 0x08, 0x00]);
      expect(() => parseFlacFrameHeader(buf, 0)).toThrow();
    });

    it('throws on reserved sample size bit', () => {
      const buf = new Uint8Array([0xff, 0xf8, 0x59, 0x09, 0x00]);
      expect(() => parseFlacFrameHeader(buf, 0)).toThrow();
    });
  });

  describe('validateFlacFrameCrc8', () => {
    const data = fs.readFileSync(path.join(flacFilePath, 'test-unknown-duration.flac'));

    it.each([8288, 9605, 69564])('validates the stored CRC-8 at offset %i', offset => {
      const header = parseFlacFrameHeader(data, offset);
      const bytes = data.subarray(offset, offset + header.headerBytes);
      expect(validateFlacFrameCrc8(bytes, header.crc8Position - offset, header.storedCrc8)).toBe(true);
      expect(validateFlacFrameCrc8(bytes, header.crc8Position - offset, header.storedCrc8 ^ 1)).toBe(false);
      expect(validateFlacFrameCrc8(bytes, header.crc8Position, header.storedCrc8)).toBe(false);
    });

    it('computes CRC-8 correctly for a single byte', () => {
      // Build CRC-8 table (polynomial x^8 + x^2 + x^1 + 1, init 0x00)
      const table = new Uint8Array(256);
      for (let i = 0; i < 256; ++i) {
        let crc = i;
        for (let j = 0; j < 8; ++j) {
          crc = (crc & 0x80) !== 0 ? ((crc << 1) ^ 0x07) & 0xff : (crc << 1) & 0xff;
        }
        table[i] = crc;
      }
      // Buffer: [data byte, CRC byte], CRC computed over bytes [0, 1)
      const dataByte = 0x42;
      const buf = new Uint8Array([dataByte, table[dataByte]]);
      expect(validateFlacFrameCrc8(buf, 1, buf[1])).toBe(true);
      expect(validateFlacFrameCrc8(buf, 1, (buf[1] + 1) & 0xff)).toBe(false);
    });

    it('computes CRC-8 over multiple bytes', () => {
      const table = new Uint8Array(256);
      for (let i = 0; i < 256; ++i) {
        let crc = i;
        for (let j = 0; j < 8; ++j) {
          crc = (crc & 0x80) !== 0 ? ((crc << 1) ^ 0x07) & 0xff : (crc << 1) & 0xff;
        }
        table[i] = crc;
      }
      const dataBytes = new Uint8Array([0x01, 0x02, 0x03]);
      let crc = 0;
      for (const b of dataBytes) {
        crc = table[crc ^ b];
      }
      const buf = new Uint8Array([...dataBytes, crc]);
      expect(validateFlacFrameCrc8(buf, 3, buf[3])).toBe(true);
      expect(validateFlacFrameCrc8(buf, 3, (buf[3] + 1) & 0xff)).toBe(false);
    });
  });

  describe('flacChannelCount', () => {
    it.each([
      [0, 1],
      [1, 2],
      [2, 3],
      [3, 4],
      [4, 5],
      [5, 6],
      [6, 7],
      [7, 8],
      [8, 2],
      [9, 2],
      [10, 2],
      [11, 1],
      [15, 1],
      [255, 1]
    ])('channel assignment %i returns %i channels', (assignment, expected) => {
      expect(flacChannelCount(assignment)).toBe(expected);
    });
  });

  // Independent bitwise CRC implementation for synthetic frame-header fixtures.
  function frameHeader(bytes: number[]): Buffer {
    let crc = 0;
    for (const byte of bytes) {
      crc ^= byte;
      for (let bit = 0; bit < 8; ++bit) {
        crc = ((crc << 1) ^ (crc & 0x80 ? 0x07 : 0)) & 0xff;
      }
    }
    return Buffer.from([...bytes, crc]);
  }

  function verbatimFrame(number: number, samples = Buffer.alloc(4096 * 2)): Buffer {
    const data = Buffer.concat([frameHeader([0xff, 0xf8, 0xc9, 0x08, number]), Buffer.from([0x02]), samples]);
    // FLAC frame CRC-16, polynomial x^16 + x^15 + x^2 + 1, init 0x0000.
    let crc = 0;
    for (const byte of data) {
      crc ^= byte << 8;
      for (let bit = 0; bit < 8; ++bit) {
        crc = ((crc << 1) ^ (crc & 0x8000 ? 0x8005 : 0)) & 0xffff;
      }
    }
    return Buffer.concat([data, Buffer.from([crc >> 8, crc & 0xff])]);
  }

  function codedNumber(value: number): number[] {
    if (value < 128) {
      return [value];
    }
    const limits = [0x800, 0x10000, 0x200000, 0x4000000, 0x80000000, 0x1000000000];
    const length = limits.findIndex(limit => value < limit) + 2;
    const bytes = new Array<number>(length);
    for (let i = length - 1; i > 0; --i) {
      bytes[i] = 0x80 | (value % 64);
      value = Math.floor(value / 64);
    }
    bytes[0] = ((0xff << (8 - length)) & 0xff) | value;
    return bytes;
  }

  function syntheticFlac(audio: Uint8Array, minimumBlockSize = 4096, maximumBlockSize = minimumBlockSize): Buffer {
    const info = Buffer.alloc(34);
    info.writeUInt16BE(minimumBlockSize, 0);
    info.writeUInt16BE(maximumBlockSize, 2);
    info.writeUIntBE(44100 << 4, 10, 3);
    info[13] = 0xf0; // 16-bit mono, totalSamples = 0.
    return Buffer.concat([Buffer.from([0x66, 0x4c, 0x61, 0x43, 0x80, 0, 0, 34]), info, audio]);
  }

  describe('parseFlacFrameHeader with optional fields', () => {
    it.each([
      [1, 192, []],
      [2, 576, []],
      [3, 1152, []],
      [4, 2304, []],
      [5, 4608, []],
      [6, 1, [0]],
      [6, 256, [255]],
      [7, 4096, [0x0f, 0xff]],
      [7, 65535, [0xff, 0xfe]],
      [8, 256, []],
      [9, 512, []],
      [10, 1024, []],
      [11, 2048, []],
      [12, 4096, []],
      [13, 8192, []],
      [14, 16384, []],
      [15, 32768, []]
    ] as const)('decodes block-size code %i as %i samples', (code, size, extension) => {
      const buf = frameHeader([0xff, 0xf8, (code << 4) | 9, 0x08, 0, ...extension]);
      const header = parseFlacFrameHeader(Buffer.concat([buf, Buffer.from([0xab, 0xcd])]), 0);
      expect(header.blockSize).toBe(size);
      expect(header.sampleRate).toBe(44100);
      expect(header.crc8Position).toBe(5 + extension.length);
      expect(header.headerBytes).toBe(buf.length);
      expect(header.storedCrc8).toBe(buf[buf.length - 1]);
      expect(validateFlacFrameCrc8(buf, header.crc8Position, header.storedCrc8)).toBe(true);
    });

    it.each([
      [0x0c, 44000, [44]],
      [0x0d, 44100, [0xac, 0x44]],
      [0x0e, 44100, [0x11, 0x3a]]
    ] as const)('decodes sample-rate extension %i as %i Hz without consuming CRC', (code, rate, extension) => {
      const buf = frameHeader([0xff, 0xf8, 0xc0 | code, 0x08, 0, ...extension]);
      const header = parseFlacFrameHeader(Buffer.concat([buf, Buffer.from([0xab, 0xcd])]), 0);
      expect(header.blockSize).toBe(4096);
      expect(header.sampleRate).toBe(rate);
      expect(header.crc8Position).toBe(5 + extension.length);
      expect(header.storedCrc8).toBe(buf[buf.length - 1]);
      expect(header.headerBytes).toBe(buf.length);
      expect(validateFlacFrameCrc8(buf, header.crc8Position, header.storedCrc8)).toBe(true);
    });

    it.each([
      0, 127, 128, 300, 0x800, 0x10000, 0x200000, 0x4000000, 0x7fffffff, 0x80000000, 0xffffffff, 0x100000000,
      0xfffffffff
    ])('preserves variable-blocksize coded sample number %i', number => {
      const buf = frameHeader([0xff, 0xf9, 0xc9, 0x08, ...codedNumber(number)]);
      const header = parseFlacFrameHeader(buf, 0);
      expect(header.blockingStrategy).toBe(true);
      expect(header.number).toBe(number);
      expect(header.blockSize).toBe(4096);
      expect(header.headerBytes).toBe(buf.length);
      expect(header.crc8Position).toBe(buf.length - 1);
      expect(header.storedCrc8).toBe(buf[buf.length - 1]);
    });

    it('rejects invalid, truncated, and CRC-less headers', () => {
      for (const bytes of [
        [0xff, 0xf8, 0xc9, 0x08, 0x80, 0], // Continuation byte as leading byte.
        [0xff, 0xf8, 0xc9, 0x08, 0xc2, 0x01, 0], // Invalid continuation prefix.
        [0xff, 0xf8, 0xc9, 0x08, 0xc2, 0xc0, 0],
        [0xff, 0xf8, 0xc9, 0x08, 0xff, 0], // Forbidden leading byte.
        [0xff, 0xf8, 0xc9, 0x08, 0xfe, 0x80], // Truncated seven-byte number.
        [0xff, 0xf8, 0xc9, 0x08, 0xc2, 0x80], // Missing CRC after coded number.
        [0xff, 0xf8, 0xcf, 0x08, 0, 0, 0, 0, 0], // Forbidden sample-rate code.
        [0xff, 0xf8, 0xc9, 0xb8, 0, 0], // Reserved channel assignment.
        [0xff, 0xf8, 0xc9, 0x06, 0, 0], // Reserved sample-size code.
        [0xff, 0xf8, 0x79, 0x08, 0, 0xff, 0xff, 0], // Forbidden block size 65536.
        [0xff, 0xf8, 0xc9, 0x08, ...codedNumber(0x80000000), 0] // Fixed frame number >31 bits.
      ]) {
        expect(() => parseFlacFrameHeader(Uint8Array.from(bytes), 0)).toThrow(UnexpectedFileContentError);
      }
      for (const bytes of [
        [0xff, 0xf8, 0xc9, 0x08, 0],
        [0xff, 0xf8, 0x6c, 0x08, 0, 255, 44],
        [0xff, 0xf9, 0x7d, 0x08, ...codedNumber(0xfffffffff), 0x0f, 0xff, 0xac, 0x44]
      ]) {
        const buf = frameHeader(bytes);
        for (let end = 0; end < buf.length; ++end) {
          expect(() => parseFlacFrameHeader(buf.subarray(0, end), 0)).toThrow(UnexpectedFileContentError);
        }
        expect(parseFlacFrameHeader(buf, 0).headerBytes).toBe(buf.length);
      }
      const valid = frameHeader([0xff, 0xf8, 0xc9, 0x08, 0]);
      for (const offset of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, valid.length]) {
        expect(() => parseFlacFrameHeader(valid, offset)).toThrow(UnexpectedFileContentError);
      }
    });
  });

  describe('bounded FLAC duration scan', () => {
    it('does not scan a trailing tag for frame headers or count it towards the audio bitrate', async () => {
      const input = syntheticFlac(verbatimFrame(0));
      const tag = Buffer.alloc(128);
      tag.write('TAG');
      tag.write('One frame', 3);
      frameHeader([0xff, 0xf8, 0xc9, 0x08, 42]).copy(tag, 97); // Part of the ID3v1 comment
      const { format, common } = await parseBuffer(Buffer.concat([input, tag]), 'audio/flac', { duration: true });
      expect(common.title).toBe('One frame');
      expect(format.numberOfSamples).toBe(4096);
      expect(format.bitrate).toBe(((input.length - 42) * 8) / (4096 / 44100));
      expect(format.overallBitrate).toBe(((input.length + tag.length) * 8) / (4096 / 44100));
    });

    it('leaves an APEv2 tag and its optional header out of the audio bitrate', async () => {
      const input = await readSample('flac/libFLAC.flac');
      const file = await readSample('wavpack/unknown-count-zero.wv');
      const tag = file.subarray(file.indexOf('APETAGEX'));
      const { format: untagged } = await parseBuffer(input, 'audio/flac');
      const { format, common } = await parseBuffer(Buffer.concat([input, tag]), 'audio/flac');
      expect(common.title).toBe('Duration assessment');
      expect(format.bitrate).toBe(untagged.bitrate);
    });

    for (const parser of Parsers.filter(parser => parser.randomRead)) {
      it(`retains trailing ID3v1 tags after duration recovery (${parser.description})`, async () => {
        const data = fs.readFileSync(path.join(flacFilePath, 'test-unknown-duration.flac'));
        const tag = Buffer.alloc(128);
        tag.write('TAG');
        tag.write('Recovered FLAC duration', 3);
        tag[127] = 255;
        const directory = await mkdtemp(path.join(tmpdir(), 'music-metadata-flac-id3v1-'));
        try {
          const filePath = path.join(directory, 'unknown-duration.flac');
          await writeFile(filePath, Buffer.concat([data, tag]));
          const { format, common } = await parser.parse(filePath, 'audio/flac', {
            duration: true
          });
          expect(format.numberOfSamples).toBe(220500);
          expect(format.duration).toBe(5);
          expect(common.title).toBe('Recovered FLAC duration');
          expect(format.tagTypes).toContain('ID3v1');
        } finally {
          await rm(directory, { recursive: true, force: true });
        }
      });
    }

    it.each([0, 44100])('does not scan audio when totalSamples is %i and a scan is unnecessary', async totalSamples => {
      const input = syntheticFlac(frameHeader([0xff, 0xf8, 0xc9, 0x08, 0]));
      input.writeUInt32BE(totalSamples, 22);
      const tokenizer = await fromStream(Readable.from([input], { objectMode: false }), {
        fileInfo: { mimeType: 'audio/flac' }
      });
      const originalRead = tokenizer.readBuffer.bind(tokenizer);
      tokenizer.readBuffer = (buffer, options) => {
        expect(tokenizer.position, 'audio payload must remain unread').toBeLessThan(42);
        return originalRead(buffer, options);
      };
      try {
        const { format } = await mm.parseFromTokenizer(tokenizer, { duration: totalSamples > 0 });
        expect(format.duration).toBe(totalSamples ? 1 : undefined);
        expect(tokenizer.position).toBe(42);
      } finally {
        await tokenizer.close();
      }
    });

    it('uses the final variable frame block size and skips bad CRCs and incomplete candidates', async () => {
      const badCrc = frameHeader([0xff, 0xf9, 0xc9, 0x08, ...codedNumber(8192)]);
      badCrc[badCrc.length - 1] ^= 1;
      const audio = Buffer.concat([
        frameHeader([0xff, 0xf9, 0xc9, 0x08, 0]),
        Buffer.alloc(20),
        frameHeader([0xff, 0xf9, 0x69, 0x08, ...codedNumber(4096), 99]),
        badCrc,
        Buffer.from([0xff, 0xf9, 0xc9, 0x08, 0xfe, 0x80])
      ]);
      const { format } = await mm.parseBuffer(syntheticFlac(audio, 100, 4096), 'audio/flac', { duration: true });
      expect(format.numberOfSamples).toBe(4196);
      expect(format.duration).toBe(4196 / 44100);
    });

    it('counts the short final fixed-block frame exactly', async () => {
      const audio = Buffer.concat([
        frameHeader([0xff, 0xf8, 0xc9, 0x08, 0]),
        frameHeader([0xff, 0xf8, 0x69, 0x08, 1, 99])
      ]);
      const { format } = await mm.parseBuffer(syntheticFlac(audio), 'audio/flac', { duration: true });
      expect(format.numberOfSamples).toBe(4196);
      expect(format.duration).toBe(4196 / 44100);
    });

    it('ignores CRC-valid headers with duplicate, decreasing, or mixed-strategy coded numbers', async () => {
      const audio = Buffer.concat([
        frameHeader([0xff, 0xf8, 0xc9, 0x08, 0]),
        frameHeader([0xff, 0xf8, 0x69, 0x08, 1, 99]),
        frameHeader([0xff, 0xf8, 0xc9, 0x08, 1]),
        frameHeader([0xff, 0xf9, 0xc9, 0x08, ...codedNumber(8192)]),
        frameHeader([0xff, 0xf8, 0xc9, 0x08, 0])
      ]);
      const { format } = await mm.parseBuffer(syntheticFlac(audio), 'audio/flac', { duration: true });
      expect(format.numberOfSamples).toBe(4196);
    });

    it('ignores a CRC-valid frame-0 header embedded in the final verbatim subframe', async () => {
      const samples = Buffer.alloc(4096 * 2);
      frameHeader([0xff, 0xf8, 0xc9, 0x08, 0]).copy(samples, 20);
      const input = syntheticFlac(Buffer.concat([verbatimFrame(0), verbatimFrame(1, samples)]));
      const { format } = await mm.parseBuffer(input, 'audio/flac', { duration: true });
      expect(format.numberOfSamples).toBe(8192);
      expect(format.duration).toBe(8192 / 44100);
    });

    it.each(Array.from({ length: 15 }, (_, i) => i + 1))(
      'parses a maximum-length header split %i bytes before a chunk boundary',
      async split => {
        const audio = Buffer.concat([
          Buffer.alloc(64 * 1024 - split),
          frameHeader([0xff, 0xf9, 0x7d, 0x08, ...codedNumber(0xfffffffff), 0x0f, 0xff, 0xac, 0x44])
        ]);
        const input = syntheticFlac(audio);
        const tokenizer = fromBuffer(input);
        const originalRead = tokenizer.readBuffer.bind(tokenizer);
        tokenizer.readBuffer = (buffer, options) => {
          expect(buffer.length).toBeLessThanOrEqual(64 * 1024);
          return originalRead(buffer, options);
        };
        const { format } = await mm.parseFromTokenizer(tokenizer, { duration: true });
        expect(format.numberOfSamples).toBe(0xfffffffff + 4096);
        expect(tokenizer.position).toBe(input.length);
      }
    );

    it.each([undefined, 1000000])(
      'traverses streams with size %s in bounded reads, including short reads',
      async size => {
        const input = syntheticFlac(
          Buffer.concat([Buffer.alloc(100), frameHeader([0xff, 0xf9, 0xc9, 0x08, ...codedNumber(4096)])])
        );
        const tokenizer = await fromStream(Readable.from([input], { objectMode: false }), { fileInfo: { size } });
        const originalRead = tokenizer.readBuffer.bind(tokenizer);
        tokenizer.readBuffer = (buffer, options) => {
          if (options?.mayBeLess) {
            expect(buffer.length).toBeLessThanOrEqual(34);
          }
          return originalRead(
            buffer,
            options?.mayBeLess ? { ...options, length: Math.min(options.length ?? buffer.length, 3) } : options
          );
        };
        try {
          const { format } = await mm.parseFromTokenizer(tokenizer, { duration: true, maxMemoryAllocation: 34 });
          expect(format.numberOfSamples).toBe(8192);
          expect(tokenizer.position).toBe(input.length);
        } finally {
          await tokenizer.close();
        }
      }
    );

    it('does not recover duration without valid frame headers', async () => {
      const { format } = await mm.parseBuffer(syntheticFlac(Buffer.alloc(30)), 'audio/flac', { duration: true });
      expect(format.duration).toBeUndefined();
      expect(format.numberOfSamples).toBeUndefined();
    });
  });

  it('maps the additional Vorbis comment tag "ALMBUM ARTIST"', async () => {
    const filePath = path.join(
      flacFilePath,
      '14. Samuel L. Jackson and John Travolta - Personality Goes a Long Way.flac'
    );
    const { format, common } = await mm.parseFile(filePath);

    expect(format.container, 'format.container').toBe('FLAC');
    expect(format.audioCodec?.name, 'format.audioCodec.name').toBe('flac');
    expect(format.hasAudio, 'format.hasAudio').toBe(true);
    expect(format.hasVideo, 'format.hasVideo').toBe(false);

    expect(common.albumArtist, 'common.albumartist').toBe('Various Artists');
  });

  it('maps RATING', async () => {
    const filePath = path.join(samplePath, 'flac', 'rating', 'testcase.flac');
    const { common } = await mm.parseFile(filePath);

    expect(common.rating, 'Expect rating property to be present').toBeDefined();
    expect(common.rating[0].rating, 'Vorbis tag rating score of 80%').toBe(0.8);
    expect(mm.ratingToStars(common.rating[0].rating), 'Vorbis tag rating conversion').toBe(4);
  });

  it('decodes LRC lyrics', async () => {
    const filePath = path.join(flacFilePath, 'Dance In The Game - ZAQ - LRC.flac');
    const { format, common } = await mm.parseFile(filePath);

    expect(format.hasAudio, 'format.hasAudio').toBe(true);
    expect(format.hasVideo, 'format.hasVideo').toBe(false);

    expect(Array.isArray(common.lyrics), 'common.lyrics').toBe(true);
    expect(common.lyrics!.length, 'common.lyrics.length').toBe(1);
    const lrcLyrics = common.lyrics![0];
    expect(lrcLyrics.contentType, 'lrcLyrics.contentType').toBe(LyricsContentType.lyrics);
    expect(lrcLyrics.timeStampFormat, 'lrcLyrics.timeStampFormat').toBe(TimestampFormat.milliseconds);
    expect(Array.isArray(lrcLyrics.syncText), 'lrcLyrics.syncText').toBe(true);
    expect(lrcLyrics.syncText.length, 'lrcLyrics.syncText.length').toBe(39);
    expect(lrcLyrics.syncText[0].timestamp, 'syncText[0].timestamp, decode [00:00.00]').toBe(0);
    expect(lrcLyrics.syncText[0].text, 'lrcLyrics.syncText[0].text').toBe('作词 : ZAQ');
    expect(lrcLyrics.syncText[1].timestamp, 'syncText[1].timestamp, decode [00:00.30]').toBe(300);
    expect(lrcLyrics.syncText[1].text, 'lrcLyrics.syncText[1].text').toBe('作曲 : ZAQ');
    expect(lrcLyrics.syncText[3].timestamp, 'syncText[3].timestamp, decode [00:00.920]').toBe(920);
    expect(lrcLyrics.syncText[3].text, 'lrcLyrics.syncText[3].text').toBe('歪んだ憂いが飛び交う中で失い失い');
    expect(lrcLyrics.syncText[4].timestamp, 'syncText[4].timestamp, decode [00:06.240]').toBe(6240);
    expect(lrcLyrics.syncText[4].text, 'syncText[4].text').toBe('膝をつく道化');
    expect(lrcLyrics.syncText[7].timestamp, 'syncText[7].timestamp, decode [00:24.395]').toBe(24395);
    expect(lrcLyrics.syncText[7].text, 'syncText[7].text').toBe('昨日の自分に興味なんかない');

    expect(Array.isArray(common.lyrics), 'common.lyrics').toBe(true);
  });

  it('decodes unsynced lyrics', async () => {
    const filePath = path.join(flacFilePath, '01. Make It Out Alive.flac');
    const { format, common } = await mm.parseFile(filePath);

    expect(format.container, 'format.container').toBe('FLAC');
    expect(format.audioCodec?.name, 'format.audioCodec.name').toBe('flac');

    expect(Array.isArray(common.lyrics), 'common.lyrics').toBe(true);
    expect(common.lyrics, 'common.lyrics').not.toHaveLength(0);

    const unsyncedLyrics = common.lyrics![0].text;
    expect(unsyncedLyrics, 'common.lyrics[0].text').toBe(
      'Run away, run away, run away\r\n' +
        "You don't know who to run from\r\n" +
        "Nowhere to go, don't wanna go, nowhere to go\r\n" +
        'No road is left to run on\r\n' +
        'I was born, I was born with horns\r\n' +
        "Demons couldn't shake me up\r\n" +
        'Bring it on, bring it on, bring it on\r\n' +
        "'Cause we haven't had enough\r\n" +
        "Won't give up the fight\r\n" +
        'Make it out alive\r\n' +
        'Set this world on fire now\r\n' +
        'Whoa (whoa), whoa (whoa)\r\n' +
        "Don't give up, it's gonna be alright\r\n" +
        "'Cause I won't let you burn out\r\n" +
        'Whoa (whoa), whoa (whoa)\r\n' +
        'We gotta make it out alive\r\n' +
        'Tonight, tonight, tonight\r\n' +
        "I'm screaming on the inside, I was\r\n" +
        'Trying to hide, trying to hide, trying to hide\r\n' +
        "Now I'm ready for this ride\r\n" +
        'Gotta face, gotta face the unknown\r\n' +
        "It's the only way to live\r\n" +
        "I'm ready to go, ready to go, ready to go\r\n" +
        "Somewhere I've never been\r\n" +
        "Won't give up the fight\r\n" +
        'Make it out alive\r\n' +
        'Set this world on fire now\r\n' +
        'Whoa (whoa), whoa (whoa)\r\n' +
        "Don't give up, it's gonna be alright\r\n" +
        "'Cause I won't let you burn out\r\n" +
        'Whoa (whoa), whoa (whoa)\r\n' +
        'We gotta make it out alive\r\n' +
        '...\r\n' +
        'Make it out alive\r\n' +
        'Set this world on fire now\r\n' +
        'Whoa (whoa), whoa (whoa)\r\n' +
        "Don't give up, it's gonna be alright\r\n" +
        "'Cause I won't let you burn out\r\n" +
        'Whoa (whoa), whoa (whoa)\r\n' +
        'We gotta make it out alive\r\n' +
        'Whoa (oh, yeah), whoa (oh, yeah)\r\n' +
        'We gotta make it out alive\r\n' +
        'Whoa (oh, yeah), whoa (oh, yeah)\r\n' +
        'We gotta make it out alive'
    );
  });

  it('reports the STREAMINFO sample count for the file and audio track', async () => {
    const filePath = path.join(flacFilePath, 'flac-multiple-album-artists-tags.flac');
    const { format, tracks } = await mm.parseFile(filePath);

    expect(format.numberOfSamples).toBe(44100);
    expect(format.duration).toBe(1);
    expect(tracks[0].audio?.numberOfSamples).toBe(44100);
  });

  it('maps ENCODER to common.tool', async () => {
    const filePath = path.join(flacFilePath, 'Lavf.flac');
    const { format, native } = await mm.parseFile(filePath);

    expect(format.hasAudio, 'format.hasAudio').toBe(true);
    expect(format.hasVideo, 'format.hasVideo').toBe(false);
    expect(format.container).toBe('FLAC');

    const vorbis = mm.orderTags(native.vorbis);
    expect(vorbis.ENCODER).toStrictEqual(['Lavf62.3.100']);
    expect(format.tool).toBe('Lavf62.3.100');
  });

  it('decodes the vendor from the VORBIS-COMMENT tag header', async () => {
    const filePath = path.join(flacFilePath, 'libFLAC.flac');
    const { format } = await mm.parseFile(filePath);

    expect(format.hasAudio, 'format.hasAudio').toBe(true);
    expect(format.hasVideo, 'format.hasVideo').toBe(false);
    expect(format.container).toBe('FLAC');

    expect(format.tool).toBe('reference libFLAC 1.4.2 20221022');
  });

  describe('Concurrent picture parsing', () => {
    it('handles concurrent parsing of pictures', () => {
      const files = [path.join(samplePath, 'flac/flac.flac'), path.join(samplePath, 'flac/flac-bug.flac')];

      return Promise.all<void>(
        files.map(async file => {
          const result = await mm.parseFile(file);
          const data = fs.readFileSync(`${file}.jpg`);
          expect(Buffer.from(result.common.picture![0].data), 'check picture').toStrictEqual(data);
        })
      );
    });
  });

  describe('MusicBrainz/Picard tags', () => {
    it('reads MusicBrainz/Picard tags in FLAC', async () => {
      const filename = 'flac/MusicBrainz-Picard-tags.flac';
      const filePath = path.join(samplePath, filename);

      function checkFormat(format) {
        expect(format.duration, 'format.duration').toStrictEqual(271.7733333333333);
        expect(format.sampleRate, 'format.sampleRate').toStrictEqual(44100);
        expect(format.bitsPerSample, 'format.bitsPerSample').toStrictEqual(16);
        expect(format.numberOfChannels, 'format.numberOfChannels').toStrictEqual(2);
      }

      function checkCommonTags(common) {
        // Compare expectedCommonTags with result.common
        expect(common.title, 'common.tagtitle').toStrictEqual('Brian Eno');
        expect(common.artist, 'common.artist').toStrictEqual('MGMT');
        expect(common.artists, 'stored ARTISTS list').toStrictEqual(['MGMT']);
        expect(common.albumArtist, 'common.albumartist').toStrictEqual('MGMT');
        expect(common.album, 'common.album').toStrictEqual('Oracular Spectacular / Congratulations');
        expect(common.trackNumber, 'common.track').toStrictEqual(7);
        expect(common.discNumber, 'common.disk').toStrictEqual(2);
        expect(common.discSubtitle, 'common.discsubtitle').toStrictEqual(['Cogratulations']);
        expect(common.date, 'common.date').toStrictEqual('2011-09-11');
        expect(common.year, 'common.year').toStrictEqual(2011);
        expect(common.releaseCountry, 'common.releasecountry').toStrictEqual('XE');
        expect(common.asin, 'common.asin').toStrictEqual('B0055U9LNC');
        expect(common.barcode, 'common.barcode').toStrictEqual('886979357723');
        expect(common.labels, 'common.label').toStrictEqual(['Sony Music']);
        expect(common.catalogNumber, 'common.catalognumber').toStrictEqual(['88697935772']);
        expect(common.originalYear, 'common.originalyear').toStrictEqual(2011);
        expect(common.originalDate, 'common.originaldate').toStrictEqual('2011-09-11');
        expect(common.releaseStatus, 'common.releasestatus').toStrictEqual('official');
        expect(common.releaseType, 'common.releasetype').toStrictEqual(['album', 'compilation']);
        expect(common.comments, 'common.comment').toStrictEqual([
          {
            text: 'EAC-Secure Mode'
          }
        ]);
        expect(common.genres, 'common.genre').toStrictEqual(['Alt. Rock']);
        expect(common.mbReleaseId, 'common.musicbrainz_albumid').toStrictEqual('6032dfc4-8880-4fea-b1c0-aaee52e1113c');
        expect(common.mbRecordingId, 'common.musicbrainz_recordingid').toStrictEqual(
          'b0c1d984-ba93-4167-880a-ac02255bf9e7'
        );
        expect(common.mbAlbumArtistId, 'common.musicbrainz_albumartistid').toStrictEqual([
          'c485632c-b784-4ee9-8ea1-c5fb365681fc'
        ]);
        expect(common.mbArtistId, 'common.musicbrainz_artistid').toStrictEqual([
          'c485632c-b784-4ee9-8ea1-c5fb365681fc'
        ]);
        expect(common.mbReleaseGroupId, 'common.musicbrainz_releasegroupid').toStrictEqual(
          '9a3237f4-c2a5-467f-9a8e-fe1d247ff520'
        );
        expect(common.mbReleaseTrackId, 'common.musicbrainz_trackid').toStrictEqual(
          '0f53f7a3-89df-4069-9357-d04252239b6d'
        );

        expect(common.picture, 'common.picture').toBeDefined();
        expect(common.picture[0].format, 'picture format').toStrictEqual('image/jpeg');
        expect(common.picture[0].data.length, 'picture length').toStrictEqual(175668);
      }

      function checkNativeTags(vorbis) {
        // Compare expectedCommonTags with result.vorbis
        expect(vorbis.TITLE, 'vorbis: .TITLE').toStrictEqual(['Brian Eno']);
        expect(vorbis.ARTIST, 'vorbis: artist').toStrictEqual(['MGMT']);
        expect(vorbis.ARTISTS, 'vorbis: artist').toStrictEqual(['MGMT']);
        expect(vorbis.ALBUMARTIST, 'vorbis: albumartist').toStrictEqual(['MGMT']);
        expect(vorbis.ALBUM, 'vorbis: album').toStrictEqual(['Oracular Spectacular / Congratulations']);
        expect(vorbis.TRACKNUMBER, 'vorbis: TRACK').toStrictEqual(['7']);
        expect(vorbis.TRACKTOTAL, 'vorbis: TRACKTOTAL').toStrictEqual(['9']);
        expect(vorbis.DISCNUMBER, 'vorbis: DISCNUMBER').toStrictEqual(['2']);
        expect(vorbis.DISCTOTAL, 'vorbis: DISCTOTAL').toStrictEqual(['2']);
        expect(vorbis.DISCSUBTITLE, 'vorbis: DISCSUBTITLE').toStrictEqual(['Cogratulations']);
        expect(vorbis.DATE, 'vorbis: DATE').toStrictEqual(['2011-09-11']);
        expect(vorbis.RELEASECOUNTRY, 'vorbis: RELEASECOUNTRY').toStrictEqual(['XE']);
        expect(vorbis.ASIN, 'vorbis: ASIN').toStrictEqual(['B0055U9LNC']);
        expect(vorbis.BARCODE, 'vorbis: BARCODE').toStrictEqual(['886979357723']);
        expect(vorbis.LABEL, 'vorbis: LABEL').toStrictEqual(['Sony Music']);
        expect(vorbis.CATALOGNUMBER, 'vorbis: CATALOGNUMBER').toStrictEqual(['88697935772']);
        expect(vorbis.ORIGINALYEAR, 'vorbis: ORIGINALYEAR').toStrictEqual(['2011']);
        expect(vorbis.ORIGINALDATE, 'vorbis: ORIGINALDATE').toStrictEqual(['2011-09-11']);
        expect(vorbis.RELEASESTATUS, 'vorbis: RELEASESTATUS').toStrictEqual(['official']);
        expect(vorbis.RELEASETYPE, 'vorbis: RELEASETYPE').toStrictEqual(['album', 'compilation']);
        expect(vorbis.COMMENT, 'vorbis: COMMENT').toStrictEqual(['EAC-Secure Mode']);
        expect(vorbis.GENRE, 'vorbis: GENRE').toStrictEqual(['Alt. Rock']);
        expect(vorbis.MUSICBRAINZ_ALBUMID, 'vorbis: MUSICBRAINZ_ALBUMID').toStrictEqual([
          '6032dfc4-8880-4fea-b1c0-aaee52e1113c'
        ]);
        expect(vorbis.MUSICBRAINZ_TRACKID, 'vorbis: MUSICBRAINZ_RECORDINGID').toStrictEqual([
          'b0c1d984-ba93-4167-880a-ac02255bf9e7'
        ]);
        expect(vorbis.MUSICBRAINZ_ALBUMARTISTID, 'vorbis: MUSICBRAINZ_ALBUMARTISTID').toStrictEqual([
          'c485632c-b784-4ee9-8ea1-c5fb365681fc'
        ]);
        expect(vorbis.MUSICBRAINZ_ARTISTID, 'vorbis: MUSICBRAINZ_ARTISTID').toStrictEqual([
          'c485632c-b784-4ee9-8ea1-c5fb365681fc'
        ]);
        expect(vorbis.MUSICBRAINZ_RELEASEGROUPID, 'vorbis: MUSICBRAINZ_RELEASEGROUPID').toStrictEqual([
          '9a3237f4-c2a5-467f-9a8e-fe1d247ff520'
        ]);
        expect(vorbis.MUSICBRAINZ_RELEASETRACKID, 'vorbis: MUSICBRAINZ_RELEASETRACKID').toStrictEqual([
          '0f53f7a3-89df-4069-9357-d04252239b6d'
        ]);

        // assert.deepEqual(common.picture[ 0 ].format, 'jpg', 'picture format')
        // i.deepEqual(common.picture[ 0 ].data.length, 175668, 'picture length')
      }

      // Run with default options
      const metadata = await mm.parseFile(filePath);
      expect(metadata, 'metadata').toBeDefined();
      expect(metadata.common, 'should include common tags').toBeDefined();
      expect(metadata.native, 'metadata.common').toBeDefined();
      expect(metadata.native.vorbis, 'should include native Vorbis tags').toBeDefined();
      checkFormat(metadata.format);
      checkNativeTags(mm.orderTags(metadata.native.vorbis));
      checkCommonTags(metadata.common);
    });
  });

  describe('ReplayGain tags', () => {
    const filePath = path.join(samplePath, 'flac/04 Long Drive.flac');

    it('decodes replaygain tags from FLAC/Vorbis', async () => {
      return mm.parseFile(filePath).then(metadata => {
        expect(metadata.common.replayGainTrackGain, 'replaygain_track_gain.ratio').toStrictEqual({
          dB: -7.03,
          ratio: 0.1981527025805098
        });
        expect(metadata.common.replayGainTrackPeak, 'replaygain_track_peak.ratio = -0.00371259 dB').toStrictEqual({
          dB: -0.0037125893296365503,
          ratio: 0.99914551
        });
      });
    });
  });
});

describe('Public FLAC structural tokens', () => {
  function readPictureBlock(data = fs.readFileSync(path.join(samplePath, 'flac/flac.flac'))): Buffer {
    let offset = 4;
    while (offset < data.length) {
      const header = tokens.BlockHeader.get(data, offset);
      offset += tokens.BlockHeader.len;
      if (header.type === tokens.BlockType.PICTURE) {
        return data.subarray(offset, offset + header.length);
      }
      if (header.lastBlock) {
        break;
      }
      offset += header.length;
    }
    expect.fail('FLAC fixture must contain a picture block');
  }

  it('exports shared tokens without writer serializers', () => {
    expect(tokens.BlockHeader).toBe(flacTokens.BlockHeader);
    expect(tokens).not.toHaveProperty('encodePicture');
    expect(tokens).not.toHaveProperty('serializeVorbisComment');
  });

  it('reads real FLAC block headers and rejects truncated ranges', () => {
    const data = fs.readFileSync(path.join(samplePath, "flac/MusicBrainz - Beth Hart - Sinner's Prayer.flac"));
    expect(tokens.BlockHeader.get(data, 4)).toStrictEqual({ lastBlock: false, type: 0, length: 34 });
    expect(() => tokens.BlockHeader.get(new Uint8Array(3), 0)).toThrow(RangeError);
    expect(() => tokens.BlockHeader.put(new Uint8Array(4), 0, { lastBlock: true, type: 0, length: 0x1000000 })).toThrow(
      RangeError
    );
    expect(tokens.pictureTypeToNumber('Cover (front)')).toBe(3);
    expect(tokens.normalizePictureMimeType('JPEG')).toBe('image/jpeg');
    const header = new Uint8Array(4);
    tokens.BlockHeader.put(header, 0, { lastBlock: true, type: tokens.BlockType.VORBIS_COMMENT, length: 34 });
    expect(header).toStrictEqual(Uint8Array.of(0x84, 0x00, 0x00, 0x22));
  });

  it('round-trips block headers at nonzero offsets without modifying surrounding bytes', () => {
    for (const lastBlock of [false, true]) {
      for (const length of [0, 34, 0xffffff]) {
        const header = { lastBlock, type: tokens.BlockType.PICTURE, length };
        const data = new Uint8Array(6).fill(0xaa);
        expect(tokens.BlockHeader.put(data, 1, header)).toBe(5);
        expect(tokens.BlockHeader.get(data, 1)).toStrictEqual(header);
        expect(data[1]).toBe(lastBlock ? 0x86 : 0x06);
        expect(data[0]).toBe(0xaa);
        expect(data[5]).toBe(0xaa);
      }
    }
  });

  it('preserves reserved block types and rejects invalid types before modifying the header', () => {
    const data = new Uint8Array(6).fill(0xaa);
    for (const type of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, 127, 128, 129, 255]) {
      expect(() => tokens.BlockHeader.put(data, 1, { lastBlock: false, type, length: 0 })).to.throw(
        RangeError,
        'block type'
      );
      expect(data).toStrictEqual(new Uint8Array(6).fill(0xaa));
    }
    for (const type of [0, 1, 2, 3, 4, 5, 6, 7, 126]) {
      const header = { lastBlock: true, type, length: 34 };
      expect(tokens.BlockHeader.put(data, 1, header)).toBe(5);
      expect(tokens.BlockHeader.get(data, 1)).toStrictEqual(header);
      expect(data[1]).toBe(0x80 | type);
    }
  });

  for (const parser of Parsers) {
    it(`skips a truncated native picture payload with a warning (${parser.description})`, async () => {
      const data = fs.readFileSync(path.join(samplePath, 'flac/flac.flac'));
      const picture = readPictureBlock(data);
      const propertiesOffset = 12 + picture.readUInt32BE(4) + picture.readUInt32BE(8 + picture.readUInt32BE(4));
      picture.writeUInt32BE(0xffffffff, propertiesOffset + 16);
      const directory = await mkdtemp(path.join(tmpdir(), 'music-metadata-flac-picture-'));
      try {
        const filePath = path.join(directory, 'truncated-picture.flac');
        await writeFile(filePath, data);
        const parsed = await parser.parse(filePath, 'audio/flac');
        expect(parsed.common.picture).toBeUndefined();
        expect(parsed.format.sampleRate).toBe(44100);
        expect(parsed.quality.warnings).toHaveLength(1);
        expect(parsed.quality.warnings[0].message).toMatch(
          /^Malformed FLAC picture skipped: Cannot read 4294967295 byte\(s\)/
        );
        const skipped = await parser.parse(filePath, 'audio/flac', { skipCovers: true });
        expect(skipped.common.picture).toBeUndefined();
        expect(skipped.format.sampleRate).toBe(44100);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });
  }

  it('retains the default picture token error behavior outside the native FLAC parser', () => {
    const data = new Uint8Array(31);
    expect(() => new VorbisPictureToken(data.length).get(data, 0)).to.throw(RangeError, 'Cannot read');
    expect(() => VorbisPictureToken.fromBuffer(data)).to.throw(RangeError, 'Cannot read');
    expect(() => VorbisPictureToken.fromBase64(Buffer.from(data).toString('base64'))).to.throw(
      RangeError,
      'Cannot read'
    );
  });

  it('uses the selected error factory when the description-length prefix is truncated', () => {
    for (const remaining of [0, 1, 2, 3]) {
      const picture = Buffer.alloc(32 + remaining);
      picture.writeUInt32BE(24, 4);
      picture.fill(0x61, 8, 32);
      expect(() => tokens.decodePicture(picture)).to.throw(RangeError, 'Cannot read 4 byte(s) at offset 32');
      const error = new SyntaxError('Truncated description-length prefix');
      expect(() => tokens.decodePicture(picture, 0, { createError: () => error })).toThrow(error);
      const prefixed = Buffer.concat([Buffer.from([0xaa]), picture]);
      expect(() => tokens.decodePicture(prefixed, 1, { createError: () => error })).toThrow(error);
    }
  });

  it('rejects invalid header ranges and lengths before changing the destination', () => {
    const data = new Uint8Array(8).fill(0xaa);
    const header = { lastBlock: false, type: tokens.BlockType.PADDING, length: 0 };
    for (const offset of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, 5]) {
      expect(() => tokens.BlockHeader.get(data, offset)).toThrow(RangeError);
      expect(() => tokens.BlockHeader.put(data, offset, header)).toThrow(RangeError);
    }
    for (const length of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, 0x1000000]) {
      expect(() => tokens.BlockHeader.put(data, 1, { ...header, length })).toThrow(RangeError);
    }
    expect(data).toStrictEqual(new Uint8Array(8).fill(0xaa));
  });

  it('maps picture types and normalizes known MIME aliases while preserving other formats', () => {
    expect(tokens.pictureTypeToNumber(undefined)).toBe(0);
    expect(tokens.pictureTypeToNumber('Unknown picture type')).toBe(0);
    for (const [index, type] of tokens.PICTURE_TYPES.entries()) {
      expect(tokens.pictureTypeToNumber(type)).toBe(index);
      expect(tokens.attachedPictureType(index)).toBe(type);
    }
    expect(tokens.attachedPictureType(0xffffffff)).toBeUndefined();
    for (const [format, expected] of [
      ['jpg', 'image/jpeg'],
      ['JPEG', 'image/jpeg'],
      ['PNG', 'image/png'],
      ['image/webp', 'image/webp'],
      ['Custom', 'Custom']
    ]) {
      expect(tokens.normalizePictureMimeType(format)).toBe(expected);
    }
  });

  it('decodes a real picture at a nonzero offset and owns its returned data', () => {
    const picture = readPictureBlock();
    const data = Buffer.concat([Buffer.from([0xaa]), picture]);
    const parsed = tokens.decodePicture(data, 1, { requireExactData: true });
    expect(parsed.typeId).toBe(3);
    expect(parsed.type).toBe('Cover (front)');
    expect(parsed.format).toBe('image/jpeg');
    expect(parsed.description).toBe('');
    expect(parsed.width).toBe(450);
    expect(parsed.height).toBe(450);
    expect(parsed.colourDepth).toBe(24);
    expect(parsed.colour_depth).toBe(parsed.colourDepth);
    expect(parsed.colours).toBe(0);
    expect(parsed.indexed_color).toBe(parsed.colours);
    expect(parsed.data.length).toBe(175668);
    const original = parsed.data.slice();
    data.fill(0);
    expect(parsed.data).toStrictEqual(original);
  });

  it('allows trailing picture bytes by default but rejects them in exact mode with the chosen error', () => {
    const picture = readPictureBlock();
    const trailing = Buffer.concat([picture, Buffer.from([0xaa])]);
    expect(tokens.decodePicture(trailing)).toStrictEqual(tokens.decodePicture(picture));
    expect(() => tokens.decodePicture(trailing, 0, { requireExactData: true })).to.throw(
      RangeError,
      '1 trailing byte(s)'
    );
    expect(() =>
      tokens.decodePicture(trailing, 0, { requireExactData: true, createError: message => new SyntaxError(message) })
    ).to.throw(SyntaxError, '1 trailing byte(s)');
  });

  it('rejects invalid picture offsets, truncated structures and forged field lengths', () => {
    const picture = readPictureBlock();
    const descriptionOffset = 8 + picture.readUInt32BE(4);
    const propertiesOffset = descriptionOffset + 4 + picture.readUInt32BE(descriptionOffset);
    for (const offset of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, picture.length]) {
      expect(() => tokens.decodePicture(picture, offset)).toThrow(RangeError);
    }
    for (const length of [0, 31, propertiesOffset + 19, picture.length - 1]) {
      expect(() => tokens.decodePicture(picture.subarray(0, length))).toThrow(RangeError);
    }
    for (const offset of [4, descriptionOffset, propertiesOffset + 16]) {
      const forged = Buffer.from(picture);
      forged.writeUInt32BE(0xffffffff, offset);
      expect(() => tokens.decodePicture(forged)).to.throw(RangeError, 'Cannot read');
      expect(() => tokens.decodePicture(forged, 0, { createError: message => new SyntaxError(message) })).to.throw(
        SyntaxError,
        'Cannot read'
      );
    }
  });
});

describe('Artist display credit and artist list', () => {
  const sample = fs.readFileSync(path.join(samplePath, 'flac', 'Lavf.flac'));
  const read = async (native: Record<string, string[]>) =>
    (await mm.parseBuffer(await mm.updateBuffer(sample, { native }), 'audio/flac')).common;

  it('keeps a single display credit out of the artist list', async () => {
    const common = await read({ ARTIST: ['A feat. B'], ALBUMARTIST: ['C feat. D'] });
    expect(common.artist).toBe('A feat. B');
    expect(common.artists).toBeUndefined();
    expect(common.albumArtist).toBe('C feat. D');
    expect(common.albumArtists).toBeUndefined();
  });

  it('reads repeated artist values as individual names, including the first', async () => {
    const common = await read({ ARTIST: ['A', 'B'], ALBUMARTIST: ['C', 'D'] });
    expect(common.artist).toBe('A');
    expect(common.artists).toStrictEqual(['A', 'B']);
    expect(common.albumArtist).toBe('C');
    expect(common.albumArtists).toStrictEqual(['C', 'D']);
  });

  it('keeps a stored list next to the display credit', async () => {
    const common = await read({ ARTIST: ['A feat. B'], ARTISTS: ['A', 'B'] });
    expect(common.artist).toBe('A feat. B');
    expect(common.artists).toStrictEqual(['A', 'B']);
  });

  it('builds a display credit from a stored list', async () => {
    const common = await read({ ARTISTS: ['A', 'B'] });
    expect(common.artist).toBe('A & B');
    expect(common.artists).toStrictEqual(['A', 'B']);
  });
});

function streamInfo(): Buffer {
  const data = Buffer.alloc(34);
  data.writeUInt16BE(4096, 0);
  data.writeUInt16BE(4096, 2);
  data.writeBigUInt64BE((44100n << 44n) | (1n << 41n) | (15n << 36n) | 44100n, 10);
  return data;
}

function comments(...values: string[]): Buffer {
  const prefix = (value: string) => {
    const data = Buffer.from(value);
    const length = Buffer.alloc(4);
    length.writeUInt32LE(data.length);
    return Buffer.concat([length, data]);
  };
  const count = Buffer.alloc(4);
  count.writeUInt32LE(values.length);
  return Buffer.concat([prefix('FLAC performance tests'), count, ...values.map(prefix)]);
}

function picture(data = Buffer.alloc(256, 0xaa)): Buffer {
  const mime = Buffer.from('image/jpeg');
  const result = Buffer.alloc(32 + mime.length + data.length);
  result.writeUInt32BE(3, 0);
  result.writeUInt32BE(mime.length, 4);
  result.set(mime, 8);
  const properties = 12 + mime.length;
  result.writeUInt32BE(16, properties);
  result.writeUInt32BE(16, properties + 4);
  result.writeUInt32BE(24, properties + 8);
  result.writeUInt32BE(data.length, properties + 16);
  result.set(data, properties + 20);
  return result;
}

function flac(blocks: [number, Buffer][], audio = Buffer.alloc(8192, 0xee)): Buffer {
  return Buffer.concat([
    Buffer.from('fLaC'),
    ...[[BlockType.STREAMINFO, streamInfo()] as [number, Buffer], ...blocks].flatMap(([type, data], index) => {
      const header = Buffer.alloc(4);
      header[0] = type | (index === blocks.length ? 0x80 : 0);
      header.writeUIntBE(data.length, 1, 3);
      return [header, data];
    }),
    audio
  ]);
}

async function metadata(data: Buffer, options: IOptions = {}) {
  const tokenizer = fromBuffer(data);
  const collector = new MetadataCollector(options);
  await new FlacParser(collector, tokenizer, options).parseAudioData();
  return { tokenizer, result: collector.toCommonMetadata() };
}

describe('FLAC metadata read-ahead', () => {
  afterEach(() => vi.restoreAllMocks());

  const input = flac([
    [BlockType.APPLICATION, Buffer.alloc(32)],
    [BlockType.VORBIS_COMMENT, comments('TITLE=Buffered FLAC', 'ARTIST=One', 'ARTIST=Two')],
    [BlockType.PICTURE, picture()],
    [BlockType.PADDING, Buffer.alloc(64)]
  ]);

  it('coalesces small metadata fields into one bounded peek and leaves the audio cursor untouched', async () => {
    const tokenizer = fromBuffer(input);
    const read = vi.spyOn(tokenizer, 'readBuffer');
    const peek = vi.spyOn(tokenizer, 'peekBuffer');
    const collector = new MetadataCollector({});
    await new FlacParser(collector, tokenizer, {}).parseAudioData();
    expect(peek.mock.calls).toHaveLength(1);
    expect(peek.mock.calls[0][0].length).toBe(4096);
    expect(read.mock.calls).toHaveLength(0);
    expect(tokenizer.position).toBe(input.length - 8192);
    expect(collector.common.title).toBe('Buffered FLAC');
    expect(collector.common.artists).toStrictEqual(['One', 'Two']);
    expect(collector.format.bitrate).toBe(8192 * 8);
  });

  it('matches buffer, Node stream and web stream metadata without read-ahead on streams', async () => {
    const options = { duration: true, skipPostHeaders: true };
    const expected = await parseBuffer(input, 'audio/flac', options);
    const chunks = () =>
      Array.from({ length: Math.ceil(input.length / 7) }, (_, index) => input.subarray(index * 7, index * 7 + 7));
    for (const size of [undefined, input.length]) {
      const result = await parseStream(
        Readable.from(chunks(), { objectMode: false }),
        { mimeType: 'audio/flac', size },
        options
      );
      expect(result.common).toStrictEqual(expected.common);
      expect(result.native).toStrictEqual(expected.native);
      expect(result.quality).toStrictEqual(expected.quality);
      expect(result.format.duration).toBe(expected.format.duration);
      expect(result.format.sampleRate).toBe(expected.format.sampleRate);
    }
    const data = chunks();
    const webResult = await parseWebStream(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          const chunk = data.shift();
          if (chunk) {
            controller.enqueue(chunk);
          } else {
            controller.close();
          }
        }
      }),
      'audio/flac',
      options
    );
    expect(webResult.common).toStrictEqual(expected.common);
    expect(webResult.native).toStrictEqual(expected.native);
    expect(webResult.quality).toStrictEqual(expected.quality);
    expect(webResult.format.duration).toBe(expected.format.duration);
    const tokenizer = await fromStream(Readable.from([input], { objectMode: false }), {
      fileInfo: { mimeType: 'audio/flac' }
    });
    const peek = vi.spyOn(tokenizer, 'peekBuffer');
    try {
      await new FlacParser(new MetadataCollector({}), tokenizer, {}).parseAudioData();
      expect(peek.mock.calls).toHaveLength(0);
      expect(tokenizer.position).toBe(input.length - 8192);
    } finally {
      await tokenizer.close();
    }
  });

  it('matches hinted and sniffed FLAC metadata', async () => {
    expect(await parseBuffer(input)).toStrictEqual(await parseBuffer(input, 'audio/flac'));
  });

  it('handles random-access input without an advertised size', async () => {
    const tokenizer = fromBuffer(input);
    delete tokenizer.fileInfo.size;
    const collector = new MetadataCollector({});
    await new FlacParser(collector, tokenizer, {}).parseAudioData();
    expect(collector.common.title).toBe('Buffered FLAC');
    expect(collector.format.duration).toBe(1);
    expect(tokenizer.position).toBe(input.length - 8192);
  });

  for (const offset of [4093, 4094, 4095, 4096, 4097]) {
    it(`handles a block header starting at read-ahead boundary ${offset}`, async () => {
      const data = flac([
        [BlockType.PADDING, Buffer.alloc(offset - 46)],
        [BlockType.VORBIS_COMMENT, comments('TITLE=After boundary')]
      ]);
      const { tokenizer, result } = await metadata(data);
      expect(result.common.title).toBe('After boundary');
      expect(tokenizer.position).toBe(data.length - 8192);
      expect(result.quality.warnings).toHaveLength(0);
    });
  }

  it('reads large metadata blocks normally and refills after skipped blocks without corrupting retained pictures', async () => {
    const data = flac([
      [BlockType.PICTURE, picture()],
      [BlockType.VORBIS_COMMENT, comments(`COMMENT=${'x'.repeat(70000)}`)],
      [BlockType.PADDING, Buffer.alloc(8192)],
      [BlockType.PICTURE, picture(Buffer.alloc(5000, 0xbb))],
      [BlockType.VORBIS_COMMENT, comments('TITLE=After large blocks')]
    ]);
    const { result, tokenizer } = await metadata(data);
    expect(result.common.title).toBe('After large blocks');
    expect(result.common.comments).toStrictEqual([{ text: 'x'.repeat(70000) }]);
    expect(result.common.picture?.map(value => Buffer.from(value.data))).toStrictEqual([
      Buffer.alloc(256, 0xaa),
      Buffer.alloc(5000, 0xbb)
    ]);
    expect(tokenizer.position).toBe(data.length - 8192);
  });

  it('preserves unknown-block warnings and skips malformed pictures when requested', async () => {
    const data = flac([
      [125, Buffer.alloc(17)],
      [BlockType.PICTURE, Buffer.alloc(8000)],
      [BlockType.VORBIS_COMMENT, comments('TITLE=After skipped cover')]
    ]);
    const { result } = await metadata(data, { skipCovers: true });
    expect(result.common.title).toBe('After skipped cover');
    expect(result.common.picture).toBeUndefined();
    expect(result.quality.warnings).toStrictEqual([{ message: 'Unknown block type: 125' }]);
  });

  // Within and beyond the read-ahead window
  for (const padding of [0, 8000]) {
    it(`skips malformed pictures with a warning and keeps the other blocks (${padding} more bytes)`, async () => {
      const mimeOnly = Buffer.alloc(32 + padding);
      mimeOnly.writeUInt32BE(24 + padding, 4);
      const description = Buffer.concat([picture(), Buffer.alloc(padding)]);
      description.writeUInt32BE(0xffffffff, 18);
      const data = flac([
        [BlockType.PICTURE, Buffer.alloc(0)],
        [BlockType.PICTURE, Buffer.alloc(3)],
        [BlockType.PICTURE, mimeOnly],
        [BlockType.VORBIS_COMMENT, comments('TITLE=After malformed covers')],
        [BlockType.PICTURE, picture()],
        [BlockType.PICTURE, description]
      ]);
      const { result, tokenizer } = await metadata(data);
      expect(result.common.title).toBe('After malformed covers');
      expect(result.common.picture ?? []).toHaveLength(1);
      expect(result.format.duration).toBe(1);
      expect(tokenizer.position).toBe(data.length - 8192);
      expect(result.quality.warnings.map(({ message }) => message.replace(/: .*/, ''))).toStrictEqual(
        new Array(4).fill('Malformed FLAC picture skipped')
      );
    });
  }

  it('still rejects a picture block which is cut off by the end of the file', async () => {
    const data = flac([[BlockType.PICTURE, picture()]], Buffer.alloc(0));
    await expect(metadata(data.subarray(0, data.length - 10))).rejects.toThrow(EndOfStreamError);
  });

  it('gives a reserved picture type as Other', async () => {
    const reserved = picture();
    reserved.writeUInt32BE(21, 0);
    const { result } = await metadata(flac([[BlockType.PICTURE, reserved]]));
    expect(result.common.picture?.[0].type).toBe('Other');
    expect(result.quality.warnings).toHaveLength(0);
  });

  it('retains the STREAMINFO checksum after reusing the metadata buffer', async () => {
    const data = flac([
      [BlockType.PADDING, Buffer.alloc(4096)],
      [BlockType.VORBIS_COMMENT, comments('TITLE=Refill')]
    ]);
    const checksum = Buffer.from('0123456789abcdef');
    data.set(checksum, 26);
    const parser = new FlacParser(new MetadataCollector({}), fromBuffer(data), {});
    const process = vi.spyOn(parser, 'processsStreamInfo');
    await parser.parseAudioData();
    expect(Buffer.from(process.mock.calls[0][0].fileMD5)).toStrictEqual(Buffer.from(checksum));
  });

  it('honors allocation limits both inside and outside the read-ahead window', async () => {
    for (const limit of [34, 64, 128]) {
      const tokenizer = fromBuffer(input);
      const peek = vi.spyOn(tokenizer, 'peekBuffer');
      await expect(
        new FlacParser(new MetadataCollector({}), tokenizer, { maxMemoryAllocation: limit }).parseAudioData()
      ).rejects.toThrow(/allocation limit/);
      expect(Math.max(...peek.mock.calls.map(([data]) => data.length))).toBeLessThanOrEqual(limit);
    }
    const data = flac([]);
    const { result, tokenizer } = await metadata(data, { maxMemoryAllocation: 34 });
    expect(result.format.duration).toBe(1);
    expect(tokenizer.position).toBe(42);
    await expect(metadata(data, { maxMemoryAllocation: 33 })).rejects.toThrow(/allocation limit/);
  });

  it('does not read past the advertised file size or invent bytes from an incomplete cache refill', async () => {
    const data = flac([[BlockType.VORBIS_COMMENT, comments('TITLE=Truncated')]], Buffer.alloc(0));
    for (const length of [1, 3, 5, 7, 9, 41, data.length - 1]) {
      const tokenizer = fromBuffer(data.subarray(0, length));
      tokenizer.fileInfo.size = data.length;
      const peek = vi.spyOn(tokenizer, 'peekBuffer');
      await expect(new FlacParser(new MetadataCollector({}), tokenizer, {}).parseAudioData()).rejects.toThrow(
        EndOfStreamError
      );
      for (const [, options] of peek.mock.calls) {
        expect((options?.position ?? 0) + (options?.length ?? 0)).toBeLessThanOrEqual(data.length);
      }
    }
  });

  it('propagates non-EOF I/O failures from read-ahead', async () => {
    const tokenizer = fromBuffer(input);
    vi.spyOn(tokenizer, 'peekBuffer').mockRejectedValue(new Error('FLAC read failed'));
    await expect(new FlacParser(new MetadataCollector({}), tokenizer, {}).parseAudioData()).rejects.toThrow(
      /FLAC read failed/
    );
  });

  it('retains leading ID3v2 and trailing ID3v1 tags without changing their priority', async () => {
    const id3v2 = Buffer.concat([
      Buffer.from('ID3\x04\0\0\0\0\0\x0d', 'binary'),
      Buffer.from('TIT2\0\0\0\x03\0\0\x03Hi', 'binary')
    ]);
    const id3v1 = Buffer.alloc(128);
    id3v1.write('TAG');
    id3v1.write('Trailing title', 3);
    id3v1.write('Trailing album', 63);
    id3v1[127] = 255;
    const { format, native, common } = await parseBuffer(Buffer.concat([id3v2, input, id3v1]), 'audio/flac');
    expect(format.tagTypes).toStrictEqual(['ID3v2.4', 'vorbis', 'ID3v1']);
    expect(common.title).toBe('Buffered FLAC');
    expect(native['ID3v2.4']?.filter(tag => tag.id === 'TIT2')).toStrictEqual([{ id: 'TIT2', value: 'Hi' }]);
    expect(common.album).toBe('Trailing album');
    expect(native.vorbis?.filter(tag => tag.id === 'TITLE')).toStrictEqual([{ id: 'TITLE', value: 'Buffered FLAC' }]);
    expect(native.ID3v1?.filter(tag => tag.id === 'title')).toStrictEqual([{ id: 'title', value: 'Trailing title' }]);
  });

  it('retains APEv2 tags immediately before ID3v1 without changing their priority', async () => {
    const key = Buffer.from('Album\0');
    const value = Buffer.from('Appended APE album');
    const item = Buffer.alloc(8 + key.length + value.length);
    item.writeUInt32LE(value.length);
    item.set(key, 8);
    item.set(value, 8 + key.length);
    const footer = Buffer.alloc(32);
    footer.write('APETAGEX');
    footer.writeUInt32LE(2000, 8);
    footer.writeUInt32LE(item.length + footer.length, 12);
    footer.writeUInt32LE(1, 16);
    const id3v1 = Buffer.alloc(128);
    id3v1.write('TAG');
    id3v1.write('ID3 album', 63);
    id3v1[127] = 255;
    const { format, common, native } = await parseBuffer(Buffer.concat([input, item, footer, id3v1]), 'audio/flac');
    expect(format.tagTypes).toStrictEqual(['vorbis', 'APEv2', 'ID3v1']);
    expect(common.album).toBe('Appended APE album');
    expect(common.title).toBe('Buffered FLAC');
    expect(native.APEv2).toStrictEqual([{ id: 'Album', value: 'Appended APE album' }]);
    expect(native.ID3v1?.filter(tag => tag.id === 'album')).toStrictEqual([{ id: 'album', value: 'ID3 album' }]);
  });
});

describe('Chapters from the CUESHEET block', () => {
  const tracks: ICueTrack[] = [
    { number: 1, offset: 0, indexes: [[1, 0]] },
    // With a pre-gap of 1000 samples
    {
      number: 2,
      offset: 11_050,
      indexes: [
        [0, 0],
        [1, 1000]
      ]
    },
    { number: 3, offset: 22_050, indexes: [[1, 0]] },
    { number: 170, offset: 33_075 }
  ];

  /** Insert a CUESHEET block behind the STREAMINFO block */
  async function withCueSheet(block: Uint8Array, native: Record<string, string> = {}): Promise<Uint8Array> {
    const flac = await updateBuffer(await readSample('flac/Lavf.flac'), { native });
    const header = Buffer.alloc(4);
    header.writeUInt32BE(block.length);
    header[0] = 5;
    return Buffer.concat([flac.subarray(0, 42), header, block, flac.subarray(42)]);
  }

  const parse = (flac: Uint8Array, options: IOptions = {}) =>
    parseBuffer(flac, 'audio/flac', { includeChapters: true, ...options });

  it('reads the start of each track, after the pre-gap, and ends at the lead-out', async () => {
    const { common, format, quality } = await parse(await withCueSheet(cueSheetBlock(tracks)));
    expect(format.sampleRate).toBe(44_100);
    expect(common.chapters).toStrictEqual([
      { title: '', start: 0, end: 12_050 / 44_100, sampleOffset: 0 },
      { title: '', start: 12_050 / 44_100, end: 0.5, sampleOffset: 12_050 },
      { title: '', start: 0.5, end: 0.75, sampleOffset: 22_050 }
    ]);
    expect(format.chapters).toBe(common.chapters);
    expect(quality.warnings).toHaveLength(0);
  });

  it('takes the titles from the CUESHEET comment', async () => {
    const CUESHEET = [
      'PERFORMER "Band"',
      'TITLE "Album"',
      'FILE "album.flac" WAVE',
      '  TRACK 01 AUDIO',
      '    TITLE "First "quoted" song"',
      '    INDEX 01 00:00:00',
      '  TRACK 03 AUDIO',
      '    TITLE Third'
    ].join('\r\n');
    const { common } = await parse(await withCueSheet(cueSheetBlock(tracks), { CUESHEET }));
    expect(common.chapters?.map(({ title }) => title)).toStrictEqual(['First "quoted" song', '', 'Third']);
  });

  it('prefers the chapter comments', async () => {
    const flac = await withCueSheet(cueSheetBlock(tracks), { CHAPTER001: '00:00:00.250', CHAPTER001NAME: 'Comment' });
    expect((await parse(flac)).common.chapters).toMatchObject([{ title: 'Comment', start: 0.25 }]);
  });

  it('requires includeChapters', async () => {
    const { common, quality } = await parse(await withCueSheet(cueSheetBlock(tracks)), { includeChapters: false });
    expect(common.chapters).toBeUndefined();
    expect(quality.warnings).toHaveLength(0);
  });

  it('leaves out a data track, and applies maxChapterCount', async () => {
    const [first, second, third, leadOut] = tracks;
    const flac = await withCueSheet(cueSheetBlock([{ ...first, isData: true }, second, third, leadOut]));
    expect((await parse(flac)).common.chapters?.map(({ sampleOffset }) => sampleOffset)).toStrictEqual([
      12_050, 22_050
    ]);
    const limited = await parse(flac, { maxChapterCount: 1 });
    expect(limited.common.chapters).toMatchObject([{ sampleOffset: 12_050, end: 0.5 }]);
    expect(limited.quality.warnings).toStrictEqual([{ message: 'Chapter count exceeds the 1 chapter limit' }]);
  });

  it('gives no chapters for a cue sheet with only a lead-out', async () => {
    expect((await parse(await withCueSheet(cueSheetBlock(tracks.slice(3))))).common.chapters).toBeUndefined();
  });

  const block = cueSheetBlock(tracks);
  it.each([
    ['header', block.subarray(0, 395)],
    ['track', block.subarray(0, 396 + 35)],
    ['index', block.subarray(0, 396 + 36 + 11)],
    ['no tracks', cueSheetBlock([])],
    ['no lead-out', cueSheetBlock(tracks.slice(0, 3))],
    ['offset', cueSheetBlock([{ number: 1, offset: 2 ** 60 }, tracks[3]])]
  ])('skips a malformed cue sheet (%s)', async (_, malformed) => {
    const { common, format, quality } = await parse(await withCueSheet(malformed));
    expect(common.chapters).toBeUndefined();
    expect(format.duration).toBeGreaterThan(0);
    expect(quality.warnings).toStrictEqual([{ message: 'Malformed FLAC cue sheet skipped' }]);
  });

  it('can be written back as chapter comments', async () => {
    const flac = await withCueSheet(cueSheetBlock(tracks));
    const { chapters } = (await parse(flac)).common;
    const written = await parseBuffer(await updateBuffer(flac, { chapters }));
    expect(written.common.chapters?.map(({ start }) => start)).toStrictEqual([0, 0.273, 0.5]);
  });
});
