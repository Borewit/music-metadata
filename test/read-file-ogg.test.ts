import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fromBuffer } from 'strtok3';
import { allParsers } from '../lib/AllParsers.js';
import { MetadataCollector } from '../lib/common/MetadataCollector.js';
import type { IFormat } from '../lib/index.js';
import * as mm from '../lib/index.js';
import { parseBuffer, parseStream, UnexpectedFileContentError } from '../lib/index.js';
import { FlacStream } from '../lib/ogg/flac/FlacStream.js';
import { PageHeader, SegmentTable } from '../lib/ogg/OggToken.js';
import { IdHeader } from '../lib/ogg/opus/Opus.js';
import { SpeexStream } from '../lib/ogg/speex/SpeexStream.js';
import { TheoraStream } from '../lib/ogg/theora/TheoraStream.js';
import type { IVorbisPicture } from '../lib/ogg/vorbis/Vorbis.js';
import { VorbisStream } from '../lib/ogg/vorbis/VorbisStream.js';
import { ParserFactory } from '../lib/ParserFactory.js';
import type { IOptions } from '../lib/type.js';
import { cueSheetBlock } from './helpers/flac-cuesheet.js';
import { Parsers } from './helpers/metadata-parsers.js';
import { samplePath } from './helpers/util.js';

const oggSamplePath = path.join(samplePath, 'ogg');

describe('Parse Ogg', () => {
  describe('Page header granule position', () => {
    it('decodes the unknown granule position as -1', () => {
      // Ogg framing: -1 means no packet finishes on this page.
      // https://www.xiph.org/ogg/doc/framing.html
      const header = Buffer.alloc(PageHeader.len);
      header.writeBigUInt64LE(0xffffffffffffffffn, 6);

      expect(PageHeader.get(header, 0).absoluteGranulePosition).toBe(-1);
    });

    it('preserves known granule positions at a nonzero buffer offset', () => {
      const offset = 4;
      const header = Buffer.alloc(offset + PageHeader.len);
      for (const position of [0n, 128180n, 0x8000000000000000n]) {
        header.writeBigUInt64LE(position, offset + 6);
        expect(PageHeader.get(header, offset).absoluteGranulePosition).toBe(Number(position));
      }
    });
  });

  function check_Nirvana_In_Bloom_commonTags(common: mm.ICommonTagsResult) {
    expect(common.title, 'common.title').toBe('In Bloom');
    expect(common.artist, 'common.artist').toBe('Nirvana');
    expect(common.albumArtist, 'common.albumartist').toBe('Nirvana');
    expect(common.album, 'common.album').toBe('Nevermind');
    expect(common.year, 'common.year').toBe(1991);
    expect(common.trackNumber, 'common.track').toStrictEqual(2);
    expect(common.discNumber, 'common.disk').toStrictEqual(1);
    expect(common.genres, 'genres').toStrictEqual(['Grunge', 'Alternative']);
    expect(common.picture![0].format, 'picture format').toBe('image/jpeg');
    expect(common.picture![0].data.length, 'picture length').toBe(30966);
    expect(common.barcode, 'common.barcode (including leading zero)').toBe('0720642442524');
    expect(common.asin, 'common.asin').toBe('B000003TA4');
    expect(common.catalogNumber, 'common.asin').toStrictEqual(['GED24425']);
    expect(common.isrcs, 'common.isrc').toStrictEqual(['USGF19942502']);
  }

  function check_Nirvana_In_Bloom_VorbisTags(vorbis: mm.INativeTagDict) {
    expect(vorbis.TRACKNUMBER, 'vorbis.TRACKNUMBER').toStrictEqual(['2']);
    expect(vorbis.TRACKTOTAL, 'vorbis.TRACKTOTAL').toStrictEqual(['12']);
    expect(vorbis.ALBUM, 'vorbis.ALBUM').toStrictEqual(['Nevermind']);
    expect(vorbis.COMMENT, 'vorbis.COMMENT').toStrictEqual(["Nirvana's Greatest Album"]);
    expect(vorbis.GENRE, 'vorbis.GENRE').toStrictEqual(['Grunge', 'Alternative']);
    expect(vorbis.TITLE, 'vorbis.TITLE').toStrictEqual(['In Bloom']);

    const cover = vorbis.METADATA_BLOCK_PICTURE[0] as IVorbisPicture;

    expect(cover!.format, 'vorbis.METADATA_BLOCK_PICTURE format').toBe('image/jpeg');
    expect(cover.type, 'vorbis.METADATA_BLOCK_PICTURE tagTypes').toBe('Cover (front)');
    // test exact contents too
    expect(cover.data.length, 'vorbis.METADATA_BLOCK_PICTURE length').toBe(30966);
    expect(cover.data[0], 'vorbis.METADATA_BLOCK_PICTURE data 0').toBe(255);
    expect(cover.data[1], 'vorbis.METADATA_BLOCK_PICTURE data 1').toBe(216);
    expect(cover.data[cover.data.length - 1], 'vorbis.METADATA_BLOCK_PICTURE data -1').toBe(217);
    expect(cover.data[cover.data.length - 2], 'vorbis.METADATA_BLOCK_PICTURE data -2').toBe(255);
  }

  describe('Different Ogg formats', () => {
    it('handles Ogg/Vorbis', async () => {
      const filePath = path.join(oggSamplePath, 'audio.vorbis.ogg');
      const { format } = await mm.parseFile(filePath);
      expect(format.audioCodec?.name, 'format.audioCodec.name').toStrictEqual('vorbis');
      expect(format.hasAudio, 'format.hasAudio').toBe(true);
      expect(format.hasVideo, 'format.hasVideo').toBe(false);
    });

    it('handles Ogg/Speex', async () => {
      const filePath = path.join(oggSamplePath, 'audio.speex.ogg');
      const { format } = await mm.parseFile(filePath);
      expect(format.audioCodec?.name, 'format.audioCodec.name').toStrictEqual('speex');
      expect(format.tool, 'format.tool').toBe('Speex 1.2.0');
      expect(format.hasAudio, 'format.hasAudio').toBe(true);
      expect(format.hasVideo, 'format.hasVideo').toBe(false);
    });

    it('handles Ogg/Opus', async () => {
      const filePath = path.join(oggSamplePath, 'audio.opus.ogg');
      const { format } = await mm.parseFile(filePath);
      expect(format.audioCodec?.name, 'format.audioCodec.name').toStrictEqual('opus');
      expect(format.hasAudio, 'format.hasAudio').toBe(true);
      expect(format.hasVideo, 'format.hasVideo').toBe(false);
    });

    it('handles Ogg/FLAC', async () => {
      const filePath = path.join(oggSamplePath, 'audio.flac.ogg');
      const { format } = await mm.parseFile(filePath);
      expect(format.audioCodec?.name, 'format.audioCodec.name').toStrictEqual('flac');
      expect(format.hasAudio, 'format.hasAudio').toBe(true);
      expect(format.hasVideo, 'format.hasVideo').toBe(false);
    });

    it('handles Ogg/Theora', async () => {
      const filePath = path.join(oggSamplePath, 'short.ogv');
      const { format } = await mm.parseFile(filePath);
      expect(format.audioCodec?.name, 'format.audioCodec.name').toStrictEqual('vorbis');
      expect(format.hasAudio, 'format.hasAudio').toBe(true);
      expect(format.hasVideo, 'format.hasVideo').toBe(true);
    });
  });

  describe('Ogg Skeleton', () => {
    for (const { filename, codec, hasAudio, hasVideo } of [
      { filename: 'ogg-vorbis-skeleton-v3.ogg', codec: 'vorbis', hasAudio: true, hasVideo: false },
      { filename: 'ogg-vorbis-skeleton-v4.ogg', codec: 'vorbis', hasAudio: true, hasVideo: false },
      { filename: 'ogg-opus-skeleton-v3.ogg', codec: 'opus', hasAudio: true, hasVideo: false },
      { filename: 'ogg-speex-skeleton-v3.ogg', codec: 'speex', hasAudio: true, hasVideo: false },
      { filename: 'ogg-flac-skeleton-v3.ogg', codec: 'flac', hasAudio: true, hasVideo: false },
      { filename: 'ogg-theora-skeleton-v3.ogg', codec: 'theora', hasAudio: false, hasVideo: true }
    ]) {
      describe(filename, () => {
        for (const parser of Parsers) {
          it(parser.description, async () => {
            // A .ogg path selects the parser for files. Streams use an explicit MIME hint,
            // so this regression remains independent of application/ogg parser selection.
            const { format, quality } = await parser.parse(path.join(oggSamplePath, filename), 'audio/ogg');
            expect(format.container).toBe('Ogg');
            expect((hasAudio ? format.audioCodec : format.videoCodec)?.name).toBe(codec);
            expect(hasAudio ? format.videoCodec : format.audioCodec).toBeUndefined();
            expect(format.hasAudio, 'format.hasAudio').toBe(hasAudio);
            expect(format.hasVideo, 'format.hasVideo').toBe(hasVideo);
            if (hasAudio) {
              expect(format.sampleRate).toBe(8000);
              expect(format.numberOfChannels).toBe(1);
            }
            if (codec === 'Opus') {
              // 49 bytes of Opus audio pages in 40 ms, excluding the Skeleton pages.
              expect(format.bitrate).toBe((49 * 8) / 0.04);
            }
            expect(quality.warnings).toHaveLength(0);
          });
        }
      });
    }
  });

  describe('Parsing Ogg/Vorbis', () => {
    describe('decode: nirvana-2sec.vorbis.ogg', () => {
      const filePath = path.join(oggSamplePath, 'nirvana-2sec.vorbis.ogg');

      function checkFormat(format: mm.IFormat) {
        expect(format.tagTypes, 'format.tagTypes').toStrictEqual(['vorbis']);
        expect(format.duration, 'format.duration [seconds]').toBe(2.0);
        expect(format.sampleRate, 'format.sampleRate [hz]').toBe(44100);
        expect(format.numberOfChannels, 'format.numberOfChannels = 2 (stereo)').toBe(2);
        expect(format.bitrate, 'format.bitrate [bit/sec]').toBe(64000);
        expect(format.hasAudio, 'format.hasAudio').toBe(true);
        expect(format.hasVideo, 'format.hasVideo').toBe(false);
      }

      for (const parser of Parsers) {
        it(parser.description, async () => {
          const { format, native, common } = await parser.parse(filePath, 'audio/ogg');
          checkFormat(format);
          check_Nirvana_In_Bloom_VorbisTags(mm.orderTags(native.vorbis));
          check_Nirvana_In_Bloom_commonTags(common);
        });
      }
    });

    it('handles a page which is not finalized with the lastPage flag', async () => {
      const filePath = path.join(oggSamplePath, 'issue_62.ogg');

      const { format, common, quality } = await mm.parseFile(filePath);

      expect(format.tagTypes, 'format.tagTypes').toStrictEqual(['vorbis']);
      // assert.strictEqual(format.duration, 2.0, 'format.duration = 2.0 sec');
      expect(format.sampleRate, 'format.sampleRate = 44.1 kHz').toBe(22050);
      expect(format.numberOfChannels, 'format.numberOfChannels = 2 (stereo)').toBe(2);
      expect(format.bitrate, 'bitrate = 64 kbit/sec').toBe(56000);
      expect(format.hasAudio, 'format.hasAudio').toBe(true);
      expect(format.hasVideo, 'format.hasVideo').toBe(false);

      // Following is part a page which is not correctly finalized with lastPage flag
      expect(common.title, 'should provide: metadata.common.title').toBeDefined();
      expect(common.title, 'metadata.common.title').toBe('Al-Fatihah');
      expect(common.artist, 'metadata.common.artist').toBe('Mishary Alafasi - www.TvQuran.com');

      expect(quality.warnings).toEqual(
        expect.arrayContaining([
          { message: 'Corrupt Ogg content at 333' },
          { message: 'End-of-stream reached before reaching last page in Ogg stream serial=0' }
        ])
      );
    });

    /**
     * Related issue: https://github.com/Borewit/music-metadata/issues/70
     */
    it("does not fail on an Ogg/Vorbis 'Setup header'", async () => {
      const filePath = path.join(oggSamplePath, 'issue_70.ogg');

      const { format, native, common } = await mm.parseFile(filePath);
      expect(format.container, 'format.container').toBe('Ogg');
      expect(format.audioCodec?.name, 'format.audioCodec.name').toBe('vorbis');
      expect(format.sampleRate, 'format.sampleRate').toBe(44100);
      expect(format.hasAudio, 'format.hasAudio').toBe(true);
      expect(format.hasVideo, 'format.hasVideo').toBe(false);

      const vorbis = mm.orderTags(native.vorbis);
      expect(vorbis.ALBUM).toStrictEqual(['Dropsonde']);
      expect(vorbis.ARTIST).toStrictEqual(['Biosphere']);
      expect(vorbis['ALBUM ARTIST']).toStrictEqual(['Biosphere']);
      expect(vorbis.ORGANIZATION).toStrictEqual(['Touch UK']);
      expect(common.labels, 'ORGANIZATION maps to common.label').toStrictEqual(['Touch UK']);
      expect(vorbis.DATE).toStrictEqual(['2006']);
      expect(vorbis.RATING).toStrictEqual(['-1']);
      expect(vorbis.REPLAYGAIN_TRACK_PEAK).toStrictEqual(['0.999969']);
      expect(vorbis.REPLAYGAIN_TRACK_GAIN).toStrictEqual(['0.440000 dB']);
      expect(vorbis.REPLAYGAIN_ALBUM_GAIN).toStrictEqual(['0.440000 dB']);
    });

    it('check for ogg-multipage-metadata-bug', async () => {
      const filePath = path.join(oggSamplePath, 'ogg-multipagemetadata-bug.ogg');

      const { format, common } = await mm.parseFile(filePath);

      expect(format.container, 'format.container').toBe('Ogg');
      expect(format.audioCodec?.name, 'format.audioCodec.name').toBe('vorbis');
      expect(format.hasAudio, 'format.hasAudio').toBe(true);
      expect(format.hasVideo, 'format.hasVideo').toBe(false);

      expect(common.title, 'title').toBe('Modestep - To The Stars (Break the Noize & The Autobots Remix)');
      expect(common.artist, 'artist').toBe('Break The Noize & The Autobots');
      expect(common.albumArtist, 'albumArtist').toBe('Modestep');
      expect(common.album, 'album').toBe('To The Stars');
      expect(common.date, 'year').toBe('2011-01-01');
      expect(common.trackNumber, 'track no').toBe(2);
      expect(common.trackTotal, 'track of').toBe(5);
      expect(common.discNumber, 'disk no').toBe(1);
      expect(common.discTotal, 'disk of').toBe(1);
      expect(common.genres![0], 'genres').toBe('Dubstep');
      expect(common.picture![0].format, 'picture format').toBe('image/jpeg');
      expect(common.picture![0].data.length, 'picture length').toBe(207439);
    });

    // https://github.com/Borewit/music-metadata/issues/2518
    describe('calculate duration', () => {
      it('does not calculate the duration when the duration flag is not set', async () => {
        const filePath = path.join(oggSamplePath, 'issue_70.ogg');
        const { format } = await mm.parseFile(filePath);
        expect(format.audioCodec?.name, 'format.audioCodec.name').toBe('vorbis');
        expect(format.duration, 'format.duration').toBeUndefined();
      });

      it('calculates the duration when the duration flag is set', async () => {
        const filePath = path.join(oggSamplePath, 'issue_70.ogg');
        const { format } = await mm.parseFile(filePath, { duration: true });
        expect(format.audioCodec?.name, 'format.audioCodec.name').toBe('vorbis');
        expect(format.duration!, 'format.duration').closeTo(1.32, 0.005);
      });
    });
  });

  describe('Parsing Ogg/Opus', () => {
    describe('components', () => {
      it('IdHeader throws an error if the data is shorter than the header', () => {
        try {
          const _idHeader = new IdHeader(18);
        } catch (err) {
          expect((err as Error).message).to.equal('ID-header-page 0 should be at least 19 bytes long');
        }
      });
    });

    describe('decode: nirvana-2sec.opus.ogg', () => {
      const filePath = path.join(oggSamplePath, 'nirvana-2sec.opus.ogg');

      function checkFormat(format: IFormat) {
        expect(format.tagTypes, 'format.tagTypes').toStrictEqual(['vorbis']);
        expect(format.numberOfSamples, 'format.numberOfSamples = 96000').toBe(96000);
        expect(format.duration!, 'format.duration = 2.0 sec').closeTo(2.0, 1 / 200);
        expect(format.sampleRate, 'format.sampleRate = 44.1 kHz').toBe(44100);
        expect(format.numberOfChannels, 'format.numberOfChannels = 2 (stereo)').toBe(2);
        expect(format.hasAudio, 'format.hasAudio').toBe(true);
        expect(format.hasVideo, 'format.hasVideo').toBe(false);
        // assert.strictEqual(format.bitrate, 64000, 'bitrate = 64 kbit/sec');
      }

      for (const parser of Parsers) {
        it(parser.description, async () => {
          const { format, native, common } = await parser.parse(filePath, 'audio/ogg');
          checkFormat(format);
          check_Nirvana_In_Bloom_VorbisTags(mm.orderTags(native.vorbis));
          check_Nirvana_In_Bloom_commonTags(common);
        });
      }
    });
  });

  describe('Parsing Ogg/Speex', () => {
    describe("decode: 'female_scrub.spx'", () => {
      const filePath = path.join(samplePath, 'ogg/female_scrub.spx');

      function checkFormat(format: IFormat) {
        expect(format.container, 'format.container').toBe('Ogg');
        expect(format.audioCodec?.name).toBe('speex');
        expect(format.tool).toBe('Speex 1.0beta1');
        expect(format.sampleRate, 'format.sampleRate = 8 kHz').toBe(8000);
        expect(format.hasAudio, 'format.hasAudio').toBe(true);
        expect(format.hasVideo, 'format.hasVideo').toBe(false);
      }

      for (const parser of Parsers) {
        it(parser.description, async () => {
          const { format } = await parser.parse(filePath, 'audio/ogg');
          checkFormat(format);
        });
      }
    });

    it.each([
      // The identification header has no bitrate
      ['female_scrub.spx', undefined, 8456],
      ['audio.speex.ogg', 29600, 31540]
    ])('calculates the bitrate of %s with the duration option', async (filename, nominalBitrate, bitrate) => {
      const filePath = path.join(oggSamplePath, filename);
      expect((await mm.parseFile(filePath)).format.bitrate).toBe(nominalBitrate);
      const { format } = await mm.parseFile(filePath, { duration: true });
      expect(format.bitrate!).closeTo(bitrate, 1);
      expect(format.trackInfo[0].bitrate).toBe(format.bitrate);
    });

    describe("decode: 'speex-with-comments.spx'", () => {
      const filePath = path.join(oggSamplePath, 'speex-with-comments.spx');

      for (const parser of Parsers) {
        it(parser.description, async () => {
          const { format, common } = await parser.parse(filePath, 'audio/ogg');
          expect(format.container, 'format.container').toBe('Ogg');
          expect(format.audioCodec?.name, 'format.audioCodec.name').toBe('speex');
          expect(format.tagTypes, 'format.tagTypes').toStrictEqual(['vorbis']);
          expect(common.title, 'common.title').toBe('Speex Test Title');
          expect(common.artist, 'common.artist').toBe('Speex Test Artist');
          expect(common.album, 'common.album').toBe('Speex Test Album');
        });
      }
    });
  });

  describe('Parsing Ogg/Theora', () => {
    it('parses short.ogv', async () => {
      const filePath = path.join(oggSamplePath, 'short.ogv');

      const { format } = await mm.parseFile(filePath, { duration: true });

      expect(format.hasAudio, 'format.hasAudio').toBe(true);
      expect(format.hasVideo, 'format.hasVideo').toBe(true);
      expect(format.duration!, 'format.duration').closeTo(5.758548752834467, 1 / 1000000);
    });

    it('omits the bitrate if the identification header does not specify one', async () => {
      const filePath = path.join(oggSamplePath, 'theora-320x180.ogv');

      const { format } = await mm.parseFile(filePath);

      expect(format.videoCodec, 'format.videoCodec').toStrictEqual({ name: 'theora' });
      expect(format.audioCodec, 'format.audioCodec').toBeUndefined();
      expect(format.bitrate, 'format.bitrate').toBeUndefined();
    });
  });

  describe('Parsing Ogg/Flac', () => {
    describe('Ogg/FLAC metadata packets', () => {
      function uint32(value: number, little = false): Buffer {
        const data = Buffer.alloc(4);
        if (little) {
          data.writeUInt32LE(value);
        } else {
          data.writeUInt32BE(value);
        }
        return data;
      }

      function block(type: number, body: Buffer, last = false): Buffer {
        const header = Buffer.alloc(4);
        header[0] = type | (last ? 0x80 : 0);
        header.writeUIntBE(body.length, 1, 3);
        return Buffer.concat([header, body]);
      }

      function comments(title: string, last = true): Buffer {
        const text = Buffer.from(`TITLE=${title}`);
        return block(4, Buffer.concat([uint32(0, true), uint32(1, true), uint32(text.length, true), text]), last);
      }

      function page(data: Buffer, lacing: number[], sequence: number, flags = 0, serial = 123): Buffer {
        const header = Buffer.alloc(27);
        header.write('OggS');
        header[5] = flags;
        header.writeUInt32LE(serial, 14);
        header.writeUInt32LE(sequence, 18);
        header[26] = lacing.length;
        return Buffer.concat([header, Buffer.from(lacing), data]);
      }

      function lace(packet: Buffer): number[] {
        return [...new Array(Math.floor(packet.length / 255)).fill(255), packet.length % 255];
      }

      function picture(): Buffer {
        const mime = Buffer.from('image/jpeg');
        const properties = Buffer.alloc(24);
        properties.writeUInt32BE(1, 4);
        properties.writeUInt32BE(1, 8);
        properties.writeUInt32BE(24, 12);
        properties.writeUInt32BE(4, 20);
        return Buffer.concat([uint32(3), uint32(mime.length), mime, properties, Buffer.from([255, 216, 255, 217])]);
      }

      let identification: Buffer;
      beforeAll(async () => {
        const fixture = await readFile(path.join(samplePath, 'ogg/audio.flac.ogg'));
        identification = Buffer.from(fixture.subarray(28, 79));
        identification.writeUInt16BE(0, 7); // Unknown header count permits synthetic metadata layouts.
      });

      function fixture(...pages: Buffer[]): Buffer {
        return Buffer.concat([page(identification, [51], 0, 2), ...pages]);
      }

      function parseMetadataPacket(packet: Buffer, options: IOptions = {}) {
        return mm.parseBuffer(fixture(page(packet, lace(packet), 1, 4)), 'audio/ogg', options);
      }

      it('exposes the existing fixture title and native comments for files and streams', async () => {
        const file = path.join(samplePath, 'ogg/audio.flac.ogg');
        const data = await readFile(file);
        for (const metadata of [
          await mm.parseFile(file),
          await mm.parseStream(Readable.from([data], { objectMode: false }), 'audio/ogg')
        ]) {
          expect(metadata.common.title).toBe('audio.flac');
          expect(metadata.native.vorbis).toEqual(expect.arrayContaining([{ id: 'TITLE', value: 'audio.flac' }]));
        }
      });

      it('reads the chapters of a CUESHEET block with includeChapters', async () => {
        const block = cueSheetBlock([
          { number: 1, offset: 0, indexes: [[1, 0]] },
          { number: 2, offset: 22_050, indexes: [[1, 0]] },
          { number: 170, offset: 44_100 }
        ]);
        const packet = Buffer.concat([uint32(block.length), block]);
        packet[0] = 0x85; // Last metadata block, CUESHEET
        const { common, format } = await parseMetadataPacket(packet, { includeChapters: true });
        const start = 22_050 / (format.sampleRate as number);
        expect(common.chapters).toStrictEqual([
          { title: '', start: 0, end: start, sampleOffset: 0 },
          { title: '', start, end: start * 2, sampleOffset: 22_050 }
        ]);
        expect((await parseMetadataPacket(packet)).common.chapters).toBeUndefined();

        const limited = await parseMetadataPacket(packet, { includeChapters: true, maxChapterCount: 1 });
        expect(limited.common.chapters).toMatchObject([{ start: 0, end: start }]);
        expect(limited.quality.warnings).toStrictEqual([{ message: 'Chapter count exceeds the 1 chapter limit' }]);
      });

      it('keeps the CUESHEET block of the first of two streams', async () => {
        const cueSheet = (offset: number) => {
          const block = cueSheetBlock([
            { number: 1, offset, indexes: [[1, 0]] },
            { number: 170, offset: 44_100 }
          ]);
          const packet = Buffer.concat([uint32(block.length), block]);
          packet[0] = 0x85; // Last metadata block, CUESHEET
          return packet;
        };
        const [first, second] = [cueSheet(100), cueSheet(200)];
        const { common } = await mm.parseBuffer(
          Buffer.concat([
            page(identification, [51], 0, 2, 1),
            page(identification, [51], 0, 2, 2),
            page(first, lace(first), 1, 4, 1),
            page(second, lace(second), 1, 4, 2)
          ]),
          'audio/ogg',
          { includeChapters: true }
        );
        expect(common.chapters).toMatchObject([{ sampleOffset: 100 }]);
      });

      // This playable sample has a comments spanning 16 pages. Its final metadata
      // page finishes that comments, then holds padding (including a 255-byte
      // packet with a zero lacing terminator), application, seektable, cuesheet
      // and picture packets. Audio follows the metadata.
      const metadataFixture = path.join(oggSamplePath, 'flac-metadata-packets.ogg');

      for (const duration of [false, true]) {
        for (const skipCovers of [false, true]) {
          for (const parser of Parsers) {
            it(`parses metadata packets from ${parser.description}, skipCovers=${skipCovers}, duration=${duration}`, async () => {
              const metadata = await parser.parse(metadataFixture, 'audio/ogg', {
                duration,
                skipCovers
              });
              expect(metadata.common.title).toBe('A'.repeat(4000));
              expect(metadata.native.vorbis).toEqual(
                expect.arrayContaining([{ id: 'TITLE', value: 'A'.repeat(4000) }])
              );
              expect(metadata.format.audioCodec?.name).toBe('flac');
              expect(metadata.format.sampleRate).toBe(44100);
              if (duration) {
                expect(metadata.format.numberOfSamples).toBe(4410);
                expect(metadata.format.duration).toBe(0.1);
              }
              expect(metadata.quality.warnings).toHaveLength(0);
              if (skipCovers) {
                expect(metadata.common.picture).toBeUndefined();
              } else {
                const picture = metadata.common.picture[0];
                expect(picture.format).toBe('image/png');
                expect(picture.data.length).toBe(69);
                expect(picture.data.subarray(0, 8)).toStrictEqual(Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]));
              }
            });
          }
        }
      }

      it('consumes the fixture without skipping following source bytes', async () => {
        const data = await readFile(metadataFixture);
        const tokenizer = fromBuffer(Buffer.concat([data, Buffer.from([99])]), {
          fileInfo: { mimeType: 'audio/ogg' }
        });
        try {
          const metadata = await mm.parseFromTokenizer(tokenizer, { duration: true });
          expect(metadata.common.title).toBe('A'.repeat(4000));
          expect(tokenizer.position).toBe(data.length);
          const following = new Uint8Array(1);
          await tokenizer.readBuffer(following);
          expect(following[0]).toBe(99);
        } finally {
          await tokenizer.close();
        }
      });

      it('keeps packet assembly independent between logical streams', async () => {
        const metadata = await mm.parseFile(path.join(oggSamplePath, 'flac-interleaved-metadata.ogg'), {
          duration: true
        });
        expect(metadata.native.vorbis).toEqual(
          expect.arrayContaining([
            { id: 'TITLE', value: 'First'.repeat(60) },
            { id: 'TITLE', value: 'Second' }
          ])
        );
        expect(metadata.quality.warnings).toHaveLength(0);
      });

      for (const continued of [false, true]) {
        it(`rejects inconsistent continuation (pending=${!continued})`, async () => {
          const pages = continued ? [] : [page(Buffer.alloc(255), [255], 1)];
          pages.push(page(Buffer.alloc(1), [1], 2, continued ? 5 : 4));
          await expect(mm.parseBuffer(fixture(...pages), 'audio/ogg')).rejects.toThrow(UnexpectedFileContentError);
        });
      }

      it('rejects truncated metadata at physical EOF', async () => {
        const data = fixture(page(Buffer.alloc(255), [255], 1));
        await expect(mm.parseBuffer(data, 'audio/ogg')).rejects.toThrow(UnexpectedFileContentError);
      });

      for (const length of [0, 3]) {
        it(`rejects a ${length}-byte metadata header`, async () => {
          await expect(parseMetadataPacket(Buffer.alloc(length))).rejects.toThrow(UnexpectedFileContentError);
        });
      }

      it('rejects a block that declares bytes outside its packet', async () => {
        const packet = block(4, Buffer.alloc(8), true);
        packet.writeUIntBE(100, 1, 3);
        await expect(parseMetadataPacket(packet)).rejects.toThrow(UnexpectedFileContentError);
      });

      it('enforces the accumulated packet allocation limit', async () => {
        const data = fixture(page(Buffer.alloc(255), [255], 1), page(Buffer.alloc(255), [255], 2, 1));
        await expect(mm.parseBuffer(data, 'audio/ogg', { maxMemoryAllocation: 300 })).rejects.toThrow(
          UnexpectedFileContentError
        );
      });

      it('enforces buffered segment and decoded comment limits', async () => {
        const data = fixture(page(Buffer.alloc(510), [255, 255], 1));
        await expect(mm.parseBuffer(data, 'audio/ogg', { maxMetadataEntries: 1 })).rejects.toThrow(
          UnexpectedFileContentError
        );
        const packet = block(
          4,
          Buffer.concat([uint32(0, true), uint32(2, true), uint32(0, true), uint32(0, true)]),
          true
        );
        await expect(parseMetadataPacket(packet, { maxMetadataEntries: 1 })).rejects.toThrow(
          UnexpectedFileContentError
        );
      });

      for (const field of ['header', 'mime', 'description', 'data']) {
        it(`skips a picture with an invalid ${field} with a warning`, async () => {
          let data = picture();
          if (field === 'header') {
            data = data.subarray(0, 31);
          } else if (field === 'mime') {
            data.writeUInt32BE(0xffffffff, 4);
          } else if (field === 'description') {
            data.writeUInt32BE(0xffffffff, 18);
          } else {
            data.writeUInt32BE(0xffffffff, data.length - 8);
          }
          const { common, format, quality } = await parseMetadataPacket(block(6, data, true));
          expect(common.picture).toBeUndefined();
          expect(format.audioCodec?.name).toBe('flac');
          expect(
            quality.warnings.filter(warning => warning.message.startsWith('Malformed FLAC picture skipped: '))
          ).toHaveLength(1);
        });
      }

      for (const fault of ['length', 'marker', 'version', 'stream-type', 'stream-length']) {
        it(`rejects an invalid identification ${fault}`, async () => {
          let packet = Buffer.from(identification);
          switch (fault) {
            case 'length':
              packet = packet.subarray(0, 50);
              break;
            case 'marker':
              packet[0] = 0;
              break;
            case 'version':
              packet[5] = 2;
              break;
            case 'stream-type':
              packet[13] = 1;
              break;
            case 'stream-length':
              packet[16] = 33;
              break;
          }
          await expect(mm.parseBuffer(page(packet, lace(packet), 0, 2), 'audio/ogg')).rejects.toThrow(
            UnexpectedFileContentError
          );
        });
      }

      it('rejects repeated STREAMINFO after identification', async () => {
        const packet = block(0, Buffer.alloc(34), true);
        await expect(parseMetadataPacket(packet)).rejects.toThrow(UnexpectedFileContentError);
      });

      it('rejects a page whose lacing does not account for its payload', async () => {
        // Inconsistent lacing/payload arguments cannot be produced by the public parser.
        const parser = new FlacStream(new MetadataCollector({}), {}, fromBuffer(new Uint8Array()));
        const header = PageHeader.get(Buffer.alloc(27), 0);
        await parser.parsePage(header, identification, Uint8Array.from([51]));
        await expect(parser.parsePage(header, Buffer.alloc(4), Uint8Array.from([3]))).rejects.toThrow(
          UnexpectedFileContentError
        );
      });

      it('rejects a stream ending before the metadata-end marker', async () => {
        await expect(parseMetadataPacket(comments('Not final', false))).rejects.toThrow(UnexpectedFileContentError);
      });

      it('reports unknown metadata blocks while preserving following metadata', async () => {
        const packets = [block(99, Buffer.alloc(3)), comments('After unknown block')];
        const data = fixture(page(Buffer.concat(packets), packets.flatMap(lace), 1, 4));
        const metadata = await mm.parseBuffer(data, 'audio/ogg');
        expect(metadata.common.title).toBe('After unknown block');
        expect(metadata.quality.warnings).toStrictEqual([{ message: 'Unknown block type: 99' }]);
      });

      it('calculates lacing at nonzero token and view offsets', () => {
        const header = PageHeader.get(Buffer.alloc(27), 0);
        header.page_segments = 2;
        const data = Uint8Array.from([99, 88, 0, 255, 4, 77]).subarray(1);
        const table = new SegmentTable(header).get(data, 2);
        expect(table.totalPageSize).toBe(259);
        expect(table.lacingValues).toStrictEqual(Uint8Array.from([255, 4]));
      });
    });

    describe('truncated stream with an unknown final granule position', () => {
      // Ogg framing: absolute granule position -1 means no packet finishes on this page.
      // The fixture ends before the early-stop threshold, so both options reach EOF.
      const filePath = path.join(oggSamplePath, 'flac-truncated-unknown-granule.ogg');

      for (const duration of [false, true]) {
        for (const parser of Parsers) {
          it(`${parser.description}, duration=${duration}`, async () => {
            const { format, quality } = await parser.parse(filePath, 'audio/ogg', { duration });

            expect(format.container).toBe('Ogg');
            expect(format.audioCodec?.name).toBe('flac');
            expect(format.sampleRate).toBe(44100);
            expect(format.numberOfSamples, 'last completed FLAC frames').toBe(9216);
            expect(format.duration, 'duration of completed frames').toBe(9216 / 44100);
            expect(quality.warnings).toStrictEqual([
              { message: 'End-of-stream reached before reaching last page in Ogg stream serial=3102963583' }
            ]);
          });
        }
      }
    });

    it('does not calculate duration if no valid granule position was seen', async () => {
      const metadata = new MetadataCollector({});
      metadata.setFormat('sampleRate', 44100);
      const stream = new FlacStream(metadata, {}, fromBuffer(new Uint8Array()));
      const header = Buffer.alloc(PageHeader.len);
      header[5] = 4; // End-of-stream page with an unknown granule position.
      header.writeBigUInt64LE(0xffffffffffffffffn, 6);

      await stream.parsePage(PageHeader.get(header, 0), new Uint8Array());
      stream.calculateDuration(true);

      expect(metadata.format.numberOfSamples).toBeUndefined();
      expect(metadata.format.duration).toBeUndefined();
    });

    it('parses audio.flac.ogg', async () => {
      const filePath = path.join(oggSamplePath, 'audio.flac.ogg');
      const { format } = await mm.parseFile(filePath);

      expect(format.container, 'format.container').toBe('Ogg');
      expect(format.audioCodec?.name, 'format.audioCodec.name').toBe('flac');
      expect(format.hasAudio, 'format.hasAudio').toBe(true);
      expect(format.hasVideo, 'format.hasVideo').toBe(false);
      expect(format.lossless, 'format.lossless').toBe(true);
      expect(format.sampleRate, 'format.bitrate').toBe(44100);
    });

    // https://github.com/Borewit/music-metadata/issues/2779
    // The fixture has 16 pages, exceeding the parser's early-stop threshold.
    describe('duration scanning', () => {
      for (const duration of [false, true]) {
        for (const parser of Parsers) {
          it(`${parser.description}, duration=${duration}`, async () => {
            const filePath = path.join(oggSamplePath, 'audio.flac.ogg');
            const { format, quality } = await parser.parse(filePath, 'audio/ogg', { duration });

            expect(format.audioCodec?.name).toBe('flac');
            expect(quality.warnings, 'intentional early exit must not report truncation').toHaveLength(0);
            if (duration) {
              // Last page absolute granule position: 128180 samples at 44.1 kHz.
              expect(format.numberOfSamples).toBe(128180);
              expect(format.duration).toBe(128180 / 44100);
              // The two header pages take 181 of the 338414 bytes
              expect(format.bitrate).toBe(((338414 - 181) * 8) / (128180 / 44100));
              expect(format.trackInfo[0].bitrate).toBe(format.bitrate);
            } else {
              expect(format.bitrate).toBeUndefined();
              expect(format.numberOfSamples).toBeUndefined();
              expect(format.duration).toBeUndefined();
            }
          });
        }
      }
    });
  });

  describe('DESCRIPTION & PUBLISHER mapping', () => {
    const filePath = path.join(oggSamplePath, 'vorbis-description.ogg');

    for (const parser of Parsers) {
      it(parser.description, async () => {
        const { common, native } = await parser.parse(filePath, 'audio/ogg');
        const vorbis = mm.orderTags(native.vorbis);

        expect(vorbis.DESCRIPTION, 'vorbis.DESCRIPTION').toStrictEqual(['A remark about this file']);
        expect(vorbis.PUBLISHER, 'vorbis.PUBLISHER').toStrictEqual(['Test Label']);
        expect(common.title, 'common.title').toBe('Vorbis Comment Test');
        expect(common.description, 'common.description').toStrictEqual(['A remark about this file']);
        expect(common.comments, 'common.comments').toBeUndefined();
        expect(common.labels, 'common.label').toStrictEqual(['Test Label']);
      });
    }
  });

  it('maps RATING', async () => {
    const filePath = path.join(samplePath, 'ogg', 'rating', 'testcase.opus');
    const { common } = await mm.parseFile(filePath);

    expect(common.rating, 'Expect rating property to be present').toBeDefined();
    expect(common.rating[0].rating, 'Vorbis tag rating score of 80%').toBe(0.8);
    expect(mm.ratingToStars(common.rating[0].rating), 'Vorbis tag rating conversion').toBe(4);
  });

  describe('MIME detection', () => {
    const fixture = path.join(samplePath, 'ogg', 'ogg-vorbis-skeleton-v3.ogg');

    for (const mime of ['application/ogg', 'application/ogg; codecs=vorbis']) {
      it(`selects the Ogg parser for ${mime}`, () => {
        expect(new ParserFactory(allParsers).findLoaderForContentType(mime)?.parserType).toBe('ogg');
      });
    }

    it('includes application/ogg in supported MIME types', () => {
      expect(mm.getSupportedMimeTypes()).toContain('application/ogg');
    });

    for (const mime of [undefined, 'application/ogg']) {
      for (const streamInput of [false, true]) {
        it(`parses Skeleton in a ${streamInput ? 'stream' : 'buffer'} ${mime ? 'with a MIME hint' : 'by content'}`, async () => {
          const data = await readFile(fixture);
          const { format } = streamInput
            ? await mm.parseStream(Readable.from([data], { objectMode: false }), mime)
            : await mm.parseBuffer(data, mime);
          expect(format.container).toBe('Ogg');
          expect(format.audioCodec?.name).toBe('vorbis');
          expect(format.sampleRate).toBe(8000);
          expect(format.numberOfChannels).toBe(1);
        });
      }
    }

    it('parses Skeleton from an unhinted tokenizer', async () => {
      const { format } = await mm.parseFromTokenizer(fromBuffer(await readFile(fixture)));
      expect(format.container).toBe('Ogg');
      expect(format.audioCodec?.name).toBe('vorbis');
      expect(format.sampleRate).toBe(8000);
      expect(format.numberOfChannels).toBe(1);
    });
  });

  // https://github.com/Borewit/music-metadata/issues/2638
  // Derived from UNDO UNDO.ogg on issues/2638, retaining the headers and first two
  // audio pages. The final page has an updated end-of-stream flag and CRC.
  // The picture comments continues beyond page 13, where early exit truncated Base64.

  describe('Ogg comments spanning many pages', () => {
    it('keeps metadata incomplete until all comment continuation pages have been assembled', async () => {
      const data = await readFile(path.join(oggSamplePath, 'issue-2638.ogg'));
      const metadata = new MetadataCollector({});
      const stream = new VorbisStream(metadata, {});
      let offset = 0;

      // Pages 1 through 81 contain one comments packet. Page 82 starts the next packet,
      // causing the accumulated comments pages to be parsed together.
      for (let page = 0; page <= 82; ++page) {
        const header = PageHeader.get(data, offset);
        expect(header.pageSequenceNo).toBe(page);
        offset += PageHeader.len;
        const segments = new SegmentTable(header);
        const { totalPageSize } = segments.get(data, offset);
        offset += segments.len;
        await stream.parsePage(header, data.subarray(offset, offset + totalPageSize));
        offset += totalPageSize;

        if (page < 82) {
          expect(stream.isMetadataComplete, `metadata incomplete after page ${page}`).toBe(false);
          expect(metadata.native.vorbis, `no partial comments parsed after page ${page}`).toBeUndefined();
        }
      }

      expect(stream.isMetadataComplete).toBe(true);
      const picture = metadata.common.picture![0];
      expect(picture.data).toHaveLength(491399);
      expect(Array.from(picture.data.slice(-2)), 'complete JPEG').toStrictEqual([0xff, 0xd9]);
      expect(metadata.quality.warnings).toHaveLength(0);
    });

    for (const duration of [false, true]) {
      for (const skipCovers of [false, true]) {
        for (const parser of Parsers) {
          it(`issue-2638.ogg, ${parser.description}, duration=${duration}, skipCovers=${skipCovers}`, async () => {
            const filePath = path.join(oggSamplePath, 'issue-2638.ogg');
            const { common, native, format, quality } = await parser.parse(filePath, 'audio/ogg', {
              duration,
              skipCovers
            });
            if (skipCovers) {
              expect(common.picture).toBeUndefined();
              expect(mm.orderTags(native.vorbis)).not.toHaveProperty('METADATA_BLOCK_PICTURE');
            } else {
              const picture = common.picture![0];
              expect(picture.format).toBe('image/jpeg');
              expect(picture.data).toHaveLength(491399);
              expect(Array.from(picture.data.slice(-2)), 'complete JPEG').toStrictEqual([0xff, 0xd9]);
            }
            expect(quality.warnings).toHaveLength(0);
            expect(format.audioCodec?.name).toBe('vorbis');
            expect(format.sampleRate).toBe(44100);
            if (duration) {
              expect(format.numberOfSamples).toBe(88896);
              expect(format.duration).toBe(88896 / 44100);
            } else {
              expect(format.duration).toBeUndefined();
              expect(format.numberOfSamples).toBeUndefined();
            }
          });
        }
      }
    }
  });
});

class PacketReader extends VorbisStream {
  public packet(data: Uint8Array) {
    return this.parseFullPage(data);
  }
}

describe('Truncated Ogg metadata', () => {
  it('does not decode an empty flush after an identification-only stream', async () => {
    const parser = new VorbisStream(new MetadataCollector({}), {});
    await expect(parser.flush()).resolves.toBeUndefined();
  });

  for (const length of [0, 1, 6]) {
    it(`rejects a ${length}-byte metadata header with a content error`, async () => {
      const parser = new PacketReader(new MetadataCollector({}), {});
      const data = Buffer.alloc(length, 3);
      await expect(parser.packet(data)).rejects.toThrow(UnexpectedFileContentError);
    });
  }

  it('ignores short audio packets without decoding them as metadata', async () => {
    const parser = new PacketReader(new MetadataCollector({}), {});
    await parser.packet(Buffer.from([0]));
  });

  for (const length of [0, 1, 6, 7, 29]) {
    it(`rejects a ${length}-byte first Vorbis packet before decoding fixed fields`, async () => {
      const parser = new VorbisStream(new MetadataCollector({}), {});
      const header = PageHeader.get(Buffer.alloc(PageHeader.len), 0);
      header.headerType.firstPage = true;
      const data = Buffer.alloc(length);
      Buffer.from('\x01vorbis').copy(data);
      await expect(parser.parsePage(header, data)).rejects.toMatchObject({
        name: 'UnexpectedFileContentError',
        fileType: 'Vorbis',
        message: length < 7 ? 'Truncated Vorbis packet header' : 'Truncated Vorbis identification header'
      });
    });
  }

  it('accepts an exact-length Vorbis identification packet', async () => {
    const metadata = new MetadataCollector({});
    const parser = new VorbisStream(metadata, {});
    const header = PageHeader.get(Buffer.alloc(PageHeader.len), 0);
    header.headerType.firstPage = true;
    const data = Buffer.alloc(30);
    data.write('\x01vorbis', 0, 'ascii');
    data[11] = 2;
    data.writeUInt32LE(44100, 12);
    await parser.parsePage(header, data);
    expect(metadata.format.numberOfChannels).toBe(2);
    expect(metadata.format.sampleRate).toBe(44100);
  });

  for (const [codec, length] of [
    ['Speex', 79],
    ['Theora', 41]
  ] as const) {
    it(`rejects a short ${codec} identification header`, async () => {
      const metadata = new MetadataCollector({});
      const tokenizer = fromBuffer(Buffer.alloc(0));
      const parser =
        codec === 'Speex' ? new SpeexStream(metadata, {}, tokenizer) : new TheoraStream(metadata, {}, tokenizer);
      const header = PageHeader.get(Buffer.alloc(PageHeader.len), 0);
      header.headerType.firstPage = true;
      await expect(parser.parsePage(header, Buffer.alloc(length))).rejects.toSatisfy(
        error => error instanceof UnexpectedFileContentError && error.fileType === codec
      );
    });
  }

  it('checks a metadata header assembled across continued pages', async () => {
    const parser = new VorbisStream(new MetadataCollector({}), {});
    const header = PageHeader.get(Buffer.alloc(PageHeader.len), 0);
    await parser.parsePage(header, Buffer.from([3]));
    header.headerType.continued = true;
    header.headerType.lastPage = true;
    await expect(parser.parsePage(header, Buffer.from('vor'))).rejects.toThrow(UnexpectedFileContentError);
  });

  for (const length of [64, 1024]) {
    it(`preserves partial Vorbis metadata from a ${length}-byte file/stream prefix`, async () => {
      const input = (await readFile(path.join(samplePath, 'ogg/audio.vorbis.ogg'))).subarray(0, length);
      for (const metadata of [
        await parseBuffer(input, { path: 'x.ogg' }, { duration: true }),
        await parseStream(Readable.from([input], { objectMode: false }), { path: 'x.ogg' }, { duration: true })
      ]) {
        expect(metadata.format.audioCodec?.name).toBe('vorbis');
        expect(metadata.format.sampleRate).toBe(44100);
      }
    });
  }
});
