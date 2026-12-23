import { rejects } from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { EndOfStreamError, fromBuffer, fromStream } from 'strtok3';
import * as Token from 'token-types';
import { assert, expect, expectTypeOf } from 'vitest';
import { MetadataCollector } from '../lib/common/MetadataCollector.js';
import * as mm from '../lib/index.js';
import { Atom } from '../lib/mp4/Atom.js';
import {
  ChapterListAtom,
  ChapterText,
  ChapterTrackReferenceBox,
  Co64Atom,
  DataAtomHeader,
  MdhdAtom,
  Mp4ContentError,
  MvhdAtom,
  StcoAtom,
  StsdAtom,
  StszAtom,
  TrackHeaderAtom,
  TrackRunBox
} from '../lib/mp4/AtomToken.js';
import { chapterEditBounds, editedDuration } from '../lib/mp4/ChapterEdit.js';
import { MP4Parser } from '../lib/mp4/MP4Parser.js';
import { runIsolatedRegression } from './helpers/isolated-regression.js';
import { Parsers } from './helpers/metadata-parsers.js';
import { alter, atom, descendants, find } from './helpers/mp4-boxes.js';
import {
  closeReadStream,
  makeByteReadableStreamFromFile,
  makeDefaultReadableStreamFromFile,
  samplePath
} from './helpers/util.js';

const mp4Samples = path.join(samplePath, 'mp4');

describe('Parse MPEG-4', () => {
  describe('MPEG-4 ALS identification', () => {
    // ALS reference sample from samples.ffmpeg.org/A-codecs/lossless/.
    for (const parser of Parsers) {
      it(`identifies the playable ALS sample with ${parser.description}`, async context => {
        const { format, quality } = await parser.parse(
          () => context.skip(),
          path.join(mp4Samples, 'luckynight-als.mp4'),
          'audio/mp4'
        );
        assert.equal(format.codec, 'MPEG-4/ALS');
        assert.isTrue(format.lossless);
        assert.equal(format.sampleRate, 44100);
        assert.equal(format.numberOfChannels, 2);
        assert.equal(format.bitsPerSample, 16);
        assert.approximately(format.duration, 60.48, 1e-6);
        assert.lengthOf(format.trackInfo, 1);
        assert.include(format.trackInfo[0], {
          codecId: 'mp4a',
          codecName: 'MPEG-4/ALS',
          lossless: true,
          type: mm.TrackType.audio
        });
        assert.deepEqual(format.trackInfo[0].audio, { samplingFrequency: 44100, channels: 2, bitDepth: 16 });
        assert.isEmpty(quality.warnings);
      });
    }
  });

  describe('indexed mdta metadata', () => {
    for (const parser of Parsers) {
      it(`reads a playable FFmpeg metadata sample with ${parser.description}`, async context => {
        const metadata = await parser.parse(() => context.skip(), path.join(mp4Samples, 'mdta-tags.m4b'), 'audio/mp4');
        assert.equal(metadata.common.title, 'Indexed metadata sample');
        assert.equal(metadata.common.album, 'Metadata Audiobook');
        assert.equal(metadata.common.albumArtist, 'Sample Author');
        assert.equal(metadata.common.artist, 'Sample Narrator');
        assert.deepEqual(metadata.common.composers, ['Sample Narrator']);
        assert.equal(metadata.common.date, '2024-02-03');
        assert.deepEqual(metadata.common.labels, ['Sample Publisher']);
        assert.deepEqual(metadata.common.subtitles, ['A playable regression sample']);
        assert.equal(metadata.common.asin, 'B000TEST');
        assert.approximately(metadata.format.duration, 1.25, 0.03);
        const native = mm.orderTags(metadata.native.iTunes);
        assert.deepEqual(native['mdta:title'], ['Indexed metadata sample']);
        assert.deepEqual(native['mdta:series'], ['Sample Series']);
        assert.deepEqual(native['mdta:series-part'], ['4.5']);
        assert.deepEqual(native['mdta:librofm_isbn'], ['9780000000000']);
        assert.isEmpty(metadata.quality.warnings);
      });
    }

    function box(name: string, body: Buffer): Buffer {
      const header = Buffer.alloc(8);
      header.writeUInt32BE(body.length + 8);
      header.write(name, 4, 'latin1');
      return Buffer.concat([header, body]);
    }

    function keys(names: string[], namespace = 'mdta'): Buffer {
      const header = Buffer.alloc(8);
      header.writeUInt32BE(names.length, 4);
      return box('keys', Buffer.concat([header, ...names.map(name => box(namespace, Buffer.from(name)))]));
    }

    function item(index: number | string, value: string): Buffer {
      const id = Buffer.alloc(4);
      if (typeof index === 'number') {
        id.writeUInt32BE(index);
      } else {
        id.write(index, 'latin1');
      }
      return box(
        id.toString('latin1'),
        box('data', Buffer.concat([Buffer.from([0, 0, 0, 1, 0, 0, 0, 0]), Buffer.from(value)]))
      );
    }

    function meta(...children: Buffer[]): Buffer {
      return box('meta', Buffer.concat([Buffer.alloc(4), ...children]));
    }

    for (const streamed of [false, true]) {
      const parse = (input: Buffer, options?: mm.IOptions) =>
        streamed
          ? mm.parseStream(Readable.from([input], { objectMode: false }), 'audio/mp4', options)
          : mm.parseBuffer(input, 'audio/mp4', options);

      it(`resolves late keys and keeps value order (stream=${streamed})`, async () => {
        const input = box(
          'moov',
          meta(box('ilst', Buffer.concat([item(1, 'First'), item('©nam', 'Second')])), keys(['title']))
        );
        const metadata = await parse(input);
        assert.equal(metadata.common.title, 'Second');
        assert.deepEqual(metadata.native.iTunes, [
          { id: 'mdta:title', value: 'First' },
          { id: '©nam', value: 'Second' }
        ]);
      });

      it(`keeps an optional item name separate from its key index (stream=${streamed})`, async () => {
        const name = box('name', Buffer.concat([Buffer.alloc(4), Buffer.from('Display label')]));
        const value = box('data', Buffer.concat([Buffer.from([0, 0, 0, 1, 0, 0, 0, 0]), Buffer.from('Actual title')]));
        const input = box('moov', meta(keys(['title']), box('ilst', box('\0\0\0\x01', Buffer.concat([name, value])))));
        const metadata = await parse(input);
        assert.equal(metadata.common.title, 'Actual title');
        assert.deepEqual(metadata.native.iTunes, [{ id: 'mdta:title', value: 'Actual title' }]);
      });

      it(`keeps tables local to their metadata boxes (stream=${streamed})`, async () => {
        const trackHeader = Buffer.alloc(84);
        trackHeader.writeUInt32BE(1, 12); // track ID
        const input = box(
          'moov',
          Buffer.concat([
            meta(keys(['title']), box('ilst', item(1, 'Title'))),
            box(
              'trak',
              Buffer.concat([
                box('tkhd', trackHeader),
                meta(box('ilst', Buffer.concat([item(1, 'Artist'), item('edts', 'Edit')])), keys(['artist']))
              ])
            ),
            meta(box('ilst', item(1, 'Unresolved'))),
            meta(keys(['title'], 'test'), box('ilst', item(1, 'Private')))
          ])
        );
        const metadata = await parse(input);
        assert.equal(metadata.common.title, 'Title');
        assert.isUndefined(metadata.common.artist, 'the tag of the track is not a tag of the file');
        assert.deepEqual(
          metadata.format.trackInfo[0].tags,
          [
            { id: 'mdta:artist', value: 'Artist' },
            { id: 'edts', value: 'Edit' }
          ],
          'tags of the track, with the key of its own table'
        );
        assert.deepEqual<mm.ITag[]>(metadata.native.iTunes, [
          { id: 'mdta:title', value: 'Title' },
          { id: '\0\0\0\x01', value: 'Unresolved' },
          { id: 'test:title', value: 'Private' }
        ]);
        assert.match(metadata.quality.warnings[0].message, /Unresolved MP4 metadata key index 1/);
      });

      it(`preserves duplicate key names and ignores a duplicate table (stream=${streamed})`, async () => {
        const input = box(
          'moov',
          meta(
            keys(['title', 'title']),
            keys(['artist']),
            box('ilst', Buffer.concat([item(1, 'First'), item(2, 'Second'), item(0, 'Zero'), item(3, 'Outside')]))
          )
        );
        const metadata = await parse(input);
        assert.equal(metadata.common.title, 'Second');
        assert.deepEqual(mm.orderTags(metadata.native.iTunes)['mdta:title'], ['First', 'Second']);
        assert.isUndefined(metadata.common.artist);
        assert.lengthOf(
          metadata.quality.warnings.filter(warning =>
            /Duplicate MP4 metadata|Unresolved MP4 metadata/.test(warning.message)
          ),
          3
        );
      });

      it(`maps explicit QuickTime names and preserves unknown keys (stream=${streamed})`, async () => {
        const input = box(
          'moov',
          meta(
            keys(['com.apple.quicktime.title', 'com.android.version']),
            box('ilst', Buffer.concat([item(1, 'QuickTime title'), item(2, '10')]))
          )
        );
        const metadata = await parse(input);
        assert.equal(metadata.common.title, 'QuickTime title');
        assert.deepEqual(mm.orderTags(metadata.native.iTunes)['mdta:com.android.version'], ['10']);
      });

      it(`does not reuse keys from a preceding root box (stream=${streamed})`, async () => {
        const input = Buffer.concat([
          box('moov', meta(keys(['title']), box('ilst', item(1, 'Title')))),
          box('moov', meta(box('ilst', item(1, 'Unknown'))))
        ]);
        const metadata = await parse(input);
        assert.equal(metadata.common.title, 'Title');
        assert.deepEqual<mm.ITag | undefined>(metadata.native.iTunes.at(-1), { id: '\0\0\0\x01', value: 'Unknown' });
      });

      it(`decodes non-ASCII indexes, UTF-8 keys and integer values (stream=${streamed})`, async () => {
        const names = new Array(128).fill('unused');
        names[127] = 'custom.著者';
        const integer = Buffer.alloc(12);
        integer.writeUInt32BE(21);
        integer.writeInt32BE(-42, 8);
        const unsigned = Buffer.alloc(12);
        unsigned.writeUInt32BE(22);
        unsigned.writeUInt32BE(42, 8);
        const id = Buffer.from([0, 0, 0, 128]).toString('latin1');
        const input = box(
          'moov',
          meta(keys(names), box('ilst', box(id, Buffer.concat([box('data', integer), box('data', unsigned)]))))
        );
        const metadata = await parse(input);
        assert.deepEqual<mm.ITag[]>(metadata.native.iTunes, [
          { id: 'mdta:custom.著者', value: -42 },
          { id: 'mdta:custom.著者', value: 42 }
        ]);
      });

      for (const [name, payload] of [
        ['short header', Buffer.alloc(4)],
        ['unsupported version', Buffer.from([1, 0, 0, 0, 0, 0, 0, 0])],
        ['excess count', Buffer.from([0, 0, 0, 0, 255, 255, 255, 255])],
        ['short entry', Buffer.from([0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 7, 109, 100, 116, 97])],
        ['oversized entry', Buffer.from([0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 9, 109, 100, 116, 97])],
        [
          'truncated later entry',
          Buffer.from([0, 0, 0, 0, 0, 0, 0, 2, 0, 0, 0, 16, 109, 100, 116, 97, 0, 0, 0, 0, 0, 0, 0, 0])
        ],
        ['trailing bytes', Buffer.alloc(9)]
      ] as const) {
        it(`rejects ${name} (stream=${streamed})`, async () => {
          await rejects(parse(box('moov', meta(box('keys', payload)))), Mp4ContentError);
        });
      }

      it(`enforces allocation and entry limits (stream=${streamed})`, async () => {
        await rejects(
          parse(box('moov', meta(keys(['x'.repeat(100)]))), { maxMemoryAllocation: 64 }),
          /allocation limit/
        );
        await rejects(
          parse(box('moov', meta(keys(new Array(20).fill('title')))), { maxMetadataEntries: 10 }),
          /entry limit/
        );
      });
    }
  });

  describe('fixed-width signed metadata integers', () => {
    function box(name: string, payload: Buffer): Buffer {
      const header = Buffer.alloc(8);
      header.writeUInt32BE(payload.length + 8);
      header.write(name, 4, 'latin1');
      return Buffer.concat([header, payload]);
    }
    for (const [type, width] of [
      [65, 1],
      [66, 2],
      [67, 4]
    ]) {
      for (const value of [-(2 ** (width * 8 - 1)), -1, 0, 2 ** (width * 8 - 1) - 1]) {
        for (const streamed of [false, true]) {
          it(`decodes type ${type} value ${value} (stream=${streamed})`, async () => {
            const payload = Buffer.alloc(8 + width);
            payload.writeUInt32BE(type);
            payload.writeIntBE(value, 8, width);
            const data = box(
              'moov',
              box('udta', box('meta', Buffer.concat([Buffer.alloc(4), box('ilst', box('test', box('data', payload)))])))
            );
            const input = Buffer.concat([data, box('date', Buffer.from('2026'))]);
            const result = streamed
              ? await mm.parseStream(Readable.from([input], { objectMode: false }), 'audio/mp4')
              : await mm.parseBuffer(input, 'audio/mp4');
            assert.deepEqual<mm.ITag[]>(result.native.iTunes, [
              { id: 'test', value },
              { id: 'date', value: '2026' }
            ]);
          });
        }
      }
    }
  });

  describe('track and disc numbers', () => {
    function box(name: string, payload: Buffer): Buffer {
      const header = Buffer.alloc(8);
      header.writeUInt32BE(payload.length + 8);
      header.write(name, 4, 'latin1');
      return Buffer.concat([header, payload]);
    }
    const cases: [string, number[], string | undefined, number?, number?][] = [
      ['above 255', [0, 0, 1, 5, 1, 44], '261/300', 261, 300],
      ['without a total', [0, 0, 0, 5], '5', 5],
      ['with an empty value', [], undefined]
    ];
    for (const [id, field] of [
      ['trkn', 'track'],
      ['disk', 'disc']
    ] as const) {
      for (const [name, value, native, no, of] of cases) {
        it(`reads ${id} ${name}`, async () => {
          const data = box('data', Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, ...value]));
          const meta = box('meta', Buffer.concat([Buffer.alloc(4), box('ilst', box(id, data))]));
          const result = await mm.parseBuffer(box('moov', box('udta', meta)), 'audio/mp4');
          assert.deepEqual(result.native.iTunes ?? [], native === undefined ? [] : [{ id, value: native }]);
          assert.equal(result.common[`${field}Number`], no);
          assert.equal(result.common[`${field}Total`], of);
        });
      }
    }
  });

  describe('selective artwork buffering', () => {
    function box(name: string, body: Buffer): Buffer {
      const header = Buffer.alloc(8);
      header.writeUInt32BE(body.length + 8);
      header.write(name, 4, 'latin1');
      return Buffer.concat([header, body]);
    }
    function metadata(body: Buffer): Buffer {
      const title = Buffer.concat([Buffer.from([0, 0, 0, 1, 0, 0, 0, 0]), Buffer.from('Following title')]);
      return box(
        'moov',
        box(
          'udta',
          box(
            'meta',
            Buffer.concat([
              Buffer.alloc(4),
              box('ilst', Buffer.concat([box('covr', box('data', body)), box('©nam', box('data', title))]))
            ])
          )
        )
      );
    }
    for (const imageType of [13, 14]) {
      for (const streamed of [false, true]) {
        it(`skips artwork bodies before allocation (type=${imageType}, stream=${streamed})`, async () => {
          const body = Buffer.alloc(4096);
          body.writeUInt32BE(imageType);
          const data = metadata(body);
          const tokenizer = streamed
            ? await fromStream(Readable.from([data], { objectMode: false }))
            : fromBuffer(data);
          tokenizer.fileInfo.mimeType = 'audio/mp4';
          const read = tokenizer.readToken.bind(tokenizer);
          tokenizer.readToken = (token, position) => {
            assert.isAtMost(token.len, 64, 'no artwork body token');
            return read(token, position);
          };
          try {
            const result = await mm.parseFromTokenizer(tokenizer, { skipCovers: true, maxMemoryAllocation: 64 });
            assert.isUndefined(result.common.picture);
            assert.equal(result.common.title, 'Following title');
            assert.equal(tokenizer.position, data.length);
          } finally {
            await tokenizer.close();
          }
          await rejects(mm.parseBuffer(data, 'audio/mp4', { maxMemoryAllocation: 64 }), /allocation limit/);
        });
      }
      it(`extracts the accepted artwork bytes (type=${imageType})`, async () => {
        const image = Buffer.from([42, 43, 44]);
        const header = Buffer.alloc(8);
        header.writeUInt32BE(imageType);
        const { native, common } = await mm.parseBuffer(metadata(Buffer.concat([header, image])), 'audio/mp4');
        assert.deepEqual(
          (native.iTunes.find(tag => tag.id === 'covr')?.value as mm.IPicture | undefined)?.data,
          Uint8Array.from(image)
        );
        assert.equal(common.title, 'Following title');
      });
    }
    for (const skipCovers of [false, true]) {
      for (const length of [0, 1, 7]) {
        it(`rejects a short value header (length=${length}, skip=${skipCovers})`, async () => {
          await rejects(
            mm.parseBuffer(metadata(Buffer.alloc(length)), 'audio/mp4', { skipCovers }),
            /Truncated data atom header/
          );
        });
      }
      it(`rejects unsupported type sets (skip=${skipCovers})`, async () => {
        const header = Buffer.alloc(8);
        header[0] = 1;
        header[3] = 13;
        await rejects(mm.parseBuffer(metadata(header), 'audio/mp4', { skipCovers }), /Unsupported type-set != 0: 1/);
      });
    }
    it('bounds the shared header decoder even when used directly', () => {
      assert.throws(() => DataAtomHeader.get(new Uint8Array(7), 0), Mp4ContentError, 'Truncated data atom header');
      assert.throws(() => DataAtomHeader.get(new Uint8Array(8), -1), Mp4ContentError, 'Truncated data atom header');
    });
    it('rejects physically truncated skipped artwork on an unknown-size stream', async () => {
      const header = Buffer.alloc(8);
      header[3] = 14;
      const data = metadata(Buffer.concat([header, Buffer.alloc(100)]));
      const end = data.indexOf('data') + 4 + 8 + 50;
      await rejects(
        mm.parseStream(Readable.from([data.subarray(0, end)], { objectMode: false }), 'audio/mp4', {
          skipCovers: true
        }),
        EndOfStreamError
      );
    });
  });

  describe('metadata value locales', () => {
    for (const locale of [0, 1, 0x000100ff, 0xffffffff]) {
      for (const offset of [0, 5]) {
        it(`decodes all four locale bytes (${locale}, offset=${offset})`, () => {
          const data = Buffer.alloc(7 + offset + 11).subarray(7);
          data.writeUInt32BE(1, offset);
          data.writeUInt32BE(locale, offset + 4);
          data.write('abc', offset + 8);
          const decoded = DataAtomHeader.get(data, offset);
          assert.equal(decoded.locale, locale);
          assert.deepEqual(decoded.type, { set: 0, type: 1 });
        });
      }
    }
  });

  describe('chapter timeline sample lookup', () => {
    const parser = new MP4Parser(new MetadataCollector(), fromBuffer(new Uint8Array(0)), {});
    function lookup(sampleRate?: number): (start: number, timeScale: number) => number | undefined {
      return (start, timeScale) =>
        Reflect.get(parser, 'chapterSampleOffset').call(parser, start, timeScale, sampleRate);
    }
    it('rounds chapter timestamps at exact half-sample boundaries', () => {
      const find = lookup(44100);
      assert.deepEqual(
        [0, 125, 3000, 7000].map(start => find(start, 1000)),
        [0, 5513, 132300, 308700]
      );
      assert.equal(lookup(25)(29, 50), 15);
      // A fractional start, as the end of a clipped edit can be
      assert.equal(lookup(44100)(0.5, 1), 22050);
    });
    it('rounds exact half-sample boundaries at a fractional sample rate', () => {
      // 29 / 25 * 48012.5 is exactly 55694.5, which a division first rounds down to 55694.49999999999
      assert.equal(lookup(48012.5)(29, 25), 55695);
      assert.equal(lookup(44100.5)(1, 1), 44101);
      assert.equal(lookup(44100.25)(1, 1), 44100);
      assert.equal(lookup(48012.5)(0, 25), 0);
      assert.isUndefined(lookup(48012.5)(Number.MAX_SAFE_INTEGER, 1));
    });
    it('decodes a fractional sample rate as 16.16 fixed point, for the format and the chapter offsets', async () => {
      const buffer = await fs.promises.readFile(path.join(mp4Samples, 'quicktime-chapters.m4b'));
      const description = buffer.indexOf(Buffer.from('mp4a'));
      assert.isAtLeast(description, 0);
      assert.deepEqual([buffer.readUInt16BE(description + 28), buffer.readUInt16BE(description + 30)], [22050, 0]);
      // The low word holds the fraction: 0x8000 / 65536 is half a hertz
      buffer.writeUInt16BE(0x8000, description + 30);
      const { format } = await mm.parseBuffer(buffer, 'audio/mp4', { includeChapters: true });
      assert.strictEqual(format.sampleRate, 22050.5);
      // Chapters at 0, 3 and 7 seconds: 3 * 22050.5 = 66151.5 and 7 * 22050.5 = 154353.5 round half up
      assert.deepEqual(
        format.chapters?.map(chapter => chapter.sampleOffset),
        [0, 66152, 154354]
      );
    });
    it('omits offsets when the sample rate is unknown or the result is unsafe', () => {
      for (const rate of [undefined, 0, Number.NaN, Number.POSITIVE_INFINITY]) {
        assert.isUndefined(lookup(rate)(1000, 1000));
      }
      const find = lookup(48000);
      assert.isUndefined(find(Number.MAX_SAFE_INTEGER, 1));
      assert.isUndefined(find(-1, 1));
    });
  });

  describe('shared timing header layouts', () => {
    for (const version of [0, 1, 2]) {
      it(`preserves timing and trailing fields for version ${version} at a nonzero offset`, () => {
        const off = 5;
        const wide = version === 1;
        const body = Buffer.alloc(7 + off + 112).subarray(7);
        body[off] = version;
        body.writeUIntBE(0x123456, off + 1, 3);
        if (wide) {
          body.writeBigUInt64BE(2082844801n, off + 4);
          body.writeBigUInt64BE(2082844802n, off + 12);
          body.writeUInt32BE(1000, off + 20);
          body.writeBigUInt64BE(3000n, off + 24);
        } else {
          body.writeUInt32BE(2082844801, off + 4);
          body.writeUInt32BE(2082844802, off + 8);
          body.writeUInt32BE(1000, off + 12);
          body.writeUInt32BE(3000, off + 16);
        }
        const tail = off + (wide ? 32 : 20);
        body.writeUInt32BE(65536, tail);
        body.writeUInt16BE(256, tail + 4);
        for (let i = 0; i < 7; ++i) {
          body.writeUInt32BE(i + 1, tail + 52 + i * 4);
        }
        const movie = new MvhdAtom(wide ? 112 : 100).get(body, off);
        assert.deepInclude(movie, {
          version,
          flags: 0x123456,
          timeScale: 1000,
          duration: 3000,
          preferredRate: 65536,
          preferredVolume: 256,
          previewTime: 1,
          previewDuration: 2,
          posterTime: 3,
          selectionTime: 4,
          selectionDuration: 5,
          currentTime: 6,
          nextTrackID: 7
        });
        assert.equal(movie.creationTime.getTime(), 1000);
        assert.equal(movie.modificationTime.getTime(), 2000);
        body.writeUInt16BE(123, tail);
        body.writeUInt16BE(456, tail + 2);
        const media = new MdhdAtom(wide ? 36 : 24);
        if (version === 2) {
          assert.throws(() => media.get(body, off), 'Invalid mdhd version header');
        } else {
          assert.deepEqual(media.get(body, off), {
            version,
            flags: 0x123456,
            timeScale: 1000,
            duration: 3000,
            creationTime: movie.creationTime,
            modificationTime: movie.modificationTime,
            language: 123,
            quality: 456
          });
        }
      });
    }
  });

  // Exercise native-to-common mapping, including numeric normalization in the collector.
  describe('MP4 movement tag mapping', () => {
    for (const [label, name, number, total] of [
      [
        'freeform',
        '----:com.apple.iTunes:Movement Name',
        '----:com.apple.iTunes:Movement',
        '----:com.apple.iTunes:Movement Total'
      ],
      ['standard', '©mvn', '©mvi', '©mvc']
    ]) {
      it(`maps a ${label} movement name`, async () => {
        const metadata = new MetadataCollector();
        await metadata.addTag('iTunes', name, 'Allegro');
        assert.strictEqual(metadata.common.movement, 'Allegro');
      });

      for (const [id, value, expected] of [
        [number, '2', 2],
        [total, '4', 4]
      ] as const) {
        it(`maps standalone ${id}`, async () => {
          const metadata = new MetadataCollector();
          await metadata.addTag('iTunes', id, value);
          assert.strictEqual(metadata.common[number === id ? 'movementNumber' : 'movementTotal'], expected);
        });
      }

      for (const totalFirst of [false, true]) {
        it(`combines ${label} movement number and total with total ${totalFirst ? 'first' : 'last'}`, async () => {
          const metadata = new MetadataCollector();
          const tags = [
            { id: number, value: '2' },
            { id: total, value: '4' }
          ];
          if (totalFirst) {
            tags.reverse();
          }
          for (const tag of tags) {
            await metadata.addTag('iTunes', tag.id, tag.value);
          }
          assert.deepEqual(metadata.common.movementNumber, 2);
          assert.deepEqual(metadata.common.movementTotal, 4);
        });
      }
    }

    it('maps freeform movement tags case-insensitively', async () => {
      const metadata = new MetadataCollector();
      await metadata.addTag('iTunes', '----:com.apple.iTunes:MOVEMENT NAME', 'Allegro');
      await metadata.addTag('iTunes', '----:com.apple.iTunes:movement', '2/4');
      await metadata.addTag('iTunes', '----:com.apple.iTunes:movement total', '5');
      assert.strictEqual(metadata.common.movement, 'Allegro');
      assert.deepEqual(metadata.common.movementNumber, 2);
      assert.deepEqual(metadata.common.movementTotal, 5);
    });
  });

  describe('Parse MPEG-4 files (.m4a)', () => {
    for (const [sourceId, valueType] of [
      ['©day', 'string'],
      ['tmpo', 'number'],
      ['covr', 'pictures']
    ]) {
      it(`exposes ${valueType} data atoms under the typed date identifier`, async () => {
        const input = await fs.promises.readFile(path.join(mp4Samples, 'id4.m4a'));
        const original = await mm.parseBuffer(input, 'audio/mp4');
        const edited = Buffer.from(input);
        const at = edited.indexOf(Buffer.from(sourceId, 'latin1'));
        assert.isAtLeast(at, 4);
        assert.strictEqual(edited.toString('latin1', at + 8, at + 12), 'data');
        // Rename only the ilst item, retaining its data type, payload, audio and chunk offsets.
        edited.write('date', at, 'latin1');

        const metadata = await mm.parseBuffer(edited, 'audio/mp4');
        const dates = metadata.nativeTyped.iTunes?.date;
        expectTypeOf(dates).toEqualTypeOf<(string | number | mm.IPicture)[] | undefined>();
        assert.isDefined(dates);
        assert.isNotEmpty(dates);
        assert.deepEqual(dates, original.nativeTyped.iTunes?.[sourceId]);
        assert.deepEqual(dates, mm.orderTags(metadata.native.iTunes).date);
        assert.strictEqual(metadata.format.codec, original.format.codec);
        assert.strictEqual(metadata.format.duration, original.format.duration);
      });
    }

    function checkFormat(format: mm.IFormat) {
      assert.deepEqual(format.lossless, false);
      assert.deepEqual(format.container, 'M4A/isom/iso2', 'container');
      assert.deepEqual(format.codec, 'MPEG-4/AAC', 'codec');
      assert.deepEqual(format.numberOfChannels, 2, 'format.numberOfChannels');
      assert.deepEqual(format.sampleRate, 44100, 'format.sampleRate');
      assert.deepEqual(format.tagTypes, ['iTunes'], 'format.tagTypes');
      assert.approximately(format.duration!, 2.206, 1 / 500, 'format.duration');
      assert.deepEqual(format.bitsPerSample, 16, 'format.bitsPerSample');
      assert.approximately(format.bitrate!, 148000, 500, 'Calculate bit-rate');
      assert.deepEqual(format.hasAudio, true, 'format.hasAudio');
      assert.deepEqual(format.hasVideo, false, 'format.hasVideo');
    }

    function checkCommon(common: mm.ICommonTagsResult) {
      assert.strictEqual(common.title, 'Voodoo People (Pendulum Remix)', 'title');
      assert.strictEqual(common.artist, 'The Prodigy', 'artist');
      assert.strictEqual(common.albumArtist, 'Pendulum', 'albumArtist');
      assert.strictEqual(common.album, 'Voodoo People', 'album');
      assert.strictEqual(common.year, 2005, 'year');
      assert.strictEqual(common.trackNumber, 1, 'track no');
      assert.strictEqual(common.trackTotal, 12, 'track of');
      assert.strictEqual(common.discNumber, 1, 'disk no');
      assert.strictEqual(common.discTotal, 1, 'disk of');
      assert.strictEqual(common.genres![0], 'Electronic', 'genres');
      assert.strictEqual(common.picture![0].format, 'image/jpeg', 'picture 0 format');
      assert.strictEqual(common.picture![0].data.length, 196450, 'picture 0 length');
      assert.strictEqual(common.picture![1].format, 'image/jpeg', 'picture 1 format');
      assert.strictEqual(common.picture![1].data.length, 196450, 'picture 1 length');
    }

    function checkNativeTags(native: mm.INativeTagDict) {
      assert.ok(native, 'Native m4a tags should be present');

      assert.deepEqual(native.trkn, ['1/12'], 'm4a.trkn');
      assert.deepEqual(native.disk, ['1/1'], 'm4a.disk');
      assert.deepEqual(native.tmpo, [0], 'm4a.tmpo');
      assert.deepEqual(native.gnre, ['Electronic'], 'm4a.gnre');
      assert.deepEqual(native.stik, [1], 'm4a.stik');
      assert.deepEqual(native['©alb'], ['Voodoo People'], 'm4a.©alb');
      assert.deepEqual(native.aART, ['Pendulum'], 'm4a.aART');
      assert.deepEqual(native['©ART'], ['The Prodigy'], 'm4a.©ART');
      assert.deepEqual(native['©cmt'], ['(Pendulum Remix)'], 'm4a.©cmt');
      assert.deepEqual(native['©wrt'], ['Liam Howlett'], 'm4a.©wrt');
      assert.deepEqual(
        native['----:com.apple.iTunes:iTunNORM'],
        [' 0000120A 00001299 00007365 0000712F 0002D88B 0002D88B 00007F2B 00007F2C 0003C770 0001F5C7'],
        'm4a.----:com.apple.iTunes:iTunNORM'
      );
      assert.deepEqual(native['©nam'], ['Voodoo People (Pendulum Remix)'], 'm4a.©nam');
      assert.deepEqual(native['©too'], ['Lavf52.36.0'], 'm4a.©too');
      assert.deepEqual(native['©day'], ['2005'], 'm4a.@day');

      // Check album art
      assert.isDefined(native.covr);
      assert.strictEqual((native.covr[0] as mm.IPicture).format, 'image/jpeg', 'm4a.covr.format');
      assert.strictEqual((native.covr[0] as mm.IPicture).data.length, 196450, 'm4a.covr.data.length');
    }

    Parsers.forEach(parser => {
      it(parser.description, async context => {
        const filePath = path.join(mp4Samples, 'id4.m4a');

        const { native, format, common } = await parser.parse(() => context.skip(), filePath, 'audio/mp4');
        assert.ok(native, 'Native m4a tags should be present');

        checkFormat(format);
        checkCommon(common);
        checkNativeTags(mm.orderTags(native.iTunes));
      });
    });

    // Known-size Web Streams are covered by Parsers above. Omitting size models
    // an HTTP response without Content-Length, without relying on a remote host.
    for (const [description, makeStream] of [
      ['byte', makeByteReadableStreamFromFile],
      ['default', makeDefaultReadableStreamFromFile]
    ] as const) {
      it(`parseWebStream from ${description} ReadableStream without file size`, async () => {
        const { stream } = await makeStream(path.join(mp4Samples, 'id4.m4a'));
        try {
          const { native, format, common } = await mm.parseWebStream(stream, { mimeType: 'audio/mp4' });
          checkFormat(format);
          checkCommon(common);
          checkNativeTags(mm.orderTags(native.iTunes));
        } finally {
          await stream.cancel();
        }
      });
    }
  });

  /**
   * Ref: https://github.com/Borewit/music-metadata/issues/74
   */
  describe('should decode 8-byte unsigned integer', () => {
    Parsers.forEach(parser => {
      it(parser.description, async context => {
        const filePath = path.join(mp4Samples, 'issue-74.m4a');

        const { format, common, native } = await parser.parse(() => context.skip(), filePath, 'audio/mp4');

        assert.deepEqual(format.container, 'isom/iso2/mp41', 'format.container');
        assert.deepEqual(format.codec, 'MPEG-4/AAC', 'format.codec');
        assert.deepEqual(format.numberOfChannels, 2, 'format.numberOfChannels');
        assert.deepEqual(format.sampleRate, 44100, 'format.sampleRate');
        assert.deepEqual(format.bitsPerSample, 16, 'format.bitsPerSample');
        assert.deepEqual(format.hasAudio, true, 'format.hasAudio');
        assert.deepEqual(format.hasVideo, false, 'format.hasVideo');

        assert.isDefined(native.iTunes, 'Native m4a tags should be present');
        assert.isAtLeast(native.iTunes.length, 1);

        assert.deepEqual(common.album, "Live at Tom's Bullpen in Dover, DE (2016-04-30)");
        assert.deepEqual(common.albumArtist, "They Say We're Sinking");
        assert.deepEqual(common.comments, [
          { text: 'youtube rip\r\nSource: https://www.youtube.com/playlist?list=PLZ4QPxwBgg9TfsFVAArOBfuve_0e7zQaV' }
        ]);
      });
    });
  });

  /**
   * Ref: https://github.com/Borewit/music-metadata/issues/79
   */
  describe('should be able to extract the composer and artist', () => {
    Parsers.forEach(parser => {
      it(parser.description, async context => {
        const filePath = path.join(mp4Samples, 'issue-79.m4a');

        const { common, format } = await parser.parse(() => context.skip(), filePath, 'audio/mp4');

        assert.deepEqual(format.container, 'M4A/mp42/isom', 'format.container');
        assert.deepEqual(format.codec, 'MPEG-4/AAC', 'format.codec');
        assert.deepEqual(format.numberOfChannels, 2, 'format.numberOfChannels');
        assert.deepEqual(format.sampleRate, 44100, 'format.sampleRate');
        assert.deepEqual(format.bitsPerSample, 16, 'format.bitsPerSample');
        assert.deepEqual(format.hasAudio, true, 'format.hasAudio');
        assert.deepEqual(format.hasVideo, false, 'format.hasVideo');

        assert.strictEqual(common.title, 'Uprising');
        assert.deepEqual(common.composers, ['Muse']);
        assert.strictEqual(common.artist, 'Muse');
        assert.isUndefined(common.artists, 'a display credit is not an artist list');
        assert.deepEqual(common.genres, ['Rock']);
        assert.strictEqual(common.date, '2009');
        assert.strictEqual(common.encodedBy, 'iTunes 8.2.0.23, QuickTime 7.6.2');
        assert.deepEqual(common.discNumber, 1);
        assert.deepEqual(common.trackNumber, 1);
      });
    });
  });

  describe('Sample-size aggregation', () => {
    function variableTable(count: number): Buffer {
      const payload = Buffer.alloc(12 + count * 4);
      payload.writeUInt32BE(count, 8);
      for (let index = 0; index < count; ++index) {
        payload.writeUInt32BE(index % 3, 12 + index * 4);
      }
      return payload;
    }

    it('rejects a truncated sample-size header before reading its fields', () => {
      const payload = Buffer.alloc(11);
      assert.throws(() => new StszAtom(payload.length).get(payload, 0), Mp4ContentError, 'Invalid stsz payload length');
    });

    it('sums a large table without retaining individual sample sizes', () => {
      const payload = variableTable(300_000);
      const table = new StszAtom(payload.length).get(payload, 0);
      assert.strictEqual(table.totalSize, 300_000);
      assert.strictEqual(table.numberOfEntries, 300_000);
      assert.isEmpty(table.entries);
    });

    it('keeps only the chapter prefix while summing the entire table at a nonzero offset', () => {
      const payload = variableTable(300_000);
      const table = new StszAtom(payload.length, 1000).get(Buffer.concat([Buffer.alloc(7), payload]), 7);
      assert.strictEqual(table.totalSize, 300_000);
      assert.deepEqual(
        table.entries,
        Array.from({ length: 1000 }, (_, index) => index % 3)
      );
    });

    it('retains exactly the requested prefix while summing the entire table', () => {
      const payload = variableTable(3);
      const table = new StszAtom(payload.length, 2).get(payload, 0);
      assert.deepEqual(table.entries, [0, 1]);
      assert.strictEqual(table.totalSize, 3);
    });

    it('leaves the total unknown when variable sample sizes are omitted', () => {
      const payload = Buffer.alloc(12);
      payload.writeUInt32BE(25, 8);
      const table = new StszAtom(payload.length).get(payload, 0);
      assert.isUndefined(table.totalSize);
      assert.strictEqual(table.numberOfEntries, 25);
      assert.isEmpty(table.entries);
    });

    it('calculates a constant-size total without expanding the sample count', () => {
      const payload = Buffer.alloc(12);
      payload.writeUInt32BE(500, 4);
      payload.writeUInt32BE(0xffffffff, 8);
      const table = new StszAtom(payload.length).get(payload, 0);
      assert.strictEqual(table.totalSize, 500 * 0xffffffff);
      assert.isEmpty(table.entries);
    });

    for (const delta of [-4, 4]) {
      it(`rejects a declared size table with ${delta} extra bytes in summary mode`, () => {
        const payload = variableTable(3);
        const malformed = Buffer.concat([payload, Buffer.alloc(4)]).subarray(0, payload.length + delta);
        assert.throws(
          () => new StszAtom(malformed.length).get(malformed, 0),
          Mp4ContentError,
          'mismatch number-of-entries with remaining atom-length'
        );
      });
    }
  });

  describe('Parse MPEG-4 Audio Book files (.m4b)', () => {
    describe('Audiobook metadata (issue #127)', () => {
      Parsers.forEach(parser => {
        it(parser.description, async context => {
          const filePath = path.join(mp4Samples, 'issue-127.m4b');

          const { common, format, native } = await parser.parse(() => context.skip(), filePath, 'audio/mp4');

          assert.deepEqual(format.container, 'M4A/3gp5/isom', 'format.container');
          assert.deepEqual(format.codec, 'MPEG-4/AAC', 'format.codec');
          assert.deepEqual(format.hasAudio, true, 'format.hasAudio');
          assert.deepEqual(format.hasVideo, false, 'format.hasVideo');
          assert.approximately(format.bitrate, 62953.9117244667, 0.000001);
          assert.approximately(format.duration, 15726.689523809524, 0.000001);

          assert.strictEqual(common.title, 'GloriesIreland00-12_librivox');
          assert.strictEqual(common.artist, 'Joseph Dunn');
          assert.isUndefined(common.artists, 'a display credit is not an artist list');
          assert.deepEqual(common.genres, ['Audiobook']);
          assert.strictEqual(common.encodedBy, 'Chapter and Verse V 1.5');
          assert.deepEqual(common.discNumber, undefined);
          assert.deepEqual(common.trackNumber, 1);
          assert.deepEqual(common.comments, [{ text: 'https://archive.org/details/glories_of_ireland_1801_librivox' }]);

          const iTunes = mm.orderTags(native.iTunes);
          assert.deepEqual(iTunes.stik, [2], 'iTunes.stik = 2 = Audiobook'); // Ref: http://www.zoyinc.com/?p=1004
        });
      });
    });
  });

  describe('Parse MPEG-4 Video (.mp4)', () => {
    describe('Parse TV episode', () => {
      Parsers.forEach(parser => {
        it(parser.description, async context => {
          const filePath = path.join(mp4Samples, 'Mr. Pickles S02E07 My Dear Boy.mp4');

          const { common, format, native } = await parser.parse(() => context.skip(), filePath, 'video/mp4');

          assert.deepEqual(format.container, 'mp42/isom', 'format.container');
          assert.deepEqual(format.codec, 'MPEG-4/AAC+AC-3+CEA-608', 'format.codec');
          assert.deepEqual(format.hasAudio, true, 'format.hasAudio');
          assert.deepEqual(format.hasVideo, true, 'format.hasVideo');

          assert.deepEqual(common.title, 'My Dear Boy');
          assert.deepEqual(common.tvEpisode, 7);
          assert.deepEqual(common.tvEpisodeId, '017');
          assert.deepEqual(common.tvSeason, 2);
          assert.deepEqual(common.tvShow, 'Mr. Pickles');

          assert.strictEqual(common.artist, 'Mr. Pickles');
          assert.isUndefined(common.artists, 'a display credit is not an artist list');
          assert.deepEqual(common.albumArtist, 'Mr. Pickles');
          assert.deepEqual(common.copyright, '© & TM - Cartoon Network - 2016');

          const iTunes = mm.orderTags(native.iTunes);
          assert.deepEqual(iTunes.stik, [10], 'iTunes.stik = 10 = TV Show'); // Ref: http://www.zoyinc.com/?p=1004
        });
      });
    });
  });

  describe('Parse Apple’s QuickTime File Format', () => {
    Parsers.forEach(parser => {
      it(parser.description, async context => {
        const filePath = path.join(mp4Samples, 'sample_640x360.mov');
        const { format } = await parser.parse(() => context.skip(), filePath, 'video/quicktime');
        assert.strictEqual(format.container, 'qt');
      });
    });
  });

  describe('should support extended atom header', () => {
    Parsers.forEach(parser => {
      it(parser.description, async context => {
        const filePath = path.join(mp4Samples, 'issue-133.m4a');

        const { format } = await parser.parse(() => context.skip(), filePath, 'video/mp4');
        assert.deepEqual(format.container, 'M4A/mp42/isom', 'format.container');
        assert.deepEqual(format.codec, 'MPEG-4/AAC', 'format.codec');
        assert.deepEqual(format.hasAudio, true, 'format.hasAudio');
        assert.deepEqual(format.hasVideo, false, 'format.hasVideo');
      });
    });
  });

  describe("Handle dashed atom-ID's", () => {
    Parsers.forEach(parser => {
      it(parser.description, async context => {
        const filePath = path.join(mp4Samples, 'issue-151.m4a');

        const { format, common } = await parser.parse(() => context.skip(), filePath, 'video/mp4');
        assert.deepEqual(format.container, 'mp42/isom', 'format.container');
        assert.deepEqual(format.codec, 'MPEG-4/AAC+MP4S', 'format.codec');
        assert.deepEqual(format.hasAudio, true, 'format.hasAudio');
        assert.deepEqual(format.hasVideo, false, 'format.hasVideo');

        assert.deepEqual(common.album, 'We Don`t Need to Whisper');
        assert.deepEqual(common.albumArtist, 'Angels and Airwaves');
        assert.strictEqual(common.artist, 'Angels and Airwaves');
        assert.isUndefined(common.artists, 'a display credit is not an artist list');
        assert.strictEqual(common.bpm, 89);
        assert.deepEqual(common.genres, ['Rock']);
        assert.strictEqual(common.title, 'Distraction');
      });
    });
  });

  describe('Parse Trumpsta (Djuro Remix)', () => {
    Parsers.forEach(parser => {
      it(parser.description, async context => {
        const filePath = path.join(mp4Samples, '01. Trumpsta (Djuro Remix).m4a');

        const { format, common } = await parser.parse(() => context.skip(), filePath, 'audio/m4a');

        assert.deepEqual(format.container, 'M4A/mp42/isom', 'format.container');
        assert.deepEqual(format.codec, 'MPEG-4/AAC', 'format.codec');
        assert.deepEqual(format.hasAudio, true, 'format.hasAudio');
        assert.deepEqual(format.hasVideo, false, 'format.hasVideo');

        assert.deepEqual(common.album, 'Trumpsta (Remixes)');
        assert.deepEqual(common.albumArtist, 'Contiez');
        assert.strictEqual(common.artist, 'Contiez');
        assert.isUndefined(common.artists, 'a display credit is not an artist list');
        assert.strictEqual(common.title, 'Trumpsta (Djuro Remix)');
      });
    });
  });

  /**
   * Related issue: https://github.com/Borewit/music-metadata/issues/318
   */
  it('Be able to handle garbage behind mdat root atom', async () => {
    /**
     * Sample file with 1024 zeroes appended
     */
    const m4aFile = path.join(mp4Samples, 'issue-318.m4a');

    const metadata = await mm.parseFile(m4aFile);
    const { format, common, quality } = metadata;
    assert.strictEqual(format.container, 'M4A/mp42/isom', 'format.container');
    assert.strictEqual(format.codec, 'MPEG-4/AAC', 'format.codec');
    assert.deepEqual(format.numberOfChannels, 2, 'format.numberOfChannels');
    assert.deepEqual(format.sampleRate, 44100, 'format.sampleRate');
    assert.deepEqual(format.bitsPerSample, 16, 'format.bitsPerSample');
    assert.deepEqual(format.tagTypes, ['iTunes'], 'format.tagTypes');
    assert.deepEqual(format.hasAudio, true, 'format.hasAudio');
    assert.deepEqual(format.hasVideo, false, 'format.hasVideo');

    assert.strictEqual(common.artist, 'Tool', 'common.artist');
    assert.strictEqual(common.title, 'Fear Inoculum', 'common.title');

    assert.includeDeepMembers(
      quality.warnings,
      [{ message: 'Error at offset=117501: box.id=0' }],
      'check for warning regarding box.id=0'
    );
  });

  // https://github.com/Borewit/music-metadata/issues/387
  it('Handle box.id = 0000', async () => {
    const { format, common } = await mm.parseFile(path.join(mp4Samples, 'issue-387.m4a'));
    assert.strictEqual(format.container, 'M4A/mp42/isom', 'format.container');
    assert.strictEqual(format.codec, 'MPEG-4/AAC', 'format.codec');
    assert.approximately(format.duration!, 224.00290249433107, 1 / 200, 'format.duration');
    assert.approximately(format.sampleRate!, 44100, 1 / 200, 'format.sampleRate');
    assert.deepEqual(format.hasAudio, true, 'format.hasAudio');
    assert.deepEqual(format.hasVideo, false, 'format.hasVideo');

    assert.strictEqual(common.artist, 'Chris Brown', 'common.artist');
    assert.strictEqual(common.title, 'Look At Me Now', 'common.title');
    assert.strictEqual(common.album, 'Look At Me Now (feat. Lil Wayne & Busta Rhymes) - Single', 'common.album');
  });

  it('Extract creation and modified time', async () => {
    const filePath = path.join(mp4Samples, 'Apple  voice memo.m4a');

    const { format, native } = await mm.parseFile(filePath);

    assert.strictEqual(format.numberOfChannels, 1, 'format.numberOfChannels');

    assert.strictEqual(format.container, 'M4A/isom/mp42', 'format.container');
    assert.strictEqual(format.codec, 'MPEG-4/AAC', 'format.codec');
    assert.approximately(format.duration!, 1.024, 1 / 2000, 'format.duration');
    assert.strictEqual(format.sampleRate, 48000, 'format.sampleRate');
    assert.deepEqual(format.hasAudio, true, 'format.hasAudio');
    assert.deepEqual(format.hasVideo, false, 'format.hasVideo');

    assert.strictEqual(format.creationTime!.toISOString(), '2021-01-02T17:42:46.000Z', 'format.creationTime');
    assert.strictEqual(format.modificationTime!.toISOString(), '2021-01-02T17:43:25.000Z', 'format.modificationTime');

    const iTunes = mm.orderTags(native.iTunes);
    assert.strictEqual(iTunes.date[0], '2021-01-02T17:42:05Z', 'moov.udta.date');
  });

  // https://github.com/Borewit/music-metadata/issues/744
  it('Select the audio track from mp4', async () => {
    const filePath = path.join(mp4Samples, 'issue-744.mp4');

    const { format } = await mm.parseFile(filePath);

    assert.strictEqual(format.container, 'isom/iso2/mp41', 'format.container');
    assert.strictEqual(format.codec, 'MPEG-4/AAC', 'format.codec');
    assert.strictEqual(format.numberOfChannels, 2, 'format.numberOfChannels');
    assert.strictEqual(format.sampleRate, 44100, 'format.sampleRate');
    assert.strictEqual(format.bitsPerSample, 16, 'format.bitsPerSample');
    assert.approximately(format.duration!, 360.8, 1 / 20, 'format.duration');
    assert.deepEqual(format.hasAudio, true, 'format.hasAudio');
    assert.deepEqual(format.hasVideo, true, 'format.hasVideo');
  });

  // https://github.com/Borewit/music-metadata/issues/749
  it('Handle 0 length box', async () => {
    const filePath = path.join(mp4Samples, 'issue-749.m4a');

    // The stripped fixture is missing the last 16 bytes declared by moov/udta/meta.
    // Reject that truncation, then restore the tail to exercise its size-zero final box.
    await rejects(mm.parseFile(filePath), /exceeds remaining bytes/);
    const buffer = Buffer.concat([fs.readFileSync(filePath), Buffer.alloc(16)]);
    const { format, common } = await mm.parseBuffer(buffer, 'audio/mp4');

    assert.strictEqual(format.container, 'M4A/mp42/isom', 'format.container');
    assert.strictEqual(format.codec, 'MPEG-4/AAC', 'format.codec');
    assert.strictEqual(format.numberOfChannels, 2, 'format.numberOfChannels');
    assert.strictEqual(format.sampleRate, 48000, 'format.sampleRate');
    assert.strictEqual(format.bitsPerSample, 16, 'format.bitsPerSample');
    assert.approximately(format.duration!, 1563.16, 1 / 200, 'format.duration');
    assert.deepEqual(format.hasAudio, true, 'format.hasAudio');
    assert.deepEqual(format.hasVideo, false, 'format.hasVideo');

    assert.strictEqual(common.title, 'S2E32 : Audio', 'common.title');
  });

  it('moov.udta.meta.ilst.rate mapping', async () => {
    const filePath = path.join(samplePath, 'mp4', 'rating', 'testcase.m4a');
    const { format, common } = await mm.parseFile(filePath);

    assert.deepEqual(format.hasAudio, true, 'format.hasAudio');
    assert.deepEqual(format.hasVideo, false, 'format.hasVideo');

    assert.isDefined(common.rating, 'Expect rating property to be present');
    assert.equal(common.rating[0].rating, 0.8, 'rating score of 80%');
    assert.equal(mm.ratingToStars(common.rating[0].rating), 4, 'rating conversion');
  });

  describe('edit list', () => {
    const durations = async (sample: string) => {
      const { format } = await mm.parseFile(path.join(mp4Samples, sample));
      return format.trackInfo.map(track => track.duration);
    };

    it('applies a trimmed start to the track durations', async () => {
      // 3 seconds of video and 2 seconds of audio, of which the first second is cut off without re-encoding
      const { format } = await mm.parseFile(path.join(mp4Samples, 'trimmed-start.mp4'));
      const [video, audio] = format.trackInfo;

      assert.strictEqual(video.duration, 2, 'duration of the video track');
      assert.strictEqual(audio.duration, 1, 'duration of the audio track');
      assert.strictEqual(format.containerDuration, 2, 'format.containerDuration');
      // All samples are still in the file: frame rate and bitrate are those of the media
      assert.strictEqual(video.video?.frameRate, 5, 'frame rate of the video track');
      assert.approximately(video.bitrate ?? 0, 4771, 1, 'bitrate of the video track');
      assert.approximately(audio.bitrate ?? 0, 17324, 1, 'bitrate of the audio track');
    });

    it('leaves out the encoder delay of an AAC track', async () => {
      // As FFprobe reports; the media hold 10.046 and 0.168 seconds
      assert.deepEqual((await durations('quicktime-chapters.m4b')).slice(0, 1), [10]);
      assert.deepEqual((await durations('mp4-audio.mp4')).slice(0, 1), [0.04]);
    });
  });

  it('keeps the tags of a track with that track', async () => {
    // The chapter track holds two comments of its own: 'Chapter 1' and 'Chapter 10'
    const filePath = path.join(mp4Samples, 'chapter-track-comments.m4b');
    const { common, native, format } = await mm.parseFile(filePath, { includeChapters: true });

    assert.deepEqual(
      format.trackInfo.map(track => track.tags),
      [
        undefined,
        [
          { id: '©cmt', value: 'Chapter 1' },
          { id: '©cmt', value: 'Chapter 10' }
        ]
      ],
      'tags of the audio track and of the chapter track'
    );

    assert.deepEqual(common.comments, [{ text: 'Blurb' }], 'common.comments');
    assert.deepEqual(
      native.iTunes.filter(tag => tag.id === '©cmt'),
      [{ id: '©cmt', value: 'Blurb' }],
      'native comments'
    );
    assert.deepEqual(
      common.chapters?.map(chapter => chapter.title),
      ['Chapter 1', 'Chapter 10'],
      'chapter titles'
    );
  });

  it("'stsd' atom: Handle empty sample entry description", async () => {
    const filePath = path.join(mp4Samples, 'frag_bunny.mp4');
    const { format, common } = await mm.parseFile(filePath);

    assert.strictEqual(format.container, 'mp42/avc1/iso5', 'format.container');
    assert.strictEqual(format.codec, 'MPEG-4/AAC', 'format.codec');
    assert.deepEqual(format.hasAudio, true, 'format.hasAudio');
    assert.deepEqual(format.hasVideo, true, 'format.hasVideo');
    assert.approximately(format.duration!, 60.13968253968254, 1 / 1000000, 'format.duration');

    assert.strictEqual(common.title, undefined, 'common.title');
  });

  it('should be able handle fragmented duration', async () => {
    const filePath = path.join(mp4Samples, 'fragmented-duration.mp4');
    const { format } = await mm.parseFile(filePath, { duration: true });

    assert.strictEqual(format.container, 'isom/iso6/iso2/avc1/mp41', 'format.container');
    assert.strictEqual(format.codec, 'MPEG-4/AAC', 'format.codec');
    assert.approximately(format.duration!, 96.98331065759638, 1 / 1000000, 'format.duration');
    assert.strictEqual(format.hasAudio, true, 'format.hasAudio');
    assert.strictEqual(format.hasVideo, true, 'format.hasVideo');
    assert.approximately(format.bitrate!, 127947, 1 / 2, 'format.bitrate');
  });

  describe('fragment random access index (mfra)', () => {
    const fragmentedDuration = path.join(mp4Samples, 'fragmented-duration.mp4');
    const durations = ({ format }: mm.IAudioMetadata) => ({
      duration: format.duration,
      containerDuration: format.containerDuration,
      tracks: format.trackInfo.map(track => track.duration)
    });

    describe.each([
      'frag_bunny.mp4',
      'fragmented-duration.mp4',
      'fragmented-empty-moov.mp4',
      'fragmented-moov-samples.mp4',
      'fragmented-base-data-offset.m4a',
      'fragmented-sidx.m4a'
    ])('gives the durations of %s, as visiting every fragment does', fileName => {
      const filePath = path.join(mp4Samples, fileName);

      for (const parser of Parsers) {
        it(parser.description, async context => {
          const expected = await mm.parseFile(filePath, { duration: true });
          const actual = await parser.parse(() => context.skip(), filePath, 'video/mp4');
          assert.isNumber(actual.format.duration);
          assert.deepEqual(durations(actual), durations(expected));
        });
      }
    });

    for (const parser of Parsers) {
      it(`skips fragments only when the input can be read at any position: ${parser.description}`, async context => {
        const { format } = await parser.parse(() => context.skip(), fragmentedDuration, 'video/mp4');
        const video = format.trackInfo.find(track => track.type === mm.TrackType.video);
        if (parser.randomRead) {
          // The sizes and the number of samples of the skipped fragments are not known
          assert.isUndefined(format.bitrate, 'format.bitrate');
          assert.isUndefined(video?.bitrate, 'bitrate of the video track');
          assert.isUndefined(video?.video?.frameRate, 'frame rate');
        } else {
          assert.approximately(format.bitrate as number, 127947, 1, 'format.bitrate');
          assert.approximately(video?.bitrate as number, 1323242, 1, 'bitrate of the video track');
          assert.strictEqual(video?.video?.frameRate, 25, 'frame rate');
        }
        assert.approximately(format.overallBitrate as number, 1453278, 1, 'format.overallBitrate');
      });
    }

    it('reads a fraction of the movie fragments', async () => {
      const data = fs.readFileSync(path.join(mp4Samples, 'frag_bunny.mp4'));
      const countFragments = async (options: mm.IOptions) => {
        let fragments = 0;
        const tokenizer = fromBuffer(data);
        const readBuffer = tokenizer.readBuffer.bind(tokenizer);
        tokenizer.readBuffer = async (buffer, readOptions) => {
          const bytesRead = await readBuffer(buffer, readOptions);
          if (bytesRead === 8 && Buffer.from(buffer.subarray(4, 8)).toString('latin1') === 'moof') {
            ++fragments;
          }
          return bytesRead;
        };
        await mm.parseFromTokenizer(tokenizer, options);
        return fragments;
      };
      assert.strictEqual(await countFragments({ duration: true }), 93, 'every fragment');
      assert.isAtMost(await countFragments({}), 12, 'the first and the last fragments');
    });

    it('visits the skipped fragments when a track does not appear after them', async () => {
      // The audio track of this file is in the first fragment only
      const { format } = await mm.parseFile(path.join(mp4Samples, 'fragmented-moov-samples.mp4'));
      assert.approximately(format.bitrate as number, 33730, 1, 'format.bitrate');
      assert.approximately(format.duration as number, 1.04644, 1e-5, 'format.duration');
      assert.approximately(format.containerDuration as number, 2.046484, 1e-5, 'format.containerDuration');
    });

    describe('visits every fragment when a fragment after the skipped ones has no decode time', () => {
      // Such a fragment continues the timing of the fragment before
      it.each(['frag_bunny.mp4', 'fragmented-duration.mp4', 'fragmented-moov-samples.mp4'])('%s', async fileName => {
        const data = fs.readFileSync(path.join(mp4Samples, fileName));
        const lastFragment = data.lastIndexOf('moof') - 4;
        const end = lastFragment + data.readUInt32BE(lastFragment);
        for (let offset = data.indexOf('tfdt', lastFragment); offset !== -1 && offset < end; ) {
          data.write('free', offset, 'latin1');
          offset = data.indexOf('tfdt', offset + 4);
        }
        const expected = await mm.parseBuffer(data, 'video/mp4', { duration: true });
        const actual = await mm.parseBuffer(data, 'video/mp4');
        assert.isNumber(actual.format.duration);
        assert.deepEqual(durations(actual), durations(expected));
        assert.strictEqual(actual.format.bitrate, expected.format.bitrate, 'format.bitrate');
      });
    });

    describe('visits every fragment when the index cannot be used', () => {
      const original = fs.readFileSync(fragmentedDuration);
      const indexOffset = original.length - original.readUInt32BE(original.length - 4);

      const cases: [name: string, change: (data: Buffer) => void][] = [
        ['the size in mfro does not lead to mfra', data => data.writeUInt32BE(100, data.length - 4)],
        ['mfro is missing', data => data.write('free', data.length - 12, 'latin1')],
        [
          'mfra holds no tfra',
          data => {
            for (
              let offset = data.indexOf('tfra', indexOffset);
              offset !== -1;
              offset = data.indexOf('tfra', offset + 4)
            ) {
              data.write('free', offset, 'latin1');
            }
          }
        ],
        [
          'an entry does not point to a movie fragment',
          data => {
            // The last entry of the last tfra, version 1: time and moof offset of 8 bytes, 3 numbers of 1 byte
            const entry = data.length - 16 - 19;
            data.writeBigUInt64BE(2000000n, entry + 8); // Within the media data
          }
        ],
        [
          'an entry points to what looks like a movie fragment, within the media data after the first fragment',
          data => {
            const firstFragment = data.indexOf('moof') - 4;
            const target = firstFragment + data.readUInt32BE(firstFragment) + 16;
            data.writeUInt32BE(4, target);
            data.write('moof', target + 4, 'latin1');
            data.writeBigUInt64BE(BigInt(target), data.length - 16 - 19 + 8);
          }
        ],
        [
          'an entry points to what looks like a movie fragment, within the media data after the second fragment',
          data => {
            const firstFragment = data.indexOf('moof') - 4;
            const mediaData = firstFragment + data.readUInt32BE(firstFragment);
            const secondFragment = mediaData + data.readUInt32BE(mediaData);
            assert.strictEqual(data.toString('latin1', secondFragment + 4, secondFragment + 8), 'moof');
            const target = secondFragment + data.readUInt32BE(secondFragment) + 16;
            data.writeUInt32BE(4, target);
            data.write('moof', target + 4, 'latin1');
            data.writeBigUInt64BE(BigInt(target), data.length - 16 - 19 + 8);
          }
        ]
      ];

      it.each(cases)('%s', async (_name, change) => {
        const data = Buffer.from(original);
        change(data);
        const { format } = await mm.parseBuffer(data, 'video/mp4');
        assert.approximately(format.bitrate as number, 127947, 1, 'format.bitrate');
        assert.approximately(format.duration as number, 96.98331065759638, 1e-6, 'format.duration');
      });
    });
  });

  describe('returns video metadata and overall bitrate for fragmented-duration.mp4 (#2701)', () => {
    Parsers.forEach(parser => {
      it(parser.description, async context => {
        const { format } = await parser.parse(
          () => context.skip(),
          path.join(mp4Samples, 'fragmented-duration.mp4'),
          'video/mp4',
          { duration: true }
        );
        const video = format.trackInfo.find(track => track.type === mm.TrackType.video);
        assert.approximately(video.duration, 96.88, 1e-6);
        assert.approximately(video.bitrate, 1323242, 1);
        assert.deepEqual(video.video, {
          pixelWidth: 720,
          pixelHeight: 1280,
          displayWidth: 720,
          displayHeight: 1280,
          frameRate: 25
        });
        assert.approximately(format.containerDuration, 96.98331065759638, 1e-6);
        assert.approximately(format.overallBitrate, 1453278, 1);
        assert.approximately(format.bitrate, 127947, 1, 'Audio summary bitrate');
      });
    });
  });

  describe('container duration of a fragmented file includes the fragments', () => {
    // 2 s of video and 1 s of audio; the movie header covers only the samples in the movie box
    for (const fileName of ['fragmented-moov-samples.mp4', 'fragmented-empty-moov.mp4']) {
      Parsers.forEach(parser => {
        it(`${fileName}: ${parser.description}`, async context => {
          const { format } = await parser.parse(() => context.skip(), path.join(mp4Samples, fileName), 'video/mp4');
          assert.approximately(format.duration, 1.04644, 1e-5, 'format.duration');
          assert.approximately(format.containerDuration, 2.046484, 1e-5, 'format.containerDuration');
        });
      });
    }
  });

  it('bitrate id4.m4a', async () => {
    const filePath = path.join(mp4Samples, 'id4.m4a');
    const { format } = await mm.parseFile(filePath, { duration: true });

    assert.strictEqual(format.container, 'M4A/isom/iso2', 'format.container');
    assert.strictEqual(format.codec, 'MPEG-4/AAC', 'format.codec');
    assert.strictEqual(format.hasAudio, true, 'format.hasAudio');
    assert.strictEqual(format.hasVideo, false, 'format.hasVideo');
    assert.approximately(format.bitrate!, 147916, 1, 'format.bitrate');
  });

  // https://github.com/Borewit/music-metadata/issues/2672
  it("'tkhd' atom version 1: keep track-id of each track distinct", async () => {
    // Version 1 tkhd atoms have 64-bit creation/modification times; reading the
    // track-id at the version 0 offset yields 0 for every track, making the
    // chapter text track overwrite the audio track.
    const filePath = path.join(mp4Samples, 'issue-2672.m4b');
    const { format } = await mm.parseFile(filePath);

    assert.strictEqual(format.container, 'isom/iso2/mp41', 'format.container');
    assert.strictEqual(format.codec, 'MPEG-4/AAC', 'format.codec');
    assert.strictEqual(format.codecProfile, 'xHE-AAC');
    assert.strictEqual(format.numberOfChannels, 1, 'format.numberOfChannels');
    assert.strictEqual(format.sampleRate, 44100, 'format.sampleRate');
    assert.approximately(format.duration!, 4, 1 / 1000, 'format.duration');
    assert.strictEqual(format.hasAudio, true, 'format.hasAudio');
    assert.strictEqual(format.hasVideo, false, 'format.hasVideo');
  });

  // https://github.com/Borewit/music-metadata/pull/544
  describe('Common tag mappings', () => {
    it('Movement Name', () => {
      const filename = 'mp4/pr-544.m4a';
      const filePath = path.join(samplePath, filename);

      return mm.parseFile(filePath).then(metadata => {
        assert.strictEqual(metadata.common.movement, 'Movement Name', 'metadata.common.movement');
      });
    });

    it('Movement Index', () => {
      const filename = 'mp4/pr-544.m4a';
      const filePath = path.join(samplePath, filename);

      return mm.parseFile(filePath).then(metadata => {
        assert.deepEqual(metadata.common.movementNumber, 1, 'metadata.common.movementNumber');
        assert.deepEqual(metadata.common.movementTotal, 4, 'metadata.common.movementTotal');
      });
    });

    it('Show Movement', () => {
      const filename = 'mp4/pr-544.m4a';
      const filePath = path.join(samplePath, filename);

      return mm.parseFile(filePath).then(metadata => {
        assert.strictEqual(metadata.common.showMovement, true, 'metadata.common.showMovement');
      });
    });

    it('Work', () => {
      const filename = 'mp4/pr-544.m4a';
      const filePath = path.join(samplePath, filename);

      return mm.parseFile(filePath).then(metadata => {
        assert.strictEqual(metadata.common.work, 'Work', 'metadata.common.work');
      });
    });

    it('Podcast', () => {
      const filename = 'mp4/pr-544.m4a';
      const filePath = path.join(samplePath, filename);

      return mm.parseFile(filePath).then(metadata => {
        assert.strictEqual(metadata.common.podcast, true, 'metadata.common.podcast');
      });
    });

    it('Podcast Category', () => {
      const filename = 'mp4/pr-544.m4a';
      const filePath = path.join(samplePath, filename);

      return mm.parseFile(filePath).then(metadata => {
        assert.deepEqual(metadata.common.categories, ['Podcast Category'], 'metadata.common.category');
      });
    });

    it('Podcast Identifier', () => {
      const filename = 'mp4/pr-544.m4a';
      const filePath = path.join(samplePath, filename);

      return mm.parseFile(filePath).then(metadata => {
        assert.strictEqual(metadata.common.podcastId, '1234', 'metadata.common.podcastId');
      });
    });

    it('Podcast Keywords', () => {
      const filename = 'mp4/pr-544.m4a';
      const filePath = path.join(samplePath, filename);

      return mm.parseFile(filePath).then(metadata => {
        assert.deepEqual(metadata.common.keywords, ['Podcast Keywords'], 'metadata.common.keywords');
      });
    });

    it('Podcast Url', () => {
      const filename = 'mp4/pr-544.m4a';
      const filePath = path.join(samplePath, filename);

      return mm.parseFile(filePath).then(metadata => {
        assert.strictEqual(metadata.common.podcastUrl, 'http://podcast.url', 'metadata.common.podcasturl');
      });
    });

    it('Short Description', () => {
      const filename = 'mp4/pr-544.m4a';
      const filePath = path.join(samplePath, filename);

      return mm.parseFile(filePath).then(metadata => {
        assert.deepEqual(metadata.common.description, ['Short Description'], 'metadata.common.subscription');
      });
    });

    it('Long Description', () => {
      const filename = 'mp4/pr-544.m4a';
      const filePath = path.join(samplePath, filename);

      return mm.parseFile(filePath).then(metadata => {
        assert.deepEqual(metadata.common.longDescription, 'Long Description', 'metadata.common.description');
      });
    });

    it('Album Artist Sort', () => {
      const filename = 'mp4/pr-544.m4a';
      const filePath = path.join(samplePath, filename);

      return mm.parseFile(filePath).then(metadata => {
        assert.strictEqual(metadata.common.albumArtistSort, 'Album Artist Sort', 'metadata.common.albumartistsort');
      });
    });

    it('Album Sort', () => {
      const filename = 'mp4/pr-544.m4a';
      const filePath = path.join(samplePath, filename);

      return mm.parseFile(filePath).then(metadata => {
        assert.strictEqual(metadata.common.albumSort, 'Album Sort', 'metadata.common.albumsort');
      });
    });

    it('Artist Sort', () => {
      const filename = 'mp4/pr-544.m4a';
      const filePath = path.join(samplePath, filename);

      return mm.parseFile(filePath).then(metadata => {
        assert.strictEqual(metadata.common.artistSort, 'Artist Sort', 'metadata.common.artistsort');
      });
    });

    it('Composer Sort', () => {
      const filename = 'mp4/pr-544.m4a';
      const filePath = path.join(samplePath, filename);

      return mm.parseFile(filePath).then(metadata => {
        assert.deepEqual(metadata.common.composerSort, 'Composer Sort', 'metadata.common.composersort');
      });
    });

    it('Title Sort', () => {
      const filename = 'mp4/pr-544.m4a';
      const filePath = path.join(samplePath, filename);

      return mm.parseFile(filePath).then(metadata => {
        assert.strictEqual(metadata.common.titleSort, 'Title Sort', 'metadata.common.titlesort');
      });
    });

    it('Copyright', () => {
      const filename = 'mp4/pr-544.m4a';
      const filePath = path.join(samplePath, filename);

      return mm.parseFile(filePath).then(metadata => {
        assert.strictEqual(metadata.common.copyright, 'Copyright', 'metadata.common.copyright');
      });
    });

    it('Compilation', () => {
      const filename = 'mp4/pr-544.m4a';
      const filePath = path.join(samplePath, filename);

      return mm.parseFile(filePath).then(metadata => {
        assert.strictEqual(metadata.common.compilation, true, 'metadata.common.compilation');
      });
    });

    it('Comment', () => {
      const filename = 'mp4/pr-544.m4a';
      const filePath = path.join(samplePath, filename);

      return mm.parseFile(filePath).then(metadata => {
        assert.deepEqual(metadata.common.comments, [{ text: 'Tagged with Mp3tag v3.01' }], 'metadata.common.comment');
      });
    });

    it('Release time', () => {
      const filename = 'mp4/pr-544.m4a';
      const filePath = path.join(samplePath, filename);

      return mm.parseFile(filePath).then(metadata => {
        assert.strictEqual(metadata.common.date, '2020-06-29T00:00:00.000Z', 'metadata.common.date');
        assert.strictEqual(metadata.common.year, 2020, 'metadata.common.year');
      });
    });

    it('iTunes Video Quality', () => {
      const filename = 'mp4/pr-544.m4a';
      const filePath = path.join(samplePath, filename);

      return mm.parseFile(filePath).then(metadata => {
        assert.strictEqual(metadata.common.hdVideo, 2, 'metadata.common.hdVideo');
      });
    });

    it('iTunes Media Type', () => {
      const filename = 'mp4/pr-544.m4a';
      const filePath = path.join(samplePath, filename);

      return mm.parseFile(filePath).then(metadata => {
        assert.strictEqual(metadata.common.stik, 9, 'metadata.common.stik');
      });
    });
  });

  describe('Sample Description (stsd) atom', () => {
    describe('Entry table', () => {
      const textEncoder = new TextEncoder();

      /**
       * A sample entry: 32-bit size, 4-character data format, 6 reserved bytes and the data reference index.
       * A SampleEntry extends Box, so the size covers the size field itself.
       *
       * Ref: ISO/IEC 14496-12, 8.5.2
       */
      function sampleEntry(dataFormat: string, size: number, dataReferenceIndex: number): Uint8Array {
        const entry = new Uint8Array(size);
        const view = new DataView(entry.buffer);
        view.setUint32(0, size);
        entry.set(textEncoder.encode(dataFormat), 4);
        view.setUint16(14, dataReferenceIndex);
        return entry;
      }

      function sampleDescription(...entries: Uint8Array[]): Uint8Array {
        const buf = new Uint8Array(8 + entries.reduce((total, entry) => total + entry.length, 0));
        new DataView(buf.buffer).setUint32(4, entries.length); // entry_count
        let offset = 8;
        for (const entry of entries) {
          buf.set(entry, offset);
          offset += entry.length;
        }
        return buf;
      }

      it('reads a single sample entry', () => {
        const buf = sampleDescription(sampleEntry('mp4a', 36, 1));

        const { header, table } = new StsdAtom(buf.length).get(buf, 0);

        assert.strictEqual(header.numberOfEntries, 1, 'numberOfEntries');
        assert.deepEqual(
          table.map(entry => entry.dataFormat),
          ['mp4a'],
          'dataFormat'
        );
      });

      it('rejects GHSA-f94x-6692-553q without blocking the process', async () => {
        await runIsolatedRegression(
          async (parserUrl: string) => {
            // Keep serialized worker imports independent of the test runner's transforms.
            const importModule = new Function('specifier', 'return import(specifier)');

            const assert: typeof import('node:assert/strict') = (await importModule('node:assert/strict')).default;
            const { parseBuffer, UnexpectedFileContentError } = (await importModule(
              parserUrl
            )) as typeof import('../lib/index.js');
            const buffer = Buffer.from(
              '00000010667479704d34412000000000000000207374736400000000ffffffff000000006d7034610000000000000001',
              'hex'
            );
            await assert.rejects(
              parseBuffer(buffer, { mimeType: 'audio/mp4' }),
              error =>
                error instanceof UnexpectedFileContentError && /Invalid stsd sample entry size: 0/.test(error.message)
            );
          },
          [new URL('../lib/index.js', import.meta.url).href],
          { timeout: 10000, baseUrl: import.meta.url }
        );
      });

      for (const size of [0, 1, 4, 15, 17, 0xffffffff]) {
        it(`rejects a sample entry declaring an invalid size of ${size}`, () => {
          const buf = sampleDescription(sampleEntry('mp4a', 16, 1));
          new DataView(buf.buffer).setUint32(8, size);

          assert.throws(() => new StsdAtom(buf.length).get(buf, 0), Mp4ContentError, 'Invalid stsd sample entry size');
        });
      }

      it('accepts an empty table and a minimum-size sample entry', () => {
        const empty = sampleDescription();
        assert.isEmpty(new StsdAtom(empty.length).get(empty, 0).table);
        const buf = sampleDescription(sampleEntry('mett', 16, 1));
        assert.deepEqual(new StsdAtom(buf.length).get(buf, 0).table, [
          {
            dataFormat: 'mett',
            dataReferenceIndex: 1,
            description: undefined
          }
        ]);
      });

      it('rejects sample descriptions exceeding the table allocation limit', () => {
        const buf = sampleDescription(sampleEntry('mp4a', 16, 1), sampleEntry('mp4a', 16, 1));
        assert.throws(
          () => new StsdAtom(buf.length, 1).get(buf, 0),
          Mp4ContentError,
          'stsd entry count 2 exceeds entry limit 1'
        );
      });

      it('accepts sample description boxes whose total exceeds the per-buffer byte limit', async () => {
        const atom = Buffer.alloc(16);
        atom.writeUInt32BE(atom.length);
        atom.write('stsd', 4);
        const buffer = Buffer.concat(Array.from({ length: 33 }, () => atom));
        await expect(
          new MP4Parser(new MetadataCollector({}), fromBuffer(buffer), { maxMemoryAllocation: 256 }).parse()
        ).resolves.toBeUndefined();
      });

      it('rejects incomplete and over-budget chapter track references', () => {
        assert.throws(
          () => new ChapterTrackReferenceBox(5).get(new Uint8Array(5), 0),
          Mp4ContentError,
          'Invalid chapter track-reference length'
        );
        const payload = Buffer.alloc(8);
        payload.writeUInt32BE(1);
        payload.writeUInt32BE(2, 4);
        assert.deepEqual(new ChapterTrackReferenceBox(8, 2).get(payload, 0), [1, 2]);
        assert.throws(
          () => new ChapterTrackReferenceBox(8, 1).get(payload, 0),
          Mp4ContentError,
          'Chapter track-reference count 2 exceeds entry limit 1'
        );
      });

      for (const stream of [false, true]) {
        it(`rejects ftyp entries above the dedicated structure limit (stream=${stream})`, async () => {
          const count = 5_000_001;
          const atom = Buffer.alloc(8 + count * 4);
          atom.writeUInt32BE(atom.length);
          atom.write('ftyp', 4);
          const parse = stream
            ? mm.parseStream(Readable.from([atom], { objectMode: false }), 'video/mp4')
            : mm.parseBuffer(atom, 'video/mp4');
          await rejects(
            parse,
            error =>
              error instanceof Mp4ContentError &&
              error.message.includes('ftyp entry count 5000001 exceeds entry limit 5000000')
          );
        });
      }

      it('bounds ftyp brand entries before constructing the list', async () => {
        const atom = Buffer.alloc(20);
        atom.writeUInt32BE(atom.length);
        atom.write('ftyp', 4);
        atom.write('isom', 8);
        atom.write('iso2', 16);
        await mm.parseBuffer(atom, 'video/mp4', { maxMetadataEntries: 1 });
        await mm.parseBuffer(atom, 'video/mp4', { maxMetadataEntries: 3 });
      });

      it('rejects an entry count exceeding the available entries', () => {
        const buf = sampleDescription(sampleEntry('mp4a', 16, 1));
        new DataView(buf.buffer).setUint32(4, 0xffffffff);

        assert.throws(() => new StsdAtom(buf.length).get(buf, 0), Mp4ContentError, 'Truncated stsd sample entry');
      });

      it('checks the atom boundary at a nonzero offset, ignoring bytes after the atom', () => {
        const payload = sampleDescription(sampleEntry('mp4a', 36, 1));
        const buf = new Uint8Array(payload.length + 16);
        buf.set(payload, 8);

        assert.lengthOf(new StsdAtom(payload.length).get(buf, 8).table, 1);
        assert.throws(
          () => new StsdAtom(payload.length - 1).get(buf, 8),
          Mp4ContentError,
          'Invalid stsd sample entry size'
        );
      });

      it('rejects a truncated stsd header', () => {
        assert.throws(() => new StsdAtom(7).get(new Uint8Array(8), 0), Mp4ContentError, 'Truncated stsd header');
      });

      it('rejects a truncated sample entry size field', () => {
        const buf = sampleDescription(new Uint8Array(3));
        assert.throws(() => new StsdAtom(buf.length).get(buf, 0), Mp4ContentError, 'Truncated stsd sample entry');
      });

      // Each entry is located from the size of the one before it, so an error in that arithmetic
      // only shows up from the second entry onwards
      it('reads every entry of a table holding more than one, of differing sizes', () => {
        const buf = sampleDescription(
          sampleEntry('mp4a', 36, 1),
          sampleEntry('ac-3', 48, 2),
          sampleEntry('alac', 20, 3)
        );

        const { header, table } = new StsdAtom(buf.length).get(buf, 0);

        assert.strictEqual(header.numberOfEntries, 3, 'numberOfEntries');
        assert.deepEqual(
          table.map(entry => entry.dataFormat),
          ['mp4a', 'ac-3', 'alac'],
          'dataFormat'
        );
        assert.deepEqual(
          table.map(entry => entry.dataReferenceIndex),
          [1, 2, 3],
          'dataReferenceIndex'
        );
      });
    });

    describe('Stream properties', () => {
      const textEncoder = new TextEncoder();
      const timeScale = 44100;

      function concat(...parts: Uint8Array[]): Uint8Array {
        const buf = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
        let offset = 0;
        for (const part of parts) {
          buf.set(part, offset);
          offset += part.length;
        }
        return buf;
      }

      /**
       * Build a box: 32-bit size, 4-character type, then the payload.
       */
      function box(type: string, ...payloads: Uint8Array[]): Uint8Array {
        const header = new Uint8Array(8);
        const body = concat(...payloads);
        new DataView(header.buffer).setUint32(0, header.length + body.length);
        header.set(textEncoder.encode(type), 4);
        return concat(header, body);
      }

      function handlerBox(handlerType: string): Uint8Array {
        const payload = new Uint8Array(24);
        payload.set(textEncoder.encode(handlerType), 8);
        return box('hdlr', payload);
      }

      function trackHeaderBox(trackId: number, spec: ITrackSpec): Uint8Array {
        const payload = new Uint8Array(84);
        const view = new DataView(payload.buffer);
        view.setUint32(12, trackId);
        view.setUint32(20, spec.trackDuration ?? 0);
        view.setUint32(76, (spec.displayWidth ?? 0) * 65536);
        view.setUint32(80, (spec.displayHeight ?? 0) * 65536);
        return box('tkhd', payload);
      }

      function mediaHeaderBox(spec: ITrackSpec): Uint8Array {
        const payload = new Uint8Array(24);
        const view = new DataView(payload.buffer);
        view.setUint32(12, spec.timeScale ?? timeScale);
        view.setUint32(16, spec.duration ?? timeScale); // duration: one second by default
        view.setUint16(20, spec.language ?? 0);
        return box('mdhd', payload);
      }

      function sampleSizeBox(spec: ITrackSpec): Uint8Array {
        const payload = new Uint8Array(12 + (spec.sampleSizes?.length ?? 0) * 4);
        const view = new DataView(payload.buffer);
        view.setUint32(4, spec.fixedSampleSize ?? 0);
        view.setUint32(8, spec.sampleCount ?? spec.sampleSizes?.length ?? 0);
        spec.sampleSizes?.forEach((size, index) => {
          view.setUint32(12 + index * 4, size);
        });
        return box('stsz', payload);
      }

      /**
       * A sample description box holding a single entry of the given size.
       *
       * Ref: ISO/IEC 14496-12, 8.5.2. A SampleEntry is 16 bytes: the box header, 6 reserved bytes and the
       * data reference index. An AudioSampleEntry adds 20 bytes on top, whereas other sample entry classes,
       * such as a MetaDataSampleEntry, may be no larger than the 16-byte base.
       */
      function sampleDescriptionBox(
        dataFormat: string,
        entrySize: number,
        audioLike = false,
        entries = 1,
        spec?: ITrackSpec
      ): Uint8Array {
        const header = new Uint8Array(8);
        new DataView(header.buffer).setUint32(4, entries); // entry_count

        const entry = new Uint8Array(entrySize + (spec?.sampleEntryChildren?.length ?? 0));
        entry.set(spec?.sampleEntryChildren ?? [], entrySize);
        const view = new DataView(entry.buffer);
        view.setUint32(0, entry.length);
        if (spec?.audioVersion !== undefined) {
          view.setUint16(16, spec.audioVersion);
        }
        entry.set(textEncoder.encode(dataFormat), 4);
        view.setUint16(14, 1); // data_reference_index

        if (audioLike) {
          // Populate the bytes an AudioSampleEntry would use, to prove they are not read from a non-audio track
          view.setUint16(24, 2); // channel count
          view.setUint16(26, 16); // sample size
          view.setUint16(32, spec?.audioSampleRate ?? timeScale); // sample rate
        }
        if (spec?.pixelWidth !== undefined && spec.pixelHeight !== undefined) {
          view.setUint16(32, spec.pixelWidth);
          view.setUint16(34, spec.pixelHeight);
        }
        return box('stsd', header, ...Array.from({ length: entries }, () => entry));
      }

      interface ITrackSpec {
        handler: string;
        dataFormat: string;
        entrySize: number;
        audioLike?: boolean;
        audioSampleRate?: number;
        sampleEntryChildren?: Uint8Array;
        audioVersion?: number;
        handlerAfterMinf?: boolean;
        metadataHandler?: string;
        metadataBeforeMedia?: boolean;
        descriptionCount?: number;
        noDescription?: boolean;
        language?: number;
        timeScale?: number;
        duration?: number;
        fixedSampleSize?: number;
        sampleCount?: number;
        sampleSizes?: number[];
        pixelWidth?: number;
        pixelHeight?: number;
        displayWidth?: number;
        displayHeight?: number;
        trackDuration?: number;
        movieDuration?: number;
        movieTimeScale?: number;
        sampleDurations?: { count: number; duration: number }[];
        fragmentDefaults?: { duration: number; size: number };
      }

      const videoTrack: ITrackSpec = { handler: 'vide', dataFormat: 'avc1', entrySize: 36 };

      function trackBox(trackId: number, spec: ITrackSpec): Uint8Array {
        const hdlr = handlerBox(spec.handler);
        const descriptions = spec.noDescription
          ? new Uint8Array()
          : sampleDescriptionBox(spec.dataFormat, spec.entrySize, spec.audioLike, spec.descriptionCount, spec);
        const timings = new Uint8Array(8 + (spec.sampleDurations?.length ?? 0) * 8);
        const view = new DataView(timings.buffer);
        view.setUint32(4, spec.sampleDurations?.length ?? 0);
        spec.sampleDurations?.forEach((entry, index) => {
          view.setUint32(8 + index * 8, entry.count);
          view.setUint32(12 + index * 8, entry.duration);
        });
        const stbl = box('stbl', descriptions, sampleSizeBox(spec), box('stts', timings));
        const minf = box('minf', stbl);
        // Readers are required to accept any box order
        const mdia = spec.handlerAfterMinf
          ? box('mdia', mediaHeaderBox(spec), minf, hdlr)
          : box('mdia', hdlr, mediaHeaderBox(spec), minf);
        const metadata = spec.metadataHandler
          ? box('udta', box('meta', new Uint8Array(4), handlerBox(spec.metadataHandler)))
          : new Uint8Array();
        return box(
          'trak',
          trackHeaderBox(trackId, spec),
          ...(spec.metadataBeforeMedia ? [metadata, mdia] : [mdia, metadata])
        );
      }

      function mp4(...tracks: ITrackSpec[]): Uint8Array {
        const ftyp = box(
          'ftyp',
          textEncoder.encode('isom'),
          new Uint8Array([0, 0, 2, 0]),
          textEncoder.encode('isomiso2mp41')
        );
        const headers: Uint8Array[] = [];
        if (tracks[0]?.movieDuration !== undefined) {
          const header = new Uint8Array(100);
          const view = new DataView(header.buffer);
          view.setUint32(12, tracks[0].movieTimeScale ?? 1000);
          view.setUint32(16, tracks[0].movieDuration);
          headers.push(box('mvhd', header));
        }
        if (tracks[0]?.fragmentDefaults) {
          const trex = new Uint8Array(24);
          const view = new DataView(trex.buffer);
          view.setUint32(4, 1);
          view.setUint32(12, tracks[0].fragmentDefaults.duration);
          view.setUint32(16, tracks[0].fragmentDefaults.size);
          headers.push(box('mvex', box('trex', trex)));
        }
        const moov = box('moov', ...headers, ...tracks.map((spec, index) => trackBox(index + 1, spec)));
        return concat(ftyp, moov, box('mdat', new Uint8Array(8)));
      }

      it.each([
        { dataFormat: 'ec-3', codec: 'E-AC-3', lossless: false },
        { dataFormat: 'fLaC', codec: 'FLAC', lossless: true },
        { dataFormat: 'Opus', codec: 'Opus', lossless: false },
        { dataFormat: 'ac-4', codec: 'AC-4', lossless: false }
      ])('identifies $codec audio from the $dataFormat sample entry', async ({ dataFormat, codec, lossless }) => {
        const input = mp4({ handler: 'soun', dataFormat, entrySize: 36, audioLike: true });
        const { format } = await mm.parseBuffer(input, 'audio/mp4');

        assert.equal(format.codec, codec);
        assert.strictEqual(format.lossless, lossless);
        assert.isTrue(format.hasAudio);
        assert.lengthOf(format.trackInfo, 1);
        assert.include(format.trackInfo[0], {
          type: mm.TrackType.audio,
          codecId: dataFormat,
          codecName: codec,
          lossless
        });
      });

      describe('explicit track context', () => {
        const audioTrack: ITrackSpec = {
          handler: 'soun',
          dataFormat: 'mp4a',
          entrySize: 36,
          audioLike: true,
          fixedSampleSize: 100,
          sampleCount: 10
        };
        const orphanAtoms = [
          ['stsd', sampleDescriptionBox('alac', 36, true)],
          ['stsz', sampleSizeBox({ ...audioTrack, fixedSampleSize: 500, sampleCount: 100 })],
          ['chap', box('chap', new Uint8Array([0, 0, 0, 1]))]
        ] as const;

        for (const source of ['buffer', 'stream'] as const) {
          async function parse(data: Uint8Array): Promise<mm.IAudioMetadata> {
            return source === 'buffer'
              ? mm.parseBuffer(data, 'video/mp4', { includeChapters: true })
              : mm.parseStream(Readable.from([data], { objectMode: false }), 'video/mp4', { includeChapters: true });
          }

          for (const [name, orphan] of orphanAtoms) {
            for (const nested of [false, true]) {
              for (const audioFirst of [false, true]) {
                it(`ignores orphan ${name} without modifying the last track (nested=${nested}, audio first=${audioFirst}, ${source})`, async () => {
                  const tracks = audioFirst ? [audioTrack, videoTrack] : [videoTrack, audioTrack];
                  const original = mp4(...tracks);
                  const expected = await parse(original);
                  const stray = nested ? box('moov', box('stbl', orphan)) : orphan;
                  const metadata = await parse(concat(original, stray, box('date', textEncoder.encode('2026'))));
                  assert.deepEqual(metadata.format.trackInfo, expected.format.trackInfo);
                  assert.strictEqual(metadata.format.codec, expected.format.codec);
                  assert.strictEqual(metadata.format.bitrate, expected.format.bitrate);
                  assert.deepEqual(metadata.native.iTunes, [{ id: 'date', value: '2026' }]);
                  const atomPath = nested ? `moov.stbl.${name}` : name;
                  assert.deepInclude(metadata.quality.warnings, {
                    message: `Ignoring track-specific atom ${atomPath} outside a track`
                  });
                });
              }
            }

            it(`ignores ${name} before any track and preserves the following track (${source})`, async () => {
              const expected = await parse(mp4(audioTrack));
              const metadata = await parse(concat(orphan, mp4(audioTrack)));
              assert.deepEqual(metadata.format.trackInfo, expected.format.trackInfo);
              assert.strictEqual(metadata.format.codec, expected.format.codec);
              assert.deepInclude(metadata.quality.warnings, {
                message: `Ignoring track-specific atom ${name} outside a track`
              });
            });
          }
        }
      });

      describe('stream presence', () => {
        for (const { filename, hasAudio, hasVideo } of [
          { filename: 'mp4-video.mp4', hasAudio: false, hasVideo: true },
          { filename: 'mp4-audio.mp4', hasAudio: true, hasVideo: false },
          { filename: 'mp4-audio-video.mp4', hasAudio: true, hasVideo: true }
        ]) {
          describe(filename, () => {
            for (const parser of Parsers) {
              it(parser.description, async context => {
                const { format } = await parser.parse(
                  () => context.skip(),
                  path.join(mp4Samples, filename),
                  'video/mp4'
                );
                assert.strictEqual(format.hasAudio, hasAudio, 'format.hasAudio');
                assert.strictEqual(format.hasVideo, hasVideo, 'format.hasVideo');
                if (hasAudio) {
                  assert.strictEqual(format.sampleRate, 8000);
                  assert.strictEqual(format.numberOfChannels, 1);
                  assert.isAbove(format.duration, 0, 'The fixture contains media');
                }
              });
            }
          });
        }

        for (const streamInput of [false, true]) {
          it(`detects audio without a handler in a ${streamInput ? 'stream' : 'buffer'}`, async () => {
            const data = fs.readFileSync(path.join(mp4Samples, 'mp4-audio.mp4'));
            const expected = await mm.parseBuffer(data, 'audio/mp4');
            const handlerOffset = data.indexOf('hdlr');
            assert.isAbove(handlerOffset, 0);
            assert.strictEqual(data.toString('ascii', handlerOffset + 12, handlerOffset + 16), 'soun');
            // Simulate the missing-handler edge case by replacing its box with equal-sized
            // padding. Preserve all sample data, box lengths and chunk offsets.
            data.write('free', handlerOffset, 'ascii');
            const { format } = streamInput
              ? await mm.parseStream(Readable.from([data], { objectMode: false }), 'audio/mp4')
              : await mm.parseBuffer(data, 'audio/mp4');
            assert.isTrue(format.hasAudio);
            assert.isFalse(format.hasVideo);
            assert.strictEqual(format.sampleRate, expected.format.sampleRate);
            assert.strictEqual(format.numberOfChannels, expected.format.numberOfChannels);
            assert.strictEqual(format.duration, expected.format.duration);
            assert.deepEqual(format.trackInfo, expected.format.trackInfo);
          });
        }

        // Structural edge cases without media payloads still use constructed boxes.
        const metadataTrack: ITrackSpec = { handler: 'meta', dataFormat: 'djmd', entrySize: 16 };
        for (const { name, tracks, hasVideo } of [
          { name: 'metadata only', tracks: [metadataTrack], hasVideo: false },
          { name: 'no tracks', tracks: [], hasVideo: false },
          { name: 'video and metadata', tracks: [videoTrack, metadataTrack], hasVideo: true }
        ]) {
          it(`does not report audio for ${name}`, async () => {
            const { format } = await mm.parseBuffer(mp4(...tracks), 'video/mp4');
            assert.isFalse(format.hasAudio);
            assert.strictEqual(format.hasVideo, hasVideo);
          });
        }
      });

      function fragment(spec: {
        count?: number;
        samples?: { duration?: number; size?: number; flags?: number }[];
        duration?: number;
        size?: number;
        decodeTime?: bigint;
        tfdtAfterRun?: boolean;
        tfhdAfterRun?: boolean;
        omitDecodeTime?: boolean;
        decodeTimeVersion?: 0 | 1;
      }): Uint8Array {
        const tfhd = new Uint8Array(8 + (spec.duration !== undefined ? 4 : 0) + (spec.size !== undefined ? 4 : 0));
        const header = new DataView(tfhd.buffer);
        header.setUint32(0, (spec.duration !== undefined ? 8 : 0) | (spec.size !== undefined ? 16 : 0));
        header.setUint32(4, 1);
        let offset = 8;
        if (spec.duration !== undefined) {
          header.setUint32(offset, spec.duration);
          offset += 4;
        }
        if (spec.size !== undefined) {
          header.setUint32(offset, spec.size);
        }
        const sampleFields = [
          { name: 'duration', flag: 0x100 },
          { name: 'size', flag: 0x200 },
          { name: 'flags', flag: 0x400 }
        ] as const;
        const fields = sampleFields.filter(field => spec.samples?.some(sample => sample[field.name] !== undefined));
        const trun = new Uint8Array(8 + (spec.samples?.length ?? 0) * fields.length * 4);
        const run = new DataView(trun.buffer);
        run.setUint32(
          0,
          fields.reduce((flags, field) => flags | field.flag, 0)
        );
        run.setUint32(4, spec.count ?? spec.samples?.length ?? 0);
        spec.samples?.forEach((sample, index) => {
          fields.forEach((field, fieldIndex) => {
            run.setUint32(8 + (index * fields.length + fieldIndex) * 4, sample[field.name] ?? 0);
          });
        });
        const version = spec.decodeTimeVersion ?? 1;
        const tfdt = new Uint8Array(version === 0 ? 8 : 12);
        tfdt[0] = version;
        const timing = new DataView(tfdt.buffer);
        if (version === 0) {
          timing.setUint32(4, Number(spec.decodeTime ?? 0n));
        } else {
          timing.setBigUint64(4, spec.decodeTime ?? 0n);
        }
        const boxes = spec.omitDecodeTime
          ? [box('trun', trun)]
          : spec.tfdtAfterRun
            ? [box('trun', trun), box('tfdt', tfdt)]
            : [box('tfdt', tfdt), box('trun', trun)];
        return box(
          'moof',
          box('traf', ...(spec.tfhdAfterRun ? [...boxes, box('tfhd', tfhd)] : [box('tfhd', tfhd), ...boxes]))
        );
      }

      for (const metadataBeforeMedia of [false, true]) {
        for (const metadataHandler of ['mdir', 'soun']) {
          describe(`preserves the video handler with track metadata (${metadataHandler}, before media=${metadataBeforeMedia})`, () => {
            const spec: ITrackSpec = {
              ...videoTrack,
              pixelWidth: 720,
              pixelHeight: 576,
              sampleCount: 25,
              sampleDurations: [{ count: 25, duration: timeScale / 25 }]
            };
            let directory: string | undefined;
            let filePath: string;
            let expected: mm.IFormat;
            beforeAll(async () => {
              directory = await fs.promises.mkdtemp(path.join(tmpdir(), 'music-metadata-mp4-handler-'));
              filePath = path.join(directory, 'track-metadata.mp4');
              await fs.promises.writeFile(filePath, mp4({ ...spec, metadataHandler, metadataBeforeMedia }));
              ({ format: expected } = await mm.parseBuffer(mp4(spec), { mimeType: 'video/mp4' }));
            });
            afterAll(async () => {
              if (directory) {
                await fs.promises.rm(directory, { recursive: true, force: true });
              }
            });
            for (const parser of Parsers) {
              it(parser.description, async context => {
                const { format } = await parser.parse(() => context.skip(), filePath, 'video/mp4');
                assert.isTrue(format.hasVideo);
                assert.isFalse(format.hasAudio);
                assert.deepEqual(format.trackInfo, expected.trackInfo);
                assert.strictEqual(format.trackInfo[0].type, mm.TrackType.video);
                assert.deepEqual(format.trackInfo[0].video, { pixelWidth: 720, pixelHeight: 576, frameRate: 25 });
              });
            }
          });
        }
      }

      it('returns video-only duration, resolution, frame rate and whole-file bitrate', async () => {
        const buffer = mp4({
          ...videoTrack,
          timeScale: 1000,
          duration: 2000,
          pixelWidth: 720,
          pixelHeight: 576,
          displayWidth: 1024,
          displayHeight: 576,
          fixedSampleSize: 100,
          sampleCount: 50,
          sampleDurations: [{ count: 50, duration: 40 }]
        });
        const { format } = await mm.parseBuffer(buffer, { mimeType: 'video/mp4' });
        assert.isFalse(format.hasAudio);
        assert.strictEqual(format.duration, 2);
        assert.strictEqual(format.containerDuration, 2);
        assert.strictEqual(format.overallBitrate, (buffer.length * 8) / 2);
        assert.include(format.trackInfo[0], { type: mm.TrackType.video, duration: 2, bitrate: 20000 });
        assert.deepEqual(format.trackInfo[0].video, {
          pixelWidth: 720,
          pixelHeight: 576,
          displayWidth: 1024,
          displayHeight: 576,
          frameRate: 25
        });
      });

      for (const stream of [false, true]) {
        it(`preserves independent media time bases (stream=${stream})`, async () => {
          const buffer = mp4(
            { ...videoTrack, timeScale: 90000, duration: 180000, movieDuration: 3000 },
            {
              handler: 'soun',
              dataFormat: 'mp4a',
              entrySize: 36,
              audioLike: true,
              timeScale: 48000,
              duration: 48000,
              audioSampleRate: 44100
            }
          );
          const { format } = stream
            ? await mm.parseStream(Readable.from([buffer], { objectMode: false }), 'video/mp4')
            : await mm.parseBuffer(buffer, 'video/mp4');
          assert.deepEqual(format.trackInfo[0].timeBase, { numerator: 1, denominator: 90000 });
          assert.deepEqual(format.trackInfo[1].timeBase, { numerator: 1, denominator: 48000 });
          assert.equal(format.trackInfo[1].audio?.samplingFrequency, 44100);
          assert.equal(format.trackInfo[0].duration, 2);
          assert.equal(format.trackInfo[1].duration, 1);
        });
      }

      it('omits an invalid media time base without substituting the movie clock', async () => {
        const { format } = await mm.parseBuffer(mp4({ ...videoTrack, timeScale: 0, movieDuration: 3000 }), 'video/mp4');
        assert.isUndefined(format.trackInfo[0].timeBase);
      });

      it('uses the movie duration for overall bitrate while retaining the audio summary', async () => {
        const buffer = mp4(
          { ...videoTrack, duration: timeScale * 2, movieDuration: 3000 },
          { handler: 'soun', dataFormat: 'mp4a', entrySize: 36, audioLike: true }
        );
        const { format } = await mm.parseBuffer(buffer, { mimeType: 'video/mp4' });
        assert.strictEqual(format.duration, 1);
        assert.strictEqual(format.trackInfo[0].duration, 2);
        assert.strictEqual(format.containerDuration, 3);
        assert.strictEqual(format.overallBitrate, (buffer.length * 8) / 3);
      });

      it('does not use a shorter audio duration when the video duration is unknown', async () => {
        const buffer = mp4(
          { ...videoTrack, timeScale: 0 },
          { handler: 'soun', dataFormat: 'mp4a', entrySize: 36, audioLike: true }
        );
        const { format } = await mm.parseBuffer(buffer, { mimeType: 'video/mp4' });
        assert.strictEqual(format.duration, 1);
        assert.isUndefined(format.containerDuration);
        assert.isUndefined(format.overallBitrate);
      });

      it('omits overall bitrate when a stream has no known file size', async () => {
        const buffer = mp4(videoTrack);
        const { format } = await mm.parseStream(Readable.from([buffer], { objectMode: false }), {
          mimeType: 'video/mp4'
        });
        assert.strictEqual(format.containerDuration, 1);
        assert.isUndefined(format.overallBitrate);
      });

      it('derives duration and variable frame rate from sample timing when mdhd duration is unknown', async () => {
        const { format } = await mm.parseBuffer(
          mp4({
            ...videoTrack,
            timeScale: 1000,
            duration: 0xffffffff,
            sampleDurations: [
              { count: 30, duration: 20 },
              { count: 20, duration: 70 }
            ],
            fixedSampleSize: 100,
            sampleCount: 50
          }),
          { mimeType: 'video/mp4' }
        );
        assert.include(format.trackInfo[0], { duration: 2, bitrate: 20000 });
        assert.strictEqual(format.trackInfo[0].video.frameRate, 25);
      });

      it('uses tkhd presentation duration when media timing is absent', async () => {
        const { format } = await mm.parseBuffer(
          mp4({ ...videoTrack, timeScale: 0, movieDuration: 3000, trackDuration: 2500 }),
          { mimeType: 'video/mp4' }
        );
        assert.strictEqual(format.trackInfo[0].duration, 2.5);
        assert.strictEqual(format.containerDuration, 3);
      });

      for (const audioSampleRate of [0, timeScale]) {
        it(`handles audio sample timing with zero mdhd timescale (sample rate=${audioSampleRate})`, async () => {
          const { format } = await mm.parseBuffer(
            mp4({
              handler: 'soun',
              dataFormat: 'mp4a',
              entrySize: 36,
              audioLike: true,
              audioSampleRate,
              timeScale: 0,
              sampleDurations: [{ count: 50, duration: (timeScale * 2) / 50 }]
            }),
            { mimeType: 'audio/mp4' }
          );
          if (audioSampleRate > 0) {
            assert.strictEqual(format.duration, 2);
            assert.strictEqual(format.containerDuration, 2);
            assert.strictEqual(format.trackInfo[0].duration, 2);
          } else {
            assert.isUndefined(format.duration);
            assert.isUndefined(format.containerDuration);
            assert.isUndefined(format.trackInfo[0].duration);
          }
        });
      }

      for (const tfdtAfterRun of [false, true]) {
        it(`reads fragmented video sample timing (tfdt after trun=${tfdtAfterRun})`, async () => {
          const buffer = concat(
            mp4({ ...videoTrack, timeScale: 1000, duration: 0 }),
            fragment({
              decodeTime: 5000n,
              tfdtAfterRun,
              samples: [
                { duration: 40, size: 100 },
                { duration: 60, size: 150 }
              ]
            }),
            fragment({ decodeTime: 5100n, samples: [{ duration: 100, size: 250 }] })
          );
          const { format } = await mm.parseBuffer(buffer, { mimeType: 'video/mp4' });
          assert.include(format.trackInfo[0], { duration: 0.2, bitrate: 20000 });
          assert.strictEqual(format.trackInfo[0].video.frameRate, 15);
          assert.strictEqual(format.containerDuration, 5.2);
        });
      }

      for (const fixedSize of [false, true]) {
        for (const omitDecodeTime of [false, true]) {
          it(`combines initial samples and fragments (fixed size=${fixedSize}, omit tfdt=${omitDecodeTime})`, async () => {
            const buffer = concat(
              mp4({
                ...videoTrack,
                timeScale: 1000,
                duration: 1000,
                ...(fixedSize ? { fixedSampleSize: 100, sampleCount: 1 } : { sampleSizes: [100] }),
                sampleDurations: [{ count: 1, duration: 1000 }]
              }),
              fragment({ omitDecodeTime, decodeTime: 1000n, samples: [{ duration: 1000, size: 200 }] })
            );
            const { format } = await mm.parseBuffer(buffer, { mimeType: 'video/mp4' });
            assert.include(format.trackInfo[0], { duration: 2, bitrate: 1200 });
            assert.strictEqual(format.trackInfo[0].video.frameRate, 1);
            assert.strictEqual(format.containerDuration, 2);
            assert.strictEqual(format.overallBitrate, (buffer.length * 8) / 2);
          });
        }
      }

      it('combines sample counts and durations without a known media duration', async () => {
        const buffer = concat(
          mp4({
            ...videoTrack,
            timeScale: 1000,
            duration: 0,
            sampleSizes: [50, 50],
            sampleDurations: [{ count: 2, duration: 500 }]
          }),
          fragment({ decodeTime: 3000n, samples: [{ duration: 1000, size: 200 }] })
        );
        const { format } = await mm.parseBuffer(buffer, { mimeType: 'video/mp4' });
        assert.include(format.trackInfo[0], { duration: 2, bitrate: 1200 });
        assert.strictEqual(format.trackInfo[0].video.frameRate, 1.5);
        assert.strictEqual(format.containerDuration, 4);
      });

      it('combines initial samples with default-only fragments', async () => {
        const buffer = concat(
          mp4({
            ...videoTrack,
            timeScale: 1000,
            duration: 1000,
            sampleSizes: [100],
            sampleDurations: [{ count: 1, duration: 1000 }]
          }),
          fragment({ omitDecodeTime: true, count: 2, duration: 500, size: 100 })
        );
        const { format } = await mm.parseBuffer(buffer, { mimeType: 'video/mp4' });
        assert.include(format.trackInfo[0], { duration: 2, bitrate: 1200 });
        assert.strictEqual(format.trackInfo[0].video.frameRate, 1.5);
        assert.strictEqual(format.containerDuration, 2);
      });

      it('omits bitrate when fragment sizes are missing after initial samples', async () => {
        const buffer = concat(
          mp4({
            ...videoTrack,
            timeScale: 1000,
            duration: 1000,
            sampleSizes: [100],
            sampleDurations: [{ count: 1, duration: 1000 }]
          }),
          fragment({ decodeTime: 1000n, samples: [{ duration: 1000 }] })
        );
        const { format } = await mm.parseBuffer(buffer, { mimeType: 'video/mp4' });
        assert.strictEqual(format.trackInfo[0].duration, 2);
        assert.isUndefined(format.trackInfo[0].bitrate);
        assert.strictEqual(format.containerDuration, 2);
      });

      for (const useTrex of [false, true]) {
        it(`supports default-only video fragments (${useTrex ? 'trex' : 'tfhd'} defaults)`, async () => {
          const defaults = { duration: 40, size: 100 };
          const buffer = concat(
            mp4({ ...videoTrack, timeScale: 1000, duration: 0, ...(useTrex ? { fragmentDefaults: defaults } : {}) }),
            fragment({ count: 50, ...(useTrex ? {} : defaults) })
          );
          const { format } = await mm.parseBuffer(buffer, { mimeType: 'video/mp4' });
          assert.include(format.trackInfo[0], { duration: 2, bitrate: 20000 });
          assert.strictEqual(format.trackInfo[0].video.frameRate, 25);
        });
      }

      it('resolves late defaults and timing after a many-row flags-only run', async () => {
        const count = 10000;
        const data = concat(
          mp4({ ...videoTrack, timeScale: 1000, duration: 0 }),
          fragment({
            samples: Array.from({ length: count }, () => ({ flags: 1 })),
            duration: 40,
            size: 100,
            decodeTime: 5000n,
            tfhdAfterRun: true,
            tfdtAfterRun: true
          })
        );
        const { format } = await mm.parseBuffer(data, 'video/mp4');
        assert.include(format.trackInfo[0], { duration: 400, bitrate: 20000 });
        assert.equal(format.containerDuration, 405);
      });

      for (let fields = 0; fields < 16; ++fields) {
        it(`summarizes explicit rows while validating all advertised fields (${fields})`, () => {
          const count = 3;
          const width = [1, 2, 4, 8].filter(bit => fields & bit).length * 4;
          const data = Buffer.alloc(5 + 16 + count * width).subarray(5);
          data.writeUInt32BE(0x1000000 | (fields << 8) | 5); // Version 1, data offset and first-sample flags
          data.writeUInt32BE(count, 4);
          data.writeUInt32BE(123, 8);
          data.writeUInt32BE(456, 12);
          let offset = 16;
          for (let row = 0; row < count; ++row) {
            for (const bit of [1, 2, 4, 8]) {
              if (fields & bit) {
                data.writeUInt32BE(bit === 1 ? row : bit === 2 ? row + 10 : 0xffffffff, offset);
                offset += 4;
              }
            }
          }
          const run = new TrackRunBox(data.length).get(data, 0);
          assert.include(run, {
            sampleCount: count,
            duration: fields & 1 ? 3 : 0,
            size: fields & 2 ? 33 : 0,
            timingComplete: !(fields & 1),
            explicitSampleCount: fields ? count : 0,
            dataOffset: 123,
            firstSampleFlags: 456
          });
          assert.notProperty(run, 'samples');
          if (width) {
            assert.throws(
              () => new TrackRunBox(data.length - 1).get(data, 0),
              Mp4ContentError,
              'Invalid trun sample count'
            );
          }
        });
      }

      it('handles large default-only sample counts without allocating a sample array', async () => {
        const buffer = concat(
          mp4({ ...videoTrack, timeScale: 1000, duration: 0 }),
          fragment({ count: 0xffffffff, duration: 1, size: 1 })
        );
        const { format } = await mm.parseBuffer(buffer, { mimeType: 'video/mp4' });
        assert.include(format.trackInfo[0], { duration: 0xffffffff / 1000, bitrate: 8000 });
      });

      it('rejects GHSA-6fmh-662p-w6f5 without exhausting the heap', async () => {
        await runIsolatedRegression(
          async (parserUrl: string) => {
            // Keep serialized worker imports independent of the test runner's transforms.
            const importModule = new Function('specifier', 'return import(specifier)');

            const assert: typeof import('node:assert/strict') = (await importModule('node:assert/strict')).default;
            const { parseBuffer, UnexpectedFileContentError } = (await importModule(
              parserUrl
            )) as typeof import('../lib/index.js');

            class ExcessiveSampleAllocationError extends Error {}
            const originalPush = Array.prototype.push;
            let sampleAllocations = 0;
            Array.prototype.push = function (this: unknown[], ...items: unknown[]) {
              for (const item of items) {
                if (item && typeof item === 'object' && Object.keys(item).length === 1 && 'sampleDuration' in item) {
                  if (++sampleAllocations === 100_000) {
                    throw new ExcessiveSampleAllocationError('Attempted 100,000 trun sample-object allocations');
                  }
                }
              }
              return originalPush.apply(this, items);
            };

            const sampleCount = 16_777_214;
            const trunPayloadLength = 8 + sampleCount * 4;
            assert.equal(trunPayloadLength, 64 * 1024 * 1024);
            const buffer = Buffer.alloc(8 + 8 + 8 + trunPayloadLength);
            const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
            let offset = 0;
            for (const [type, size] of [
              ['moof', buffer.length],
              ['traf', buffer.length - 8],
              ['trun', buffer.length - 16]
            ] as const) {
              view.setUint32(offset, size);
              buffer.write(type, offset + 4);
              offset += 8;
            }
            buffer[offset + 2] = 1; // sample_duration_present
            view.setUint32(offset + 4, sampleCount);

            try {
              await assert.rejects(
                parseBuffer(buffer, { mimeType: 'video/mp4' }),
                error =>
                  error instanceof UnexpectedFileContentError &&
                  /trun sample count 16777214 exceeds entry limit 5000000/.test(error.message)
              );
            } finally {
              Array.prototype.push = originalPush;
            }
          },
          [new URL('../lib/index.js', import.meta.url).href],
          { timeout: 30000, baseUrl: import.meta.url }
        );
      });

      for (const stream of [false, true]) {
        it(`parses over 200000 timing entries with defaults and a one-tag limit (stream=${stream})`, async () => {
          const count = 200_001;
          const buffer = mp4({
            ...videoTrack,
            timeScale: 1000,
            duration: 0,
            sampleDurations: Array.from({ length: count }, (_, i) => ({ count: 1, duration: 40 + (i % 2) }))
          });
          for (const options of [{}, { maxMetadataEntries: 1 }]) {
            const { format } = stream
              ? await mm.parseStream(Readable.from([buffer], { objectMode: false }), 'video/mp4', options)
              : await mm.parseBuffer(buffer, 'video/mp4', options);
            assert.approximately(format.trackInfo[0].duration, (count * 40 + 100_000) / 1000, 1e-9);
          }
        });
      }

      it('parses over 200000 explicit fragment samples with default settings', async () => {
        const count = 200_001;
        const run = new Uint8Array(8 + count * 4);
        const view = new DataView(run.buffer);
        view.setUint32(0, 0x100);
        view.setUint32(4, count);
        for (let i = 0; i < count; ++i) {
          view.setUint32(8 + i * 4, 40);
        }
        await expect(mm.parseBuffer(box('moof', box('traf', box('trun', run))), 'video/mp4')).resolves.toBeDefined();
      });

      it('enforces the dedicated media table limit independently of the user tag limit', () => {
        const count = 5_000_001;
        const data = new Uint8Array(8 + count * 4);
        new DataView(data.buffer).setUint32(4, count);
        assert.throws(
          () => new StcoAtom(data.length).get(data, 0),
          Mp4ContentError,
          'MP4 table entry count 5000001 exceeds entry limit 5000000'
        );
      });

      it('still limits user tag values independently of media structures', async () => {
        const data = box('moov', box('date', textEncoder.encode('2025')), box('date', textEncoder.encode('2026')));
        await rejects(mm.parseBuffer(data, 'video/mp4', { maxMetadataEntries: 1 }), /MP4 metadata value count/);
        const metadata = await mm.parseBuffer(data, 'video/mp4', { maxMetadataEntries: 2 });
        assert.lengthOf(metadata.native.iTunes, 2);
      });

      it('parses fragment sample tables independently of the user tag limit', async () => {
        const samples = Array.from({ length: 10 }, () => ({ duration: 1 }));
        const buffer = concat(fragment({ samples }), fragment({ samples }));
        for (const maxMetadataEntries of [1, 10]) {
          await expect(
            mm.parseBuffer(buffer, { mimeType: 'video/mp4' }, { maxMetadataEntries })
          ).resolves.toBeDefined();
        }
      });

      it('does not charge cumulative fragment samples to the user tag limit', async () => {
        const run = new Uint8Array(8 + 4 * 4);
        const view = new DataView(run.buffer);
        view.setUint32(0, 0x100);
        view.setUint32(4, 4);
        const defaultRun = new Uint8Array(8);
        new DataView(defaultRun.buffer).setUint32(4, 0xffffffff);
        const data = box(
          'moof',
          box('traf', box('trun', defaultRun), box('trun', run), box('trun', run), box('trun', run))
        );
        await mm.parseBuffer(data, { mimeType: 'video/mp4' }, { maxMetadataEntries: 1 });
        // Default-only runs consume no sample budget, and each traf gets a fresh budget.
        await mm.parseBuffer(concat(data, data), { mimeType: 'video/mp4' }, { maxMetadataEntries: 12 });
      });

      it('aggregates many fragment roots without retaining each parsed run', async () => {
        const originalPush = Array.prototype.push;
        let retainedFragments = 0;
        Array.prototype.push = function (...items) {
          for (const item of items) {
            if (item && typeof item === 'object' && 'trackRun' in item && 'header' in item) {
              ++retainedFragments;
            }
          }
          return originalPush.apply(this, items);
        };
        try {
          const fragments = Array.from({ length: 200 }, () =>
            fragment({ omitDecodeTime: true, count: 1, duration: 40, size: 100 })
          );
          const buffer = concat(mp4({ ...videoTrack, timeScale: 1000, duration: 0 }), ...fragments);
          const { format } = await mm.parseBuffer(buffer, { mimeType: 'video/mp4' }, { maxMetadataEntries: 64 });
          assert.include(format.trackInfo[0], { duration: 8, bitrate: 20000 });
          assert.strictEqual(format.trackInfo[0].video.frameRate, 25);
        } finally {
          Array.prototype.push = originalPush;
        }
        assert.strictEqual(retainedFragments, 0);
      });

      it('does not charge retained tracks to the user tag limit', async () => {
        const roots = concat(
          ...Array.from({ length: 4 }, (_, index) => box('moov', box('trak', trackHeaderBox(index + 1, videoTrack))))
        );
        await expect(
          mm.parseBuffer(roots, { mimeType: 'video/mp4' }, { maxMetadataEntries: 1 })
        ).resolves.toBeDefined();
      });

      it('does not charge track defaults to the user tag limit', async () => {
        const roots = concat(
          ...Array.from({ length: 3 }, (_, index) => {
            const trex = new Uint8Array(24);
            new DataView(trex.buffer).setUint32(4, index + 1);
            return box('trex', trex);
          })
        );
        await expect(
          mm.parseBuffer(roots, { mimeType: 'video/mp4' }, { maxMetadataEntries: 1 })
        ).resolves.toBeDefined();
      });

      it('does not charge chapter media ranges to the user tag limit', async () => {
        const roots = concat(...Array.from({ length: 3 }, () => box('mdat', new Uint8Array(1))));
        await expect(
          mm.parseBuffer(roots, { mimeType: 'video/mp4' }, { includeChapters: true, maxMetadataEntries: 1 })
        ).resolves.toBeDefined();
      });

      it('releases the atom budget after each root tree', async () => {
        const roots = concat(...Array.from({ length: 65 }, () => box('moov', box('free'))));
        await expect(
          mm.parseBuffer(roots, { mimeType: 'video/mp4' }, { maxMetadataEntries: 64 })
        ).resolves.toBeDefined();
      });

      it('separates atom traversal from the user tag limit and bounds nesting depth', async () => {
        const siblings = concat(...Array.from({ length: 65 }, () => box('free')));
        await mm.parseBuffer(box('moov', siblings), { mimeType: 'video/mp4' }, { maxMetadataEntries: 1 });

        let nested = box('free');
        for (let depth = 0; depth < 65; ++depth) {
          nested = box('moov', nested);
        }
        await rejects(mm.parseBuffer(nested, { mimeType: 'video/mp4' }), /MP4 atom nesting exceeds limit 64/);
      });

      it('leaves timing unknown when fragment defaults are missing', async () => {
        const buffer = concat(mp4({ ...videoTrack, timeScale: 1000, duration: 0 }), fragment({ count: 50 }));
        const { format } = await mm.parseBuffer(buffer, { mimeType: 'video/mp4' });
        assert.isUndefined(format.trackInfo[0].duration);
        assert.isUndefined(format.trackInfo[0].bitrate);
        assert.isUndefined(format.overallBitrate);
      });

      it('rejects fragment sample counts exceeding their payload', async () => {
        const buffer = concat(
          mp4({ ...videoTrack, duration: 0 }),
          fragment({ count: 2, samples: [{ duration: 40, size: 100 }] })
        );
        await rejects(mm.parseBuffer(buffer, { mimeType: 'video/mp4' }), /Invalid trun sample count/);
      });

      it('continues fragment timing when a later run omits tfdt', async () => {
        const buffer = concat(
          mp4({ ...videoTrack, timeScale: 1000, duration: 0 }),
          fragment({ decodeTimeVersion: 0, decodeTime: 5000n, samples: [{ duration: 100, size: 100 }] }),
          fragment({ omitDecodeTime: true, samples: [{ duration: 100, size: 150 }] })
        );
        const { format } = await mm.parseBuffer(buffer, { mimeType: 'video/mp4' });
        assert.include(format.trackInfo[0], { duration: 0.2, bitrate: 10000 });
        assert.strictEqual(format.trackInfo[0].video.frameRate, 10);
        assert.strictEqual(format.containerDuration, 5.2);
      });

      it('ignores an empty run before aggregating a valid run', async () => {
        const buffer = concat(
          mp4({ ...videoTrack, timeScale: 1000, duration: 0 }),
          fragment({ omitDecodeTime: true, count: 0 }),
          fragment({ omitDecodeTime: true, samples: [{ duration: 100, size: 250 }] })
        );
        const { format } = await mm.parseBuffer(buffer, { mimeType: 'video/mp4' });
        assert.include(format.trackInfo[0], { duration: 0.1, bitrate: 20000 });
        assert.strictEqual(format.trackInfo[0].video.frameRate, 10);
      });

      it('does not calculate a frame rate from an unsafe aggregate sample count', () => {
        const parser = new MP4Parser(new MetadataCollector({}), fromBuffer(new Uint8Array(0)), {});
        const track = {
          header: { trackId: 1 },
          media: { header: { timeScale: 1000, duration: 0 } },
          timeToSampleTable: [],
          sampleCount: 0,
          sizeInBytes: 0,
          fragmentStatistics: {
            cursor: 1000,
            start: 0,
            end: 1000,
            sampleCount: Number.MAX_SAFE_INTEGER + 1,
            size: 0,
            timingComplete: true,
            sizesComplete: true
          }
        };
        const calculateTrackTiming = Reflect.get(parser, 'calculateTrackTiming') as (value: typeof track) => void;
        calculateTrackTiming.call(parser, track);
        assert.isUndefined(Reflect.get(track, 'frameRate'));
      });

      for (const useTrex of [false, true]) {
        it(`applies ${useTrex ? 'trex' : 'tfhd'} defaults to samples carrying only flags`, async () => {
          const defaults = { duration: 40, size: 100 };
          const buffer = concat(
            mp4({ ...videoTrack, timeScale: 1000, duration: 0, ...(useTrex ? { fragmentDefaults: defaults } : {}) }),
            fragment({ samples: [{ flags: 0 }, { flags: 0 }], ...(useTrex ? {} : defaults) })
          );
          const { format } = await mm.parseBuffer(buffer, { mimeType: 'video/mp4' });
          assert.include(format.trackInfo[0], { duration: 0.08, bitrate: 20000 });
          assert.strictEqual(format.trackInfo[0].video.frameRate, 25);
          assert.strictEqual(format.containerDuration, 0.08);
        });
      }

      it('prefers per-sample values over tfhd and tfhd defaults over trex', async () => {
        const buffer = concat(
          mp4({ ...videoTrack, timeScale: 1000, duration: 0, fragmentDefaults: { duration: 10, size: 10 } }),
          fragment({ duration: 40, size: 100, samples: [{ duration: 100, size: 200 }] }),
          fragment({ omitDecodeTime: true, duration: 50, size: 150, samples: [{ flags: 0 }] })
        );
        const { format } = await mm.parseBuffer(buffer, { mimeType: 'video/mp4' });
        assert.include(format.trackInfo[0], { duration: 0.15, bitrate: (350 * 8) / 0.15 });
        assert.strictEqual(format.trackInfo[0].video.frameRate, 2 / 0.15);
      });

      it('keeps known media duration when fragment timing is shorter', async () => {
        const buffer = concat(
          mp4({ ...videoTrack, timeScale: 1000, duration: 5000 }),
          fragment({ samples: [{ duration: 100, size: 100 }] })
        );
        const { format } = await mm.parseBuffer(buffer, { mimeType: 'video/mp4' });
        assert.include(format.trackInfo[0], { duration: 5, bitrate: 160 });
        assert.strictEqual(format.containerDuration, 5);
      });

      for (const duration of [undefined, 0]) {
        it(`leaves per-sample timing unknown for ${duration === undefined ? 'missing' : 'zero'} duration`, async () => {
          const buffer = concat(
            mp4({ ...videoTrack, timeScale: 1000, duration: 0 }),
            fragment({ samples: [{ duration, size: 100 }] })
          );
          const { format } = await mm.parseBuffer(buffer, { mimeType: 'video/mp4' });
          assert.isUndefined(format.trackInfo[0].duration);
          assert.isUndefined(format.trackInfo[0].video.frameRate);
          assert.isUndefined(format.trackInfo[0].bitrate);
          assert.isUndefined(format.containerDuration);
        });
      }

      it('retains per-sample timing without inventing missing sizes', async () => {
        const buffer = concat(
          mp4({ ...videoTrack, timeScale: 1000, duration: 0 }),
          fragment({ samples: [{ duration: 100 }] })
        );
        const { format } = await mm.parseBuffer(buffer, { mimeType: 'video/mp4' });
        assert.strictEqual(format.trackInfo[0].duration, 0.1);
        assert.strictEqual(format.trackInfo[0].video.frameRate, 10);
        assert.isUndefined(format.trackInfo[0].bitrate);
        assert.strictEqual(format.containerDuration, 0.1);
      });

      it('omits fragment statistics exceeding safe integer precision', async () => {
        const buffer = concat(
          mp4({ ...videoTrack, timeScale: 1000, duration: 0 }),
          fragment({ count: 0xffffffff, duration: 0xffffffff, size: 0xffffffff })
        );
        const { format } = await mm.parseBuffer(buffer, { mimeType: 'video/mp4' });
        assert.isUndefined(format.trackInfo[0].duration);
        assert.isUndefined(format.trackInfo[0].video.frameRate);
        assert.isUndefined(format.trackInfo[0].bitrate);
        assert.isUndefined(format.containerDuration);
      });

      for (const [version, length] of [
        [0, 3],
        [0, 7],
        [1, 11]
      ]) {
        it(`rejects a truncated version ${version} tfdt box (${length} bytes)`, async () => {
          const data = new Uint8Array(length);
          data[0] = version;
          const buffer = concat(mp4(videoTrack), box('moof', box('traf', box('tfdt', data))));
          await rejects(mm.parseBuffer(buffer, { mimeType: 'video/mp4' }), /Truncated tfdt box/);
        });
      }

      it('rejects unsupported tfdt versions', async () => {
        const buffer = concat(mp4(videoTrack), box('moof', box('traf', box('tfdt', Uint8Array.from([2, 0, 0, 0])))));
        await rejects(mm.parseBuffer(buffer, { mimeType: 'video/mp4' }), /Invalid tfdt version/);
      });

      it('rejects unsafe tfdt decode times', async () => {
        const buffer = concat(mp4(videoTrack), fragment({ decodeTime: 0x20000000000000n }));
        await rejects(mm.parseBuffer(buffer, { mimeType: 'video/mp4' }), /Unsafe tfdt decode time/);
      });

      it('rejects truncated trex defaults', async () => {
        const buffer = concat(mp4(videoTrack), box('moov', box('mvex', box('trex', new Uint8Array(23)))));
        await rejects(mm.parseBuffer(buffer, { mimeType: 'video/mp4' }), /Truncated trex box/);
      });

      it('skips unknown track fragment boxes without losing sample timing', async () => {
        const tfhd = new Uint8Array(8);
        new DataView(tfhd.buffer).setUint32(4, 1);
        const trun = new Uint8Array(16);
        const run = new DataView(trun.buffer);
        run.setUint32(0, 0x300);
        run.setUint32(4, 1);
        run.setUint32(8, 100);
        run.setUint32(12, 100);
        const buffer = concat(
          mp4({ ...videoTrack, timeScale: 1000, duration: 0 }),
          box('moof', box('traf', box('tfhd', tfhd), box('free', new Uint8Array(3)), box('trun', trun)))
        );
        const { format } = await mm.parseBuffer(buffer, { mimeType: 'video/mp4' });
        assert.include(format.trackInfo[0], { duration: 0.1, bitrate: 8000 });
        assert.strictEqual(format.containerDuration, 0.1);
      });

      describe('MPEG-4 decoder configuration bounds', () => {
        const als = Uint8Array.from([0xf8, 0x80]); // Escaped Audio Object Type 36.
        const descriptor = (tag: number, body: Uint8Array) => concat(Uint8Array.of(tag, body.length), body);
        const decoder = (specific: Uint8Array) =>
          descriptor(4, concat(Uint8Array.of(0x40, 0x15), new Uint8Array(11), specific));
        const es = (body: Uint8Array) => concat(new Uint8Array(4), descriptor(3, body));
        const config = (specific: Uint8Array) => es(concat(new Uint8Array(3), decoder(descriptor(5, specific))));
        const parse = (children: Uint8Array, options = {}) =>
          mm.parseBuffer(
            mp4({
              handler: 'soun',
              dataFormat: 'mp4a',
              entrySize: 36,
              audioLike: true,
              sampleEntryChildren: children
            }),
            'audio/mp4',
            options
          );

        for (const type of [0, 2, 5, 29, 35, 63]) {
          it(`preserves the AAC fallback for Audio Object Type ${type}`, async () => {
            const specific =
              type < 32 ? Uint8Array.of(type << 3) : Uint8Array.of(0xf8 | ((type - 32) >> 3), (type - 32) << 5);
            const { format } = await parse(box('esds', config(specific)));
            assert.equal(format.codec, 'MPEG-4/AAC');
            assert.isUndefined(format.codecProfile);
            assert.isFalse(format.lossless);
            assert.include(format.trackInfo[0], { codecName: 'MPEG-4/AAC', lossless: false });
          });
        }

        it.each([
          [0x69, 'MPEG-2 layer 3'],
          [0x6b, 'MPEG-1 layer 3']
        ])('identifies MPEG audio from object type indication %i', async (indication, codec) => {
          const data = es(
            concat(new Uint8Array(3), descriptor(4, concat(Uint8Array.of(indication, 0x15), new Uint8Array(11))))
          );
          const { format } = await parse(box('esds', data));
          assert.equal(format.codec, codec);
          assert.isFalse(format.lossless);
          assert.include(format.trackInfo[0], { codecId: 'mp4a', codecName: codec, lossless: false });
        });

        it.each([
          ['samr', 'AMR'],
          ['sawb', 'AMR-WB']
        ])('names the codec of a 3GPP %s sample entry', async (dataFormat, codec) => {
          const { format } = await mm.parseBuffer(
            mp4({ handler: 'soun', dataFormat, entrySize: 36, audioLike: true }),
            'audio/mp4'
          );
          assert.equal(format.codec, codec);
          assert.isFalse(format.lossless);
          assert.include(format.trackInfo[0], { codecId: dataFormat, codecName: codec, lossless: false });
        });

        it('reads an MP4 file with MP3 audio', async () => {
          const { format } = await mm.parseFile(path.join(mp4Samples, 'mp3-in-mp4.m4a'));
          assert.equal(format.codec, 'MPEG-1 layer 3');
          assert.equal(format.sampleRate, 48000);
        });

        it('identifies USAC from escaped Audio Object Type 42', async () => {
          const { format } = await parse(box('esds', config(Uint8Array.of(0xf9, 0x48, 0x24, 0x21))));
          assert.equal(format.codec, 'MPEG-4/AAC');
          assert.equal(format.codecProfile, 'xHE-AAC');
          assert.isFalse(format.lossless);
        });

        for (const reverse of [false, true]) {
          it(`keeps audio summary fields on the same track (reverse=${reverse})`, async () => {
            const { format } = await mm.parseFile(path.join(mp4Samples, reverse ? 'alac-usac.m4a' : 'usac-alac.m4a'));
            assert.equal(format.codecProfile, reverse ? 'xHE-AAC' : undefined);
            assert.equal(format.sampleRate, reverse ? 44100 : 48000);
            assert.equal(format.lossless, !reverse);
            assert.equal(format.numberOfChannels, 1);
            assert.equal(format.bitsPerSample, 16);
          });
        }

        it('clears summary values when a later audio track has no sound description or known codec', async () => {
          const { format } = await mm.parseFile(path.join(mp4Samples, 'usac-pcm-v2.mov'));
          assert.lengthOf(format.trackInfo, 2);
          assert.isUndefined(format.codecProfile);
          assert.isUndefined(format.sampleRate);
          assert.isUndefined(format.bitsPerSample);
          assert.isUndefined(format.numberOfChannels);
          assert.isUndefined(format.lossless);
          assert.equal(format.trackInfo[0].audio?.samplingFrequency, 44100);
          assert.isFalse(format.trackInfo[0].lossless);
        });

        it('preserves ALAC identification', async () => {
          const { format } = await mm.parseBuffer(
            mp4({ handler: 'soun', dataFormat: 'alac', entrySize: 36, audioLike: true }),
            'audio/mp4'
          );
          assert.equal(format.codec, 'ALAC');
          assert.isTrue(format.lossless);
          assert.include(format.trackInfo[0], { codecName: 'ALAC', lossless: true });
        });

        it('skips unrelated child boxes and handles QuickTime sound entry version 1', async () => {
          const { format } = await mm.parseBuffer(
            mp4({
              handler: 'soun',
              dataFormat: 'mp4a',
              entrySize: 52,
              audioLike: true,
              audioVersion: 1,
              sampleEntryChildren: concat(box('free'), box('esds', config(als)))
            }),
            'audio/mp4'
          );
          assert.equal(format.codec, 'MPEG-4/ALS');
        });

        for (const extended of [false, true]) {
          it(`reads an esds child with ${extended ? 'extended' : 'parent-bounded zero'} size`, async () => {
            const data = config(als);
            const header = new Uint8Array(extended ? 16 : 8);
            const view = new DataView(header.buffer);
            header.set(textEncoder.encode('esds'), 4);
            if (extended) {
              view.setUint32(0, 1);
              view.setBigUint64(8, BigInt(header.length + data.length));
            }
            const { format } = await parse(concat(header, data));
            assert.equal(format.codec, 'MPEG-4/ALS');
          });
        }

        it('honors dependency, URL and OCR fields before nested descriptors', async () => {
          const optional = Uint8Array.from([0, 1, 0xe0, 0, 2, 3, 97, 98, 99, 0, 3]);
          const { format } = await parse(box('esds', es(concat(optional, decoder(descriptor(5, als))))));
          assert.equal(format.codec, 'MPEG-4/ALS');
        });

        it('accepts a four-byte descriptor length and skips unrelated descriptors', async () => {
          const body = concat(
            new Uint8Array(3),
            descriptor(7, new Uint8Array()),
            decoder(concat(descriptor(7, new Uint8Array()), descriptor(5, als)))
          );
          const data = concat(
            new Uint8Array(4),
            descriptor(7, new Uint8Array()),
            Uint8Array.of(3, 0x80, 0x80, 0x80, body.length),
            body
          );
          assert.equal((await parse(box('esds', data))).format.codec, 'MPEG-4/ALS');
        });

        for (const [name, data] of [
          ['no ES descriptor', concat(new Uint8Array(4), descriptor(7, new Uint8Array()))],
          ['no decoder descriptor', es(concat(new Uint8Array(3), descriptor(7, new Uint8Array())))],
          ['no decoder-specific data', es(concat(new Uint8Array(3), decoder(new Uint8Array())))],
          [
            'non-audio stream',
            es(
              concat(
                new Uint8Array(3),
                descriptor(4, concat(Uint8Array.of(0x40, 0x11), new Uint8Array(11), descriptor(5, als)))
              )
            )
          ],
          [
            'another object-type indication',
            es(
              concat(
                new Uint8Array(3),
                descriptor(4, concat(Uint8Array.of(0x66, 0x15), new Uint8Array(11), descriptor(5, als)))
              )
            )
          ]
        ] as const) {
          it(`preserves the fallback with ${name}`, async () => {
            assert.equal((await parse(box('esds', data))).format.codec, 'MPEG-4/AAC');
          });
        }

        for (const [name, data] of [
          ['full-box header', new Uint8Array(3)],
          ['descriptor length', concat(new Uint8Array(4), Uint8Array.of(3))],
          ['oversized descriptor', concat(new Uint8Array(4), Uint8Array.of(3, 100))],
          ['overlong length', concat(new Uint8Array(4), Uint8Array.of(3, 0x80, 0x80, 0x80, 0x80, 0))],
          ['ES header', es(new Uint8Array(2))],
          ['dependency field', es(Uint8Array.of(0, 1, 0x80))],
          ['URL length', es(Uint8Array.of(0, 1, 0x40))],
          ['URL value', es(Uint8Array.of(0, 1, 0x40, 10))],
          ['OCR field', es(Uint8Array.of(0, 1, 0x20))],
          ['decoder header', es(concat(new Uint8Array(3), descriptor(4, new Uint8Array(12))))],
          ['empty AudioSpecificConfig', config(new Uint8Array())],
          ['truncated escaped object type', config(Uint8Array.of(0xf8))]
        ] as const) {
          it(`rejects a truncated or malformed ${name}`, async () => {
            await rejects(parse(box('esds', data)), Mp4ContentError);
          });
        }

        for (const [name, data] of [
          ['short header', new Uint8Array(7)],
          ['short extended header', concat(Uint8Array.of(0, 0, 0, 1), new Uint8Array(11))],
          ['undersized box', Uint8Array.of(0, 0, 0, 4, 0, 0, 0, 0)],
          ['oversized box', Uint8Array.of(0, 0, 1, 0, 0, 0, 0, 0)],
          ['oversized extended box', Uint8Array.of(0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0)]
        ] as const) {
          it(`rejects a ${name} inside the sample entry`, async () => {
            await rejects(parse(data), Mp4ContentError);
          });
        }

        it('rejects a truncated version-1 sample entry', async () => {
          await rejects(
            mm.parseBuffer(
              mp4({ handler: 'soun', dataFormat: 'mp4a', entrySize: 36, audioLike: true, audioVersion: 1 }),
              'audio/mp4'
            ),
            Mp4ContentError
          );
        });

        it('does not charge codec descriptors to the user tag limit', async () => {
          const data = concat(new Uint8Array(4), ...Array.from({ length: 65 }, () => descriptor(7, new Uint8Array())));
          await parse(box('esds', data), { maxMetadataEntries: 1 });
        });
      });

      it('reports one track for multiple sample descriptions', async () => {
        const { format } = await mm.parseBuffer(
          mp4({
            handler: 'soun',
            dataFormat: 'mp4a',
            entrySize: 36,
            audioLike: true,
            descriptionCount: 2
          }),
          { mimeType: 'audio/mp4' }
        );
        assert.lengthOf(format.trackInfo, 1);
        assert.include(format.trackInfo[0], { id: 1, type: mm.TrackType.audio, codecId: 'mp4a' });
      });

      it('reports tracks without sample descriptions', async () => {
        const { format } = await mm.parseBuffer(mp4({ ...videoTrack, noDescription: true }), { mimeType: 'video/mp4' });
        assert.lengthOf(format.trackInfo, 1);
        assert.include(format.trackInfo[0], { id: 1, type: mm.TrackType.video, duration: 1 });
        assert.isUndefined(format.trackInfo[0].codecName);
        assert.isFalse(format.hasAudio);
        assert.isTrue(format.hasVideo);
      });

      for (const [handler, type] of [
        ['vide', mm.TrackType.video],
        ['soun', mm.TrackType.audio],
        ['audi', mm.TrackType.audio],
        ['text', mm.TrackType.subtitle],
        ['sbtl', mm.TrackType.subtitle],
        ['subt', mm.TrackType.subtitle],
        ['clcp', mm.TrackType.subtitle],
        ['meta', mm.TrackType.metadata],
        ['mdta', mm.TrackType.metadata]
      ] as const) {
        it(`classifies ${handler} tracks independently of sample rate`, async () => {
          const { format } = await mm.parseBuffer(mp4({ handler, dataFormat: 'test', entrySize: 16 }), {
            mimeType: 'video/mp4'
          });
          assert.strictEqual(format.trackInfo[0].type, type);
          assert.isUndefined(format.trackInfo[0].audio);
        });
      }

      it('keeps an unknown handler unclassified', async () => {
        const { format } = await mm.parseBuffer(
          mp4({ handler: 'zzzz', dataFormat: 'test', entrySize: 36, audioLike: true }),
          { mimeType: 'video/mp4' }
        );
        assert.isUndefined(format.trackInfo[0].type);
        assert.isUndefined(format.trackInfo[0].audio);
        assert.isFalse(format.hasAudio);
      });

      it('decodes packed ISO language codes', async () => {
        const language = (5 << 10) | (14 << 5) | 7; // eng
        const { format } = await mm.parseBuffer(mp4({ ...videoTrack, language }), { mimeType: 'video/mp4' });
        assert.strictEqual(format.trackInfo[0].language, 'eng');
      });

      for (const spec of [
        { ...videoTrack, timeScale: 0 },
        { ...videoTrack, duration: 0xffffffff }
      ]) {
        it(`omits unknown duration (scale=${spec.timeScale ?? timeScale}, duration=${spec.duration ?? timeScale})`, async () => {
          const { format } = await mm.parseBuffer(mp4(spec), { mimeType: 'video/mp4' });
          assert.isUndefined(format.trackInfo[0].duration);
          assert.isUndefined(format.trackInfo[0].bitrate);
        });
      }

      for (const sizes of [{ fixedSampleSize: 100, sampleCount: 3 }, { sampleSizes: [50, 150, 100] }]) {
        it(`calculates a track bitrate from ${sizes.sampleSizes ? 'variable' : 'fixed'} sample sizes`, async () => {
          const { format } = await mm.parseBuffer(mp4({ ...videoTrack, ...sizes }), { mimeType: 'video/mp4' });
          assert.strictEqual(format.trackInfo[0].duration, 1);
          assert.strictEqual(format.trackInfo[0].bitrate, 2400);
        });
      }

      // A metadata sample entry is not an AudioSampleEntry, and may be shorter than one
      for (const entrySize of [16, 18, 24, 34, 36]) {
        it(`parses a metadata sample entry of ${entrySize} bytes`, async () => {
          const buf = mp4(videoTrack, { handler: 'meta', dataFormat: 'djmd', entrySize });

          const { format } = await mm.parseBuffer(buf, { mimeType: 'video/mp4' });

          assert.strictEqual(format.hasVideo, true, 'format.hasVideo');
          assert.isUndefined(format.numberOfChannels, 'format.numberOfChannels');
        });
      }

      it('does not derive audio properties from a metadata track', async () => {
        const buf = mp4(videoTrack, { handler: 'meta', dataFormat: 'djmd', entrySize: 36, audioLike: true });

        const { format } = await mm.parseBuffer(buf, { mimeType: 'video/mp4' });

        assert.isUndefined(format.numberOfChannels, 'format.numberOfChannels');
        assert.isUndefined(format.sampleRate, 'format.sampleRate');
        assert.isUndefined(format.bitsPerSample, 'format.bitsPerSample');
        assert.isUndefined(format.trackInfo[1].audio, 'metadata track is not described as audio');
      });

      it('derives audio properties from a sound track', async () => {
        const buf = mp4(videoTrack, { handler: 'soun', dataFormat: 'mp4a', entrySize: 36, audioLike: true });

        const { format } = await mm.parseBuffer(buf, { mimeType: 'video/mp4' });

        assert.strictEqual(format.numberOfChannels, 2, 'format.numberOfChannels');
        assert.strictEqual(format.sampleRate, timeScale, 'format.sampleRate');
        assert.strictEqual(format.bitsPerSample, 16, 'format.bitsPerSample');
      });

      it('reports the data format of a non-audio track', async () => {
        const buf = mp4(videoTrack, { handler: 'meta', dataFormat: 'djmd', entrySize: 20 });

        const { format } = await mm.parseBuffer(buf, { mimeType: 'video/mp4' });

        assert.strictEqual(format.trackInfo[0].codecName, '<avc1>', 'video track codec name');
        assert.strictEqual(format.trackInfo[1].codecName, '<djmd>', 'metadata track codec name');
      });

      it('handles the handler box declared after the media information box', async () => {
        const buf = mp4(videoTrack, {
          handler: 'soun',
          dataFormat: 'mp4a',
          entrySize: 36,
          audioLike: true,
          handlerAfterMinf: true
        });

        const { format } = await mm.parseBuffer(buf, { mimeType: 'video/mp4' });

        assert.strictEqual(format.numberOfChannels, 2, 'format.numberOfChannels');
        assert.strictEqual(format.sampleRate, timeScale, 'format.sampleRate');
      });
    });
  });

  describe('Track Header (tkhd) atom', () => {
    const MAC_EPOCH_OFFSET = 2082844800; // seconds between 1904-01-01 and 1970-01-01

    // The entries a, b, c and d of the matrix, and the rotation for display, clockwise
    const matrices: [name: string, abcd: number[], rotation: number | undefined, uvw?: number[]][] = [
      ['no rotation', [1, 0, 0, 1], 0],
      ['a quarter turn', [0, 1, -1, 0], 90],
      ['a half turn', [-1, 0, 0, -1], 180],
      ['three quarter turns', [0, -1, 1, 0], 270],
      ['a mirror', [-1, 0, 0, 1], undefined],
      ['a mirror with a quarter turn', [0, 1, 1, 0], undefined],
      ['a scale', [2, 0, 0, 2], undefined],
      // u, v and w, as 2.30 fixed-point numbers
      ['a quarter turn with perspective', [0, 1, -1, 0], undefined, [0x100000, 0, 0x40000000]],
      ['a quarter turn with a scale in w', [0, 1, -1, 0], undefined, [0, 0, 0x20000000]]
    ];

    function writeMatrix(
      view: DataView,
      offset: number,
      [a, b, c, d]: number[],
      [u, v, w]: number[] = [0, 0, 0x40000000]
    ): void {
      [a * 65536, b * 65536, u, c * 65536, d * 65536, v, 0, 0, w].forEach((value, index) => {
        view.setInt32(offset + 4 * index, value);
      });
    }

    describe.each(matrices)('reads the rotation of %s', (_name, abcd, rotation, uvw) => {
      it.each([
        [0, 40],
        [1, 52]
      ])('from a version %s header', (version, matrixOffset) => {
        const buf = new Uint8Array(matrixOffset + 44);
        buf[0] = version;
        const view = new DataView(buf.buffer);
        writeMatrix(view, matrixOffset, abcd, uvw);
        view.setUint32(matrixOffset + 36, 640 * 65536);
        view.setUint32(matrixOffset + 40, 360 * 65536);
        const header = new TrackHeaderAtom(buf.length).get(buf, 0);
        assert.strictEqual(header.rotation, rotation);
        assert.strictEqual(header.displayWidth, 640);
        assert.strictEqual(header.displayHeight, 360);
      });

      it('in the video track of a file', async () => {
        const data = fs.readFileSync(path.join(mp4Samples, 'mp4-video.mp4'));
        const plain = (await mm.parseBuffer(data)).format.trackInfo.find(track => track.video);
        assert.isUndefined(plain?.video?.rotation, 'rotation of the sample as it is');
        const tkhd = data.indexOf('tkhd') + 4;
        assert.strictEqual(data[tkhd], 0, 'version of the track header');
        writeMatrix(new DataView(data.buffer, data.byteOffset), tkhd + 40, abcd, uvw);
        const video = (await mm.parseBuffer(data)).format.trackInfo.find(track => track.video)?.video;
        // No rotation is not reported
        assert.strictEqual(video?.rotation, rotation || undefined);
        // The sizes are those of the picture as stored
        assert.strictEqual(video?.displayWidth, plain?.video?.displayWidth);
        assert.strictEqual(video?.displayHeight, plain?.video?.displayHeight);
      });
    });

    for (const [version, minimumLength] of [
      [0, 38],
      [1, 50]
    ]) {
      it(`rejects truncated version ${version} headers at every field boundary`, () => {
        for (let length = 0; length < minimumLength; ++length) {
          const buf = new Uint8Array(length);
          if (length > 0) {
            buf[0] = version;
          }
          assert.throws(() => new TrackHeaderAtom(length).get(buf, 0), Mp4ContentError, 'Truncated tkhd header');
        }
      });

      it(`respects version ${version} atom and buffer boundaries at a nonzero offset`, () => {
        const off = 8;
        const buf = new Uint8Array(off + minimumLength + 8);
        buf[off] = version;
        new DataView(buf.buffer).setUint16(off + minimumLength - 2, 256);

        assert.strictEqual(new TrackHeaderAtom(minimumLength).get(buf, off).volume, 256);
        assert.throws(
          () => new TrackHeaderAtom(minimumLength - 1).get(buf, off),
          Mp4ContentError,
          'Truncated tkhd header'
        );
        assert.throws(
          () => new TrackHeaderAtom(minimumLength).get(buf.subarray(0, off + minimumLength - 1), off),
          Mp4ContentError,
          'Truncated tkhd header'
        );
      });

      it(`rejects issue #2747 version ${version} through parseBuffer with a parse error`, async () => {
        function box(name: string, body: Buffer): Buffer {
          const buf = Buffer.alloc(8 + body.length);
          buf.writeUInt32BE(buf.length);
          buf.write(name, 4, 4, 'ascii');
          body.copy(buf, 8);
          return buf;
        }

        for (const length of [0, 4, 30, minimumLength - 1]) {
          const body = Buffer.alloc(length);
          if (length > 0) {
            body[0] = version;
          }
          const buf = Buffer.concat([
            box('ftyp', Buffer.from('M4A \0\0\0\0M4A isom')),
            box('moov', box('trak', box('tkhd', body)))
          ]);

          await rejects(
            mm.parseBuffer(buf, { mimeType: 'audio/mp4' }),
            error => error instanceof mm.UnexpectedFileContentError && /Truncated tkhd header/.test(error.message)
          );
        }
      });
    }

    it('reads version 1 (64-bit) creation time, modification time, track ID and duration at the right offsets', () => {
      const buf = new Uint8Array(64);
      const view = new DataView(buf.buffer);
      buf[0] = 1; // version
      buf[3] = 0x07; // flags (track enabled, in movie, in preview)
      view.setBigUint64(4, BigInt(MAC_EPOCH_OFFSET + 1_500_000_000)); // creation time
      view.setBigUint64(12, BigInt(MAC_EPOCH_OFFSET + 1_600_000_000)); // modification time
      view.setUint32(20, 7); // track ID
      view.setBigUint64(28, BigInt(5_000_000_000)); // duration (exceeds 32 bits)

      const header = new TrackHeaderAtom(buf.length).get(buf, 0);

      assert.strictEqual(header.version, 1, 'version');
      assert.strictEqual(header.trackId, 7, 'trackId');
      assert.strictEqual(header.duration, 5_000_000_000, 'duration');
      assert.strictEqual(header.creationTime.getTime(), 1_500_000_000 * 1000, 'creationTime');
      assert.strictEqual(header.modificationTime.getTime(), 1_600_000_000 * 1000, 'modificationTime');
    });

    it('reads version 0 (32-bit) track ID and duration', () => {
      const buf = new Uint8Array(64);
      const view = new DataView(buf.buffer);
      buf[0] = 0; // version
      buf[3] = 0x07; // flags
      view.setUint32(4, MAC_EPOCH_OFFSET + 1000); // creation time
      view.setUint32(8, MAC_EPOCH_OFFSET + 2000); // modification time
      view.setUint32(12, 3); // track ID
      view.setUint32(20, 12345); // duration

      const header = new TrackHeaderAtom(buf.length).get(buf, 0);

      assert.strictEqual(header.version, 0, 'version');
      assert.strictEqual(header.trackId, 3, 'trackId');
      assert.strictEqual(header.duration, 12345, 'duration');
      assert.strictEqual(header.creationTime.getTime(), 1000 * 1000, 'creationTime');
      assert.strictEqual(header.modificationTime.getTime(), 2000 * 1000, 'modificationTime');
    });

    it('throws on an unsupported version', () => {
      const buf = new Uint8Array(64);
      buf[0] = 2; // version

      assert.throws(() => new TrackHeaderAtom(buf.length).get(buf, 0), /Invalid tkhd version header/);
    });
  });

  describe('MP4 atom size validation (GHSA-qc8q-pw95-mq6c)', () => {
    // https://github.com/Borewit/music-metadata/issues/2552
    it('rejects an M4A file with an atom size exceeding the remaining bytes', async () => {
      // Audio and top-level padding were removed; the malformed metadata is unchanged.
      const filePath = path.join(mp4Samples, 'issue-2552.m4a');

      await rejects(
        mm.parseFile(filePath),
        error => error instanceof Mp4ContentError && /exceeds remaining bytes/.test(error.message)
      );
    });

    function box(name: string, payload: Buffer = Buffer.alloc(0), size?: bigint, extended = false): Buffer {
      const header = Buffer.alloc(extended ? 16 : 8);
      header.writeUInt32BE(extended ? 1 : Number(size ?? BigInt(header.length + payload.length)));
      header.write(name, 4, 'latin1');
      if (extended) {
        header.writeBigUInt64BE(size ?? BigInt(header.length + payload.length), 8);
      }
      return Buffer.concat([header, payload]);
    }

    for (const stream of [false, true]) {
      describe(stream ? 'unknown-size stream' : 'buffer', () => {
        async function rejectBeforeAllocation(buffer: Buffer, message: RegExp): Promise<void> {
          const tokenizer = stream
            ? await fromStream(Readable.from([buffer], { objectMode: false }))
            : fromBuffer(buffer);
          tokenizer.fileInfo.mimeType = 'audio/mp4';
          const readToken = tokenizer.readToken.bind(tokenizer);
          tokenizer.readToken = (token, position) => {
            // Fail safely if a regression attempts to allocate an attacker-sized buffer.
            assert.ok(token.len <= 1024, `Unvalidated allocation: ${token.len}`);
            return readToken(token, position);
          };
          try {
            await rejects(
              mm.parseFromTokenizer(tokenizer),
              error => error instanceof Mp4ContentError && message.test(error.message)
            );
          } finally {
            await tokenizer.close();
          }
        }

        for (const name of ['mvhd', 'stsd', 'stsz', 'date', 'ftyp', 'chap']) {
          for (const size of [0xffffffffffffffffn, 0x20000000000000n, 0x10000000n]) {
            it(`rejects ${name} with extended size ${size} before allocation`, async () => {
              await rejectBeforeAllocation(
                box(name, Buffer.alloc(0), size, true),
                /exceeds remaining bytes|size exceeds|buffering limit/
              );
            });
          }
          it(`rejects oversized normal ${name} before allocation`, async () => {
            await rejectBeforeAllocation(
              box(name, Buffer.alloc(0), 0xffffffffn),
              /exceeds remaining bytes|size exceeds|buffering limit/
            );
          });
        }

        for (const size of [2n, 7n]) {
          it(`rejects normal size ${size} smaller than its header`, async () => {
            await rejectBeforeAllocation(box('date', Buffer.alloc(0), size), /Invalid atom size/);
          });
        }
        for (const size of [0n, 1n, 8n, 15n]) {
          it(`rejects extended size ${size} smaller than its header`, async () => {
            await rejectBeforeAllocation(box('date', Buffer.alloc(0), size, true), /Invalid atom size/);
          });
        }

        it('rejects a child crossing its parent even when bytes follow the parent', async () => {
          const parent = box('moov', box('date', Buffer.alloc(0), 32n));
          await rejectBeforeAllocation(
            Buffer.concat([parent, box('free', Buffer.alloc(32))]),
            /exceeds remaining bytes/
          );
        });

        it('rejects a truncated child header', async () => {
          await rejectBeforeAllocation(box('moov', Buffer.alloc(7)), /Truncated atom header/);
        });

        it('rejects an extended header crossing its parent', async () => {
          await rejectBeforeAllocation(
            box('moov', box('date', Buffer.alloc(0), 16n, true).subarray(0, 8)),
            /Truncated extended atom header/
          );
        });

        it('caps a metadata payload even inside a large declared container', async () => {
          const child = box('date', Buffer.alloc(0), 64n * 1024n * 1024n + 9n);
          await rejectBeforeAllocation(
            box('moov', child, 0x10000000n),
            /exceeds remaining bytes|size exceeds|buffering limit/
          );
        });
      });
    }

    it('preserves traversal order, parent identity and paths without retaining siblings', async () => {
      const data = box('moov', box('udta', Buffer.concat([box('free'), box('skip')])));
      const visited: string[] = [];
      let parent: Atom | null = null;
      const root = await Atom.readAtom(
        fromBuffer(data),
        async atom => {
          visited.push(atom.atomPath);
          if (parent) {
            assert.strictEqual(atom.parent, parent);
          }
          parent = atom.parent;
        },
        null,
        data.length
      );
      assert.deepEqual(visited, ['moov.udta.free', 'moov.udta.skip']);
      assert.strictEqual(parent?.parent, root);
    });

    describe('QuickTime user data list ending with a 32-bit zero', () => {
      const date = box('date', Buffer.from('2026'));
      const terminator = Buffer.alloc(4);

      it('reads the user data and the atoms after it', async () => {
        const data = box(
          'moov',
          Buffer.concat([box('udta', Buffer.concat([date, terminator])), box('udta', box('date', Buffer.from('2027')))])
        );
        const { native } = await mm.parseBuffer(data, 'video/quicktime');
        assert.deepEqual(native.iTunes, [
          { id: 'date', value: '2026' },
          { id: 'date', value: '2027' }
        ]);
      });

      it('accepts a user data list holding the terminator only', async () => {
        await mm.parseBuffer(box('moov', box('udta', terminator)), 'video/quicktime');
      });

      it('rejects 4 other bytes at the end of the user data', async () => {
        const data = box('moov', box('udta', Buffer.concat([date, Buffer.from([0, 0, 0, 1])])));
        await rejects(mm.parseBuffer(data, 'video/quicktime'), /Truncated atom header/);
      });

      it('rejects a 32-bit zero at the end of another container', async () => {
        const data = box('moov', Buffer.concat([box('udta', date), terminator]));
        await rejects(mm.parseBuffer(data, 'video/quicktime'), /Truncated atom header/);
      });
    });

    it('deduplicates normalized brands in first-seen order', async () => {
      const { format } = await mm.parseBuffer(box('ftyp', Buffer.from('M4A isomM4A mp42isom', 'latin1')), 'audio/mp4');
      assert.equal(format.container, 'M4A/isom/mp42');
    });

    describe('open-ended containers', () => {
      async function parseStream(payload: Buffer): Promise<mm.IAudioMetadata> {
        const stream = Readable.from([box('moov', payload, 0n)], { objectMode: false });
        try {
          return await mm.parseStream(stream, { mimeType: 'audio/mp4' });
        } finally {
          stream.destroy();
        }
      }

      it('accepts clean EOF after finite children', async () => {
        const { native, format } = await parseStream(Buffer.concat([box('date', Buffer.from('2026')), box('free')]));
        assert.deepEqual(native.iTunes, [{ id: 'date', value: '2026' }]);
        assert.isFalse(format.hasAudio, 'No audio tracks are present');
      });

      it('accepts an empty container', async () => {
        await parseStream(Buffer.alloc(0));
      });

      it('accepts nested open-ended containers', async () => {
        const { native } = await parseStream(box('udta', box('date', Buffer.from('2026')), 0n));
        assert.deepEqual(native.iTunes, [{ id: 'date', value: '2026' }]);
      });

      it('accepts a 32-bit zero at the end of an open-ended user data list', async () => {
        const { native } = await parseStream(
          box('udta', Buffer.concat([box('date', Buffer.from('2026')), Buffer.alloc(4)]), 0n)
        );
        assert.deepEqual(native.iTunes, [{ id: 'date', value: '2026' }]);
      });

      for (const length of [1, 2, 3, 5, 6, 7]) {
        it(`rejects ${length} zero bytes at the end of an open-ended user data list`, async () => {
          await rejects(parseStream(box('udta', Buffer.alloc(length), 0n)), /Truncated atom header/);
        });
      }

      for (const length of [1, 2, 3, 4, 5, 6, 7]) {
        it(`rejects a partial child header of ${length} bytes`, async () => {
          await rejects(parseStream(box('free').subarray(0, length)), /Truncated atom header/);
        });
      }

      it('does not swallow EOF in an extended child header', async () => {
        await rejects(parseStream(box('date', Buffer.alloc(0), 16n, true).subarray(0, 12)), EndOfStreamError);
      });

      it('does not swallow EOF in a child payload', async () => {
        await rejects(parseStream(box('date', Buffer.from('abc'), 16n)), EndOfStreamError);
      });
    });

    for (const length of [0, 1, 2, 3, 4, 5, 6, 7, 9, 10, 11]) {
      it(`rejects an ftyp payload of ${length} bytes before reading brands`, async () => {
        const tokenizer = fromBuffer(
          Buffer.concat([box('ftyp', Buffer.alloc(length)), box('date', Buffer.from('2026'))]),
          { fileInfo: { mimeType: 'audio/mp4' } }
        );
        await rejects(mm.parseFromTokenizer(tokenizer), /Invalid ftyp payload length/);
        assert.strictEqual(tokenizer.position, 8, 'Only the atom header was consumed');
      });
    }

    for (const name of ['ftyp', 'chap', 'stsd', 'stsz']) {
      it(`rejects an oversized incremental ${name} before consuming its payload`, async () => {
        const tokenizer = await fromStream(
          Readable.from([box(name, Buffer.alloc(8), 64n * 1024n * 1024n + 12n)], { objectMode: false })
        );
        tokenizer.fileInfo.mimeType = 'audio/mp4';
        try {
          await rejects(
            mm.parseFromTokenizer(tokenizer),
            error => error instanceof Mp4ContentError && /buffering limit/.test(error.message)
          );
          assert.strictEqual(tokenizer.position, 8, 'Only the atom header was consumed');
        } finally {
          await tokenizer.close();
        }
      });
    }

    it('accepts an eight-byte ftyp payload and preserves the following sibling', async () => {
      const { format, native } = await mm.parseBuffer(
        Buffer.concat([
          box('ftyp', Buffer.from([0x4d, 0x34, 0x41, 0x20, 0, 0, 0, 0])),
          box('date', Buffer.from('2026'))
        ]),
        'audio/mp4'
      );
      assert.strictEqual(format.container, 'M4A');
      assert.deepEqual(native.iTunes, [{ id: 'date', value: '2026' }]);
    });

    it('dispatches large media payloads without applying the metadata limit', async () => {
      const size = 128n * 1024n * 1024n;
      const tokenizer = await fromStream(
        Readable.from([box('mdat', Buffer.alloc(0), size, true)], { objectMode: false })
      );
      tokenizer.fileInfo.mimeType = 'audio/mp4';
      let skipped = 0;
      tokenizer.ignore = async length => {
        skipped += length;
        return length;
      };
      try {
        await mm.parseFromTokenizer(tokenizer);
        assert.strictEqual(skipped, Number(size) - 16);
      } finally {
        await tokenizer.close();
      }
    });

    it('checks the remaining file bytes at a nonzero offset', async () => {
      const tokenizer = fromBuffer(Buffer.concat([box('free'), box('date', Buffer.alloc(0), 16n)]));
      await tokenizer.ignore(8);
      await rejects(
        Atom.readAtom(tokenizer, async () => assert.fail('Must not dispatch'), null, 100),
        /exceeds remaining bytes/
      );
    });

    it('accepts a size-zero container and child ending exactly at the boundary', async () => {
      const { native } = await mm.parseBuffer(box('moov', box('date', Buffer.from('2026'), 0n), 0n), 'audio/mp4');
      assert.deepEqual(native.iTunes, [{ id: 'date', value: '2026' }]);
    });

    it('accepts an extended metadata data atom and preserves the following sibling', async () => {
      const dataHeader = Buffer.alloc(8);
      dataHeader.writeUInt32BE(1); // UTF-8 data type
      const title = box('©nam', box('data', Buffer.concat([dataHeader, Buffer.from('Title')]), undefined, true));
      const { common, native } = await mm.parseBuffer(
        box('moov', Buffer.concat([box('ilst', title), box('date', Buffer.from('2026'))])),
        'audio/mp4'
      );
      assert.strictEqual(common.title, 'Title');
      assert.deepEqual(
        native.iTunes.find(tag => tag.id === 'date'),
        { id: 'date', value: '2026' }
      );
    });

    it('does not apply the metadata buffering limit to media data', async () => {
      const size = 128n * 1024n * 1024n;
      const tokenizer = await fromStream(
        Readable.from([box('mdat', Buffer.alloc(0), size, true)], { objectMode: false })
      );
      try {
        await Atom.readAtom(
          tokenizer,
          async (atom, length) => {
            assert.strictEqual(atom.header.name, 'mdat');
            assert.strictEqual(length, Number(size) - 16);
          },
          null,
          Number.POSITIVE_INFINITY
        );
      } finally {
        await tokenizer.close();
      }
    });
  });

  describe('Chapters', () => {
    describe('Audiobook fixtures', async () => {
      /**
       * Source audio-book: https://librivox.org/the-babys-songbook-by-walter-crane/
       */
      describe('BabysSongbook_librivox.m4b', async () => {
        function checkMetadata(metadata: mm.IAudioMetadata) {
          const { common, format } = metadata;

          assert.deepEqual(format.container, 'M4A/3gp5/isom', 'format.container');
          assert.deepEqual(format.codec, 'MPEG-4/AAC', 'format.codec');
          assert.approximately(format.duration!, 991.213, 1 / 500, 'format.duration');
          assert.deepEqual(format.hasAudio, true, 'format.hasAudio');
          assert.deepEqual(format.hasVideo, false, 'format.hasVideo');

          assert.strictEqual(common.title, 'Babys Songbook', 'common.title');
          assert.strictEqual(common.artist, 'Walter Crane', 'common.artists');
          assert.isUndefined(common.artists, 'a display credit is not an artist list');
          assert.deepEqual(common.genres, ['Audiobook']);
          assert.strictEqual(common.encodedBy, 'Chapter and Verse V 1.5');
          assert.deepEqual(common.discNumber, undefined, 'common.discNumber');
          assert.deepEqual(common.trackNumber, undefined, 'common.trackNumber');
          assert.isUndefined(common.comments, 'common.comment');
          assert.strictEqual(common.chapters, format.chapters, 'legacy chapter alias');

          const iTunes = mm.orderTags(metadata.native.iTunes);
          assert.deepEqual(iTunes.stik, [2], 'iTunes.stik = 2 = Audiobook'); // Ref: http://www.zoyinc.com/?p=1004

          assert.deepEqual(format.chapters, [
            {
              sampleOffset: 0,
              timeScale: 44100,
              start: 0,
              end: 2690214,
              title: "01 - Baby's Opera: 01 - Girls and Boys"
            },
            {
              sampleOffset: 2690214,
              timeScale: 44100,
              start: 2690214,
              end: 5072343,
              title: "02 - Baby's Opera: 02 - The Mulberry Bush"
            },
            {
              sampleOffset: 5072343,
              timeScale: 44100,
              start: 5072343,
              end: 8335466,
              title: "03 - Baby's Opera: 03 - Oranges and Lemons"
            },
            {
              sampleOffset: 8335466,
              timeScale: 44100,
              start: 8335466,
              end: 10539994,
              title: "04 - Baby's Opera: 04 - St. Paul's Steeple"
            },
            {
              sampleOffset: 10539994,
              timeScale: 44100,
              start: 10539994,
              end: 12260367,
              title: "05 - Baby's Opera: 05 - My Lady's Garden"
            },
            {
              sampleOffset: 12260367,
              timeScale: 44100,
              start: 12260367,
              end: 14112293,
              title: "06 - Baby's Opera: 12 - Dickory Dock"
            },
            {
              sampleOffset: 14112293,
              timeScale: 44100,
              start: 14112293,
              end: 16405319,
              title: "07 - Baby's Opera: 22 - Baa!Baa!Black Sheep"
            },
            {
              sampleOffset: 16405319,
              timeScale: 44100,
              start: 16405319,
              end: 19051667,
              title: "08 - Baby's Bouquet: 01 - Dedication and Polly put the Kettle On"
            },
            {
              sampleOffset: 19051667,
              timeScale: 44100,
              start: 19051667,
              end: 21653824,
              title: "09 - Baby's Bouquet: 02 - Hot Cross Buns"
            },
            {
              sampleOffset: 21653824,
              timeScale: 44100,
              start: 21653824,
              end: 30429742,
              title: "10 - Baby's Bouquet: 03 - The Little Woman and the Pedlar"
            },
            {
              sampleOffset: 30429742,
              timeScale: 44100,
              start: 30429742,
              end: 37750318,
              title: "11 - Baby's Bouquet: 04 - The Little Disaster"
            },
            {
              sampleOffset: 37750318,
              timeScale: 44100,
              start: 37750318,
              end: 39602731,
              title: "12 - Baby's Bouquet: 05 - The Old Woman of Norwich"
            },
            {
              sampleOffset: 39602731,
              timeScale: 44100,
              start: 39602731,
              end: 41498151,
              title: "13 - Baby's Bouquet: 12 - Lucy Locket"
            },
            {
              sampleOffset: 41498151,
              timeScale: 44100,
              start: 41498151,
              end: 43712512,
              title: "14 - Baby's Bouquet: 18 - The North Wind & the Robin"
            }
          ]);
        }

        const filePath = path.join(mp4Samples, 'BabysSongbook_librivox.m4b');

        it('from a file', async () => {
          const metadata = await mm.parseFile(filePath, { includeChapters: true });
          checkMetadata(metadata);
        });

        it('from a stream', async () => {
          const stream = fs.createReadStream(filePath);
          try {
            const metadata = await mm.parseStream(stream, { mimeType: 'audio/mp4' }, { includeChapters: true });
            checkMetadata(metadata);
          } finally {
            await closeReadStream(stream);
          }
        });
      });
    });

    // https://github.com/Borewit/music-metadata/issues/2510
    // Checked-in public-domain AAC excerpts cover each layout.
    describe('Seekable media', () => {
      const fixtureDirectory = path.join(mp4Samples, 'seekable-chapters');
      let expected: mm.IAudioMetadata;

      beforeAll(async () => {
        expected = await mm.parseFile(path.join(fixtureDirectory, 'leading-normal-single.m4b'), {
          includeChapters: true
        });
        assert.lengthOf(expected.format.chapters, 3);
        assert.deepEqual(
          expected.format.chapters.map(chapter => chapter.title),
          ['Opening Credits', 'Chapter 1', 'Chapter 2']
        );
        assert.deepEqual(
          expected.format.chapters.map(chapter => chapter.start),
          [0, 3000, 7000]
        );
        assert.deepEqual(
          expected.format.chapters.map(chapter => chapter.end),
          [3000, 7000, 10000]
        );
      });

      function chunkTables(buffer: Buffer, offset = 0, end = buffer.length): number[] {
        const tables: number[] = [];
        while (offset < end) {
          const size = buffer.readUInt32BE(offset);
          const name = buffer.toString('ascii', offset + 4, offset + 8);
          if (name === 'stco') {
            tables.push(offset + 16);
          } else if (['moov', 'trak', 'mdia', 'minf', 'stbl'].includes(name)) {
            tables.push(...chunkTables(buffer, offset + 8, offset + size));
          }
          offset += size;
        }
        return tables;
      }

      function fixture(trailingMoov = true, extended = false, split = false) {
        const filename = `${trailingMoov ? 'trailing' : 'leading'}-${extended ? 'extended' : 'normal'}-${split ? 'split' : 'single'}.m4b`;
        const file = path.join(fixtureDirectory, filename);
        // Read a fresh copy so malformed-offset tests never modify the stored fixture.
        const buffer = fs.readFileSync(file);
        let payloadOffset = 0;
        let payloadEnd = 0;
        let moovOffset = 0;
        let chapterTable = 0;
        for (let offset = 0; offset < buffer.length; ) {
          const extendedHeader = buffer.readUInt32BE(offset) === 1;
          const size = extendedHeader ? Number(buffer.readBigUInt64BE(offset + 8)) : buffer.readUInt32BE(offset);
          const headerLength = extendedHeader ? 16 : 8;
          const name = buffer.toString('ascii', offset + 4, offset + 8);
          if (name === 'mdat' && payloadOffset === 0) {
            payloadOffset = offset + headerLength;
            payloadEnd = offset + size;
          } else if (name === 'moov') {
            moovOffset = offset;
            const tables = chunkTables(buffer, offset + headerLength, offset + size);
            chapterTable = tables[tables.length - 1];
          }
          offset += size;
        }
        return { buffer, file, chapterTable, payloadOffset, payloadEnd, moovOffset };
      }

      for (const trailingMoov of [false, true]) {
        for (const extended of [false, true]) {
          for (const split of [false, true]) {
            describe(`${trailingMoov ? 'trailing' : 'leading'} moov, ${extended ? 'extended' : 'normal'} mdat, ${split ? 'two payloads' : 'one payload'}`, () => {
              it('reads chapters from a seekable tokenizer without a known file size', async () => {
                const { buffer } = fixture(trailingMoov, extended, split);
                const tokenizer = fromBuffer(buffer, { fileInfo: { mimeType: 'audio/mp4' } });
                delete tokenizer.fileInfo.size;
                try {
                  const { format } = await mm.parseFromTokenizer(tokenizer, { includeChapters: true });
                  assert.deepEqual(format.chapters, expected.format.chapters);
                  assert.strictEqual(tokenizer.position, buffer.length);
                } finally {
                  await tokenizer.close();
                }
              });

              for (const parser of ['buffer', 'blob', 'file'] as const) {
                it(`reads every chapter from a ${parser}`, async () => {
                  const { buffer, file } = fixture(trailingMoov, extended, split);
                  const options = { includeChapters: true };
                  let metadata: mm.IAudioMetadata;
                  if (parser === 'file') {
                    metadata = await mm.parseFile(file, options);
                  } else if (parser === 'blob') {
                    metadata = await mm.parseBlob(new Blob([new Uint8Array(buffer)], { type: 'audio/mp4' }), options);
                  } else {
                    metadata = await mm.parseBuffer(buffer, 'audio/mp4', options);
                  }
                  assert.deepEqual(metadata.format, {
                    ...expected.format,
                    overallBitrate: (buffer.length * 8) / (expected.format.containerDuration ?? Number.NaN)
                  });
                  assert.deepEqual(metadata.common, expected.common);
                });
              }
            });
          }
        }
      }

      it('restores the tokenizer position and reads no audio payload', async () => {
        const { buffer, payloadOffset, payloadEnd } = fixture();
        const tokenizer = fromBuffer(buffer, { fileInfo: { mimeType: 'audio/mp4' } });
        const readBuffer = tokenizer.readBuffer.bind(tokenizer);
        let mediaBytesRead = 0;
        tokenizer.readBuffer = async (target, options) => {
          const position = options?.position ?? tokenizer.position;
          const bytesRead = await readBuffer(target, options);
          if (position >= payloadOffset && position < payloadEnd) {
            mediaBytesRead += bytesRead;
          }
          return bytesRead;
        };
        const { format } = await mm.parseFromTokenizer(tokenizer, { includeChapters: true });
        assert.deepEqual(format.chapters, expected.format.chapters);
        assert.strictEqual(tokenizer.position, buffer.length);
        assert.isAbove(mediaBytesRead, 0);
        assert.isBelow(mediaBytesRead, 2048, 'Only the small chapter samples should be read');
      });

      for (const includeChapters of [undefined, false]) {
        it(`leaves chapters disabled with includeChapters=${includeChapters}`, async () => {
          const { common, format } = await mm.parseBuffer(fixture().buffer, 'audio/mp4', { includeChapters });
          assert.isUndefined(common.chapters);
          assert.isUndefined(format.chapters);
          assert.strictEqual(format.duration, expected.format.duration);
        });
      }

      for (const trailingMoov of [false, true]) {
        for (const extended of [false, true]) {
          for (const split of [false, true]) {
            it(`${trailingMoov ? 'skips unavailable' : 'preserves'} chapters in a forward-only stream (extended=${extended}, split=${split})`, async () => {
              const stream = Readable.from([fixture(trailingMoov, extended, split).buffer], { objectMode: false });
              const { format } = await mm.parseStream(stream, 'audio/mp4', { includeChapters: true });
              assert.deepEqual(format.chapters, trailingMoov ? undefined : expected.format.chapters);
              assert.strictEqual(format.duration, expected.format.duration);
            });
          }
        }
      }

      for (const location of ['header', 'gap between payloads', 'crossing boundary', 'past final payload'] as const) {
        it(`rejects a forward-only chapter sample in ${location}`, async () => {
          const { buffer, chapterTable, payloadOffset, payloadEnd } = fixture(false, true, true);
          const offset =
            location === 'header'
              ? payloadOffset - 1
              : location === 'gap between payloads'
                ? payloadEnd + 8
                : location === 'crossing boundary'
                  ? payloadEnd - 1
                  : buffer.length + 16;
          // The second chapter belongs to the later mdat; the first ends at the split boundary.
          const entry = location === 'gap between payloads' || location === 'past final payload' ? 1 : 0;
          buffer.writeUInt32BE(offset, chapterTable + entry * 4);
          const stream = Readable.from([buffer], { objectMode: false });
          await rejects(
            mm.parseStream(stream, 'audio/mp4', { includeChapters: true }),
            error => error instanceof Mp4ContentError && /Chapter chunk exceeding media data bounds/.test(error.message)
          );
        });
      }

      for (const location of ['header', 'moov', 'crossing boundary'] as const) {
        it(`rejects a chapter sample in ${location} and restores the position`, async () => {
          const { buffer, chapterTable, payloadOffset, payloadEnd, moovOffset } = fixture();
          const offset =
            location === 'header' ? payloadOffset - 1 : location === 'moov' ? moovOffset + 8 : payloadEnd - 1;
          buffer.writeUInt32BE(offset, chapterTable);
          const tokenizer = fromBuffer(buffer, { fileInfo: { mimeType: 'audio/mp4' } });
          await rejects(
            mm.parseFromTokenizer(tokenizer, { includeChapters: true }),
            error => error instanceof Mp4ContentError && /Chapter chunk exceeding media data bounds/.test(error.message)
          );
          assert.strictEqual(tokenizer.position, buffer.length);
        });
      }
    });

    describe('Chapter tracks and Nero lists', () => {
      const u32 = (value: number) => {
        const bytes = Buffer.alloc(4);
        bytes.writeUInt32BE(value);
        return bytes;
      };
      const u64 = (value: bigint) => {
        const bytes = Buffer.alloc(8);
        bytes.writeBigUInt64BE(value);
        return bytes;
      };
      const box = (name: string, ...payload: Buffer[]) => {
        const body = Buffer.concat(payload);
        return Buffer.concat([u32(body.length + 8), Buffer.from(name), body]);
      };
      const fullBox = (name: string, ...payload: Buffer[]) => box(name, u32(0), ...payload);
      const table = (name: string, rows: number[][]) => fullBox(name, u32(rows.length), ...rows.flat().map(u32));
      const text = (title: string, utf16 = false) => {
        const encoded = Buffer.from(title, utf16 ? 'utf16le' : 'utf8');
        const bytes = utf16 ? Buffer.concat([Buffer.from([0xfe, 0xff]), encoded.swap16()]) : encoded;
        const length = Buffer.alloc(2);
        length.writeUInt16BE(bytes.length);
        return Buffer.concat([length, bytes]);
      };
      const nero = (version = 1, starts = [0, 125_000_000]) =>
        box(
          'udta',
          box(
            'chpl',
            Buffer.from([version, 0, 0, 0]),
            ...(version ? [u32(0)] : []),
            Buffer.from([2]),
            u64(BigInt(starts[0])),
            Buffer.from([7]),
            Buffer.from('Prelude'),
            u64(BigInt(starts[1])),
            Buffer.from([9]),
            Buffer.from('Chapter 1')
          )
        );

      function audiobook({
        trailing = false,
        grouped = true,
        fixed = false,
        offset64 = false,
        version = 0,
        handler = 'text',
        refs = [2],
        neroVersion,
        invalidRuns,
        emptyTitles = false,
        chapterCount,
        orphanReference = false,
        audioTables,
        mediaDuration = 90_000,
        movieDuration,
        neroStarts,
        chapterTiming
      }: {
        trailing?: boolean;
        grouped?: boolean;
        fixed?: boolean;
        offset64?: boolean;
        version?: number;
        handler?: string | null;
        refs?: number[];
        neroVersion?: number;
        invalidRuns?: number[][];
        emptyTitles?: boolean;
        chapterCount?: number;
        orphanReference?: boolean;
        audioTables?: { timing: number[][]; chunks: number[][]; offsets?: number[] };
        mediaDuration?: number;
        movieDuration?: number;
        neroStarts?: number[];
        chapterTiming?: number[][];
      } = {}) {
        const samples = chapterCount
          ? Array.from({ length: chapterCount }, () => text('C'))
          : fixed
            ? [text('Chapter 1'), text('Chapter 2')]
            : [text('Opening Credits'), text('Chapter 1'), text('Chapter 2', true)];
        if (emptyTitles) {
          samples.fill(text(''));
        }
        const sizes = samples.map(sample => sample.length);
        const ftyp = box('ftyp', Buffer.from('M4B '), u32(0), Buffer.from('isom'));
        const audio = Buffer.alloc(100);
        const payload = grouped
          ? Buffer.concat([audio, ...samples])
          : Buffer.concat(samples.flatMap(sample => [audio, sample]));
        const moovFor = (mdatOffset: number) => {
          const tkhd = (id: number) => {
            const header = Buffer.alloc(version ? 96 : 84);
            header[0] = version;
            header.writeUInt32BE(id, version ? 20 : 12);
            return box('tkhd', header);
          };
          const mdhd = () => {
            const header = Buffer.alloc(version ? 36 : 24);
            header[0] = version;
            header.writeUInt32BE(1_000, version ? 20 : 12);
            if (version) {
              header.writeBigUInt64BE(BigInt(mediaDuration), 24);
            } else {
              header.writeUInt32BE(mediaDuration, 16);
            }
            return box('mdhd', header);
          };
          const hdlr = (name: string) => {
            const header = Buffer.alloc(28);
            header.write(name, 8);
            return box('hdlr', header);
          };
          const audioEntry = Buffer.alloc(36);
          audioEntry.writeUInt32BE(36);
          audioEntry.write('mp4a', 4);
          audioEntry.writeUInt16BE(1, 14);
          audioEntry.writeUInt16BE(1, 24);
          audioEntry.writeUInt16BE(16, 26);
          audioEntry.writeUInt16BE(1_000, 32);
          const audioTrack = box(
            'trak',
            tkhd(1),
            box('tref', box('chap', ...refs.map(u32))),
            box(
              'mdia',
              mdhd(),
              hdlr('soun'),
              box(
                'minf',
                box(
                  'stbl',
                  fullBox('stsd', u32(1), audioEntry),
                  table(
                    'stco',
                    audioTables ? (audioTables.offsets ?? [0]).map(offset => [mdatOffset + 8 + offset]) : []
                  ),
                  table('stsc', audioTables?.chunks ?? []),
                  table('stts', audioTables?.timing ?? []),
                  fullBox('stsz', u32(0), u32(0))
                )
              )
            )
          );
          let sampleOffset = mdatOffset + 8;
          const offsets = samples.map(sample => {
            sampleOffset += grouped ? 0 : audio.length;
            const offset = sampleOffset;
            sampleOffset += sample.length;
            return offset;
          });
          if (grouped) {
            offsets.splice(0, offsets.length, mdatOffset + 8 + audio.length);
          }
          const chunkBox = offset64
            ? fullBox('co64', u32(offsets.length), ...offsets.map(offset => u64(BigInt(offset))))
            : table(
                'stco',
                offsets.map(offset => [offset])
              );
          const chapterTrack = box(
            'trak',
            tkhd(2),
            box(
              'mdia',
              mdhd(),
              ...(handler ? [hdlr(handler)] : []),
              box(
                'minf',
                box(
                  'stbl',
                  fullBox('stsd', u32(0)),
                  chunkBox,
                  table('stsc', invalidRuns ?? [[1, grouped ? samples.length : 1, 1]]),
                  table(
                    'stts',
                    chapterTiming ??
                      (chapterCount
                        ? [[chapterCount, 1_000]]
                        : fixed
                          ? [[2, 10_000]]
                          : [
                              [1, 5_000],
                              [2, 30_000]
                            ])
                  ),
                  fullBox('stsz', u32(fixed ? sizes[0] : 0), u32(samples.length), ...(fixed ? [] : sizes.map(u32)))
                )
              )
            )
          );
          const movieHeader = Buffer.alloc(100);
          movieHeader.writeUInt32BE(1_000, 12);
          movieHeader.writeUInt32BE(movieDuration ?? 0, 16);
          return box(
            'moov',
            ...(movieDuration === undefined ? [] : [box('mvhd', movieHeader)]),
            audioTrack,
            ...(orphanReference ? [box('tref', box('chap', u32(99)))] : []),
            chapterTrack,
            ...(neroVersion === undefined ? [] : [nero(neroVersion, neroStarts)])
          );
        };
        const moov = moovFor(ftyp.length + (trailing ? 0 : moovFor(0).length));
        return Buffer.concat(trailing ? [ftyp, box('mdat', payload), moov] : [ftyp, moov, box('mdat', payload)]);
      }

      const chapterList = (metadata: mm.IAudioMetadata) => {
        assert.strictEqual(metadata.common.chapters, metadata.format.chapters, 'legacy chapter alias');
        return metadata.common.chapters?.map(({ title, start, end, timeScale }) => ({ title, start, end, timeScale }));
      };
      const expected = [
        { title: 'Opening Credits', start: 0, end: 5_000, timeScale: 1_000 },
        { title: 'Chapter 1', start: 5_000, end: 35_000, timeScale: 1_000 },
        { title: 'Chapter 2', start: 35_000, end: 65_000, timeScale: 1_000 }
      ];
      const expectedNero = [
        { title: 'Prelude', start: 0, end: 125_000_000, timeScale: 10_000_000 },
        { title: 'Chapter 1', start: 125_000_000, end: 900_000_000, timeScale: 10_000_000 }
      ];

      for (const stream of [false, true]) {
        it(`keeps the owning track's chapter reference when an orphan follows it (${stream ? 'stream' : 'buffer'})`, async () => {
          const buffer = audiobook({ orphanReference: true });
          const metadata = stream
            ? await mm.parseStream(Readable.from([buffer], { objectMode: false }), 'audio/mp4', {
                includeChapters: true
              })
            : await mm.parseBuffer(buffer, 'audio/mp4', { includeChapters: true });
          assert.deepEqual(chapterList(metadata), expected);
          assert.deepInclude(metadata.quality.warnings, {
            message: 'Ignoring track-specific atom moov.tref.chap outside a track'
          });
        });
      }

      describe('MP4 chapters in real audiobook excerpts', () => {
        for (const filename of ['chapters-leading.m4b', 'chapters-nero.m4b']) {
          for (const parser of Parsers) {
            it(`${filename}: ${parser.description}`, async context => {
              const metadata = await parser.parse(
                () => context.skip(),
                path.join(samplePath, 'mp4', filename),
                'audio/mp4',
                {
                  includeChapters: true
                }
              );
              assert.approximately(metadata.format.duration, 10, 0.02);
              assert.strictEqual(metadata.format.codec, 'MPEG-4/AAC');
              assert.deepEqual(
                metadata.format.chapters?.map(({ title, start, end, timeScale }) => ({
                  title,
                  start: start / timeScale,
                  end: end / timeScale
                })),
                [
                  { title: 'Opening Credits', start: 0, end: 3 },
                  { title: 'Chapter 1', start: 3, end: 7 },
                  { title: 'Chapter 2', start: 7, end: filename === 'chapters-leading.m4b' ? 10 : 10.008 }
                ]
              );
              assert.isAbove(metadata.format.containerDuration, 10);
            });
          }
        }
      });

      describe('chapter offsets independent of audio byte layout', () => {
        for (const stream of [false, true]) {
          function parse(buffer: Uint8Array, options: mm.IOptions = {}): Promise<mm.IAudioMetadata> {
            return stream
              ? mm.parseStream(Readable.from([buffer], { objectMode: false }), 'audio/mp4', {
                  ...options,
                  includeChapters: true
                })
              : mm.parseBuffer(buffer, 'audio/mp4', { ...options, includeChapters: true });
          }

          it(`retains chapter offsets when unrelated audio timing is incomplete (${stream ? 'stream' : 'buffer'})`, async () => {
            const buffer = await fs.promises.readFile(path.join(mp4Samples, 'BabysSongbook_librivox.m4b'));
            const baseline = await parse(buffer);
            const timing = buffer.indexOf(Buffer.from('stts'));
            assert.isAtLeast(timing, 0);
            buffer.writeUInt32BE(0, timing + 12);
            const metadata = await parse(buffer);
            assert.isNotEmpty(baseline.format.chapters!);
            assert.deepEqual(metadata.format.chapters, baseline.format.chapters);
          });

          const malformed = [
            { name: 'zero-count timing only', timing: [[0, 100]], chunks: [[1, 1, 1]] },
            { name: 'exhausted timing', timing: [[1, 100]], chunks: [[1, 2, 1]] },
            { name: 'missing first chunk', timing: [[10, 100]], chunks: [[2, 1, 1]] },
            { name: 'zero samples per chunk', timing: [[10, 100]], chunks: [[1, 0, 1]] },
            {
              name: 'duplicate chunk runs',
              timing: [[10, 100]],
              chunks: [
                [1, 1, 1],
                [1, 2, 1]
              ]
            },
            {
              name: 'descending chunk runs',
              timing: [[10, 100]],
              chunks: [
                [1, 1, 1],
                [3, 1, 1],
                [2, 1, 1]
              ]
            },
            { name: 'unsafe sample duration sum', timing: [[0xffffffff, 0xffffffff]], chunks: [[1, 0xffffffff, 1]] }
          ];
          for (const { name, ...audioTables } of malformed) {
            for (const neroVersion of [undefined, 1]) {
              it(`retains chapters despite ${name} in unrelated audio tables (Nero=${neroVersion}, stream=${stream})`, async () => {
                const metadata = await parse(audiobook({ audioTables, neroVersion }));
                assert.deepEqual(chapterList(metadata), expected);
                assert.deepEqual(
                  metadata.format.chapters?.map(chapter => chapter.sampleOffset),
                  [0, 5000, 35000]
                );
              });
            }
          }

          for (const { name, timing, chunks, offsets } of [
            {
              name: 'skippable zero-count runs',
              timing: [
                [0, 99],
                [2, 50]
              ],
              chunks: [[1, 2, 1]],
              offsets: [0]
            },
            {
              name: 'timing runs crossing chunk boundaries',
              timing: [
                [1, 20],
                [3, 30]
              ],
              chunks: [[1, 2, 1]],
              offsets: [0, 50]
            },
            {
              name: 'changing samples per chunk',
              timing: [[4, 25]],
              chunks: [
                [1, 1, 1],
                [2, 3, 1]
              ],
              offsets: [0, 50]
            },
            { name: 'zero-duration samples', timing: [[2, 0]], chunks: [[1, 2, 1]], offsets: [0] }
          ]) {
            it(`retains offsets for ${name} (${stream ? 'stream' : 'buffer'})`, async () => {
              const metadata = await parse(audiobook({ audioTables: { timing, chunks, offsets } }));
              assert.deepEqual(chapterList(metadata), expected);
              assert.deepEqual(
                metadata.format.chapters?.map(chapter => chapter.sampleOffset),
                [0, 5000, 35000]
              );
            });
          }

          it(`sets sample offsets before notifying observers (${stream ? 'stream' : 'buffer'})`, async () => {
            const observed: mm.IChapter[][] = [];
            const metadata = await parse(
              audiobook({ audioTables: { timing: [[2, 0]], chunks: [[1, 2, 1]], offsets: [0] } }),
              {
                observer(event) {
                  if (event.tag.type === 'format' && event.tag.id === 'chapters') {
                    observed.push(event.metadata.format.chapters.map(chapter => ({ ...chapter })));
                  }
                }
              }
            );
            assert.deepEqual(
              metadata.format.chapters?.map(chapter => chapter.sampleOffset),
              [0, 5000, 35000]
            );
            // A copy made during the single event holds the offsets
            assert.deepEqual(observed, [metadata.format.chapters]);
          });

          it(`derives sample offsets when audio timing is absent (${stream ? 'stream' : 'buffer'})`, async () => {
            const metadata = await parse(audiobook({ audioTables: { timing: [], chunks: [[1, 1, 1]] } }));
            assert.deepEqual(chapterList(metadata), expected);
            assert.deepEqual(
              metadata.format.chapters?.map(chapter => chapter.sampleOffset),
              [0, 5000, 35000]
            );
          });
          it(`derives sample offsets when audio chunk mappings are absent (${stream ? 'stream' : 'buffer'})`, async () => {
            const metadata = await parse(audiobook({ audioTables: { timing: [[2, 50]], chunks: [] } }));
            assert.deepEqual(chapterList(metadata), expected);
            assert.deepEqual(
              metadata.format.chapters?.map(chapter => chapter.sampleOffset),
              [0, 5000, 35000]
            );
          });
          it(`omits optional offsets when the audio sample rate is unknown (${stream ? 'stream' : 'buffer'})`, async () => {
            const buffer = audiobook();
            buffer.writeUInt32BE(0, buffer.indexOf('mp4a') + 28);
            const metadata = await parse(buffer);
            assert.deepEqual(chapterList(metadata), expected);
            assert.isTrue(metadata.format.chapters?.every(chapter => chapter.sampleOffset === undefined));
          });
        }
      });

      // Constructed boxes below cover malformed input and table/encoding boundary cases.
      describe('MP4 chapter sample tables', () => {
        for (const stream of [false, true]) {
          const parse = (buffer: Uint8Array, options: mm.IOptions = {}) =>
            stream
              ? mm.parseStream(Readable.from([buffer], { objectMode: false }), 'audio/mp4', {
                  includeChapters: true,
                  ...options
                })
              : mm.parseBuffer(buffer, 'audio/mp4', { includeChapters: true, ...options });

          it(`preserves a QuickTime sample end before the audio ends (${stream ? 'stream' : 'buffer'})`, async () => {
            const metadata = await parse(audiobook({ neroVersion: 1, movieDuration: 90_000 }));
            assert.deepEqual(chapterList(metadata), expected);
            assert.strictEqual(metadata.format.chapters.at(-1).end, 65_000);
            assert.strictEqual(metadata.format.duration, 90);
          });

          it(`preserves zero-duration QuickTime samples (${stream ? 'stream' : 'buffer'})`, async () => {
            const metadata = await parse(
              audiobook({
                chapterTiming: [
                  [1, 0],
                  [2, 30_000]
                ]
              })
            );
            assert.deepEqual(
              metadata.format.chapters.map(({ start, end }) => ({ start, end })),
              [
                { start: 0, end: 0 },
                { start: 0, end: 30_000 },
                { start: 30_000, end: 60_000 }
              ]
            );
          });

          it(`derives Nero's final end from the movie rather than audio duration (${stream ? 'stream' : 'buffer'})`, async () => {
            const observed: mm.IChapter[][] = [];
            const metadata = await parse(audiobook({ refs: [], neroVersion: 1, movieDuration: 100_001 }), {
              observer(event) {
                if (event.tag.type === 'format' && event.tag.id === 'chapters') {
                  assert.strictEqual(event.tag.value, event.metadata.format.chapters);
                  observed.push(event.metadata.format.chapters.map(chapter => ({ ...chapter })));
                }
              }
            });
            assert.strictEqual(metadata.format.duration, 90);
            assert.strictEqual(metadata.format.chapters.at(-1).end, 1_000_010_000);
            assert.deepEqual(observed, [metadata.format.chapters]);
          });

          for (const mediaDuration of [0, 0xffffffff]) {
            it(`omits Nero's final end when duration=${mediaDuration} is unknown (${stream ? 'stream' : 'buffer'})`, async () => {
              const metadata = await parse(audiobook({ refs: [], neroVersion: 1, mediaDuration }));
              assert.isUndefined(metadata.format.duration);
              assert.deepEqual(
                metadata.format.chapters.map(chapter => chapter.end),
                [125_000_000, undefined]
              );
            });
          }

          it(`omits an unsafe Nero final end (${stream ? 'stream' : 'buffer'})`, async () => {
            const metadata = await parse(
              audiobook({ refs: [], neroVersion: 1, version: 1, mediaDuration: 2_000_000_000_000 })
            );
            assert.isDefined(metadata.format.duration);
            assert.deepEqual(
              metadata.format.chapters.map(chapter => chapter.end),
              [125_000_000, undefined]
            );
          });

          for (const neroVersion of [0, 1]) {
            it(`retains limited Nero v${neroVersion} chapters when the next timestamp is unsafe (${stream ? 'stream' : 'buffer'})`, async () => {
              const baseline = await parse(audiobook({ refs: [], neroVersion }), { maxChapterCount: 1 });
              const metadata = await parse(
                audiobook({ refs: [], neroVersion, neroStarts: [0, Number.MAX_SAFE_INTEGER + 1] }),
                { maxChapterCount: 1 }
              );
              assert.deepEqual(chapterList(metadata), [
                { title: 'Prelude', start: 0, end: undefined, timeScale: 10_000_000 }
              ]);
              // A known file duration must not replace an unavailable look-ahead boundary.
              assert.strictEqual(metadata.format.duration, 90);
              // Unknown-size streams may also report an EOF warning for this synthetic fixture.
              assert.deepEqual(metadata.quality.warnings, baseline.quality.warnings);
              assert.includeDeepMembers(metadata.quality.warnings, [
                { message: 'Chapter count exceeds the 1 chapter limit' }
              ]);
            });

            it(`rejects an unsafe retained Nero v${neroVersion} timestamp (${stream ? 'stream' : 'buffer'})`, async () => {
              await rejects(
                parse(audiobook({ refs: [], neroVersion, neroStarts: [0, Number.MAX_SAFE_INTEGER + 1] }), {
                  maxChapterCount: 2
                }),
                error =>
                  error instanceof Mp4ContentError &&
                  /Chapter start exceeds Number.MAX_SAFE_INTEGER/.test(error.message)
              );
            });
          }

          for (const starts of [
            [0, 0],
            [125_000_000, 0],
            [0, 1_000_000_000]
          ]) {
            it(`does not sort or fabricate Nero ends for starts=${starts} (${stream ? 'stream' : 'buffer'})`, async () => {
              const metadata = await parse(audiobook({ refs: [], neroVersion: 1, neroStarts: starts }));
              assert.deepEqual(
                metadata.format.chapters.map(chapter => chapter.start),
                starts
              );
              assert.deepEqual(
                metadata.format.chapters.map(chapter => chapter.end),
                [starts[1] > starts[0] ? starts[1] : undefined, starts[1] < 900_000_000 ? 900_000_000 : undefined]
              );
            });
          }

          it(`does not extend a truncated Nero list to the file duration (${stream ? 'stream' : 'buffer'})`, async () => {
            const buffer = audiobook({ refs: [], neroVersion: 1 });
            // Declare a third entry without adding its bytes, retaining valid media offsets.
            buffer[buffer.indexOf('chpl') + 12] = 3;
            const metadata = await parse(buffer);
            assert.deepEqual(
              metadata.format.chapters.map(chapter => chapter.end),
              [125_000_000, undefined]
            );
          });
        }

        for (const trailing of [false, true]) {
          for (const offset64 of [false, true]) {
            it(`reads grouped samples with ${offset64 ? 'co64' : 'stco'} and ${trailing ? 'trailing' : 'leading'} moov`, async () => {
              const metadata = await mm.parseBuffer(audiobook({ trailing, offset64 }), 'audio/mp4', {
                includeChapters: true
              });
              assert.deepEqual(chapterList(metadata), expected);
              assert.strictEqual(metadata.format.duration, 90);
            });
          }
        }
        it('falls back to Nero when a streamed chapter remains beyond the final payload', async () => {
          const buffer = audiobook({ grouped: false, neroVersion: 1 });
          const table = buffer.indexOf('stco', buffer.indexOf('stco') + 4) + 12;
          buffer.writeUInt32BE(buffer.length + 16, table + 4);
          const stream = Readable.from([buffer], { objectMode: false });
          const metadata = await mm.parseStream(stream, 'audio/mp4', { includeChapters: true });
          assert.deepEqual(chapterList(metadata), expectedNero);
          assert.isTrue(
            metadata.quality.warnings.some(warning => warning.message.includes('Cannot read chapter track'))
          );
        });

        it('expands repeated time-to-sample entries with one sample per chunk', async () => {
          const metadata = await mm.parseBuffer(audiobook({ grouped: false }), 'audio/mp4', { includeChapters: true });
          assert.deepEqual(chapterList(metadata), expected);
        });
        it('uses fixed sample sizes and the declared sample count', async () => {
          const metadata = await mm.parseBuffer(audiobook({ fixed: true }), 'audio/mp4', { includeChapters: true });
          assert.deepEqual(chapterList(metadata), [
            { title: 'Chapter 1', start: 0, end: 10_000, timeScale: 1_000 },
            { title: 'Chapter 2', start: 10_000, end: 20_000, timeScale: 1_000 }
          ]);
        });
        it('reads version 1 track and media headers', async () => {
          const metadata = await mm.parseBuffer(audiobook({ version: 1 }), 'audio/mp4', { includeChapters: true });
          assert.deepEqual(chapterList(metadata), expected);
        });
        it('accepts a chapter track without a handler', async () => {
          const metadata = await mm.parseBuffer(audiobook({ handler: null }), 'audio/mp4', { includeChapters: true });
          assert.deepEqual(chapterList(metadata), expected);
        });
        it('reads grouped chapter samples from a forward-only faststart stream', async () => {
          const metadata = await mm.parseStream(
            Readable.from([audiobook({ trailing: false })], { objectMode: false }),
            'audio/mp4',
            {
              includeChapters: true
            }
          );
          assert.deepEqual(chapterList(metadata), expected);
        });
        for (const neroVersion of [0, 1]) {
          it(`falls back to Nero chpl version ${neroVersion} for a self-reference`, async () => {
            const metadata = await mm.parseBuffer(audiobook({ refs: [1], neroVersion }), 'audio/mp4', {
              includeChapters: true
            });
            assert.deepEqual(chapterList(metadata), expectedNero);
          });
        }
        it('prefers a usable chapter track to a Nero list', async () => {
          const metadata = await mm.parseBuffer(audiobook({ neroVersion: 1 }), 'audio/mp4', { includeChapters: true });
          assert.deepEqual(chapterList(metadata), expected);
        });
        it('falls back to Nero when a chapter track has no titles', async () => {
          const metadata = await mm.parseBuffer(audiobook({ emptyTitles: true, neroVersion: 1 }), 'audio/mp4', {
            includeChapters: true
          });
          assert.deepEqual(chapterList(metadata), expectedNero);
        });
        for (const invalidRuns of [
          [[1, 0, 1]],
          [[0, 1, 1]],
          [
            [1, 1, 1],
            [1, 2, 1]
          ],
          [
            [2, 1, 1],
            [1, 2, 1]
          ],
          [
            [1, 1, 1],
            [0xffffffff, 1, 1]
          ]
        ]) {
          it(`falls back to Nero for invalid chunk runs ${JSON.stringify(invalidRuns)}`, async () => {
            const metadata = await mm.parseBuffer(audiobook({ invalidRuns, neroVersion: 1 }), 'audio/mp4', {
              includeChapters: true
            });
            assert.deepEqual(chapterList(metadata), expectedNero);
          });
        }
        for (const source of ['buffer', 'stream'] as const) {
          for (const [count, limit] of [
            [3, 2],
            [2, 2],
            [1020, 1100]
          ]) {
            it(`applies maxChapterCount=${limit} to ${count} QuickTime chapters from a ${source}`, async () => {
              const data = audiobook({ chapterCount: count });
              const options = { includeChapters: true, maxChapterCount: limit };
              const metadata =
                source === 'buffer'
                  ? await mm.parseBuffer(data, 'audio/mp4', options)
                  : await mm.parseStream(Readable.from([data], { objectMode: false }), 'audio/mp4', options);
              assert.lengthOf(metadata.format.chapters, Math.min(count, limit));
              assert.strictEqual(metadata.format.chapters.at(-1)?.start, (Math.min(count, limit) - 1) * 1000);
              assert.strictEqual(metadata.format.chapters.at(-1)?.end, Math.min(count, limit) * 1000);
              assert.strictEqual(
                metadata.quality.warnings.some(warning => warning.message.includes('chapter limit')),
                count > limit
              );
            });
          }
        }
        for (const neroVersion of [0, 1]) {
          for (const limit of [1, 2, 3]) {
            it(`applies maxChapterCount=${limit} to Nero v${neroVersion} fallback chapters`, async () => {
              const metadata = await mm.parseBuffer(audiobook({ refs: [], neroVersion }), 'audio/mp4', {
                includeChapters: true,
                maxChapterCount: limit
              });
              assert.deepEqual(chapterList(metadata), expectedNero.slice(0, limit));
              assert.strictEqual(
                metadata.quality.warnings.some(warning => warning.message.includes('chapter limit')),
                limit < 2
              );
            });
          }
        }

        it('bounds a large declared chapter count', async () => {
          const metadata = await mm.parseBuffer(audiobook({ chapterCount: 1_020 }), 'audio/mp4', {
            includeChapters: true
          });
          assert.lengthOf(metadata.format.chapters, 1_000);
          assert.strictEqual(metadata.format.chapters[999].start, 999_000);
          assert.match(metadata.quality.warnings[0].message, /chapter limit/);
        });
        it('retains a timestamp when a title sample is empty', async () => {
          const metadata = await mm.parseBuffer(audiobook({ emptyTitles: true }), 'audio/mp4', {
            includeChapters: true
          });
          assert.deepEqual(
            chapterList(metadata),
            expected.map(chapter => ({ ...chapter, title: '' }))
          );
        });
        it('does not use an audio track as a chapter track', async () => {
          const metadata = await mm.parseBuffer(audiobook({ handler: 'soun', neroVersion: 1 }), 'audio/mp4', {
            includeChapters: true
          });
          assert.deepEqual(chapterList(metadata), expectedNero);
        });
        it('does not read Nero chapters unless requested', async () => {
          const metadata = await mm.parseBuffer(audiobook({ refs: [], neroVersion: 1 }), 'audio/mp4');
          assert.isUndefined(metadata.format.chapters);
        });
        it('decodes unsigned 32-bit chunk offsets above 2 GiB', () => {
          const payload = Buffer.concat([u32(0), u32(1), u32(0x80000000)]);
          assert.deepEqual(new StcoAtom(payload.length).get(payload, 0).entries, [0x80000000]);
        });

        it('rejects fixed-width tables exceeding the allocation limit', () => {
          const payload = new Uint8Array(16);
          const view = new DataView(payload.buffer);
          view.setUint32(4, 2);
          assert.throws(
            () => new StcoAtom(payload.length, 1).get(payload, 0),
            Mp4ContentError,
            'MP4 table entry count 2 exceeds entry limit 1'
          );
        });
        it('bounds title text to its own sample and decodes UTF-16', () => {
          const sample = text('Chapter 2', true);
          assert.strictEqual(new ChapterText(sample.length).get(sample, 0), 'Chapter 2');
          const truncated = Buffer.from([0xff, 0xff, 0x41]);
          assert.strictEqual(new ChapterText(truncated.length).get(truncated, 0), 'A');
        });
        it('preserves UTF-16LE chapter titles with accented characters and surrogate pairs', () => {
          const bytes = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Café 🌍', 'utf16le')]);
          const sample = Buffer.alloc(bytes.length + 2);
          sample.writeUInt16BE(bytes.length);
          sample.set(bytes, 2);
          assert.strictEqual(new ChapterText(sample.length).get(sample, 0), 'Café 🌍');
        });
        for (const length of [0, 1]) {
          it(`returns an empty title when the ${length}-byte sample has no length field`, () => {
            assert.strictEqual(new ChapterText(length).get(Buffer.alloc(length), 0), '');
          });
        }
        it('does not decode bytes beyond a chapter sample embedded in a larger buffer', () => {
          const sample = Buffer.from([0xff, 0xff, 0x41]);
          const buffer = Buffer.concat([Buffer.from('prefix'), sample, Buffer.from('unrelated bytes')]);
          assert.strictEqual(new ChapterText(sample.length).get(buffer, 6), 'A');
        });
        it('accepts the largest exact 64-bit chunk offset and rejects an inexact one', () => {
          const exact = BigInt(Number.MAX_SAFE_INTEGER);
          const payload = Buffer.concat([u32(0), u32(1), u64(exact)]);
          assert.deepEqual(new Co64Atom(payload.length).get(payload, 0).entries, [Number.MAX_SAFE_INTEGER]);
          payload.writeBigUInt64BE(exact + 1n, 8);
          assert.throws(
            () => new Co64Atom(payload.length).get(payload, 0),
            /Chunk offset exceeds Number.MAX_SAFE_INTEGER/
          );
        });
        for (const [description, bytes] of [
          ['missing full-box header', Buffer.alloc(4)],
          ['missing version-1 chapter count', Buffer.from([1, 0, 0, 0, 0, 0, 0, 0])],
          ['incomplete chapter timestamp', Buffer.concat([u32(0), Buffer.from([1]), Buffer.alloc(8)])]
        ] as const) {
          it(`returns no Nero chapters for a ${description}`, () => {
            assert.deepEqual(new ChapterListAtom(bytes.length).get(bytes, 0), []);
          });
        }
        it('rejects an unsupported Nero chapter-list version', () => {
          const payload = Buffer.from([2, 0, 0, 0, 0]);
          assert.throws(() => new ChapterListAtom(payload.length).get(payload, 0), /Unsupported chpl version: 2/);
        });
        it('preserves complete Nero chapters when a later title is truncated at the atom boundary', () => {
          const payload = Buffer.concat([
            u32(0),
            Buffer.from([2]),
            u64(0n),
            Buffer.from([7]),
            Buffer.from('Prelude'),
            u64(125_000_000n),
            Buffer.from([9]),
            Buffer.from('Cha')
          ]);
          const buffer = Buffer.concat([Buffer.from('prefix'), payload, Buffer.from('pter 1')]);
          const token = new ChapterListAtom(payload.length);
          assert.deepEqual(token.get(buffer, 6), [{ title: 'Prelude', start: 0, timeScale: 10_000_000 }]);
          assert.isFalse(token.isComplete);
        });
        it('accepts the largest exact Nero timestamp and rejects an inexact one', () => {
          const exact = BigInt(Number.MAX_SAFE_INTEGER);
          const payload = Buffer.concat([u32(0), Buffer.from([1]), u64(exact), Buffer.from([0])]);
          assert.deepEqual(new ChapterListAtom(payload.length).get(payload, 0), [
            { title: '', start: Number.MAX_SAFE_INTEGER, timeScale: 10_000_000 }
          ]);
          payload.writeBigUInt64BE(exact + 1n, 5);
          assert.throws(
            () => new ChapterListAtom(payload.length).get(payload, 0),
            /Chapter start exceeds Number.MAX_SAFE_INTEGER/
          );
        });

        for (const version of [0, 1]) {
          for (const maxChapterCount of [1, 2]) {
            it(`preserves ${maxChapterCount} Nero v${version} chapters when only the look-ahead timestamp is unsafe`, () => {
              const payload = Buffer.concat([
                Buffer.from([version, 0, 0, 0]),
                ...(version ? [u32(0)] : []),
                Buffer.from([maxChapterCount + 1]),
                ...Array.from({ length: maxChapterCount }, (_, index) =>
                  Buffer.concat([u64(BigInt(index)), Buffer.from([0])])
                ),
                u64(BigInt(Number.MAX_SAFE_INTEGER) + 1n),
                Buffer.from([0])
              ]);
              let warnings = 0;
              const token = new ChapterListAtom(payload.length, maxChapterCount, () => ++warnings);
              assert.deepEqual(
                token.get(payload, 0),
                Array.from({ length: maxChapterCount }, (_, index) => ({
                  title: '',
                  start: index,
                  timeScale: 10_000_000,
                  ...(index + 1 < maxChapterCount ? { end: index + 1 } : {})
                }))
              );
              assert.isFalse(token.isComplete);
              assert.strictEqual(warnings, 1);
              assert.throws(
                () => new ChapterListAtom(payload.length, maxChapterCount + 1).get(payload, 0),
                /Chapter start exceeds Number.MAX_SAFE_INTEGER/
              );
            });
          }
        }

        for (const missing of ['timing', 'timing entries', 'chunk entries'] as const) {
          for (const neroVersion of [undefined, 1]) {
            it(`${neroVersion === undefined ? 'rejects' : 'falls back to Nero for'} an incomplete chapter ${missing} table`, async () => {
              const buffer = audiobook({ neroVersion });
              const name = missing.startsWith('timing') ? 'stts' : 'stsc';
              const at = buffer.indexOf(name, buffer.indexOf(name) + 4);
              // Preserve box sizes and media offsets while making the chapter table incomplete.
              if (missing === 'timing entries') {
                buffer.write('free', at);
              } else {
                buffer.writeUInt32BE(missing === 'timing' ? 0 : 1, at + (missing === 'timing' ? 20 : 16));
              }
              const parse = mm.parseBuffer(buffer, 'audio/mp4', {
                includeChapters: true
              });
              if (neroVersion === undefined) {
                await rejects(
                  parse,
                  error => error instanceof Mp4ContentError && /Missing chapter sample/.test(error.message)
                );
              } else {
                const metadata = await parse;
                assert.deepEqual(chapterList(metadata), expectedNero);
                assert.isTrue(
                  metadata.quality.warnings.some(warning => /Missing chapter sample/.test(warning.message))
                );
              }
            });
          }
        }
        it('rejects chapter samples that move backwards in a forward-only stream', async () => {
          const buffer = audiobook({ grouped: false });
          const at = buffer.indexOf('stco', buffer.indexOf('stco') + 4) + 12;
          buffer.writeUInt32BE(buffer.readUInt32BE(at), at + 4);
          await rejects(
            mm.parseStream(Readable.from([buffer], { objectMode: false }), 'audio/mp4', { includeChapters: true }),
            error => error instanceof Mp4ContentError && /Chapter chunk exceeding media data bounds/.test(error.message)
          );
        });
        const titleReads = (buffer: Buffer) => {
          const tokenizer = fromBuffer(buffer, { fileInfo: { mimeType: 'audio/mp4' } });
          const readToken = tokenizer.readToken.bind(tokenizer);
          const lengths: number[] = [];
          tokenizer.readToken = (token, position) => {
            if (token instanceof ChapterText) {
              lengths.push(token.len);
            }
            return readToken(token, position);
          };
          return { tokenizer, lengths };
        };
        for (const size of [0, 1]) {
          it(`retains the timestamp without reading a ${size}-byte chapter title sample`, async () => {
            const buffer = audiobook({ chapterCount: 1, trailing: true });
            const at = buffer.indexOf('stsz', buffer.indexOf('stsz') + 4) + 16;
            buffer.writeUInt32BE(size, at);
            const { tokenizer, lengths } = titleReads(buffer);
            const metadata = await mm.parseFromTokenizer(tokenizer, { includeChapters: true });
            assert.deepEqual(chapterList(metadata), [{ title: '', start: 0, end: 1_000, timeScale: 1_000 }]);
            assert.deepEqual(lengths, []);
          });
        }
        it('reads only the title of an oversized chapter title sample', async () => {
          let buffer = audiobook({ chapterCount: 1, trailing: true });
          const expected = chapterList(await mm.parseBuffer(buffer, 'audio/mp4', { includeChapters: true }));
          const size = 128 * 1024;
          const padding = Buffer.alloc(size - 3);
          const moov = buffer.indexOf('moov') - 4;
          const mdat = buffer.indexOf('mdat') - 4;
          buffer.writeUInt32BE(buffer.readUInt32BE(mdat) + padding.length, mdat);
          buffer = Buffer.concat([buffer.subarray(0, moov), padding, buffer.subarray(moov)]);
          const at = buffer.indexOf('stsz', buffer.indexOf('stsz') + 4) + 16;
          buffer.writeUInt32BE(size, at);
          const metadata = await mm.parseBuffer(buffer, 'audio/mp4', { includeChapters: true });
          assert.notStrictEqual(expected?.[0].title, '');
          assert.deepEqual(chapterList(metadata), expected);
        });
        for (const header of ['missing', 'zero timescale']) {
          for (const version of [0, 1]) {
            for (const stream of [false, true]) {
              for (const neroVersion of [undefined, 1]) {
                it(`${neroVersion === undefined ? 'rejects' : 'falls back to Nero for'} a ${header} chapter media header v${version} (${stream ? 'stream' : 'buffer'})`, async () => {
                  const buffer = audiobook({ version, neroVersion });
                  const at = buffer.indexOf('mdhd', buffer.indexOf('mdhd') + 4);
                  if (header === 'missing') {
                    // Preserve box sizes and offsets while removing only the chapter header.
                    buffer.write('free', at);
                  } else {
                    buffer.writeUInt32BE(0, at + (version ? 24 : 16));
                  }
                  const options = { includeChapters: true };
                  const parse = stream
                    ? mm.parseStream(Readable.from([buffer], { objectMode: false }), 'audio/mp4', options)
                    : mm.parseBuffer(buffer, 'audio/mp4', options);
                  if (neroVersion === undefined) {
                    await rejects(
                      parse,
                      error => error instanceof Mp4ContentError && /Invalid chapter track timescale/.test(error.message)
                    );
                  } else {
                    const metadata = await parse;
                    assert.strictEqual(metadata.format.duration, 90);
                    assert.deepEqual(chapterList(metadata), expectedNero);
                    assert.includeDeepMembers(metadata.quality.warnings, [
                      { message: 'Cannot read chapter track: Invalid chapter track timescale' }
                    ]);
                  }
                });
              }
            }
          }
        }
        it('rejects a chapter offset outside media data when no Nero list is available', async () => {
          const buffer = audiobook();
          const at = buffer.indexOf('stco', buffer.indexOf('stco') + 4) + 12;
          buffer.writeUInt32BE(buffer.length, at);
          await rejects(mm.parseBuffer(buffer, 'audio/mp4', { includeChapters: true }), Mp4ContentError);
        });
      });
    });
  });

  // https://github.com/readest/readest/issues/6262
});

describe('Parse MP4 with an atom that runs past the end of the file', () => {
  it('reports the atom name, offset and sizes', async () => {
    // A 16-byte ftyp precedes an mdat declaring 32 bytes, with only 12 available.
    const truncated = Buffer.alloc(28);
    truncated.writeUInt32BE(16, 0);
    truncated.write('ftyp', 4);
    truncated.write('isom', 8);
    truncated.writeUInt32BE(32, 16);
    truncated.write('mdat', 20);
    await rejects(
      mm.parseBuffer(truncated, 'video/mp4'),
      error =>
        error instanceof Mp4ContentError &&
        error.message === "Atom 'mdat' at offset 16 exceeds remaining bytes: 32 > 12"
    );
  });
});

describe('bounded QuickTime chapter edits', () => {
  function delayedEdit(duration: bigint, version = 1, mediaDuration = 1n): Buffer {
    const width = version ? 8 : 4;
    const size = 2 * width + 4;
    const bytes = Buffer.alloc(8 + 2 * size);
    bytes[0] = version;
    bytes.writeUInt32BE(2, 4);
    if (version) {
      bytes.writeBigUInt64BE(duration, 8);
      bytes.writeBigInt64BE(-1n, 16);
      bytes.writeBigUInt64BE(mediaDuration, 8 + size);
    } else {
      bytes.writeUInt32BE(Number(duration), 8);
      bytes.writeInt32BE(-1, 12);
      bytes.writeUInt32BE(Number(mediaDuration), 8 + size);
    }
    bytes.writeUInt32BE(0x10000, 8 + 2 * width);
    bytes.writeUInt32BE(0x10000, 8 + size + 2 * width);
    return bytes;
  }

  it.each([0, 1])('maps exact mixed-scale v%s delays without floating-point rounding', version => {
    expect(chapterEditBounds(delayedEdit(15n, version), 15, 1000).start).toBe(1000);
    expect(chapterEditBounds(delayedEdit(19n, version), 19, 1000).start).toBe(1000);
    expect(() => chapterEditBounds(delayedEdit(1n, version), 3, 2)).toThrow('Unsafe chapter edit timestamp');
  });

  it('checks divisibility and safe-integer bounds before converting large delays', () => {
    const maximum = BigInt(Number.MAX_SAFE_INTEGER);
    expect(chapterEditBounds(delayedEdit(maximum, 1, 0n), 1000, 1000).start).toBe(Number.MAX_SAFE_INTEGER);
    expect(chapterEditBounds(delayedEdit(maximum + 1n), 2, 1).start).toBe(Number((maximum + 1n) / 2n));
    expect(chapterEditBounds(delayedEdit(maximum - 1n), 3, 2).start).toBe(Number(((maximum - 1n) * 2n) / 3n));
    expect(() => chapterEditBounds(delayedEdit(maximum), 3, 2)).toThrow('Unsafe chapter edit timestamp');
    expect(() => chapterEditBounds(delayedEdit(maximum), 1, 2)).toThrow('Unsafe chapter edit timestamp');
  });

  it.each([0, 1])('retains a v%s edit end between media ticks', version => {
    expect(chapterEditBounds(delayedEdit(2n, version, 3n), 2, 1)).toEqual({ start: 1, endTick: 2, endRemainder: 1 });
  });

  it('checks the combined delay and media duration before converting the end', () => {
    const maximum = BigInt(Number.MAX_SAFE_INTEGER);
    expect(chapterEditBounds(delayedEdit(maximum - 1n), 1, 1)).toEqual({
      start: Number(maximum - 1n),
      endTick: Number(maximum),
      endRemainder: 0
    });
    expect(() => chapterEditBounds(delayedEdit(maximum), 1, 1)).toThrow('Unsafe chapter edit timestamp');
    expect(() => chapterEditBounds(delayedEdit(0n, 1, maximum + 1n), 1, 1)).toThrow('Unsafe chapter edit timestamp');
  });

  describe('presented duration of an edit list', () => {
    /** An edit list of the given version: [duration, media time, rate] for each edit */
    function editList(version: number, ...edits: [number, number, number][]): Uint8Array {
      const width = version === 1 ? 8 : 4;
      const data = Buffer.alloc(8 + edits.length * (2 * width + 4));
      data[0] = version;
      data.writeUInt32BE(edits.length, 4);
      edits.forEach(([duration, mediaTime, rate], index) => {
        const offset = 8 + index * (2 * width + 4);
        if (version === 1) {
          data.writeBigUInt64BE(BigInt(duration), offset);
          data.writeBigInt64BE(BigInt(mediaTime), offset + 8);
        } else {
          data.writeUInt32BE(duration, offset);
          data.writeInt32BE(mediaTime, offset + 4);
        }
        data.writeUInt32BE(rate, offset + 2 * width);
      });
      return data;
    }
    const unitRate = 0x10000;

    it.each([0, 1])('adds the edits of a version %i list, without the empty edits', version => {
      const data = editList(version, [500, -1, unitRate], [2000, 1024, unitRate], [1000, 0, unitRate]);
      expect(editedDuration(data, 1000)).toBe(3);
    });

    it.each([
      ['an edit which lasts until the end of the media', editList(0, [0, 0, unitRate])],
      ['a rate other than 1', editList(0, [1000, 0, 2 * unitRate])],
      ['an unknown version', editList(2, [1000, 0, unitRate])],
      ['a list which holds empty edits only', editList(0, [1000, -1, unitRate])],
      ['a list of another size than its count tells', editList(0, [1000, 0, unitRate]).subarray(0, 16)]
    ])('gives no duration for %s', (_description, data) => {
      expect(editedDuration(data, 1000)).toBeUndefined();
    });
  });

  it.each([0, 1])('maps a v%s delayed edit list without loss of ticks', version => {
    const width = version ? 8 : 4;
    const size = 2 * width + 4;
    const bytes = Buffer.alloc(8 + 2 * size);
    bytes[0] = version;
    bytes.writeUInt32BE(2, 4);
    if (version) {
      bytes.writeBigUInt64BE(1250n, 8);
      bytes.writeBigInt64BE(-1n, 16);
      bytes.writeBigUInt64BE(7750n, 8 + size);
    } else {
      bytes.writeUInt32BE(1250, 8);
      bytes.writeInt32BE(-1, 12);
      bytes.writeUInt32BE(7750, 8 + size);
    }
    bytes.writeUInt32BE(0x10000, 8 + 2 * width);
    bytes.writeUInt32BE(0x10000, 8 + size + 2 * width);
    expect(chapterEditBounds(bytes, 1000, 1000)).toEqual({ start: 1250, endTick: 9000, endRemainder: 0 });
    bytes.writeUInt32BE(0, 8 + size + 2 * width);
    expect(() => chapterEditBounds(bytes, 1000, 1000)).toThrow('Unsupported chapter edit list');
  });
  it.each([null, new Uint8Array(7), new Uint8Array(48)])('rejects malformed or unsupported lists', data => {
    expect(() => chapterEditBounds(data, 1000, 1000)).toThrow('Unsupported chapter edit list');
  });
  it('rejects an edit which does not start at media time zero', () => {
    const bytes = Buffer.alloc(20);
    bytes.writeUInt32BE(1, 4);
    bytes.writeUInt32BE(1000, 8);
    bytes.writeInt32BE(5, 12);
    bytes.writeUInt32BE(0x10000, 16);
    expect(() => chapterEditBounds(bytes, 1000, 1000)).toThrow('Unsupported chapter edit list');
  });
});

describe('QuickTime chapter edit parsing', () => {
  const fixture = (name = 'chapters-leading') => fs.promises.readFile(path.join(mp4Samples, `${name}.m4b`));
  /**
   * Muxed by FFmpeg: the movie and the chapter media both count 22050 ticks a second.
   * The chapter track holds three samples, and one edit which presents all of them from media time zero.
   */
  const chapterFixture = () => fixture('quicktime-chapters');
  const second = 22050;
  const isChapterEdit = (box: { type: string }, payload: Uint8Array) =>
    // The edit of the audio track starts at media time 1024
    box.type === 'elst' && Token.UINT32_BE.get(payload, 4) === 1 && Token.UINT32_BE.get(payload, 12) === 0;
  const parse = (data: Uint8Array, stream: boolean, includeChapters = true) =>
    stream
      ? mm.parseStream(Readable.from([data], { objectMode: false }), 'audio/mp4', { includeChapters })
      : mm.parseBuffer(data, 'audio/mp4', { includeChapters });

  it.each([
    ...[0, 1].flatMap(version =>
      [false, true].flatMap(stream =>
        [false, true].flatMap(delayed =>
          [0, 2 * second, 3 * second, 7 * second].map(duration => ({
            version,
            stream,
            delayed,
            duration,
            nearLimit: false
          }))
        )
      )
    ),
    ...[false, true].flatMap(stream =>
      [false, true].map(nearLimit => ({ version: 1, stream, delayed: true, duration: 0.25, nearLimit }))
    )
  ])('honors the selected chapter edit interval: %j', async ({ version, stream, delayed, duration, nearLimit }) => {
    const input = await chapterFixture();
    const delay = nearLimit ? Number.MAX_SAFE_INTEGER - 1 : delayed ? 2 * second : 0;
    const fractional = !Number.isInteger(duration);
    const data = alter(input, (box, payload) => {
      if (fractional && box.type === 'mvhd') {
        const header = Buffer.from(payload);
        header.writeUInt32BE(4 * second, 12);
        return header;
      }
      if (!fractional && box.type === 'tkhd' && (Token.UINT24_BE.get(payload, 1) & 1) === 0) {
        const header = Buffer.from(payload);
        header.writeUInt32BE(delay + duration, 20);
        return header;
      }
      if (!isChapterEdit(box, payload)) {
        return payload;
      }
      const width = version ? 8 : 4;
      const size = 2 * width + 4;
      const count = delayed ? 2 : 1;
      const edit = Buffer.alloc(8 + count * size);
      edit[0] = version;
      edit.writeUInt32BE(count, 4);
      for (let i = 0; i < count; i++) {
        const empty = delayed && i === 0;
        const offset = 8 + i * size;
        if (version) {
          const ticks = fractional
            ? empty
              ? BigInt(delay) * 4n
              : BigInt(duration * 4)
            : BigInt(empty ? delay : duration);
          edit.writeBigUInt64BE(ticks, offset);
          edit.writeBigInt64BE(empty ? -1n : 0n, offset + width);
        } else {
          edit.writeUInt32BE(empty ? delay : duration, offset);
          edit.writeInt32BE(empty ? -1 : 0, offset + width);
        }
        edit.writeUInt32BE(0x10000, offset + 2 * width);
      }
      return edit;
    });
    const metadata = await parse(data, stream);
    expect(metadata.format.sampleRate).toBe(second);
    const selected = [
      { title: 'Opening', start: 0, end: 3 * second },
      { title: 'Middle', start: 3 * second, end: 7 * second },
      { title: 'Finale', start: 7 * second, end: 9 * second }
    ]
      .filter(chapter => chapter.start < duration)
      .map(chapter => ({
        title: chapter.title,
        start: delay + chapter.start,
        end: nearLimit ? undefined : delay + Math.min(chapter.end, duration),
        timeScale: second
      }));
    expect(
      metadata.common.chapters?.map(({ title, start, end, timeScale }) => ({ title, start, end, timeScale }))
    ).toEqual(selected);
    expect(metadata.common.chapters?.map(chapter => chapter.sampleOffset)).toEqual(
      selected.map(chapter =>
        // The audio rate equals the chapter time scale: also near the safe integer limit the offset is the start
        nearLimit ? chapter.start : Math.round((chapter.start / chapter.timeScale) * metadata.format.sampleRate!)
      )
    );
    expect(metadata.quality.warnings.some(warning => warning.message.startsWith('Cannot map chapter edit list:'))).toBe(
      false
    );
    if (duration === 0) {
      // The rule for a Nero list is not changed by an edit: it is used when the chapter track gives no titled chapter
      const nero = await fixture('chapters-nero');
      const list = find(nero, 'chpl')[0];
      const withNero = await parse(Buffer.concat([data, nero.subarray(list.start, list.end)]), stream);
      expect(withNero.common.chapters?.map(chapter => chapter.title)).toEqual(
        (await parse(nero, stream)).common.chapters?.map(chapter => chapter.title)
      );
    }
  });

  it.each([false, true])(
    'keeps a last chapter without duration which starts at the end of the edit (stream=%s)',
    async stream => {
      // As in an Audible audiobook: the last chapter sample has no duration, and the edit ends where it starts
      const data = alter(await chapterFixture(), (box, payload) => {
        if (box.type === 'stts' && Token.UINT32_BE.get(payload, 4) === 3) {
          const table = Buffer.from(payload);
          table.writeUInt32BE(0, 8 + 2 * 8 + 4);
          return table;
        }
        if (box.type === 'tkhd' && (Token.UINT24_BE.get(payload, 1) & 1) === 0) {
          const header = Buffer.from(payload);
          header.writeUInt32BE(7 * second, 20);
          return header;
        }
        if (isChapterEdit(box, payload)) {
          const edit = Buffer.from(payload);
          edit.writeUInt32BE(7 * second, 8);
          return edit;
        }
        return payload;
      });
      const metadata = await parse(data, stream);
      expect(
        metadata.common.chapters?.map(({ title, start, end, timeScale }) => ({ title, start, end, timeScale }))
      ).toEqual([
        { title: 'Opening', start: 0, end: 3 * second, timeScale: second },
        { title: 'Middle', start: 3 * second, end: 7 * second, timeScale: second },
        { title: 'Finale', start: 7 * second, end: undefined, timeScale: second }
      ]);
      // The fixture ends inside its media data, which a stream reports as it does without the change
      expect(metadata.quality.warnings).toEqual((await parse(await chapterFixture(), stream)).quality.warnings);
    }
  );

  it.each([false, true])(
    'drops a chapter without duration which starts after the end of the edit (stream=%s)',
    async stream => {
      // The edit ends inside the second chapter, and the last chapter, without duration, starts after it
      const data = alter(await chapterFixture(), (box, payload) => {
        if (box.type === 'stts' && Token.UINT32_BE.get(payload, 4) === 3) {
          const table = Buffer.from(payload);
          table.writeUInt32BE(0, 8 + 2 * 8 + 4);
          return table;
        }
        if (box.type === 'tkhd' && (Token.UINT24_BE.get(payload, 1) & 1) === 0) {
          const header = Buffer.from(payload);
          header.writeUInt32BE(5 * second, 20);
          return header;
        }
        if (isChapterEdit(box, payload)) {
          const edit = Buffer.from(payload);
          edit.writeUInt32BE(5 * second, 8);
          return edit;
        }
        return payload;
      });
      const metadata = await parse(data, stream);
      expect(metadata.common.chapters?.map(({ title, end }) => ({ title, end }))).toEqual([
        { title: 'Opening', end: 3 * second },
        { title: 'Middle', end: 5 * second }
      ]);
    }
  );

  it.each([false, true])('recovers inside a validated unrelated edts boundary (stream=%s)', async stream => {
    const data = Buffer.from(await chapterFixture());
    const baseline = await parse(data, stream);
    const audio = find(data, 'trak')[0];
    const edit = descendants(data, audio.start + audio.header, audio.end).find(box => box.type === 'edts')!;
    const child = edit.start + edit.header;
    // One valid child leaves a truncated four-byte header inside the bounded edts.
    data.writeUInt32BE(edit.end - child - 4, child);
    data.write('free', child + 4);
    const metadata = await parse(data, stream);
    expect(baseline.common.chapters?.map(chapter => chapter.title)).toEqual(['Opening', 'Middle', 'Finale']);
    expect(metadata.common.chapters).toEqual(baseline.common.chapters);
    expect(metadata.quality.warnings).toEqual(baseline.quality.warnings);
  });

  it.each([false, true])('still rejects an edts that exceeds its outer track boundary (stream=%s)', async stream => {
    const data = Buffer.from(await fixture());
    const audio = find(data, 'trak')[0];
    const edit = descendants(data, audio.start + audio.header, audio.end).find(box => box.type === 'edts')!;
    data.writeUInt32BE(audio.end - edit.start + 8, edit.start);
    await expect(parse(data, stream)).rejects.toThrow("Atom 'edts'");
  });

  it.each([false, true])('retains track-scoped ilst metadata named edts (stream=%s)', async stream => {
    let track = 0;
    const item = atom(
      'edts',
      atom('data', Buffer.concat([Buffer.from([0, 0, 0, 1, 0, 0, 0, 0]), Buffer.from('Metadata value')]))
    );
    const metadataBox = atom('udta', atom('meta', Buffer.concat([Buffer.alloc(4), atom('ilst', item)])));
    const data = alter(await fixture(), (box, payload) =>
      box.type === 'trak' && ++track === 1 ? Buffer.concat([payload, metadataBox]) : payload
    );
    for (const includeChapters of [false, true]) {
      const metadata = await parse(data, stream, includeChapters);
      expect(metadata.native.iTunes).toContainEqual({ id: 'edts', value: 'Metadata value' });
    }
  });

  it.each([1, 2])(
    'reads the tags of track %i as tags of the file only when it is the single audio track',
    async tagged => {
      let track = 0;
      const text = (value: string) =>
        atom('data', Buffer.concat([Buffer.from([0, 0, 0, 1, 0, 0, 0, 0]), Buffer.from(value)]));
      const items = Buffer.concat([atom('©nam', text('Track title')), atom('©cmt', text('Track comment'))]);
      const metadataBox = atom('udta', atom('meta', Buffer.concat([Buffer.alloc(4), atom('ilst', items)])));
      const data = alter(await fixture(), (box, payload) =>
        box.type === 'trak' && ++track === tagged ? Buffer.concat([payload, metadataBox]) : payload
      );
      const { common, native, format } = await parse(data, false);
      expect(format.trackInfo.map(track => track.tags?.map(tag => tag.value))).toEqual(
        tagged === 1 ? [['Track title', 'Track comment'], undefined] : [undefined, ['Track title', 'Track comment']]
      );
      // Track 1 is the audio track, track 2 holds the chapters
      expect(common.comments).toEqual(tagged === 1 ? [{ text: 'Track comment' }] : undefined);
      // The movie holds a title of its own, which takes precedence
      expect(native.iTunes.filter(tag => tag.id === '©nam')).toEqual([
        { id: '©nam', value: "Baby's Songbook - chapter parsing excerpt" }
      ]);
      expect(common.title).toBe("Baby's Songbook - chapter parsing excerpt");
    }
  );

  it.each(
    [false, true].flatMap(stream => [
      { stream, edit: 'half-rate' },
      { stream, edit: 'oversized' }
    ])
  )('retains unedited timestamps with a warning when valid edits cannot be mapped: %j', async ({ stream, edit }) => {
    const changed = alter(await chapterFixture(), (box, payload) => {
      if (!isChapterEdit(box, payload)) {
        return payload;
      }
      if (edit === 'oversized') {
        // Three version 1 entries: more than the two entries the reader retains
        const bytes = Buffer.alloc(8 + 3 * 20);
        bytes[0] = 1;
        bytes.writeUInt32BE(3, 4);
        return bytes;
      }
      const bytes = Buffer.from(payload);
      bytes.writeUInt32BE(0x8000, bytes.length - 4); // A valid half-rate edit, unsupported by the mapper.
      return bytes;
    });
    const metadata = await parse(changed, stream);
    expect(metadata.common.chapters?.map(({ title, start, end }) => ({ title, start, end }))).toEqual([
      { title: 'Opening', start: 0, end: 3 * second },
      { title: 'Middle', start: 3 * second, end: 7 * second },
      { title: 'Finale', start: 7 * second, end: 9 * second }
    ]);
    expect(metadata.quality.warnings.some(warning => warning.message.startsWith('Cannot map chapter edit list:'))).toBe(
      true
    );

    // The edit list does not change the choice: the titled chapter track is used, also next to a Nero list
    const nero = await fixture('chapters-nero');
    const list = find(nero, 'chpl')[0];
    const withNero = await parse(Buffer.concat([changed, nero.subarray(list.start, list.end)]), stream);
    expect(withNero.common.chapters).toEqual(metadata.common.chapters);
  });

  it('reports a stream which ends inside an edit list', async () => {
    const input = await chapterFixture();
    const list = find(input, 'elst')[0];
    await expect(parse(input.subarray(0, list.start + list.header + 6), true)).rejects.toThrow(EndOfStreamError);
  });

  describe('chapter track which cannot be read', () => {
    /** Two samples of one byte, each as long as the safe integer range */
    const read = (chapterEdits?: unknown) => {
      const parser = new MP4Parser(new MetadataCollector({}), fromBuffer(new Uint8Array(2)), { includeChapters: true });
      Reflect.set(parser, 'movieHeader', { timeScale: 1 });
      const track = {
        media: { header: { timeScale: 1 } },
        sampleCount: 2,
        timeToSampleTable: [{ count: 2, duration: Number.MAX_SAFE_INTEGER }],
        sampleToChunkTable: [{ firstChunk: 1, samplesPerChunk: 2 }],
        chunkOffsetTable: [0],
        sampleSize: 1,
        sampleSizeTable: [],
        chapterEdits
      };
      return Reflect.get(parser, 'parseChapterTrack').call(parser, track, [{ offset: 0, end: 2 }], false);
    };

    it('rejects a chapter which ends beyond the safe integer range', async () => {
      await expect(read()).rejects.toThrow('Chapter end exceeds Number.MAX_SAFE_INTEGER');
    });

    it('does not report an unexpected failure of the edit mapping as an edit list which cannot be mapped', async () => {
      // Not bytes: reading the entry count fails
      await expect(read({ length: 20 })).rejects.toThrow(TypeError);
    });
  });
});
