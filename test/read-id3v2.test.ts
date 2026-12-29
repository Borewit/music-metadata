import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { EndOfStreamError, fromBlob, fromBuffer, fromStream, fromWebStream } from 'strtok3';
import { UINT8 } from 'token-types';
import { MetadataCollector } from '../lib/common/MetadataCollector.js';
import { LyricsContentType, TimestampFormat } from '../lib/core.js';
import { parseEmbeddedID3v2 } from '../lib/id3v2/EmbeddedID3v2.js';
import { type Chapter, FrameParser, Id3v2ContentError, type TableOfContents } from '../lib/id3v2/FrameParser.js';
import { ID3v2Parser } from '../lib/id3v2/ID3v2Parser.js';
import type { ID3v2MajorVersion } from '../lib/id3v2/ID3v2Token.js';
import * as mm from '../lib/index.js';
import { parseFromTokenizer } from '../lib/index.js';
import { LyricsContentError, parseLrc } from '../lib/lrc/LyricsParser.js';
import { FieldDecodingError } from '../lib/ParseError.js';
import { UINT32SYNCSAFE as syncSafeToken } from '../lib/tokens/id3v2.js';
import { syncSafe } from './helpers/id3v2.js';
import { Parsers } from './helpers/metadata-parsers.js';
import { sampleFile, samplePath } from './helpers/util.js';

describe('ID3v2', () => {
  describe('truncated SYLT frame', () => {
    const header = [0, ...Buffer.from('eng'), 2, 1];
    const line = [...Buffer.from('First line\0'), 0, 0, 4, 226];
    const syncText = [{ text: 'First line', timestamp: 1250 }];
    const frame = (id: string, body: number[]) => [...Buffer.from(id), 0, 0, 0, body.length, 0, 0, ...body];

    for (const [name, body, warning, expected] of [
      ['an empty frame', [], undefined, undefined],
      ['a truncated header', header.slice(0, 5), 'header', undefined],
      ['a trailing zero byte', [...header, 0, ...line, 0], 'timestamp', syncText],
      ['a truncated timestamp', [...header, 0, ...line, 65, 0, 0, 0, 1], 'timestamp', syncText]
    ] as [string, number[], string | undefined, typeof syncText | undefined][]) {
      for (const major of [3, 4]) {
        it(`reads the other ID3v2.${major} frames with ${name}`, async () => {
          const frames = [...frame('SYLT', body), ...frame('TIT2', [0, ...Buffer.from('Title')])];
          const tag = [...Buffer.from('ID3'), major, 0, 0, 0, 0, 0, frames.length, ...frames];
          const { common, quality } = await mm.parseBuffer(Uint8Array.from(tag), 'audio/mpeg');
          expect(common.title).toBe('Title');
          expect(common.lyrics?.[0].syncText).toStrictEqual(expected);
          if (warning) {
            expect(quality.warnings.map(({ message }) => message)).toContain(
              `id3v2.${major} type=SYLT frame has a truncated ${warning}`
            );
          }
        });
      }
    }
  });

  describe('variable-length counters', () => {
    for (const length of [4, 6, 7, 8]) {
      const counter = new Uint8Array(length);
      counter[length - 1] = 48;

      for (const [major, tag] of [
        [2, 'CNT'],
        [3, 'PCNT'],
        [4, 'PCNT']
      ] as const) {
        it(`decodes a ${length}-byte ${tag} in v2.${major}`, () => {
          const parser = new FrameParser(major, { addWarning: () => expect.fail('Unexpected warning') });
          expect(parser.readData(counter, tag, false)).toBe(48);
        });
      }

      it(`decodes a ${length}-byte POPM counter after the email and rating`, () => {
        const parser = new FrameParser(4, { addWarning: () => expect.fail('Unexpected warning') });
        const data = Uint8Array.from([...Buffer.from('listener@example.org\0'), 128, ...counter]);
        expect(parser.readData(data, 'POPM', false)).toStrictEqual({
          email: 'listener@example.org',
          rating: 128,
          counter: 48
        });
      });
    }

    it('preserves an absent POPM counter', () => {
      const parser = new FrameParser(4, { addWarning: () => expect.fail('Unexpected warning') });
      expect(parser.readData(Uint8Array.of(0, 128), 'POPM', false)).toStrictEqual({
        email: '',
        rating: 128,
        counter: undefined
      });
    });

    it('rejects unsafe counters rather than returning rounded values', () => {
      const parser = new FrameParser(4, { addWarning: () => expect.fail('Unexpected warning') });
      const counter = Uint8Array.of(0x20, 0, 0, 0, 0, 0, 1);
      expect(() => parser.readData(counter, 'PCNT', false)).toThrow(FieldDecodingError);
      expect(() => parser.readData(Uint8Array.from([0, 128, ...counter]), 'POPM', false)).toThrow(FieldDecodingError);
    });
  });

  describe('BOM handling in COMM frames', () => {
    it('preserves leading 0xFF 0xFE bytes in Latin-1 ($00) COMM text', () => {
      const parser = new FrameParser(3, { addWarning: () => expect.fail('Unexpected warning') });
      const data = Uint8Array.of(0x00, 0x65, 0x6e, 0x67, 0x00, 0xff, 0xfe, 0x41);
      expect(parser.readData(data, 'COMM', false)).toStrictEqual({
        language: 'eng',
        descriptor: '',
        text: 'ÿþA'
      });
    });

    it('decodes UTF-16 ($01) big-endian BOM in COMM text without mutating the input buffer', () => {
      const parser = new FrameParser(3, { addWarning: () => expect.fail('Unexpected warning') });
      const data = Uint8Array.of(0x01, 0x65, 0x6e, 0x67, 0x00, 0x00, 0xfe, 0xff, 0x00, 0x41);
      expect(parser.readData(data, 'COMM', false)).toStrictEqual({
        language: 'eng',
        descriptor: '',
        text: 'A'
      });
      expect([...data]).toStrictEqual([0x01, 0x65, 0x6e, 0x67, 0x00, 0x00, 0xfe, 0xff, 0x00, 0x41]);
    });
  });

  describe('Unterminated user-text descriptions', () => {
    for (const major of [3, 4]) {
      for (const parser of Parsers) {
        it(`preserves later text, ReplayGain and Latin-1 GEOB after malformed TXXX in v2.${major} (${parser.description})`, async () => {
          const metadata = await parser.parse(
            path.join(samplePath, 'mp3', `id3v2.${major}-unterminated-user-text.mp3`),
            'audio/mpeg'
          );
          expect(metadata.format.tagTypes).toContain(`ID3v2.${major}`);
          expect(metadata.format.codec).toBe('MPEG 1 Layer 3');
          expect(metadata.format.sampleRate).toBe(44100);
          expect(metadata.format.numberOfChannels).toBe(2);
          expect(metadata.common.title).toBe('TagLib parity tone');
          expect(metadata.common.replayGainTrackGain?.dB).toBe(-6);
          expect(metadata.common.replayGainTrackGain!.ratio).closeTo(10 ** (-6 / 10), 1e-12);
          expect(metadata.native[`ID3v2.${major}`].find(tag => tag.id === 'GEOB')?.value).toStrictEqual({
            type: 'application/octet-stream',
            filename: 'object.bin',
            description: 'Latin-1 object',
            data: new Uint8Array([0, 255, 1, 2])
          });
          expect(metadata.quality.warnings).toHaveLength(0);
        });
      }
    }
  });

  describe('Credit role names', () => {
    for (const [major, frame] of [
      [2, 'IPL'],
      [3, 'IPLS'],
      [4, 'TIPL']
    ] as const) {
      for (const stream of [false, true]) {
        it(`maps ID3v2.${major} credits from an MP3 ${stream ? 'stream' : 'file'} while preserving native roles`, async () => {
          const filename = path.join(samplePath, 'mp3', `id3v2.${major}-credit-roles.mp3`);
          const metadata = stream
            ? await mm.parseStream(Readable.from([await readFile(filename)], { objectMode: false }), 'audio/mpeg')
            : await mm.parseFile(filename);
          expect(metadata.format.tagTypes).toContain(`ID3v2.${major}`);
          expect(metadata.format.codec).toBe('MPEG 1 Layer 3');
          expect(metadata.common.producers).toStrictEqual(['First', 'Second', 'Third', 'Fourth']);
          expect(metadata.common.engineers).toStrictEqual(['Engineer']);
          expect(metadata.common.arrangers).toStrictEqual(['Arranger']);
          expect(metadata.common.djMixers).toStrictEqual(['DJ']);
          expect(metadata.common.mixers).toStrictEqual(['Mixer']);
          expect(metadata.common.artist).toBeUndefined();
          expect(metadata.quality.warnings).toHaveLength(0);
          const native = metadata.native[`ID3v2.${major}`];
          expect(native.find(tag => tag.id === frame)?.value).toStrictEqual({
            producer: ['First', 'Second', 'Third', ''],
            Producer: ['Fourth'],
            engineer: ['Engineer'],
            arranger: ['Arranger'],
            'DJ-mix': ['DJ'],
            mix: ['Mixer'],
            ['__proto__']: ['Unmapped'],
            guitar: ['Guitarist']
          });
          expect(native).toHaveLength(major === 4 ? 2 : 1);
          if (major === 4) {
            expect(native.find(tag => tag.id === 'TMCL')?.value).toStrictEqual({ producer: ['Instrumentalist'] });
          }
        });
      }
    }

    function fixture(major: 3 | 4, id: string, entries: string[]): Buffer {
      const payload = Buffer.from(`\0${entries.join('\0')}`, 'latin1');
      const header = Buffer.alloc(10);
      header.write(id, 'ascii');
      if (major === 3) {
        header.writeUInt32BE(payload.length, 4);
      } else {
        header.set(syncSafe(payload.length), 4);
      }
      const frame = Buffer.concat([header, payload]);
      return Buffer.concat([Buffer.from([0x49, 0x44, 0x33, major, 0, 0]), syncSafe(frame.length), frame]);
    }

    for (const [major, id] of [
      [3, 'IPLS'],
      [4, 'TIPL']
    ] as const) {
      it(`removes the space after a comma between the names of ID3v2.${major} credits`, async () => {
        const data = fixture(major, id, ['producer', 'Ann, Bob ,Carol', 'engineer', 'Dave']);
        const { common } = await mm.parseBuffer(data, 'audio/mpeg');
        expect(common.producers).toStrictEqual(['Ann', 'Bob', 'Carol']);
        expect(common.engineers).toStrictEqual(['Dave']);
      });
    }

    for (const [major, id] of [
      [3, 'IPLS'],
      [4, 'TIPL'],
      [4, 'TMCL']
    ] as const) {
      for (const role of ['constructor', 'toString', '__proto__']) {
        it(`preserves the ${id} role ${role} and accumulates repeated credits`, async () => {
          const data = fixture(major, id, [role, 'First,Second', role, 'Third', 'producers', 'Producer']);
          const metadata = await mm.parseBuffer(data, 'audio/mpeg');
          const credits = metadata.native[`ID3v2.${major}`].find(tag => tag.id === id)?.value;
          if (credits === null || typeof credits !== 'object') {
            expect.fail(`Expected ${id} native credit object`);
          }
          expect(credits).toEqual({ [role]: ['First', 'Second', 'Third'], producers: ['Producer'] });
          expect(Object.getOwnPropertyDescriptor(credits, role)?.enumerable).toBe(true);
          expect(Object.getPrototypeOf(credits)).toBe(Object.prototype);
        });
      }

      it(`preserves empty ${id} people without shifting subsequent roles`, async () => {
        const metadata = await mm.parseBuffer(fixture(major, id, ['producers', '', 'engineers', 'Bob']), 'audio/mpeg');
        const credits = metadata.native[`ID3v2.${major}`].find(tag => tag.id === id)?.value;
        expect(credits).toStrictEqual({ producers: [''], engineers: ['Bob'] });
      });

      it(`ignores an incomplete ${id} pair while preserving normal repeated roles`, async () => {
        const data = fixture(major, id, ['producers', 'First,Second', 'producers', 'Third', 'unpaired']);
        const metadata = await mm.parseBuffer(data, 'audio/mpeg');
        const credits = metadata.native[`ID3v2.${major}`].find(tag => tag.id === id)?.value;
        expect(credits).toStrictEqual({ producers: ['First', 'Second', 'Third'] });
      });
    }

    it('rejects text frames that exceed the decoded-value allocation limit', async () => {
      await expect(
        mm.parseBuffer(fixture(4, 'TPE1', ['First', 'Second']), 'audio/mpeg', { maxMetadataEntries: 1 })
      ).rejects.toThrowError({
        asymmetricMatch: (error: Error) =>
          error instanceof Id3v2ContentError &&
          expect.stringContaining('TPE1 value count 2 exceeds entry limit 1').asymmetricMatch(error.message)
      });
    });

    it('accepts separate text lists at the configured entry limit', async () => {
      const tag = fixture(4, 'TPE1', ['First', 'Second']);
      const header = Buffer.from(tag.subarray(0, 10));
      const frames = Buffer.concat([tag.subarray(10), tag.subarray(10)]);
      header[9] = frames.length;
      const metadata = await mm.parseBuffer(Buffer.concat([header, frames]), 'audio/mpeg', { maxMetadataEntries: 2 });
      expect(metadata.native['ID3v2.4']).toHaveLength(4);
    });

    it('bounds genres expanded from parenthesized ID3 codes', async () => {
      await expect(
        mm.parseBuffer(fixture(4, 'TCON', ['(0)(1)']), 'audio/mpeg', { maxMetadataEntries: 1 })
      ).rejects.toThrowError({
        asymmetricMatch: (error: Error) =>
          error instanceof Id3v2ContentError &&
          expect.stringContaining('TCON value count 2 exceeds entry limit 1').asymmetricMatch(error.message)
      });
    });

    it('bounds frame counts even when frames do not produce split text values', async () => {
      const tag = fixture(4, 'TIT2', ['Title']);
      const header = Buffer.from(tag.subarray(0, 10));
      const frames = Buffer.concat([tag.subarray(10), tag.subarray(10)]);
      header[9] = frames.length;
      await expect(
        mm.parseBuffer(Buffer.concat([header, frames]), 'audio/mpeg', { maxMetadataEntries: 1 })
      ).rejects.toThrowError({
        asymmetricMatch: (error: Error) =>
          error instanceof Id3v2ContentError &&
          expect.stringContaining('Frame count exceeds entry limit').asymmetricMatch(error.message)
      });
    });
  });

  describe('Structured user text', () => {
    const xml = '<Markers><Marker><Name>Intro</Name><Time>00:00.000</Time></Marker></Markers>';
    for (const major of [3, 4] as const) {
      for (const parser of Parsers) {
        it(`preserves ID3v2.${major} XML and literal slashes with ${parser.description}`, async () => {
          const { native, common, format, quality } = await parser.parse(
            path.join(samplePath, 'mp3', `id3v2.${major}-structured-txxx.mp3`),
            'audio/mpeg'
          );
          const tags = mm.orderTags(native[`ID3v2.${major}`]);
          expect(tags['TXXX:OverDrive MediaMarkers']).toStrictEqual([xml]);
          expect(tags['TXXX:Website']).toStrictEqual(['https://example.org/books/one']);
          expect(tags['TXXX:LICENSE']).toStrictEqual(['https://creativecommons.org/licenses/by/4.0/']);
          expect(tags['TXXX:CATALOGNUMBER']).toStrictEqual(['ABC/123']);
          expect(tags['TXXX:Custom JSON']).toStrictEqual(['{"path":"books/one","url":"https://example.org/a/b"}']);
          expect(common.catalogNumber).toStrictEqual(['ABC/123']);
          expect(common.artists).toStrictEqual(major === 3 ? ['First', 'Second'] : ['First/Second']);
          expect(common.releaseType).toStrictEqual(major === 3 ? ['album', 'live'] : ['album/live']);
          expect(common.mbArtistId).toStrictEqual(
            major === 3
              ? ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222']
              : ['11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222']
          );
          expect(common.isrcs).toStrictEqual(
            major === 3 ? ['USABC2400001', 'USABC2400002'] : ['USABC2400001/USABC2400002']
          );
          expect(format.codec).toBe('MPEG 1 Layer 3');
          expect(format.duration ?? 0).toBeGreaterThan(1);
          expect(quality.warnings).toHaveLength(0);
        });
      }
      for (const description of [
        'Artists',
        'musicbrainz artist id',
        'MusicBrainz Album Artist Id',
        'MusicBrainz Album Type',
        'ISRC'
      ]) {
        it(`retains ID3v2.${major} ${description} separator compatibility and its value limit`, () => {
          const parser = new FrameParser(major, { addWarning: () => expect.fail('Unexpected warning') }, 2);
          expect(parser.readData(Buffer.from(`\0${description}\0First / Second`), 'TXXX', false)).toStrictEqual({
            description,
            text: major === 3 ? ['First', 'Second'] : ['First / Second']
          });
          const bounded = new FrameParser(major, { addWarning: () => expect.fail('Unexpected warning') }, 1);
          if (major === 3) {
            expect(() => bounded.readData(Buffer.from(`\0${description}\0First/Second`), 'TXXX', false)).to.throw(
              Id3v2ContentError,
              'TXXX value count 2 exceeds entry limit 1'
            );
          } else {
            expect(bounded.readData(Buffer.from(`\0${description}\0First/Second`), 'TXXX', false)).toStrictEqual({
              description,
              text: ['First/Second']
            });
          }
        });
      }
      it(`preserves NUL-separated ID3v2.${major} text without additionally splitting slashes`, () => {
        const warnings: string[] = [];
        const parser = new FrameParser(major, { addWarning: warning => warnings.push(warning) }, 3);
        expect(parser.readData(Buffer.from('\0Artists\0AC/DC\0\0Other/Artist'), 'TXXX', false)).toStrictEqual({
          description: 'Artists',
          text: ['AC/DC', '', 'Other/Artist']
        });
        expect(warnings).toHaveLength(major === 3 ? 1 : 0);
        const bounded = new FrameParser(major, { addWarning: () => undefined }, 1);
        expect(() => bounded.readData(Buffer.from('\0Custom\0First\0Second'), 'TXXX', false)).to.throw(
          Id3v2ContentError,
          'TXXX value count 2 exceeds entry limit 1'
        );
        expect(bounded.readData(Buffer.from('\0Custom\0https://example.org/a/b'), 'TXXX', false)).toStrictEqual({
          description: 'Custom',
          text: ['https://example.org/a/b']
        });
      });
    }
  });

  it('preserves empty values in ID3v2.4 user text lists', () => {
    const parser = new FrameParser(4, { addWarning: () => expect.fail('Unexpected warning') });
    expect(parser.readData(Buffer.from('\0description\0First\0\0Second'), 'TXXX', false)).toStrictEqual({
      description: 'description',
      text: ['First', '', 'Second']
    });
  });

  it('enforces a finite value budget when a frame parser is constructed directly', () => {
    const parser = new FrameParser(4, { addWarning: () => expect.fail('Unexpected warning') });
    const data = Buffer.from(`\0${'a\0'.repeat(100_001)}`, 'latin1');
    expect(() => parser.readData(data, 'TPE1', false)).to.throw(
      Id3v2ContentError,
      'TPE1 value count 100001 exceeds entry limit 100000'
    );
  });

  it('rejects synchronized lyrics that exceed the decoded-line allocation limit', () => {
    expect(() => parseLrc('[00:00.00]First\n[00:01.00]Second', 1)).to.throw(
      LyricsContentError,
      'Line count 2 exceeds entry limit 1'
    );
  });

  describe('ID3 private level fixtures', () => {
    function fixture(major: 3 | 4, owner: string, data: Uint8Array): Buffer {
      const payload = Buffer.concat([Buffer.from(owner, 'latin1'), Buffer.from([0]), data]);
      const frame = Buffer.alloc(10);
      frame.write('PRIV');
      if (major === 3) {
        frame.writeUInt32BE(payload.length, 4);
      } else {
        for (let i = 0; i < 4; i++) {
          frame[7 - i] = (payload.length >>> (7 * i)) & 0x7f;
        }
      }
      const header = Buffer.from([0x49, 0x44, 0x33, major, 0, 0, 0, 0, 0, 0]);
      for (let i = 0; i < 4; i++) {
        header[9 - i] = ((frame.length + payload.length) >>> (7 * i)) & 0x7f;
      }
      return Buffer.concat([header, frame, payload]);
    }

    for (const major of [3, 4] as const) {
      for (const owner of ['PeakValue', 'PeakLevel', 'AverageLevel']) {
        const tagType = `ID3v2.${major}` as const;
        const commonId = owner === 'AverageLevel' ? 'averageLevel' : 'peakLevel';
        const expectedLevel = owner === 'AverageLevel' ? 2 : 8;

        it(`parses ID3v2.${major} ${owner} from an MP3 sample`, async () => {
          const filename = path.join(samplePath, 'mp3', `id3v2.${major}-${owner}.mp3`);
          const metadata = await mm.parseFile(filename);
          expect(metadata.common[commonId]).toBe(expectedLevel);
          expect(metadata.format.codec).toBe('MPEG 1 Layer 3');
          expect(metadata.format.sampleRate).toBe(44100);
          expect(metadata.format.duration).toBeGreaterThan(0);
          expect(metadata.quality.warnings).toHaveLength(0);
          expect(metadata.native[tagType]).toStrictEqual([
            {
              id: 'PRIV',
              value: { owner_identifier: owner, data: Uint8Array.of(expectedLevel, 0, 0, 0) }
            }
          ]);
        });

        for (const length of [0, 3, 5]) {
          it(`rejects ID3v2.${major} ${owner} with a ${length}-byte payload`, async () => {
            const data = new Uint8Array(length);
            const metadata = await mm.parseBuffer(fixture(major, owner, data), 'audio/mpeg');
            expect(metadata.common[commonId]).toBeUndefined();
            expect(metadata.quality.warnings).toStrictEqual([{ message: `Failed to parse PRIV:${owner}` }]);
            expect(metadata.native[tagType]).toStrictEqual([{ id: 'PRIV', value: { owner_identifier: owner, data } }]);
          });
        }
      }
    }

    it('reports a bounded owner identifier when parsing a large unknown PRIV fixture', async () => {
      const owner = 'Owner'.repeat(100);
      const data = new Uint8Array(1024 * 1024).fill(42);
      const metadata = await mm.parseBuffer(fixture(4, owner, data), 'audio/mpeg');
      expect(metadata.quality.warnings).toStrictEqual([
        {
          message: `Unknown PRIV owner-identifier: ${owner.slice(0, 128)}`
        }
      ]);
      expect(metadata.native['ID3v2.4']).toStrictEqual([{ id: 'PRIV', value: { owner_identifier: owner, data } }]);
      expect(metadata.common.peakLevel).toBeUndefined();
    });
  });

  describe('Headers and unknown frames', () => {
    it('reads ID3v2 files with extended headers', async () => {
      const filename = 'mp3/id3v2-xheader.mp3';
      const filePath = path.join(samplePath, filename);

      const metadata = await mm.parseFile(filePath, { duration: true });
      expect(metadata.format.numberOfSamples, 'format.numberOfSamples').toBe(10944);
      expect(metadata.format.sampleRate, 'format.sampleRate').toBe(22050);
      expect(metadata.format.duration, 'format.duration').toBe(10944 / metadata.format.sampleRate);

      expect(metadata.common.title, 'common.title').toBe('title');
      expect(metadata.common.trackNumber, 'common.track').toStrictEqual(undefined);
      expect(metadata.common.discNumber, 'common.disk').toStrictEqual(undefined);
    });

    describe('extended header size', () => {
      // ID3v2.3: the size excludes its own 4 bytes (6, or 10 with a CRC).
      // ID3v2.4: the synchsafe size includes them (at least 6).
      const cases: [3 | 4, string, number[]][] = [
        [3, 'without CRC', [0, 0, 0, 6, 0, 0, 0, 0, 0, 0]],
        [3, 'with CRC', [0, 0, 0, 10, 0x80, 0, 0, 0, 0, 0, 0x12, 0x34, 0x56, 0x78]],
        [4, 'without flags', [0, 0, 0, 6, 1, 0]],
        [4, 'with CRC', [0, 0, 0, 12, 1, 0x20, 5, 0, 0, 0, 0, 0]]
      ];
      for (const [major, description, extendedHeader] of cases) {
        it(`skips an ID3v2.${major} extended header ${description}`, async () => {
          const title = Buffer.from('\x00Title', 'latin1');
          const frameHeader = Buffer.alloc(10);
          frameHeader.write('TIT2', 'ascii');
          if (major === 3) {
            frameHeader.writeUInt32BE(title.length, 4);
          } else {
            frameHeader.set(syncSafe(title.length), 4);
          }
          const body = Buffer.concat([Buffer.from(extendedHeader), frameHeader, title]);
          const tag = Buffer.concat([Buffer.from([0x49, 0x44, 0x33, major, 0, 0x40]), syncSafe(body.length), body]);
          const metadata = await mm.parseBuffer(tag, 'audio/mpeg');
          expect(metadata.native[`ID3v2.${major}`]).toStrictEqual([{ id: 'TIT2', value: 'Title' }]);
        });
      }

      for (const filename of [
        'id3v2.3-extended-header.mp3',
        'id3v2.3-extended-header-crc.mp3',
        'id3v2.4-extended-header.mp3'
      ]) {
        it(`reads the frames after the extended header in ${filename}`, async () => {
          const metadata = await mm.parseFile(path.join(samplePath, 'mp3', filename));
          expect(metadata.common.title, 'common.title').toBe('Extended header');
          expect(metadata.common.artist, 'common.artist').toBe('music-metadata');
          expect(metadata.format.sampleRate, 'format.sampleRate').toBe(22050);
        });
      }

      it('rejects an extended header size that does not fit the tag', async () => {
        const extendedHeaderTag = (major: 3 | 4, extendedHeader: number[]) => {
          const body = Buffer.concat([Buffer.from(extendedHeader), Buffer.alloc(10)]);
          return Buffer.concat([Buffer.from([0x49, 0x44, 0x33, major, 0, 0x40]), syncSafe(body.length), body]);
        };
        // Larger than the tag, or below the minimum of 10 bytes (ID3v2.3) or 6 bytes (ID3v2.4)
        const invalidHeaders: [3 | 4, number[]][] = [
          [3, [0x7f, 0xff, 0xff, 0xff, 0, 0]],
          [3, [0, 0, 0, 2, 0, 0]],
          [4, [0, 0, 0, 5, 1, 0]]
        ];
        for (const [major, extendedHeader] of invalidHeaders) {
          await expect(mm.parseBuffer(extendedHeaderTag(major, extendedHeader), 'audio/mpeg')).rejects.toThrowError({
            asymmetricMatch: (error: Error) =>
              error instanceof Id3v2ContentError &&
              expect.stringContaining('Invalid ID3v2 extended header size').asymmetricMatch(error.message)
          });
        }
      });
    });

    it('invalid "Date" frame should not cause crash', async () => {
      const filename = 'mp3/bug-id3v2-unknownframe.mp3';
      const filePath = path.join(samplePath, filename);

      function checkCommon(common) {
        expect(common.title, 'common.title').toBe('One');
        expect(common.artist, 'common.artist').toBe('Coheed And Cambria');
        expect(common.album, 'common.album').toBe('Year Of The Black Rainbow');
        expect(common.year, 'common.year').toBe(2010);
        expect(common.trackNumber, 'common.track').toStrictEqual(1);
        expect(common.genres, 'common.genre').toStrictEqual(['Progressive Rock']);
      }

      const metadata = await mm.parseFile(filePath, { duration: true });
      checkCommon(metadata.common);
    });
  });

  describe('Padding', () => {
    function synchSafe(size: number): Buffer {
      return Buffer.from([(size >>> 21) & 0x7f, (size >>> 14) & 0x7f, (size >>> 7) & 0x7f, size & 0x7f]);
    }

    // Synthetic tag: one title frame followed by caller-supplied trailing bytes.
    function paddingFixture(major: ID3v2MajorVersion, trailing: Uint8Array): Buffer {
      const title = Buffer.from('\x00Synthetic title\x00', 'latin1');
      const frameHeader = Buffer.alloc(major === 2 ? 6 : 10);
      frameHeader.write(major === 2 ? 'TT2' : 'TIT2', 'ascii');
      if (major === 2) {
        frameHeader.writeUIntBE(title.length, 3, 3);
      } else if (major === 3) {
        frameHeader.writeUInt32BE(title.length, 4);
      } else {
        frameHeader.set(synchSafe(title.length), 4);
      }
      const payload = Buffer.concat([frameHeader, title, trailing]);
      return Buffer.concat([Buffer.from([0x49, 0x44, 0x33, major, 0, 0]), synchSafe(payload.length), payload]);
    }

    async function parseFixture(major: ID3v2MajorVersion, trailing: Uint8Array): Promise<MetadataCollector> {
      const metadata = new MetadataCollector({});
      const tokenizer = fromBuffer(paddingFixture(major, trailing));
      try {
        await new ID3v2Parser(metadata, tokenizer, {}).parse();
        expect(tokenizer.position, 'the entire tag is consumed').toBe(tokenizer.fileInfo.size);
        expect(metadata.common.title).toBe('Synthetic title');
        expect(metadata.native[`ID3v2.${major}`]).toStrictEqual([
          { id: major === 2 ? 'TT2' : 'TIT2', value: 'Synthetic title' }
        ]);
        return metadata;
      } finally {
        await tokenizer.close();
      }
    }

    for (const major of [2, 3, 4] as const) {
      describe(`ID3v2.${major}`, () => {
        // 2,166 bytes reproduces the padding in the reported MP3: previously
        // ID3v2.4 emitted 216 invalid-ID warnings, 216 empty-frame warnings,
        // and one illegal-length warning for the final six bytes.
        for (const length of [0, 1, 5, 6, 9, 10, 12, 2166]) {
          it(`accepts ${length} bytes of zero padding without warnings`, async () => {
            const metadata = await parseFixture(major, Buffer.alloc(length));
            expect(metadata.quality.warnings).toHaveLength(0);
          });
        }

        it('still warns about a truncated non-padding frame header', async () => {
          const metadata = await parseFixture(major, Buffer.from('T'));
          expect(metadata.quality.warnings).toStrictEqual([{ message: 'Illegal ID3v2 tag length' }]);
        });

        it('warns about non-zero bytes after padding begins', async () => {
          const trailing = Buffer.alloc(2166);
          trailing[trailing.length - 1] = 1;
          const metadata = await parseFixture(major, trailing);
          expect(metadata.quality.warnings).toStrictEqual([{ message: 'Non-zero bytes found in ID3v2 padding' }]);
        });
      });
    }
  });

  describe('Unsynchronisation', () => {
    describe('extended headers', () => {
      // CRC d9ffe07d and the title both require inserted bytes: decode the entire body exactly once.
      const filename = path.join(samplePath, 'mp3', 'id3v2.3-unsync-extended-header-crc.mp3');
      const title = 'Title 9040ÿà';

      for (const sample of [
        'id3v2.3-unsync-extended-header-crc.mp3',
        'id3v2.3-unsync-no-extended-header.mp3',
        'id3v2.2-unsync.mp3',
        'id3v2.4-unsync-extended-header.mp3',
        'id3v2.3-extended-header.mp3',
        'id3v2.3-extended-header-crc.mp3',
        'id3v2.4-extended-header.mp3'
      ]) {
        for (const parser of Parsers) {
          it(`reads ${sample} through ${parser.description}`, async () => {
            const metadata = await parser.parse(path.join(samplePath, 'mp3', sample), 'audio/mpeg');
            const unsynchronised = sample.includes('unsync');
            expect(metadata.common.title).toBe(unsynchronised ? title : 'Extended header');
            expect(metadata.common.artist).toBe(unsynchronised ? 'Artist' : 'music-metadata');
            expect(metadata.format.sampleRate).toBe(22050);
            expect(metadata.format.duration).toBeGreaterThan(0);
            expect(metadata.quality.warnings).toHaveLength(0);
          });
        }
      }

      for (const source of ['buffer', 'stream', 'borrowed tokens']) {
        it(`preserves absolute offsets, input bytes and caller ownership (${source})`, async () => {
          const file = await readFile(filename);
          const tagLength = 10 + ((file[6] << 21) | (file[7] << 14) | (file[8] << 7) | file[9]);
          const prefix = Buffer.alloc(7, 42);
          const input = Buffer.concat([prefix, file.subarray(0, tagLength), Buffer.from([43])]);
          const original = Buffer.from(input);
          const tokenizer =
            source === 'stream' ? await fromStream(Readable.from([input], { objectMode: false })) : fromBuffer(input);
          if (source === 'borrowed tokens') {
            // A custom tokenizer may return token views into caller-owned input.
            tokenizer.readToken = async (token, position = tokenizer.position) => {
              const value = token.get(input, position);
              await tokenizer.ignore(token.len);
              return value;
            };
          }
          const close = tokenizer.close.bind(tokenizer);
          tokenizer.close = async () => expect.fail('ID3 parser must not close its caller-owned source');
          try {
            await tokenizer.ignore(prefix.length);
            const metadata = new MetadataCollector();
            await new ID3v2Parser(metadata, tokenizer, {}).parse();
            expect(metadata.common.title).toBe(title);
            expect(metadata.common.artist).toBe('Artist');
            expect(tokenizer.position).toBe(prefix.length + tagLength);
            expect(await tokenizer.readNumber(UINT8)).toBe(43);
            expect(input).toStrictEqual(original);
          } finally {
            await close();
          }
        });
      }

      for (const source of ['buffer', 'stream']) {
        for (const belowLimit of [false, true]) {
          it(`${belowLimit ? 'rejects below' : 'accepts at'} the encoded tag-body allocation limit (${source})`, async () => {
            const file = await readFile(filename);
            const size = (file[6] << 21) | (file[7] << 14) | (file[8] << 7) | file[9];
            const options = { maxMemoryAllocation: size - (belowLimit ? 1 : 0) };
            const tokenizer =
              source === 'buffer' ? fromBuffer(file) : await fromStream(Readable.from([file], { objectMode: false }));
            try {
              const metadata = new MetadataCollector(options);
              const parse = new ID3v2Parser(metadata, tokenizer, options).parse();
              if (belowLimit) {
                await expect(parse).rejects.toThrowError({
                  asymmetricMatch: (error: Error) =>
                    error instanceof Id3v2ContentError &&
                    expect.stringContaining(`allocation limit ${size - 1}`).asymmetricMatch(error.message)
                });
              } else {
                await parse;
                expect(metadata.common.title).toBe(title);
              }
            } finally {
              await tokenizer.close();
            }
          });
        }

        for (const major of [3, 4] as const) {
          for (const length of [0, 1, 2, 3]) {
            it(`rejects a ${length}-byte extended-header size field inside its ID3v2.${major} tag (${source})`, async () => {
              const tag = Buffer.concat([
                Buffer.from([0x49, 0x44, 0x33, major, 0, 0x40]),
                syncSafe(length),
                Buffer.alloc(length)
              ]);
              const input = Buffer.concat([tag, Buffer.alloc(16, 42)]);
              const tokenizer =
                source === 'buffer'
                  ? fromBuffer(input)
                  : await fromStream(Readable.from([input], { objectMode: false }));
              try {
                await expect(new ID3v2Parser(new MetadataCollector(), tokenizer, {}).parse()).rejects.toThrowError({
                  asymmetricMatch: (error: Error) =>
                    error instanceof Id3v2ContentError &&
                    expect
                      .stringContaining('ID3v2 extended header size field exceeds tag boundary')
                      .asymmetricMatch(error.message)
                });
                expect(tokenizer.position).toBe(tag.length);
                expect(await tokenizer.readNumber(UINT8)).toBe(42);
              } finally {
                await tokenizer.close();
              }
            });
          }
        }
      }

      it('validates the extended header against the resynchronised tag length', async () => {
        // The raw body has 14 bytes, but only 13 remain after removing the inserted zero.
        const body = Buffer.from([0, 0, 0, 10, 0x80, 0, 0, 0, 0, 0, 0xff, 0, 0xe0, 0]);
        const tag = Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 3, 0, 0xc0]), syncSafe(body.length), body]);
        await expect(mm.parseBuffer(tag, 'audio/mpeg')).rejects.toThrowError({
          asymmetricMatch: (error: Error) =>
            error instanceof Id3v2ContentError &&
            expect.stringContaining('Invalid ID3v2 extended header size: 14').asymmetricMatch(error.message)
        });
      });
    });

    // The header flag of ID3v2.2 and ID3v2.3 applies to the whole tag: a zero byte follows each 0xFF
    // that precedes a zero byte or a byte >= 0xE0, and frame sizes count the resynchronised data.
    function unsynchronisedTag(major: 2 | 3): Buffer {
      const frame = (id: string, text: string) => {
        const data = Buffer.from(`\x00${text}`, 'latin1');
        const header = Buffer.alloc(major === 2 ? 6 : 10);
        header.write(id, 'ascii');
        if (major === 2) {
          header.writeUIntBE(data.length, 3, 3);
        } else {
          header.writeUInt32BE(data.length, 4);
        }
        return Buffer.concat([header, data]);
      };
      const frames = Buffer.concat([
        frame(major === 2 ? 'TT2' : 'TIT2', 'Title \xff\xe0'),
        frame(major === 2 ? 'TP1' : 'TPE1', 'Artist')
      ]);
      const bytes: number[] = [];
      for (const [i, byte] of frames.entries()) {
        bytes.push(byte);
        if (byte === 0xff && (frames[i + 1] === 0 || frames[i + 1] >= 0xe0)) {
          bytes.push(0);
        }
      }
      return Buffer.concat([
        Buffer.from([0x49, 0x44, 0x33, major, 0, 0x80]),
        syncSafe(bytes.length),
        Buffer.from(bytes)
      ]);
    }

    for (const major of [2, 3] as const) {
      it(`removes tag-level unsynchronisation from ID3v2.${major} frames`, async () => {
        const metadata = await mm.parseBuffer(unsynchronisedTag(major), 'audio/mpeg');
        expect(metadata.native[`ID3v2.${major}`]).toStrictEqual([
          { id: major === 2 ? 'TT2' : 'TIT2', value: 'Title \xff\xe0' },
          { id: major === 2 ? 'TP1' : 'TPE1', value: 'Artist' }
        ]);
      });
    }

    it('reads every frame of an unsynchronised ID3v2.3 tag (issue-979.mp3)', async () => {
      const { native } = await mm.parseFile(path.join(samplePath, 'mp3', 'issue-979.mp3'));
      const id3v23 = mm.orderTags(native['ID3v2.3']);
      expect(id3v23.TPE2, 'TPE2').toStrictEqual(['Alexander Hacke']);
      expect(id3v23.TIT2, 'TIT2').toStrictEqual(['Minnie & Me']);
      expect(id3v23.TRCK, 'TRCK').toStrictEqual(['01']);
      expect(id3v23['TXXX:replaygain_album_gain'], 'TXXX:replaygain_album_gain').toStrictEqual(['-7.34 dB']);
    });
  });

  describe('Embedded chapter frame boundaries', () => {
    for (const major of [3, 4] as const) {
      function frame(id: string, payload: Uint8Array, declaredLength = payload.length): Buffer {
        const header = Buffer.alloc(10);
        header.write(id, 'ascii');
        if (major === 3) {
          header.writeUInt32BE(declaredLength, 4);
        } else {
          header.set(syncSafe(declaredLength), 4);
        }
        return Buffer.concat([header, payload]);
      }

      for (const parent of ['CHAP', 'CTOC']) {
        function fixture(embedded: Uint8Array): Buffer {
          const fields = parent === 'CHAP' ? Buffer.alloc(16) : Buffer.from([3, 1, 0x63, 0]);
          const chapter = frame(parent, Buffer.concat([Buffer.from('id\0'), fields, embedded]));
          const title = frame('TIT2', Buffer.from('\0Outer title'));
          const payload = Buffer.concat([chapter, title]);
          return Buffer.concat([Buffer.from([0x49, 0x44, 0x33, major, 0, 0]), syncSafe(payload.length), payload]);
        }

        describe(`ID3v2.${major} ${parent}`, () => {
          it('bounds nested embedded chapter frames', async () => {
            let nested = frame('TIT2', Buffer.from('\0Title'));
            const fields = parent === 'CHAP' ? Buffer.alloc(16) : Buffer.from([0, 0]);
            for (let depth = 0; depth < 34; ++depth) {
              nested = frame(parent, Buffer.concat([Buffer.from('id\0'), fields, nested]));
            }
            await expect(mm.parseBuffer(fixture(nested), 'audio/mpeg')).rejects.toThrowError({
              asymmetricMatch: (error: Error) =>
                error instanceof Id3v2ContentError &&
                expect.stringContaining('Embedded ID3v2 frame nesting exceeds limit 32').asymmetricMatch(error.message)
            });
          });
          for (let length = 1; length < 10; length++) {
            it(`rejects an embedded frame header truncated to ${length} bytes`, async () => {
              const data = fixture(frame('TIT2', new Uint8Array()).subarray(0, length));
              await expect(mm.parseBuffer(data, 'audio/mpeg')).rejects.toThrowError({
                asymmetricMatch: (error: Error) =>
                  error instanceof Id3v2ContentError &&
                  expect.stringContaining('Truncated embedded ID3v2 frame header').asymmetricMatch(error.message)
              });
            });
          }

          for (const length of [0, 2]) {
            it(`rejects an embedded frame with ${length} of its declared 130 payload bytes`, async () => {
              const data = fixture(frame('TIT2', Buffer.alloc(length), 130));
              await expect(mm.parseBuffer(data, 'audio/mpeg')).rejects.toThrowError({
                asymmetricMatch: (error: Error) =>
                  error instanceof Id3v2ContentError &&
                  expect
                    .stringContaining('Embedded ID3v2 frame TIT2 size 130 exceeds remaining chapter data')
                    .asymmetricMatch(error.message)
              });
            });
          }

          for (const source of ['buffer', 'stream'] as const) {
            async function parse(data: Buffer): Promise<mm.IAudioMetadata> {
              return source === 'buffer'
                ? mm.parseBuffer(data, 'audio/mpeg')
                : mm.parseStream(Readable.from([data], { objectMode: false }), 'audio/mpeg');
            }

            it(`accepts no optional embedded frames (${source})`, async () => {
              const metadata = await parse(fixture(new Uint8Array()));
              const chapter = metadata.native[`ID3v2.${major}`].find(tag => tag.id === parent)?.value as
                | Chapter
                | TableOfContents
                | undefined;
              if (!chapter) {
                expect.fail(`Expected ${parent} native tag`);
              }
              expect(chapter.frames.size).toBe(0);
              expect(metadata.common.title).toBe('Outer title');
            });

            it(`accepts exact-boundary frames and preserves duplicate IDs (${source})`, async () => {
              const longTitle = 'A'.repeat(129);
              const embedded = Buffer.concat([
                frame('TIT2', Buffer.from('\0First title')),
                frame('TIT2', Buffer.from(`\0${longTitle}`))
              ]);
              const metadata = await parse(fixture(embedded));
              const chapter = metadata.native[`ID3v2.${major}`].find(tag => tag.id === parent)?.value as
                | Chapter
                | TableOfContents
                | undefined;
              if (!chapter) {
                expect.fail(`Expected ${parent} native tag`);
              }
              expect([...chapter.frames]).toStrictEqual([['TIT2', longTitle]]);
              expect(metadata.common.title).toBe('Outer title');
            });
          }
        });
      }
    }
  });

  describe('Text encodings', () => {
    it('decode id3v2-utf16', async () => {
      const filename = 'mp3/id3v2-utf16.mp3';
      const filePath = path.join(samplePath, filename);

      const metadata = await mm.parseFile(filePath, { duration: true });
      const { common } = metadata;

      expect(common.title, 'title').toBe('Redial (Feat. LeafRunner and Nowacking)');
      expect(common.artist, 'artist 0').toBe('YourEnigma');
      expect(common.year, 'year').toBe(2014);
      expect(common.picture[0].format, 'picture 0 format').toBe('image/jpeg');
      expect(common.picture[0].data.length, 'picture 0 length').toBe(214219);
      expect(common.picture[0].data.slice(0, 2), 'picture 0 JFIF magic header').toStrictEqual(
        Uint8Array.from([0xff, 0xd8])
      );

      const native = metadata.native['ID3v2.3'];
      expect(native, 'Native id3v2.3 tags should be present').toBeTruthy();

      expect(native[0], "['ID3v2.4'].TIT2").toStrictEqual({
        id: 'TIT2',
        value: 'Redial (Feat. LeafRunner and Nowacking)'
      });
      expect(native[1], "['ID3v2.4'].TIT2").toStrictEqual({ id: 'TPE1', value: 'YourEnigma' });
      expect(native[2], "['ID3v2.4'].TYER").toStrictEqual({ id: 'TYER', value: '2014' });
    });

    // Issue: https://github.com/Borewit/music-metadata/issues/2736
    // This fixture contains a single ID3v2.4 tag followed by 44.1 kHz stereo MP3
    // silence. The comments cover $01 with/without BOM and $02, including both
    // empty and non-empty descriptions and terminated/unterminated comments text.
    it('decodes id3v2 UTF-16 text and COMM frames from a single MP3 fixture', async () => {
      const filePath = path.join(samplePath, 'mp3/issue-2736-utf16.mp3');
      const { native, common, format } = await mm.parseFile(filePath, { duration: true });

      const comments = [
        // $01: bare empty-description terminator, then LE BOM and text.
        { language: 'eng', descriptor: '', text: 'Hello' },
        // $01: LE BOM before both description and text.
        { language: 'eng', descriptor: 'Dësc with BOM', text: 'Tëst' },
        // $01: neither description nor text has a BOM.
        { language: 'eng', descriptor: 'Dësc without BOM', text: 'Tëst' },
        // $02: big-endian description and text without BOMs.
        { language: 'eng', descriptor: 'Dësc big-endian', text: 'Tëst' },
        // $01: BE BOM before the empty description and unterminated text.
        { language: 'deu', descriptor: '', text: 'Tëst' }
      ];
      expect(native['ID3v2.4'], 'native ID3v2.4 tags').toStrictEqual([
        { id: 'TIT2', value: 'Tëst' }, // $02 text frame
        { id: 'TPE1', value: 'Example Artist' },
        ...comments.map(value => ({ id: 'COMM', value }))
      ]);
      expect(common.title).toBe('Tëst');
      expect(common.artist).toBe('Example Artist');
      expect(common.comments).toStrictEqual(comments);
      expect(format.codec).toBe('MPEG 1 Layer 3');
      expect(format.sampleRate).toBe(44100);
      expect(format.numberOfChannels).toBe(2);
      expect(format.duration).toBeGreaterThan(0);
    });

    it('reads UTF-16 (big endian, with BOM) encoded metadata', async () => {
      const filename = 'mp3/bug-utf16bom-encoding.mp3';
      const filePath = path.join(samplePath, filename);

      const result = await mm.parseFile(filePath);
      expect(result.common.title, 'title').toBe("It's All Over You Know");
      expect(result.common.artist, 'artist').toBe('The Apers');
      expect(result.common.artist, 'artist').toBe('The Apers');
      expect(result.common.artists, 'a display credit is not an artist list').toBeUndefined();
      expect(result.common.albumArtist, 'albumArtist').toBe('The Apers');
      expect(result.common.album, 'album').toBe('Reanimate My Heart');
      expect(result.common.year, 'year').toBe(2007);
      expect(result.common.trackNumber, 'track').toStrictEqual(1);
      expect(result.common.genres, 'genres').toStrictEqual(['Punk Rock']);
    });

    it('reads metadata with an unknown encoding', async () => {
      const filename = 'mp3/bug-unkown encoding.mp3';
      const filePath = path.join(samplePath, filename);

      const result = await mm.parseFile(filePath);
      expect(result.common.title, 'title').toBe('808');
      expect(result.common.artist, 'artist').toBe('Benga');
      expect(result.common.albumArtist, 'albumArtist').toBe('Benga');
      expect(result.common.album, 'album').toBe('Phaze One');
      expect(result.common.year, 'year').toBe(2010);
      expect(result.common.trackNumber, 'track no').toBe(4);
      expect(result.common.trackTotal, 'track of').toBe(8);
      expect(result.common.genres[0], 'genres').toBe('Dubstep');
      expect(result.common.picture[0].format, 'picture format').toBe('image/jpeg');
      expect(result.common.picture[0].data.length, 'picture length').toBe(6761);
    });

    it('decodes non-ascii-characters', async () => {
      const filename = 'mp3/bug-non ascii chars.mp3';
      const filePath = path.join(samplePath, filename);

      const result = await mm.parseFile(filePath);
      expect(result.common.artist, 'common.artist').toStrictEqual('Janelle Monáe');
      expect(result.common.artists, 'common.artists').toStrictEqual([
        'Janelle Monáe',
        'Roman Gianarthur',
        'Nate Wonder'
      ]);
    });
  });

  describe('Lyrics', () => {
    it('reads synchronised ID3v2.2 lyrics as SLT and as common lyrics', async () => {
      const { common, native } = await mm.parseFile(sampleFile('mp3/id3v2.2-synced-lyrics.mp3'));
      const lyrics = {
        language: 'zho',
        descriptor: '原文',
        contentType: LyricsContentType.lyrics,
        timeStampFormat: TimestampFormat.milliseconds,
        syncText: [
          { text: '春', timestamp: 25 },
          { text: '风', timestamp: 150 }
        ]
      };
      expect(native['ID3v2.2']).toStrictEqual([{ id: 'SLT', value: lyrics }]);
      expect(common.lyrics).toStrictEqual([lyrics]);
    });

    describe('ID3v2.2 ULT lyrics mapping', () => {
      it('exposes the fixture lyrics as normalized common values while preserving native fields', async () => {
        const { common, native } = await mm.parseFile(path.join(samplePath, 'mp3/id3v2.2.mp3'));
        const lyrics = native['ID3v2.2'].filter(tag => tag.id === 'ULT').map(tag => tag.value);
        expect(lyrics).toHaveLength(1);
        expect(common.lyrics).toStrictEqual([
          {
            ...(lyrics[0] as Record<string, unknown>),
            contentType: LyricsContentType.lyrics,
            timeStampFormat: TimestampFormat.notSynchronized,
            syncText: []
          }
        ]);
      });

      for (const [name, text] of [
        ['empty', ''],
        ['populated', 'First line\nSecond line']
      ]) {
        it(`uses the USLT common normalization for ${text ? 'populated' : 'empty'} lyrics`, async () => {
          const value = { language: 'eng', descriptor: 'Translation', text };
          const legacy = await mm.parseFile(path.join(samplePath, 'mp3', `id3v2.2-lyrics-${name}.mp3`));
          const current = await mm.parseFile(path.join(samplePath, 'mp3', `id3v2.4-lyrics-${name}.mp3`));
          const normalized = {
            ...value,
            contentType: LyricsContentType.lyrics,
            timeStampFormat: TimestampFormat.notSynchronized,
            syncText: []
          };
          expect(legacy.common.lyrics).toStrictEqual([normalized]);
          expect(current.common.lyrics).toStrictEqual([normalized]);
          expect(legacy.native['ID3v2.2']).toStrictEqual([{ id: 'ULT', value }]);
        });
      }

      it('preserves multiple lyrics including language, descriptor and empty text', async () => {
        const entries = [
          { language: 'eng', descriptor: 'Original', text: 'A line\nAnother line' },
          { language: 'fra', descriptor: 'Translation', text: '' }
        ];
        const { common, native } = await mm.parseFile(path.join(samplePath, 'mp3', 'id3v2.2-lyrics-multiple.mp3'));
        expect(common.lyrics.map(({ language, descriptor, text }) => ({ language, descriptor, text }))).toStrictEqual(
          entries
        );
        expect(native['ID3v2.2']).toStrictEqual(entries.map(value => ({ id: 'ULT', value })));
      });
    });

    it('reads ID3v2 files with lyrics', async () => {
      const filename = 'mp3/id3v2-lyrics.mp3';
      const filePath = path.join(samplePath, filename);

      const expectedSyncText = [
        {
          text: "The way we're living makes no sense",
          timestamp: 10
        },
        {
          text: 'Take me back to the age of innocence',
          timestamp: 3780
        },
        {
          text: 'I wanna go back then',
          timestamp: 7540
        },
        {
          text: 'Take me back to the age of innocence',
          timestamp: 11310
        },
        {
          text: 'Back to the age of innocence',
          timestamp: 15070
        },
        {
          text: 'When clockwork fixed by lights and books',
          timestamp: 30440
        },
        {
          text: 'When singers wrote songs instead of hooks',
          timestamp: 34410
        },
        {
          text: "When the value wasn't in the price",
          timestamp: 37170
        },
        {
          text: 'When the fight for life was in the civil rights',
          timestamp: 40540
        },
        {
          text: 'When we could live life through a screen',
          timestamp: 43100
        },
        {
          text: 'When everything you knew was as good as it seems',
          timestamp: 46070
        },
        {
          text: 'When the only worry was the concept of sin',
          timestamp: 49440
        },
        {
          text: 'When did it begin?',
          timestamp: 53000
        },
        {
          text: 'I wonder if I could,',
          timestamp: 55770
        },
        {
          text: 'Go back to old Hollywood',
          timestamp: 58530
        },
        {
          text: 'When presidents dropped blonde bombshells',
          timestamp: 62700
        },
        {
          text: 'Instead of creating the perfect hell',
          timestamp: 66470
        },
        {
          text: "The way we're living makes no sense",
          timestamp: 69030
        },
        {
          text: 'Take me back to the age of innocence',
          timestamp: 72800
        },
        {
          text: 'I wanna go back then',
          timestamp: 75560
        },
        {
          text: 'Take me back to the age of innocence',
          timestamp: 78730
        },
        {
          text: 'Back to the age of innocence',
          timestamp: 92700
        },
        {
          text: 'When pharmaceuticals were there to make life beautiful',
          timestamp: 97260
        },
        {
          text: 'When the way that we were born was more than suitable',
          timestamp: 100830
        },
        {
          text: 'When everybody thought they could make a difference',
          timestamp: 104190
        },
        {
          text: "And you couldn't get your pics within an instance",
          timestamp: 106560
        },
        {
          text: 'I wonder if I could,',
          timestamp: 110130
        },
        {
          text: 'Go back to old Hollywood',
          timestamp: 113290
        },
        {
          text: 'When presidents dropped blonde bombshells',
          timestamp: 117260
        },
        {
          text: 'Instead of creating the perfect hell',
          timestamp: 120820
        },
        {
          text: "The way we're living makes no sense",
          timestamp: 123590
        },
        {
          text: 'Take me back to the age of innocence',
          timestamp: 127360
        },
        {
          text: 'I wanna go back then',
          timestamp: 130720
        },
        {
          text: 'Take me back to the age of innocence',
          timestamp: 133090
        },
        {
          text: 'Back to the age of innocence',
          timestamp: 136850
        },
        {
          text: "I wanna get older, don't fight my age",
          timestamp: 146420
        },
        {
          text: 'Take me back to those simpler days',
          timestamp: 151790
        },
        {
          text: 'I wonder how it all happened',
          timestamp: 158350
        },
        {
          text: "I wanna get older, don't fight my age",
          timestamp: 163520
        },
        {
          text: "Don't wanna be the shade of a scalpel's blade",
          timestamp: 167680
        },
        {
          text: 'So please tell me, please tell me',
          timestamp: 170050
        },
        {
          text: 'What ever happened? Happened?',
          timestamp: 178420
        },
        {
          text: 'I wonder if I could,',
          timestamp: 180580
        },
        {
          text: 'Go back to old Hollywood',
          timestamp: 182550
        },
        {
          text: 'When presidents dropped blonde bombshells',
          timestamp: 185310
        },
        {
          text: 'Instead of creating their lives to hell',
          timestamp: 188480
        },
        {
          text: "The way we're living makes no sense",
          timestamp: 191650
        },
        {
          text: 'Take me back, take me back',
          timestamp: 194410
        },
        {
          text: 'To the age of innocence',
          timestamp: 196180
        },
        {
          text: 'I wanna go back then',
          timestamp: 198340
        },
        {
          text: 'Take me back, take me back',
          timestamp: 200310
        },
        {
          text: 'To the age of innocence',
          timestamp: 202080
        },
        {
          text: 'Back to the age of innocence',
          timestamp: 204640
        },
        {
          text: "I wanna get older, don't fight my age",
          timestamp: 207010
        },
        {
          text: 'Take me back to those simpler days',
          timestamp: 208970
        },
        {
          text: 'I wonder how it all happened',
          timestamp: 210740
        },
        {
          text: "I wanna get older, don't fight my age",
          timestamp: 213910
        },
        {
          text: "Don't wanna be the page on the scalpel's blade",
          timestamp: 215870
        },
        {
          text: 'So please tell me, please tell me',
          timestamp: 217640
        },
        {
          text: 'What ever happened?',
          timestamp: 220600
        },
        {
          text: 'Happened?',
          timestamp: 224370
        }
      ];

      const metadata = await mm.parseFile(filePath);
      expect(metadata.common.lyrics, 'metadata.common.lyrics').toBeDefined();
      expect(metadata.common.lyrics.length, 'metadata.common.lyrics.length').toBe(1);
      const lyrics = metadata.common.lyrics[0];

      expect(lyrics.descriptor, 'metadata.common.lyrics[0].descriptor').toBe('');
      expect(lyrics.contentType, 'metadata.common.lyrics[0].contentType').toBe(LyricsContentType.lyrics);
      expect(lyrics.language, 'metadata.common.lyrics[0].language').toBe('eng');
      expect(lyrics.syncText, 'metadata.common.lyrics[0].synchronized').toStrictEqual(expectedSyncText);
    });
  });

  describe('Embedded tags', () => {
    function textTag(frameId: string, value: string): Buffer {
      const text = Buffer.concat([Buffer.from([0]), Buffer.from(value)]);
      const frame = Buffer.alloc(10);
      frame.write(frameId);
      frame.writeUInt32BE(text.length, 4);
      const header = Buffer.from([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, frame.length + text.length]);
      return Buffer.concat([header, frame, text]);
    }

    const containers = [
      {
        name: 'WAV lowercase',
        root: 'RIFF',
        type: 'WAVE',
        id: 'id3 ',
        mime: 'audio/wav',
        littleEndian: true,
        wide: false
      },
      {
        name: 'WAV uppercase',
        root: 'RIFF',
        type: 'WAVE',
        id: 'ID3 ',
        mime: 'audio/wav',
        littleEndian: true,
        wide: false
      },
      { name: 'AIFF', root: 'FORM', type: 'AIFF', id: 'ID3 ', mime: 'audio/aiff', littleEndian: false, wide: false },
      { name: 'DSDIFF', root: 'FRM8', type: 'DSD ', id: 'ID3 ', mime: 'audio/dsd', littleEndian: false, wide: true }
    ];

    describe('Chunk boundaries', () => {
      for (const container of containers) {
        describe(container.name, () => {
          function chunk(id: string, payload: Buffer): Buffer {
            const header = Buffer.alloc(container.wide ? 12 : 8);
            header.write(id);
            if (container.wide) {
              header.writeBigUInt64BE(BigInt(payload.length), 4);
            } else if (container.littleEndian) {
              header.writeUInt32LE(payload.length, 4);
            } else {
              header.writeUInt32BE(payload.length, 4);
            }
            return Buffer.concat([header, payload, Buffer.alloc(payload.length & 1, 0xa5)]);
          }

          function sample(...tags: Buffer[]): Buffer {
            return chunk(
              container.root,
              Buffer.concat([Buffer.from(container.type), ...tags.map(tag => chunk(container.id, tag))])
            );
          }

          for (const source of ['buffer', 'stream', 'advertised stream', 'blob', 'web stream']) {
            async function tokenize(data: Buffer) {
              const options = { fileInfo: { mimeType: container.mime } };
              switch (source) {
                case 'buffer':
                  return fromBuffer(data, options);
                case 'blob':
                  return fromBlob(new Blob([Uint8Array.from(data)], { type: container.mime }));
                case 'web stream':
                  return fromWebStream(new Blob([Uint8Array.from(data)]).stream(), options);
                default:
                  return fromStream(Readable.from([data.subarray(0, 17), data.subarray(17)], { objectMode: false }), {
                    fileInfo: { ...options.fileInfo, size: source === 'advertised stream' ? data.length : undefined }
                  });
              }
            }

            for (const trailingBytes of [2, 3]) {
              it(`reads the following chunk after ${trailingBytes & 1 ? 'odd' : 'even'} payload and unconsumed ID3 bytes (${source})`, async () => {
                const firstTag = Buffer.concat([textTag('TIT2', 'Title'), Buffer.alloc(trailingBytes, 0xa5)]);
                const data = sample(firstTag, textTag('TPE1', 'Artist'));
                const tokenizer = await tokenize(data);
                try {
                  const { common, native } = await parseFromTokenizer(tokenizer);
                  expect(common.title).toBe('Title');
                  expect(common.artist).toBe('Artist');
                  expect(native['ID3v2.3'].map(tag => tag.id)).toStrictEqual(['TIT2', 'TPE1']);
                  expect(tokenizer.position, 'container consumes its own padding').toBe(data.length);
                } finally {
                  await tokenizer.close();
                }
              });
            }

            it(`preserves the container's handling of a truncated embedded header (${source})`, async () => {
              const tokenizer = await tokenize(sample(Buffer.from('ID3')));
              try {
                const parsing = parseFromTokenizer(tokenizer);
                if (container.wide) {
                  await expect(parsing).rejects.toThrowError(EndOfStreamError);
                } else {
                  const { native } = await parsing;
                  expect(native, 'WAV and AIFF retain their end-of-stream handling').toEqual({});
                }
              } finally {
                await tokenizer.close();
              }
            });

            it(`${container.root === 'RIFF' ? 'skips' : 'rejects'} an invalid embedded ID3 header (${source})`, async () => {
              const invalidTag = textTag('TIT2', 'Title');
              invalidTag.write('BAD');
              const tokenizer = await tokenize(sample(invalidTag));
              try {
                if (container.root === 'RIFF') {
                  const { native, quality } = await parseFromTokenizer(tokenizer);
                  expect(native).toEqual({});
                  expect(quality.warnings).toHaveLength(1);
                  expect(quality.warnings[0].message).toContain(
                    "expected ID3-header file-identifier 'ID3' was not found"
                  );
                  return;
                }
                await expect(parseFromTokenizer(tokenizer)).rejects.toThrowError({
                  asymmetricMatch: (error: Error) =>
                    error instanceof Id3v2ContentError &&
                    expect
                      .stringContaining("expected ID3-header file-identifier 'ID3' was not found")
                      .asymmetricMatch(error.message)
                });
              } finally {
                await tokenizer.close();
              }
            });

            it(`${container.root === 'RIFF' ? 'skips' : 'rejects'} an ID3 size that extends into the next chunk (${source})`, async () => {
              const oversizedTag = Buffer.from([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 30]);
              const tokenizer = await tokenize(sample(oversizedTag, textTag('TPE1', 'Artist')));
              try {
                if (container.root === 'RIFF') {
                  const { common, quality } = await parseFromTokenizer(tokenizer);
                  expect(common.artist, 'reads the next chunk').toBe('Artist');
                  expect(quality.warnings).toHaveLength(1);
                  expect(quality.warnings[0].message).toContain('ID3v2 tag size 30 exceeds remaining file size 0');
                  return;
                }
                await expect(parseFromTokenizer(tokenizer)).rejects.toThrowError({
                  asymmetricMatch: (error: Error) =>
                    error instanceof Id3v2ContentError &&
                    expect
                      .stringContaining('ID3v2 tag size 30 exceeds remaining file size 0')
                      .asymmetricMatch(error.message)
                });
              } finally {
                await tokenizer.close();
              }
            });
          }
        });
      }
    });

    describe('Borrowed tokenizer lifecycle', () => {
      for (const source of ['buffer', 'stream']) {
        async function tokenize(data: Buffer) {
          return source === 'buffer' ? fromBuffer(data) : fromStream(Readable.from([data], { objectMode: false }));
        }

        it(`reads only the tag and skips its unused payload without closing the source (${source})`, async () => {
          const tag = textTag('TIT2', 'Title');
          const size = tag.length + 32 * 1024;
          const tokenizer = await tokenize(Buffer.concat([tag, Buffer.alloc(size - tag.length), Buffer.from([42])]));
          const readToken = tokenizer.readToken.bind(tokenizer);
          tokenizer.readToken = (token, position) => {
            expect(token.len, 'must not buffer the entire enclosing chunk').toBeLessThan(size);
            return readToken(token, position);
          };
          const close = tokenizer.close.bind(tokenizer);
          tokenizer.close = async () => expect.fail('embedded parser must not close the borrowed source');
          try {
            const metadata = new MetadataCollector();
            await parseEmbeddedID3v2(metadata, tokenizer, {}, size);
            expect(metadata.common.title).toBe('Title');
            expect(tokenizer.position).toBe(size);
            expect(await tokenizer.readNumber(UINT8)).toBe(42);
          } finally {
            await close();
          }
        });

        it(`keeps a malformed extended header inside the chunk and leaves the source open (${source})`, async () => {
          const tag = Buffer.from([0x49, 0x44, 0x33, 3, 0, 0x40, 0, 0, 0, 0]);
          const tokenizer = await tokenize(Buffer.concat([tag, Buffer.alloc(10, 42)]));
          const close = tokenizer.close.bind(tokenizer);
          tokenizer.close = async () => expect.fail('failed embedded parser must not close the borrowed source');
          try {
            await expect(parseEmbeddedID3v2(new MetadataCollector(), tokenizer, {}, tag.length)).rejects.toThrowError({
              asymmetricMatch: (error: Error) =>
                error instanceof Id3v2ContentError &&
                expect
                  .stringContaining('ID3v2 extended header size field exceeds tag boundary')
                  .asymmetricMatch(error.message)
            });
            expect(tokenizer.position).toBe(tag.length);
            expect(await tokenizer.readNumber(UINT8)).toBe(42);
          } finally {
            await close();
          }
        });

        it(`rejects a physically truncated unused chunk remainder (${source})`, async () => {
          const tag = textTag('TIT2', 'Title');
          const tokenizer = await tokenize(Buffer.concat([tag, Buffer.from([0])]));
          try {
            await expect(
              parseEmbeddedID3v2(new MetadataCollector(), tokenizer, {}, tag.length + 10)
            ).rejects.toThrowError(EndOfStreamError);
          } finally {
            await tokenizer.close();
          }
        });
      }
    });
  });
});

describe('Public ID3 structural tokens', () => {
  it('rejects invalid sync-safe offsets and non-integer values without changing the buffer', () => {
    const data = new Uint8Array(6).fill(0xaa);
    for (const offset of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, 3]) {
      expect(() => syncSafeToken.get(data, offset)).toThrow(RangeError);
      expect(() => syncSafeToken.put(data, offset, 0)).toThrow(RangeError);
    }
    for (const value of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, 0x10000000]) {
      expect(() => syncSafeToken.put(data, 1, value)).toThrow(RangeError);
    }
    expect(data).toStrictEqual(new Uint8Array(6).fill(0xaa));
  });

  it('round-trips sync-safe boundaries and rejects invalid values and ranges', () => {
    for (const value of [0, 1, 127, 128, 16383, 16384, 0x0fffffff]) {
      const data = new Uint8Array(6);
      data[0] = 0xaa;
      data[5] = 0x55;
      expect(syncSafeToken.put(data, 1, value)).toBe(5);
      expect(syncSafeToken.get(data, 1)).toBe(value);
      expect(data.subarray(1, 5).every(byte => (byte & 128) === 0)).toBe(true);
      expect(data[0]).toBe(0xaa);
      expect(data[5]).toBe(0x55);
    }
    expect(() => syncSafeToken.get(new Uint8Array(3), 0)).toThrow(RangeError);
    expect(() => syncSafeToken.put(new Uint8Array(4), 0, -1)).toThrow(RangeError);
    expect(() => syncSafeToken.put(new Uint8Array(4), 0, 0x10000000)).toThrow(RangeError);
  });
});
