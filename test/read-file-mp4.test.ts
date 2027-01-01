import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { EndOfStreamError, fromBuffer, fromStream } from 'strtok3';
import { MetadataCollector } from '../lib/common/MetadataCollector.js';
import * as mm from '../lib/index.js';
import { DataAtomHeader, Mp4ContentError } from '../lib/mp4/AtomToken.js';
import { Parsers } from './helpers/metadata-parsers.js';
import { box } from './helpers/mp4-boxes.js';
import {
  makeByteReadableStreamFromFile,
  makeDefaultReadableStreamFromFile,
  readSample,
  samplePath
} from './helpers/util.js';

const mp4Samples = path.join(samplePath, 'mp4');

describe('Parse MPEG-4', () => {
  describe('indexed mdta metadata', () => {
    for (const parser of Parsers) {
      it(`reads a playable FFmpeg metadata sample with ${parser.description}`, async () => {
        const metadata = await parser.parse(path.join(mp4Samples, 'mdta-tags.m4b'), 'audio/mp4');
        expect(metadata.common.title).toBe('Indexed metadata sample');
        expect(metadata.common.album).toBe('Metadata Audiobook');
        expect(metadata.common.albumArtist).toBe('Sample Author');
        expect(metadata.common.artist).toBe('Sample Narrator');
        expect(metadata.common.composers).toStrictEqual(['Sample Narrator']);
        expect(metadata.common.date).toBe('2024-02-03');
        expect(metadata.common.labels).toStrictEqual(['Sample Publisher']);
        expect(metadata.common.subtitles).toStrictEqual(['A playable regression sample']);
        expect(metadata.common.asin).toBe('B000TEST');
        expect(metadata.format.duration).closeTo(1.25, 0.03);
        const native = mm.orderTags(metadata.native.iTunes);
        expect(native['mdta:title']).toStrictEqual(['Indexed metadata sample']);
        expect(native['mdta:series']).toStrictEqual(['Sample Series']);
        expect(native['mdta:series-part']).toStrictEqual(['4.5']);
        expect(native['mdta:librofm_isbn']).toStrictEqual(['9780000000000']);
        expect(metadata.quality.warnings).toHaveLength(0);
      });
    }

    it.each([
      ['UTF-16BE', 'Café 🎵 mix', Buffer.from('Café 🎵 mix', 'utf16le').swap16()],
      ['little endian UTF-16 with a byte order mark', 'Café 🎵 mi', Buffer.from('\ufeffCafé 🎵 mi', 'utf16le')]
    ])('decodes a title which is %s', async (_, title, text) => {
      const sample = await readSample('mp4/mdta-tags.m4b');
      const original = box('data', Buffer.from([0, 0, 0, 1, 0, 0, 0, 0]), Buffer.from('Indexed metadata sample'));
      const offset = sample.indexOf(original);
      expect(offset).toBeGreaterThanOrEqual(0);
      // The incomplete code unit at the end keeps the size of the atom the same
      const replacement = box('data', Buffer.from([0, 0, 0, 2, 0, 0, 0, 0]), text, Buffer.from([0]));
      expect(replacement).toHaveLength(original.length);
      replacement.copy(sample, offset);

      const { common, native, quality } = await mm.parseBuffer(sample, 'audio/mp4');
      expect(common.title).toBe(title);
      expect(mm.orderTags(native.iTunes)['mdta:title']).toStrictEqual([title]);
      expect(quality.warnings).toHaveLength(0);
    });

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
        expect(metadata.common.title).toBe('Second');
        expect(metadata.native.iTunes).toStrictEqual([
          { id: 'mdta:title', value: 'First' },
          { id: '©nam', value: 'Second' }
        ]);
      });

      it(`keeps an optional item name separate from its key index (stream=${streamed})`, async () => {
        const name = box('name', Buffer.concat([Buffer.alloc(4), Buffer.from('Display label')]));
        const value = box('data', Buffer.concat([Buffer.from([0, 0, 0, 1, 0, 0, 0, 0]), Buffer.from('Actual title')]));
        const input = box('moov', meta(keys(['title']), box('ilst', box('\0\0\0\x01', Buffer.concat([name, value])))));
        const metadata = await parse(input);
        expect(metadata.common.title).toBe('Actual title');
        expect(metadata.native.iTunes).toStrictEqual([{ id: 'mdta:title', value: 'Actual title' }]);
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
        expect(metadata.common.title).toBe('Title');
        expect(metadata.common.artist, 'the tag of the track is not a tag of the file').toBeUndefined();
        expect(metadata.format.trackInfo[0].tags, 'tags of the track, with the key of its own table').toStrictEqual([
          { id: 'mdta:artist', value: 'Artist' },
          { id: 'edts', value: 'Edit' }
        ]);
        expect(metadata.tracks[0].common).toEqual({ artist: 'Artist' });
        expect(metadata.tracks[0].common.getArtists()).toStrictEqual(['Artist']);
        expect(metadata.native.iTunes).toStrictEqual<mm.ITag[]>([
          { id: 'mdta:title', value: 'Title' },
          { id: '\0\0\0\x01', value: 'Unresolved' },
          { id: 'test:title', value: 'Private' }
        ]);
        expect(metadata.quality.warnings[0].message).toMatch(/Unresolved MP4 metadata key index 1/);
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
        expect(metadata.common.title).toBe('Second');
        expect(mm.orderTags(metadata.native.iTunes)['mdta:title']).toStrictEqual(['First', 'Second']);
        expect(metadata.common.artist).toBeUndefined();
        expect(
          metadata.quality.warnings.filter(warning =>
            /Duplicate MP4 metadata|Unresolved MP4 metadata/.test(warning.message)
          )
        ).toHaveLength(3);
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
        expect(metadata.common.title).toBe('QuickTime title');
        expect(mm.orderTags(metadata.native.iTunes)['mdta:com.android.version']).toStrictEqual(['10']);
      });

      it(`does not reuse keys from a preceding root box (stream=${streamed})`, async () => {
        const input = Buffer.concat([
          box('moov', meta(keys(['title']), box('ilst', item(1, 'Title')))),
          box('moov', meta(box('ilst', item(1, 'Unknown'))))
        ]);
        const metadata = await parse(input);
        expect(metadata.common.title).toBe('Title');
        expect(metadata.native.iTunes.at(-1)).toStrictEqual({ id: '\0\0\0\x01', value: 'Unknown' });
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
        expect(metadata.native.iTunes).toStrictEqual([
          { id: 'mdta:custom.著者', value: -42 },
          { id: 'mdta:custom.著者', value: 42 }
        ]);
      });

      describe(`values by data type (stream=${streamed})`, () => {
        /** Metadata with one item, of which the value has the given data type */
        function typed(type: number, hex: string, lateKeys = false): Buffer {
          const header = Buffer.alloc(8);
          header.writeUInt32BE(type);
          const items = box('ilst', box('\0\0\0\x01', box('data', Buffer.concat([header, Buffer.from(hex, 'hex')]))));
          const names = keys(['com.android.capture.fps']);
          return box('moov', lateKeys ? meta(items, names) : meta(names, items));
        }

        const keyWarnings = ({ quality }: mm.IAudioMetadata) =>
          quality.warnings.map(({ message }) => message).filter(message => message.includes('key='));

        it.each([
          { name: '32-bit floating point, as Samsung phones write it', type: 23, hex: '41f00000', value: 30 },
          { name: '64-bit floating point', type: 24, hex: '403df851eb851eb8', value: 29.97 }
        ])('reads $name', async ({ type, hex, value }) => {
          const metadata = await parse(typed(type, hex));
          expect(metadata.native.iTunes).toStrictEqual([{ id: 'mdta:com.android.capture.fps', value }]);
          expect(keyWarnings(metadata)).toStrictEqual([]);
        });

        it.each([
          { name: 'an unknown data type', type: 79, hex: '00', lateKeys: false, key: 'mdta:com.android.capture.fps' },
          { name: 'an unknown data type before the keys', type: 79, hex: '00', lateKeys: true, key: 'index 1' },
          { name: 'a truncated number', type: 23, hex: '41f0', lateKeys: false, key: 'mdta:com.android.capture.fps' }
        ])('names the key in the warning about $name', async ({ type, hex, lateKeys, key }) => {
          const metadata = await parse(typed(type, hex, lateKeys));
          expect(metadata.native.iTunes).toBeUndefined();
          expect(keyWarnings(metadata)).toStrictEqual([expect.stringContaining(`key=${key},`)]);
        });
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
          await expect(parse(box('moov', meta(box('keys', payload))))).rejects.toThrow(Mp4ContentError);
        });
      }

      it(`enforces allocation and entry limits (stream=${streamed})`, async () => {
        await expect(parse(box('moov', meta(keys(['x'.repeat(100)]))), { maxMemoryAllocation: 64 })).rejects.toThrow(
          /allocation limit/
        );
        await expect(
          parse(box('moov', meta(keys(new Array(20).fill('title')))), { maxMetadataEntries: 10 })
        ).rejects.toThrow(/entry limit/);
      });
    }
  });

  describe('Spherical Video V1 metadata (#2977)', () => {
    const uuid = Buffer.from('ffcc8263f8554a938814587a02521fdd', 'hex');
    const xml = `<rdf:SphericalVideo xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"
      xmlns:GSpherical="http://ns.google.com/videos/1.0/spherical/">
      <GSpherical:Spherical>true</GSpherical:Spherical>
      <GSpherical:Stitched>true</GSpherical:Stitched>
      <GSpherical:StitchingSoftware>360°</GSpherical:StitchingSoftware>
      <GSpherical:ProjectionType>equirectangular</GSpherical:ProjectionType>
    </rdf:SphericalVideo>`;
    const spherical = box('uuid', uuid, Buffer.from(xml));

    function track(id: number, type: string, ...children: Buffer[]): Buffer {
      const header = Buffer.alloc(84);
      header.writeUInt32BE(id, 12);
      const handler = Buffer.alloc(32);
      handler.write(type, 8);
      return box('trak', ...children, box('tkhd', header), box('mdia', box('hdlr', handler)));
    }

    for (const streamed of [false, true]) {
      const parse = (input: Buffer, options?: mm.IOptions) =>
        streamed
          ? mm.parseStream(Readable.from([input], { objectMode: false }), 'video/mp4', options)
          : mm.parseBuffer(input, 'video/mp4', options);

      it(`keeps the raw XML on its video track when the UUID precedes the handler (stream=${streamed})`, async () => {
        const input = box('moov', track(1, 'vide', spherical), track(2, 'vide'), track(3, 'soun', spherical));
        const { format, native } = await parse(input);
        expect(format.trackInfo.map(t => t.video?.sphericalXml)).toStrictEqual([xml, undefined, undefined]);
        expect(format.trackInfo[0].tags).toBeUndefined();
        expect(native.iTunes).toBeUndefined();
      });

      it(`skips unrelated, empty and misplaced UUID boxes (stream=${streamed})`, async () => {
        const unknown = box('uuid', Buffer.alloc(16), Buffer.alloc(256));
        const video = track(
          1,
          'vide',
          unknown,
          box('uuid', uuid.subarray(0, 15)),
          box('uuid', uuid),
          box('udta', spherical)
        );
        const { format, native } = await parse(box('moov', spherical, video), { maxMemoryAllocation: 128 });
        expect(format.trackInfo[0].video?.sphericalXml).toBeUndefined();
        expect(native.iTunes).toBeUndefined();
      });

      it(`respects the XML allocation limit (stream=${streamed})`, async () => {
        const input = box('moov', track(1, 'vide', spherical));
        await expect(parse(input, { maxMemoryAllocation: 128 })).rejects.toThrow(/allocation limit/);
      });
    }
  });

  describe('Spherical Video V2 metadata', () => {
    const fullBox = (name: string, ...values: number[]) => {
      const payload = Buffer.alloc(4 + values.length * 4);
      values.forEach((value, index) => {
        payload.writeUInt32BE(value >>> 0, 4 + index * 4);
      });
      return box(name, payload);
    };
    const st3d = (mode: number) => box('st3d', Buffer.from([0, 0, 0, 0, mode]));
    const svhd = box('svhd', Buffer.from('\0\0\0\0Test\0'));
    const prhd = fullBox('prhd', 90 * 0x10000, -45.5 * 0x10000, 0x8000);
    const sv3d = (...children: Buffer[]) => box('sv3d', svhd, box('proj', ...children));
    const pose = { yaw: 90, pitch: -45.5, roll: 0.5 };

    async function parseVideo(...children: Buffer[]) {
      const sampleEntry = Buffer.alloc(78);
      sampleEntry.writeUInt16BE(1, 6);
      sampleEntry.writeUInt16BE(1920, 24);
      sampleEntry.writeUInt16BE(1080, 26);
      const handler = Buffer.alloc(32);
      handler.write('vide', 8);
      const stsd = box('stsd', Buffer.from([0, 0, 0, 0, 0, 0, 0, 1]), box('avc1', sampleEntry, ...children));
      const input = box(
        'moov',
        box('trak', box('tkhd', Buffer.alloc(84)), box('mdia', box('hdlr', handler), box('minf', box('stbl', stsd))))
      );
      const { tracks } = await mm.parseBuffer(input, 'video/mp4');
      expect(tracks[0].video?.pixelWidth).toBe(1920);
      return tracks[0].video;
    }

    it('reads the pose and the bounds of an equirectangular projection', async () => {
      const equi = fullBox('equi', 0x40000000, 0x20000000, 0, 0x80000000);
      expect(await parseVideo(box('avcC', Buffer.alloc(7)), st3d(1), sv3d(prhd, equi))).toMatchObject({
        stereoMode: 3,
        projectionType: 'equirectangular',
        projectionPose: pose,
        projectionBounds: { top: 0.25, bottom: 0.125, left: 0, right: 0.5 }
      });
    });

    for (const [name, projectionType] of [
      ['cbmp', 'cubemap'],
      ['mshp', 'mesh']
    ]) {
      it(`reads a ${projectionType} projection, also when its box precedes the header`, async () => {
        const video = await parseVideo(sv3d(fullBox(name, 0, 0), prhd));
        expect(video).toMatchObject({ projectionType, projectionPose: pose });
        expect(video).not.toHaveProperty('projectionBounds');
        expect(video).not.toHaveProperty('stereoMode');
      });
    }

    it('numbers the stereo modes as Matroska does', async () => {
      const modes = [];
      for (const mode of [0, 1, 2, 3, 4, 5]) {
        modes.push((await parseVideo(st3d(mode)))?.stereoMode);
      }
      expect(modes).toStrictEqual([0, 3, 1, 15, 11, undefined]);
    });

    it('ignores an unknown projection, and damaged boxes', async () => {
      expect(await parseVideo(sv3d(prhd, fullBox('abcd', 0)))).not.toHaveProperty('projectionType');
      const truncated = await parseVideo(sv3d(prhd, fullBox('equi', 0)));
      expect(truncated?.projectionType).toBe('equirectangular');
      expect(truncated).not.toHaveProperty('projectionBounds');
      const damaged = await parseVideo(st3d(2), box('sv3d', Buffer.from([0, 0, 1, 0, 0, 0, 0, 0])));
      expect(damaged?.stereoMode).toBe(1);
      expect(damaged).not.toHaveProperty('projectionType');
      const trailing = await parseVideo(sv3d(prhd, fullBox('equi', 0, 0, 0, 0), Buffer.alloc(1)));
      expect(trailing).toMatchObject({
        projectionType: 'equirectangular',
        projectionPose: pose,
        projectionBounds: { top: 0, bottom: 0, left: 0, right: 0 }
      });
    });
  });

  describe('fixed-width signed metadata integers', () => {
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
            expect(result.native.iTunes).toStrictEqual([
              { id: 'test', value },
              { id: 'date', value: '2026' }
            ]);
          });
        }
      }
    }
  });

  describe('track and disc numbers', () => {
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
          expect(result.native.iTunes ?? []).toStrictEqual(native === undefined ? [] : [{ id, value: native }]);
          expect(result.common[`${field}Number`]).toBe(no);
          expect(result.common[`${field}Total`]).toBe(of);
        });
      }
    }
  });

  describe('selective artwork buffering', () => {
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
    for (const imageType of [0, 13, 14]) {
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
            expect(token.len, 'no artwork body token').toBeLessThanOrEqual(64);
            return read(token, position);
          };
          try {
            const result = await mm.parseFromTokenizer(tokenizer, { skipCovers: true, maxMemoryAllocation: 64 });
            expect(result.common.picture).toBeUndefined();
            expect(result.common.title).toBe('Following title');
            expect(tokenizer.position).toBe(data.length);
          } finally {
            await tokenizer.close();
          }
          await expect(mm.parseBuffer(data, 'audio/mp4', { maxMemoryAllocation: 64 })).rejects.toThrow(
            /allocation limit/
          );
        });
      }
    }
    it.each([
      ['image/jpeg', [0xff, 0xd8, 0xff, 0xe0]],
      ['image/png', [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]]
    ])('detects the format of untyped %s artwork', async (format, signature) => {
      const data = Uint8Array.from(signature);
      const { common, quality } = await mm.parseBuffer(metadata(Buffer.concat([Buffer.alloc(8), data])), 'audio/mp4');
      expect(common.picture).toStrictEqual([{ format, data }]);
      expect(common.title).toBe('Following title');
      expect(quality.warnings).toStrictEqual([]);
    });
    it('warns about untyped artwork of an unknown format', async () => {
      const { common, quality } = await mm.parseBuffer(metadata(Buffer.alloc(12)), 'audio/mp4');
      expect(common.picture).toBeUndefined();
      expect(quality.warnings).toStrictEqual([{ message: 'Ignoring cover art with an unknown image format' }]);
    });
    for (const imageType of [13, 14]) {
      it(`extracts the accepted artwork bytes (type=${imageType})`, async () => {
        const image = Buffer.from([42, 43, 44]);
        const header = Buffer.alloc(8);
        header.writeUInt32BE(imageType);
        const { native, common } = await mm.parseBuffer(metadata(Buffer.concat([header, image])), 'audio/mp4');
        expect((native.iTunes.find(tag => tag.id === 'covr')?.value as mm.IPicture | undefined)?.data).toStrictEqual(
          Uint8Array.from(image)
        );
        expect(common.title).toBe('Following title');
      });
    }
    for (const skipCovers of [false, true]) {
      for (const length of [0, 1, 7]) {
        it(`rejects a short value header (length=${length}, skip=${skipCovers})`, async () => {
          await expect(mm.parseBuffer(metadata(Buffer.alloc(length)), 'audio/mp4', { skipCovers })).rejects.toThrow(
            /Truncated data atom header/
          );
        });
      }
      it(`rejects unsupported type sets (skip=${skipCovers})`, async () => {
        const header = Buffer.alloc(8);
        header[0] = 1;
        header[3] = 13;
        await expect(mm.parseBuffer(metadata(header), 'audio/mp4', { skipCovers })).rejects.toThrow(
          /Unsupported type-set != 0: 1/
        );
      });
    }
    it('bounds the shared header decoder even when used directly', () => {
      expect(() => DataAtomHeader.get(new Uint8Array(7), 0)).to.throw(Mp4ContentError, 'Truncated data atom header');
      expect(() => DataAtomHeader.get(new Uint8Array(8), -1)).to.throw(Mp4ContentError, 'Truncated data atom header');
    });
    it('rejects physically truncated skipped artwork on an unknown-size stream', async () => {
      const header = Buffer.alloc(8);
      header[3] = 14;
      const data = metadata(Buffer.concat([header, Buffer.alloc(100)]));
      const end = data.indexOf('data') + 4 + 8 + 50;
      await expect(
        mm.parseStream(Readable.from([data.subarray(0, end)], { objectMode: false }), 'audio/mp4', {
          skipCovers: true
        })
      ).rejects.toThrow(EndOfStreamError);
    });
  });

  describe('values without a type (type 0)', () => {
    const bytes = Uint8Array.of(0, 1, 0xfe, 0xff);
    const value = box('data', Buffer.concat([Buffer.alloc(8), bytes]));
    const freeform = (mean: string, name: string) =>
      box(
        '----',
        Buffer.concat([
          box('mean', Buffer.concat([Buffer.alloc(4), Buffer.from(mean)])),
          box('name', Buffer.concat([Buffer.alloc(4), Buffer.from(name)])),
          value
        ])
      );
    const parse = (item: Buffer) =>
      mm.parseBuffer(box('moov', box('udta', box('meta', Buffer.concat([Buffer.alloc(4), box('ilst', item)])))), {
        mimeType: 'audio/mp4'
      });

    it('reads the bytes of a freeform item', async () => {
      const { native, quality } = await parse(freeform('com.stems', 'vpch'));
      expect(native.iTunes).toStrictEqual([{ id: '----:com.stems:vpch', value: bytes }]);
      expect(quality.warnings).toStrictEqual([]);
    });

    it.each([
      ['----:com.apple.iTunes:LABEL', freeform('com.apple.iTunes', 'LABEL')],
      ['©nam', box('©nam', value)]
    ])('does not map the bytes of %s to a common tag', async (id, item) => {
      const { native, common } = await parse(item);
      expect(native.iTunes).toStrictEqual([{ id, value: bytes }]);
      expect(common.labels).toBeUndefined();
      expect(common.title).toBeUndefined();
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
          expect(decoded.locale).toBe(locale);
          expect(decoded.type).toStrictEqual({ set: 0, type: 1 });
        });
      }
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
        expect(metadata.common.movement).toBe('Allegro');
      });

      for (const [id, value, expected] of [
        [number, '2', 2],
        [total, '4', 4]
      ] as const) {
        it(`maps standalone ${id}`, async () => {
          const metadata = new MetadataCollector();
          await metadata.addTag('iTunes', id, value);
          expect(metadata.common[number === id ? 'movementNumber' : 'movementTotal']).toBe(expected);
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
          expect(metadata.common.movementNumber).toStrictEqual(2);
          expect(metadata.common.movementTotal).toStrictEqual(4);
        });
      }
    }

    it('maps freeform movement tags case-insensitively', async () => {
      const metadata = new MetadataCollector();
      await metadata.addTag('iTunes', '----:com.apple.iTunes:MOVEMENT NAME', 'Allegro');
      await metadata.addTag('iTunes', '----:com.apple.iTunes:movement', '2/4');
      await metadata.addTag('iTunes', '----:com.apple.iTunes:movement total', '5');
      expect(metadata.common.movement).toBe('Allegro');
      expect(metadata.common.movementNumber).toStrictEqual(2);
      expect(metadata.common.movementTotal).toStrictEqual(5);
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
        expect(at).toBeGreaterThanOrEqual(4);
        expect(edited.toString('latin1', at + 8, at + 12)).toBe('data');
        // Rename only the ilst item, retaining its data type, payload, audio and chunk offsets.
        edited.write('date', at, 'latin1');

        const metadata = await mm.parseBuffer(edited, 'audio/mp4');
        const dates = metadata.nativeTyped.iTunes?.date;
        expectTypeOf(dates).toEqualTypeOf<(string | number | mm.IPicture | Uint8Array)[] | undefined>();
        expect(dates).toBeDefined();
        expect(dates).not.toHaveLength(0);
        expect(dates).toStrictEqual(original.nativeTyped.iTunes?.[sourceId]);
        expect(dates).toStrictEqual(mm.orderTags(metadata.native.iTunes).date);
        expect(metadata.format.codec).toBe(original.format.codec);
        expect(metadata.format.duration).toBe(original.format.duration);
      });
    }

    function checkFormat(format: mm.IFormat) {
      expect(format.lossless).toStrictEqual(false);
      expect(format.container, 'container').toStrictEqual('M4A/isom/iso2');
      expect(format.codec, 'codec').toStrictEqual('MPEG-4/AAC');
      expect(format.numberOfChannels, 'format.numberOfChannels').toStrictEqual(2);
      expect(format.sampleRate, 'format.sampleRate').toStrictEqual(44100);
      expect(format.tagTypes, 'format.tagTypes').toStrictEqual(['iTunes']);
      expect(format.duration!, 'format.duration').closeTo(2.206, 1 / 500);
      expect(format.bitsPerSample, 'format.bitsPerSample').toStrictEqual(16);
      expect(format.bitrate!, 'Calculate bit-rate').closeTo(148000, 500);
      expect(format.hasAudio, 'format.hasAudio').toStrictEqual(true);
      expect(format.hasVideo, 'format.hasVideo').toStrictEqual(false);
    }

    function checkCommon(common: mm.ICommonTagsResult) {
      expect(common.title, 'title').toBe('Voodoo People (Pendulum Remix)');
      expect(common.artist, 'artist').toBe('The Prodigy');
      expect(common.albumArtist, 'albumArtist').toBe('Pendulum');
      expect(common.album, 'album').toBe('Voodoo People');
      expect(common.year, 'year').toBe(2005);
      expect(common.trackNumber, 'track no').toBe(1);
      expect(common.trackTotal, 'track of').toBe(12);
      expect(common.discNumber, 'disk no').toBe(1);
      expect(common.discTotal, 'disk of').toBe(1);
      expect(common.genres![0], 'genres').toBe('Electronic');
      expect(common.picture![0].format, 'picture 0 format').toBe('image/jpeg');
      expect(common.picture![0].data.length, 'picture 0 length').toBe(196450);
      expect(common.picture![1].format, 'picture 1 format').toBe('image/jpeg');
      expect(common.picture![1].data.length, 'picture 1 length').toBe(196450);
    }

    function checkNativeTags(native: mm.INativeTagDict) {
      expect(native, 'Native m4a tags should be present').toBeTruthy();

      expect(native.trkn, 'm4a.trkn').toStrictEqual(['1/12']);
      expect(native.disk, 'm4a.disk').toStrictEqual(['1/1']);
      expect(native.tmpo, 'm4a.tmpo').toStrictEqual([0]);
      expect(native.gnre, 'm4a.gnre').toStrictEqual(['Electronic']);
      expect(native.stik, 'm4a.stik').toStrictEqual([1]);
      expect(native['©alb'], 'm4a.©alb').toStrictEqual(['Voodoo People']);
      expect(native.aART, 'm4a.aART').toStrictEqual(['Pendulum']);
      expect(native['©ART'], 'm4a.©ART').toStrictEqual(['The Prodigy']);
      expect(native['©cmt'], 'm4a.©cmt').toStrictEqual(['(Pendulum Remix)']);
      expect(native['©wrt'], 'm4a.©wrt').toStrictEqual(['Liam Howlett']);
      expect(native['----:com.apple.iTunes:iTunNORM'], 'm4a.----:com.apple.iTunes:iTunNORM').toStrictEqual([
        ' 0000120A 00001299 00007365 0000712F 0002D88B 0002D88B 00007F2B 00007F2C 0003C770 0001F5C7'
      ]);
      expect(native['©nam'], 'm4a.©nam').toStrictEqual(['Voodoo People (Pendulum Remix)']);
      expect(native['©too'], 'm4a.©too').toStrictEqual(['Lavf52.36.0']);
      expect(native['©day'], 'm4a.@day').toStrictEqual(['2005']);

      // Check album art
      expect(native.covr).toBeDefined();
      expect((native.covr[0] as mm.IPicture).format, 'm4a.covr.format').toBe('image/jpeg');
      expect((native.covr[0] as mm.IPicture).data.length, 'm4a.covr.data.length').toBe(196450);
    }

    for (const parser of Parsers) {
      it(parser.description, async () => {
        const filePath = path.join(mp4Samples, 'id4.m4a');

        const { native, format, common } = await parser.parse(filePath, 'audio/mp4');
        expect(native, 'Native m4a tags should be present').toBeTruthy();

        checkFormat(format);
        checkCommon(common);
        checkNativeTags(mm.orderTags(native.iTunes));
      });
    }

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
  describe('decodes an 8-byte unsigned integer', () => {
    for (const parser of Parsers) {
      it(parser.description, async () => {
        const filePath = path.join(mp4Samples, 'issue-74.m4a');

        const { format, common, native } = await parser.parse(filePath, 'audio/mp4');

        expect(format.container, 'format.container').toStrictEqual('isom/iso2/mp41');
        expect(format.codec, 'format.codec').toStrictEqual('MPEG-4/AAC');
        expect(format.numberOfChannels, 'format.numberOfChannels').toStrictEqual(2);
        expect(format.sampleRate, 'format.sampleRate').toStrictEqual(44100);
        expect(format.bitsPerSample, 'format.bitsPerSample').toStrictEqual(16);
        expect(format.hasAudio, 'format.hasAudio').toStrictEqual(true);
        expect(format.hasVideo, 'format.hasVideo').toStrictEqual(false);

        expect(native.iTunes, 'Native m4a tags should be present').toBeDefined();
        expect(native.iTunes.length).toBeGreaterThanOrEqual(1);

        expect(common.album).toStrictEqual("Live at Tom's Bullpen in Dover, DE (2016-04-30)");
        expect(common.albumArtist).toStrictEqual("They Say We're Sinking");
        expect(common.comments).toStrictEqual([
          { text: 'youtube rip\r\nSource: https://www.youtube.com/playlist?list=PLZ4QPxwBgg9TfsFVAArOBfuve_0e7zQaV' }
        ]);
      });
    }
  });

  /**
   * Ref: https://github.com/Borewit/music-metadata/issues/79
   */
  describe('extracts the composer and artist', () => {
    for (const parser of Parsers) {
      it(parser.description, async () => {
        const filePath = path.join(mp4Samples, 'issue-79.m4a');

        const { common, format } = await parser.parse(filePath, 'audio/mp4');

        expect(format.container, 'format.container').toStrictEqual('M4A/mp42/isom');
        expect(format.codec, 'format.codec').toStrictEqual('MPEG-4/AAC');
        expect(format.numberOfChannels, 'format.numberOfChannels').toStrictEqual(2);
        expect(format.sampleRate, 'format.sampleRate').toStrictEqual(44100);
        expect(format.bitsPerSample, 'format.bitsPerSample').toStrictEqual(16);
        expect(format.hasAudio, 'format.hasAudio').toStrictEqual(true);
        expect(format.hasVideo, 'format.hasVideo').toStrictEqual(false);

        expect(common.title).toBe('Uprising');
        expect(common.composers).toStrictEqual(['Muse']);
        expect(common.artist).toBe('Muse');
        expect(common.artists, 'a display credit is not an artist list').toBeUndefined();
        expect(common.genres).toStrictEqual(['Rock']);
        expect(common.date).toBe('2009');
        expect(common.encodedBy).toBe('iTunes 8.2.0.23, QuickTime 7.6.2');
        expect(common.discNumber).toStrictEqual(1);
        expect(common.trackNumber).toStrictEqual(1);
      });
    }
  });

  describe('Parse MPEG-4 Audio Book files (.m4b)', () => {
    describe('Audiobook metadata (issue #127)', () => {
      for (const parser of Parsers) {
        it(parser.description, async () => {
          const filePath = path.join(mp4Samples, 'issue-127.m4b');

          const { common, format, native } = await parser.parse(filePath, 'audio/mp4');

          expect(format.container, 'format.container').toStrictEqual('M4A/3gp5/isom');
          expect(format.codec, 'format.codec').toStrictEqual('MPEG-4/AAC');
          expect(format.hasAudio, 'format.hasAudio').toStrictEqual(true);
          expect(format.hasVideo, 'format.hasVideo').toStrictEqual(false);
          expect(format.bitrate).closeTo(62953.9117244667, 0.000001);
          expect(format.duration).closeTo(15726.689523809524, 0.000001);

          expect(common.title).toBe('GloriesIreland00-12_librivox');
          expect(common.artist).toBe('Joseph Dunn');
          expect(common.artists, 'a display credit is not an artist list').toBeUndefined();
          expect(common.genres).toStrictEqual(['Audiobook']);
          expect(common.encodedBy).toBe('Chapter and Verse V 1.5');
          expect(common.discNumber).toStrictEqual(undefined);
          expect(common.trackNumber).toStrictEqual(1);
          expect(common.comments).toStrictEqual([
            { text: 'https://archive.org/details/glories_of_ireland_1801_librivox' }
          ]);

          const iTunes = mm.orderTags(native.iTunes);
          expect(iTunes.stik, 'iTunes.stik = 2 = Audiobook').toStrictEqual([2]); // Ref: http://www.zoyinc.com/?p=1004
        });
      }
    });
  });

  describe('Parse MPEG-4 Video (.mp4)', () => {
    describe('Parse TV episode', () => {
      for (const parser of Parsers) {
        it(parser.description, async () => {
          const filePath = path.join(mp4Samples, 'Mr. Pickles S02E07 My Dear Boy.mp4');

          const { common, format, native } = await parser.parse(filePath, 'video/mp4');

          expect(format.container, 'format.container').toStrictEqual('mp42/isom');
          expect(format.codec, 'format.codec').toStrictEqual('MPEG-4/AAC+AC-3+CEA-608');
          expect(format.hasAudio, 'format.hasAudio').toStrictEqual(true);
          expect(format.hasVideo, 'format.hasVideo').toStrictEqual(true);

          expect(common.title).toStrictEqual('My Dear Boy');
          expect(common.tvEpisode).toStrictEqual(7);
          expect(common.tvEpisodeId).toStrictEqual('017');
          expect(common.tvSeason).toStrictEqual(2);
          expect(common.tvShow).toStrictEqual('Mr. Pickles');

          expect(common.artist).toBe('Mr. Pickles');
          expect(common.artists, 'a display credit is not an artist list').toBeUndefined();
          expect(common.albumArtist).toStrictEqual('Mr. Pickles');
          expect(common.copyright).toStrictEqual('© & TM - Cartoon Network - 2016');

          const iTunes = mm.orderTags(native.iTunes);
          expect(iTunes.stik, 'iTunes.stik = 10 = TV Show').toStrictEqual([10]); // Ref: http://www.zoyinc.com/?p=1004
        });
      }
    });
  });

  describe('Parse Apple’s QuickTime File Format', () => {
    for (const parser of Parsers) {
      it(parser.description, async () => {
        const filePath = path.join(mp4Samples, 'sample_640x360.mov');
        const { format } = await parser.parse(filePath, 'video/quicktime');
        expect(format.container).toBe('qt');
      });
    }

    it('reads the user data text of a movie', async () => {
      const { common, native } = await mm.parseFile(path.join(mp4Samples, 'sample_640x360.mov'));
      expect(native.iTunes).toStrictEqual([{ id: '©swr', value: 'Lavf57.83.100' }]);
      expect(common.encodedBy).toBe('Lavf57.83.100');
    });
  });

  describe('QuickTime user data text', () => {
    const undetermined = 0x55c4; // ISO 639-2/T 'und'
    const text = (value: string | Buffer, language = undetermined, sizeOffset = 0): Buffer => {
      const data = Buffer.from(value as string);
      const header = Buffer.alloc(4);
      header.writeUInt16BE(data.length + sizeOffset);
      header.writeUInt16BE(language, 2);
      return Buffer.concat([header, data]);
    };
    const parse = (...userData: Buffer[]) =>
      mm.parseBuffer(box('moov', box('udta', Buffer.concat(userData))), 'video/quicktime');

    it('maps the text to common tags', async () => {
      const { common } = await parse(
        box('©nam', text('Título')),
        box('©ART', text('Artist')),
        box('©day', text('2021-05-04')),
        box('©cpy', text('Copyright'))
      );
      expect(common).toMatchObject({ title: 'Título', artist: 'Artist', year: 2021, copyright: 'Copyright' });
    });

    for (const [encoding, data, language] of [
      ['UTF-16', Buffer.from('feff00c90074', 'hex'), undetermined],
      ['Mac OS Roman', Buffer.from('8374', 'hex'), 0],
      ['Mac OS Roman, unspecified language', Buffer.from('8374', 'hex'), 0x7fff]
    ] as const) {
      it(`decodes ${encoding}`, async () => {
        const { common } = await parse(box('©nam', text(data, language)));
        expect(common.title).toBe('Ét');
      });
    }

    it('reads the first of several languages', async () => {
      const list = Buffer.concat([text('Title', 0x15c7), text('Titre', 0x1a41)]);
      const { common, native } = await parse(box('©nam', list));
      expect(common.title).toBe('Title');
      expect(native.iTunes).toHaveLength(1);
    });

    it('prefers a metadata item', async () => {
      const item = box(
        '©nam',
        box('data', Buffer.concat([Buffer.from([0, 0, 0, 1, 0, 0, 0, 0]), Buffer.from('Item')]))
      );
      const meta = box('meta', Buffer.concat([Buffer.alloc(4), box('ilst', item)]));
      const { common, native } = await parse(meta, box('©nam', text('User data')), box('©alb', text('Album')));
      expect(common.title).toBe('Item');
      expect(common.album).toBe('Album');
      expect(native.iTunes.filter(tag => tag.id === '©nam')).toHaveLength(1);
    });

    it('skips an invalid text', async () => {
      const { common, quality } = await parse(box('©nam', text('Title', undetermined, 9)), box('©ART', text('Artist')));
      expect(common.title).toBeUndefined();
      expect(common.artist).toBe('Artist');
      expect(quality.warnings).toContainEqual({ message: 'Invalid user data text: ©nam' });
    });
  });

  describe("Dashed atom-ID's", () => {
    for (const parser of Parsers) {
      it(parser.description, async () => {
        const filePath = path.join(mp4Samples, 'issue-151.m4a');

        const { format, common } = await parser.parse(filePath, 'video/mp4');
        expect(format.container, 'format.container').toStrictEqual('mp42/isom');
        expect(format.codec, 'format.codec').toStrictEqual('MPEG-4/AAC+MP4S');
        expect(format.hasAudio, 'format.hasAudio').toStrictEqual(true);
        expect(format.hasVideo, 'format.hasVideo').toStrictEqual(false);

        expect(common.album).toStrictEqual('We Don`t Need to Whisper');
        expect(common.albumArtist).toStrictEqual('Angels and Airwaves');
        expect(common.artist).toBe('Angels and Airwaves');
        expect(common.artists, 'a display credit is not an artist list').toBeUndefined();
        expect(common.bpm).toBe(89);
        expect(common.genres).toStrictEqual(['Rock']);
        expect(common.title).toBe('Distraction');
      });
    }
  });

  describe('Parse Trumpsta (Djuro Remix)', () => {
    for (const parser of Parsers) {
      it(parser.description, async () => {
        const filePath = path.join(mp4Samples, '01. Trumpsta (Djuro Remix).m4a');

        const { format, common } = await parser.parse(filePath, 'audio/m4a');

        expect(format.container, 'format.container').toStrictEqual('M4A/mp42/isom');
        expect(format.codec, 'format.codec').toStrictEqual('MPEG-4/AAC');
        expect(format.hasAudio, 'format.hasAudio').toStrictEqual(true);
        expect(format.hasVideo, 'format.hasVideo').toStrictEqual(false);

        expect(common.album).toStrictEqual('Trumpsta (Remixes)');
        expect(common.albumArtist).toStrictEqual('Contiez');
        expect(common.artist).toBe('Contiez');
        expect(common.artists, 'a display credit is not an artist list').toBeUndefined();
        expect(common.title).toBe('Trumpsta (Djuro Remix)');
      });
    }
  });

  /**
   * Related issue: https://github.com/Borewit/music-metadata/issues/318
   */
  it('handles garbage behind the mdat root atom', async () => {
    /**
     * Sample file with 1024 zeroes appended
     */
    const m4aFile = path.join(mp4Samples, 'issue-318.m4a');

    const metadata = await mm.parseFile(m4aFile);
    const { format, common, quality } = metadata;
    expect(format.container, 'format.container').toBe('M4A/mp42/isom');
    expect(format.codec, 'format.codec').toBe('MPEG-4/AAC');
    expect(format.numberOfChannels, 'format.numberOfChannels').toStrictEqual(2);
    expect(format.sampleRate, 'format.sampleRate').toStrictEqual(44100);
    expect(format.bitsPerSample, 'format.bitsPerSample').toStrictEqual(16);
    expect(format.tagTypes, 'format.tagTypes').toStrictEqual(['iTunes']);
    expect(format.hasAudio, 'format.hasAudio').toStrictEqual(true);
    expect(format.hasVideo, 'format.hasVideo').toStrictEqual(false);

    expect(common.artist, 'common.artist').toBe('Tool');
    expect(common.title, 'common.title').toBe('Fear Inoculum');

    expect(quality.warnings, 'check for warning regarding box.id=0').toEqual(
      expect.arrayContaining([{ message: 'Error at offset=117501: box.id=0' }])
    );
  });

  // https://github.com/Borewit/music-metadata/issues/387
  it('handles box.id = 0000', async () => {
    const { format, common } = await mm.parseFile(path.join(mp4Samples, 'issue-387.m4a'));
    expect(format.container, 'format.container').toBe('M4A/mp42/isom');
    expect(format.codec, 'format.codec').toBe('MPEG-4/AAC');
    expect(format.duration!, 'format.duration').closeTo(224.00290249433107, 1 / 200);
    expect(format.sampleRate!, 'format.sampleRate').closeTo(44100, 1 / 200);
    expect(format.hasAudio, 'format.hasAudio').toStrictEqual(true);
    expect(format.hasVideo, 'format.hasVideo').toStrictEqual(false);

    expect(common.artist, 'common.artist').toBe('Chris Brown');
    expect(common.title, 'common.title').toBe('Look At Me Now');
    expect(common.album, 'common.album').toBe('Look At Me Now (feat. Lil Wayne & Busta Rhymes) - Single');
  });

  it('extracts the creation and modified time', async () => {
    const filePath = path.join(mp4Samples, 'Apple  voice memo.m4a');

    const { format, native } = await mm.parseFile(filePath);

    expect(format.numberOfChannels, 'format.numberOfChannels').toBe(1);

    expect(format.container, 'format.container').toBe('M4A/isom/mp42');
    expect(format.codec, 'format.codec').toBe('MPEG-4/AAC');
    expect(format.duration!, 'format.duration').closeTo(1.024, 1 / 2000);
    expect(format.sampleRate, 'format.sampleRate').toBe(48000);
    expect(format.hasAudio, 'format.hasAudio').toStrictEqual(true);
    expect(format.hasVideo, 'format.hasVideo').toStrictEqual(false);

    expect(format.creationTime!.toISOString(), 'format.creationTime').toBe('2021-01-02T17:42:46.000Z');
    expect(format.modificationTime!.toISOString(), 'format.modificationTime').toBe('2021-01-02T17:43:25.000Z');

    const iTunes = mm.orderTags(native.iTunes);
    expect(iTunes.date[0], 'moov.udta.date').toBe('2021-01-02T17:42:05Z');
  });

  // FFmpeg writes a movie header (mvhd) with zero for both times when it is given no creation time
  it('leaves out a creation and modified time which are not set', async () => {
    const { format } = await mm.parseFile(path.join(mp4Samples, 'fragmented-duration.mp4'));

    expect(format).not.toHaveProperty('creationTime');
    expect(format).not.toHaveProperty('modificationTime');
  });

  it('moov.udta.meta.ilst.rate mapping', async () => {
    const filePath = path.join(samplePath, 'mp4', 'rating', 'testcase.m4a');
    const { format, common } = await mm.parseFile(filePath);

    expect(format.hasAudio, 'format.hasAudio').toStrictEqual(true);
    expect(format.hasVideo, 'format.hasVideo').toStrictEqual(false);

    expect(common.rating, 'Expect rating property to be present').toBeDefined();
    expect(common.rating[0].rating, 'rating score of 80%').toBe(0.8);
    expect(mm.ratingToStars(common.rating[0].rating), 'rating conversion').toBe(4);
  });

  it('keeps the tags of a track with that track', async () => {
    // The chapter track holds two comments of its own: 'Chapter 1' and 'Chapter 10'
    const filePath = path.join(mp4Samples, 'chapter-track-comments.m4b');
    const { common, native, format, tracks } = await mm.parseFile(filePath, { includeChapters: true });

    expect(
      format.trackInfo.map(track => track.tags),
      'tags of the audio track and of the chapter track'
    ).toStrictEqual([
      undefined,
      [
        { id: '©cmt', value: 'Chapter 1' },
        { id: '©cmt', value: 'Chapter 10' }
      ]
    ]);
    expect(
      format.trackInfo.map(track => track.comment),
      'comment of each track: the first one of the chapter track'
    ).toStrictEqual([undefined, 'Chapter 1']);
    expect(
      tracks.map(track => [track.id, track.common, track.native]),
      'mapped and native tags of each track'
    ).toEqual([
      [format.trackInfo[0].id, {}, {}],
      [
        format.trackInfo[1].id,
        { comments: [{ text: 'Chapter 1' }, { text: 'Chapter 10' }] },
        { iTunes: format.trackInfo[1].tags }
      ]
    ]);
    expect(tracks[1], 'replaced by common and native').not.toHaveProperty('tags');

    expect(common.comments, 'common.comments').toStrictEqual([{ text: 'Blurb' }]);
    expect(
      native.iTunes.filter(tag => tag.id === '©cmt'),
      'native comments'
    ).toStrictEqual([{ id: '©cmt', value: 'Blurb' }]);
    expect(
      common.chapters?.map(chapter => chapter.title),
      'chapter titles'
    ).toStrictEqual(['Chapter 1', 'Chapter 10']);
  });

  // https://github.com/Borewit/music-metadata/pull/544
  describe('Common tag mappings', () => {
    const commonTagCases: [string, Partial<mm.ICommonTagsResult>][] = [
      ['Movement Name', { movement: 'Movement Name' }],
      ['Movement Index', { movementNumber: 1, movementTotal: 4 }],
      ['Show Movement', { showMovement: true }],
      ['Work', { work: 'Work' }],
      ['Podcast', { podcast: true }],
      ['Podcast Category', { categories: ['Podcast Category'] }],
      ['Podcast Identifier', { podcastId: '1234' }],
      ['Podcast Keywords', { keywords: ['Podcast Keywords'] }],
      ['Podcast Url', { podcastUrl: 'http://podcast.url' }],
      ['Short Description', { description: ['Short Description'] }],
      ['Long Description', { longDescription: 'Long Description' }],
      ['Album Artist Sort', { albumArtistSort: 'Album Artist Sort' }],
      ['Album Sort', { albumSort: 'Album Sort' }],
      ['Artist Sort', { artistSort: 'Artist Sort' }],
      ['Composer Sort', { composerSort: 'Composer Sort' }],
      ['Title Sort', { titleSort: 'Title Sort' }],
      ['Copyright', { copyright: 'Copyright' }],
      ['Compilation', { compilation: true }],
      ['Comment', { comments: [{ text: 'Tagged with Mp3tag v3.01' }] }],
      ['Release time', { date: '2020-06-29T00:00:00.000Z', year: 2020 }],
      ['iTunes Video Quality', { hdVideo: 2 }],
      ['iTunes Media Type', { stik: 9 }]
    ];

    it.each(commonTagCases)('%s', async (_title, expected) => {
      const { common } = await mm.parseFile(path.join(samplePath, 'mp4/pr-544.m4a'));
      for (const [field, value] of Object.entries(expected)) {
        expect(common[field as keyof mm.ICommonTagsResult], `common.${field}`).toEqual(value);
      }
    });
  });

  // https://github.com/readest/readest/issues/6262
});
