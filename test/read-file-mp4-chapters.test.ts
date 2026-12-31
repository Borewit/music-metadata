import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { EndOfStreamError, fromBuffer } from 'strtok3';
import * as Token from 'token-types';
import { MetadataCollector } from '../lib/common/MetadataCollector.js';
import * as mm from '../lib/index.js';
import { ChapterListAtom, ChapterText, Co64Atom, Mp4ContentError, StcoAtom } from '../lib/mp4/AtomToken.js';
import { chapterEditBounds, editedDuration } from '../lib/mp4/ChapterEdit.js';
import { MP4Parser } from '../lib/mp4/MP4Parser.js';
import { Parsers } from './helpers/metadata-parsers.js';
import { alter, atom, box, descendants, find } from './helpers/mp4-boxes.js';
import { closeReadStream, samplePath } from './helpers/util.js';

const mp4Samples = path.join(samplePath, 'mp4');

describe('MPEG-4 chapters', () => {
  describe('chapter timeline sample lookup', () => {
    const parser = new MP4Parser(new MetadataCollector(), fromBuffer(new Uint8Array(0)), {});
    function lookup(sampleRate?: number): (start: number, timeScale: number) => number | undefined {
      return (start, timeScale) =>
        Reflect.get(parser, 'chapterSampleOffset').call(parser, start, timeScale, sampleRate);
    }
    it('rounds chapter timestamps at exact half-sample boundaries', () => {
      const find = lookup(44100);
      expect([0, 125, 3000, 7000].map(start => find(start, 1000))).toStrictEqual([0, 5513, 132300, 308700]);
      expect(lookup(25)(29, 50)).toBe(15);
      // A fractional start, as the end of a clipped edit can be
      expect(lookup(44100)(0.5, 1)).toBe(22050);
    });
    it('rounds exact half-sample boundaries at a fractional sample rate', () => {
      // 29 / 25 * 48012.5 is exactly 55694.5, which a division first rounds down to 55694.49999999999
      expect(lookup(48012.5)(29, 25)).toBe(55695);
      expect(lookup(44100.5)(1, 1)).toBe(44101);
      expect(lookup(44100.25)(1, 1)).toBe(44100);
      expect(lookup(48012.5)(0, 25)).toBe(0);
      expect(lookup(48012.5)(Number.MAX_SAFE_INTEGER, 1)).toBeUndefined();
    });
    it('decodes a fractional sample rate as 16.16 fixed point, for the format and the chapter offsets', async () => {
      const buffer = await fs.promises.readFile(path.join(mp4Samples, 'quicktime-chapters.m4b'));
      const description = buffer.indexOf(Buffer.from('mp4a'));
      expect(description).toBeGreaterThanOrEqual(0);
      expect([buffer.readUInt16BE(description + 28), buffer.readUInt16BE(description + 30)]).toStrictEqual([22050, 0]);
      // The low word holds the fraction: 0x8000 / 65536 is half a hertz
      buffer.writeUInt16BE(0x8000, description + 30);
      const { format } = await mm.parseBuffer(buffer, 'audio/mp4', { includeChapters: true });
      expect(format.sampleRate).toBe(22050.5);
      // Chapters at 0, 3 and 7 seconds: 3 * 22050.5 = 66151.5 and 7 * 22050.5 = 154353.5 round half up
      expect(format.chapters?.map(chapter => chapter.sampleOffset)).toStrictEqual([0, 66152, 154354]);
    });
    it('omits offsets when the sample rate is unknown or the result is unsafe', () => {
      for (const rate of [undefined, 0, Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(lookup(rate)(1000, 1000)).toBeUndefined();
      }
      const find = lookup(48000);
      expect(find(Number.MAX_SAFE_INTEGER, 1)).toBeUndefined();
      expect(find(-1, 1)).toBeUndefined();
    });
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

      expect(video.duration, 'duration of the video track').toBe(2);
      expect(audio.duration, 'duration of the audio track').toBe(1);
      expect(format.containerDuration, 'format.containerDuration').toBe(2);
      // All samples are still in the file: frame rate and bitrate are those of the media
      expect(video.video?.frameRate, 'frame rate of the video track').toBe(5);
      expect(video.bitrate ?? 0, 'bitrate of the video track').closeTo(4771, 1);
      expect(audio.bitrate ?? 0, 'bitrate of the audio track').closeTo(17324, 1);
    });

    it('leaves out the encoder delay of an AAC track', async () => {
      // As FFprobe reports; the media hold 10.046 and 0.168 seconds
      expect((await durations('quicktime-chapters.m4b')).slice(0, 1)).toStrictEqual([10]);
      expect((await durations('mp4-audio.mp4')).slice(0, 1)).toStrictEqual([0.04]);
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

          expect(format.container, 'format.container').toStrictEqual('M4A/3gp5/isom');
          expect(format.audioCodec?.name, 'format.audioCodec.name').toStrictEqual('aac');
          expect(format.duration!, 'format.duration').closeTo(991.213, 1 / 500);
          expect(format.hasAudio, 'format.hasAudio').toStrictEqual(true);
          expect(format.hasVideo, 'format.hasVideo').toStrictEqual(false);

          expect(common.title, 'common.title').toBe('Babys Songbook');
          expect(common.artist, 'common.artists').toBe('Walter Crane');
          expect(common.artists, 'a display credit is not an artist list').toBeUndefined();
          expect(common.genres).toStrictEqual(['Audiobook']);
          expect(common.encodedBy).toBe('Chapter and Verse V 1.5');
          expect(common.discNumber, 'common.discNumber').toStrictEqual(undefined);
          expect(common.trackNumber, 'common.trackNumber').toStrictEqual(undefined);
          expect(common.comments, 'common.comment').toBeUndefined();
          expect(common.chapters, 'legacy chapter alias').toBe(format.chapters);

          const iTunes = mm.orderTags(metadata.native.iTunes);
          expect(iTunes.stik, 'iTunes.stik = 2 = Audiobook').toStrictEqual([2]); // Ref: http://www.zoyinc.com/?p=1004

          expect(format.chapters).toStrictEqual([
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
        expect(expected.format.chapters).toHaveLength(3);
        expect(expected.format.chapters.map(chapter => chapter.title)).toStrictEqual([
          'Opening Credits',
          'Chapter 1',
          'Chapter 2'
        ]);
        expect(expected.format.chapters.map(chapter => chapter.start)).toStrictEqual([0, 3000, 7000]);
        expect(expected.format.chapters.map(chapter => chapter.end)).toStrictEqual([3000, 7000, 10000]);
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
                  expect(format.chapters).toStrictEqual(expected.format.chapters);
                  expect(tokenizer.position).toBe(buffer.length);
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
                  expect(metadata.format).toStrictEqual({
                    ...expected.format,
                    overallBitrate: (buffer.length * 8) / (expected.format.containerDuration ?? Number.NaN)
                  });
                  expect(metadata.common).toStrictEqual(expected.common);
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
        expect(format.chapters).toStrictEqual(expected.format.chapters);
        expect(tokenizer.position).toBe(buffer.length);
        expect(mediaBytesRead).toBeGreaterThan(0);
        expect(mediaBytesRead, 'Only the small chapter samples should be read').toBeLessThan(2048);
      });

      for (const includeChapters of [undefined, false]) {
        it(`leaves chapters disabled with includeChapters=${includeChapters}`, async () => {
          const { common, format } = await mm.parseBuffer(fixture().buffer, 'audio/mp4', { includeChapters });
          expect(common.chapters).toBeUndefined();
          expect(format.chapters).toBeUndefined();
          expect(format.duration).toBe(expected.format.duration);
        });
      }

      for (const trailingMoov of [false, true]) {
        for (const extended of [false, true]) {
          for (const split of [false, true]) {
            it(`${trailingMoov ? 'skips unavailable' : 'preserves'} chapters in a forward-only stream (extended=${extended}, split=${split})`, async () => {
              const stream = Readable.from([fixture(trailingMoov, extended, split).buffer], { objectMode: false });
              const { format } = await mm.parseStream(stream, 'audio/mp4', { includeChapters: true });
              expect(format.chapters).toStrictEqual(trailingMoov ? undefined : expected.format.chapters);
              expect(format.duration).toBe(expected.format.duration);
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
          await expect(mm.parseStream(stream, 'audio/mp4', { includeChapters: true })).rejects.toSatisfy(
            error => error instanceof Mp4ContentError && /Chapter chunk exceeding media data bounds/.test(error.message)
          );
        });
      }

      for (const location of ['header', 'moov', 'crossing boundary', 'gap between payloads'] as const) {
        it(`rejects a chapter sample in ${location} and restores the position`, async () => {
          const { buffer, chapterTable, payloadOffset, payloadEnd, moovOffset } = fixture(
            true,
            false,
            location === 'gap between payloads'
          );
          const offsets = {
            header: payloadOffset - 1,
            moov: moovOffset + 8,
            'crossing boundary': payloadEnd - 1,
            'gap between payloads': payloadEnd + 1
          };
          buffer.writeUInt32BE(offsets[location], chapterTable);
          const tokenizer = fromBuffer(buffer, { fileInfo: { mimeType: 'audio/mp4' } });
          await expect(mm.parseFromTokenizer(tokenizer, { includeChapters: true })).rejects.toSatisfy(
            error => error instanceof Mp4ContentError && /Chapter chunk exceeding media data bounds/.test(error.message)
          );
          expect(tokenizer.position).toBe(buffer.length);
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
        expect(metadata.common.chapters, 'legacy chapter alias').toBe(metadata.format.chapters);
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
          expect(chapterList(metadata)).toStrictEqual(expected);
          expect(metadata.quality.warnings).toContainEqual({
            message: 'Ignoring track-specific atom moov.tref.chap outside a track'
          });
        });
      }

      describe('MP4 chapters in real audiobook excerpts', () => {
        for (const filename of ['chapters-leading.m4b', 'chapters-nero.m4b']) {
          for (const parser of Parsers) {
            it(`${filename}: ${parser.description}`, async () => {
              const metadata = await parser.parse(path.join(samplePath, 'mp4', filename), 'audio/mp4', {
                includeChapters: true
              });
              expect(metadata.format.duration).closeTo(10, 0.02);
              expect(metadata.format.audioCodec?.name).toBe('aac');
              expect(
                metadata.format.chapters?.map(({ title, start, end, timeScale }) => ({
                  title,
                  start: start / timeScale,
                  end: end / timeScale
                }))
              ).toStrictEqual([
                { title: 'Opening Credits', start: 0, end: 3 },
                { title: 'Chapter 1', start: 3, end: 7 },
                { title: 'Chapter 2', start: 7, end: filename === 'chapters-leading.m4b' ? 10 : 10.008 }
              ]);
              expect(metadata.format.containerDuration).toBeGreaterThan(10);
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
            expect(timing).toBeGreaterThanOrEqual(0);
            buffer.writeUInt32BE(0, timing + 12);
            const metadata = await parse(buffer);
            expect(baseline.format.chapters!).not.toHaveLength(0);
            expect(metadata.format.chapters).toStrictEqual(baseline.format.chapters);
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
                expect(chapterList(metadata)).toStrictEqual(expected);
                expect(metadata.format.chapters?.map(chapter => chapter.sampleOffset)).toStrictEqual([0, 5000, 35000]);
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
              expect(chapterList(metadata)).toStrictEqual(expected);
              expect(metadata.format.chapters?.map(chapter => chapter.sampleOffset)).toStrictEqual([0, 5000, 35000]);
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
            expect(metadata.format.chapters?.map(chapter => chapter.sampleOffset)).toStrictEqual([0, 5000, 35000]);
            // A copy made during the single event holds the offsets
            expect(observed).toStrictEqual([metadata.format.chapters]);
          });

          it(`derives sample offsets when audio timing is absent (${stream ? 'stream' : 'buffer'})`, async () => {
            const metadata = await parse(audiobook({ audioTables: { timing: [], chunks: [[1, 1, 1]] } }));
            expect(chapterList(metadata)).toStrictEqual(expected);
            expect(metadata.format.chapters?.map(chapter => chapter.sampleOffset)).toStrictEqual([0, 5000, 35000]);
          });
          it(`derives sample offsets when audio chunk mappings are absent (${stream ? 'stream' : 'buffer'})`, async () => {
            const metadata = await parse(audiobook({ audioTables: { timing: [[2, 50]], chunks: [] } }));
            expect(chapterList(metadata)).toStrictEqual(expected);
            expect(metadata.format.chapters?.map(chapter => chapter.sampleOffset)).toStrictEqual([0, 5000, 35000]);
          });
          it(`omits optional offsets when the audio sample rate is unknown (${stream ? 'stream' : 'buffer'})`, async () => {
            const buffer = audiobook();
            buffer.writeUInt32BE(0, buffer.indexOf('mp4a') + 28);
            const metadata = await parse(buffer);
            expect(chapterList(metadata)).toStrictEqual(expected);
            expect(metadata.format.chapters?.every(chapter => chapter.sampleOffset === undefined)).toBe(true);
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
            expect(chapterList(metadata)).toStrictEqual(expected);
            expect(metadata.format.chapters.at(-1).end).toBe(65_000);
            expect(metadata.format.duration).toBe(90);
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
            expect(metadata.format.chapters.map(({ start, end }) => ({ start, end }))).toStrictEqual([
              { start: 0, end: 0 },
              { start: 0, end: 30_000 },
              { start: 30_000, end: 60_000 }
            ]);
          });

          it(`derives Nero's final end from the movie rather than audio duration (${stream ? 'stream' : 'buffer'})`, async () => {
            const observed: mm.IChapter[][] = [];
            const metadata = await parse(audiobook({ refs: [], neroVersion: 1, movieDuration: 100_001 }), {
              observer(event) {
                if (event.tag.type === 'format' && event.tag.id === 'chapters') {
                  expect(event.tag.value).toBe(event.metadata.format.chapters);
                  observed.push(event.metadata.format.chapters.map(chapter => ({ ...chapter })));
                }
              }
            });
            expect(metadata.format.duration).toBe(90);
            expect(metadata.format.chapters.at(-1).end).toBe(1_000_010_000);
            expect(observed).toStrictEqual([metadata.format.chapters]);
          });

          for (const mediaDuration of [0, 0xffffffff]) {
            it(`omits Nero's final end when duration=${mediaDuration} is unknown (${stream ? 'stream' : 'buffer'})`, async () => {
              const metadata = await parse(audiobook({ refs: [], neroVersion: 1, mediaDuration }));
              expect(metadata.format.duration).toBeUndefined();
              expect(metadata.format.chapters.map(chapter => chapter.end)).toStrictEqual([125_000_000, undefined]);
            });
          }

          it(`omits an unsafe Nero final end (${stream ? 'stream' : 'buffer'})`, async () => {
            const metadata = await parse(
              audiobook({ refs: [], neroVersion: 1, version: 1, mediaDuration: 2_000_000_000_000 })
            );
            expect(metadata.format.duration).toBeDefined();
            expect(metadata.format.chapters.map(chapter => chapter.end)).toStrictEqual([125_000_000, undefined]);
          });

          for (const neroVersion of [0, 1]) {
            it(`retains limited Nero v${neroVersion} chapters when the next timestamp is unsafe (${stream ? 'stream' : 'buffer'})`, async () => {
              const baseline = await parse(audiobook({ refs: [], neroVersion }), { maxChapterCount: 1 });
              const metadata = await parse(
                audiobook({ refs: [], neroVersion, neroStarts: [0, Number.MAX_SAFE_INTEGER + 1] }),
                { maxChapterCount: 1 }
              );
              expect(chapterList(metadata)).toStrictEqual([
                { title: 'Prelude', start: 0, end: undefined, timeScale: 10_000_000 }
              ]);
              // A known file duration must not replace an unavailable look-ahead boundary.
              expect(metadata.format.duration).toBe(90);
              // Unknown-size streams may also report an EOF warning for this synthetic fixture.
              expect(metadata.quality.warnings).toStrictEqual(baseline.quality.warnings);
              expect(metadata.quality.warnings).toEqual(
                expect.arrayContaining([{ message: 'Chapter count exceeds the 1 chapter limit' }])
              );
            });

            it(`rejects an unsafe retained Nero v${neroVersion} timestamp (${stream ? 'stream' : 'buffer'})`, async () => {
              await expect(
                parse(audiobook({ refs: [], neroVersion, neroStarts: [0, Number.MAX_SAFE_INTEGER + 1] }), {
                  maxChapterCount: 2
                })
              ).rejects.toSatisfy(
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
              expect(metadata.format.chapters.map(chapter => chapter.start)).toStrictEqual(starts);
              expect(metadata.format.chapters.map(chapter => chapter.end)).toStrictEqual([
                starts[1] > starts[0] ? starts[1] : undefined,
                starts[1] < 900_000_000 ? 900_000_000 : undefined
              ]);
            });
          }

          it(`does not extend a truncated Nero list to the file duration (${stream ? 'stream' : 'buffer'})`, async () => {
            const buffer = audiobook({ refs: [], neroVersion: 1 });
            // Declare a third entry without adding its bytes, retaining valid media offsets.
            buffer[buffer.indexOf('chpl') + 12] = 3;
            const metadata = await parse(buffer);
            expect(metadata.format.chapters.map(chapter => chapter.end)).toStrictEqual([125_000_000, undefined]);
          });
        }

        for (const trailing of [false, true]) {
          for (const offset64 of [false, true]) {
            it(`reads grouped samples with ${offset64 ? 'co64' : 'stco'} and ${trailing ? 'trailing' : 'leading'} moov`, async () => {
              const metadata = await mm.parseBuffer(audiobook({ trailing, offset64 }), 'audio/mp4', {
                includeChapters: true
              });
              expect(chapterList(metadata)).toStrictEqual(expected);
              expect(metadata.format.duration).toBe(90);
            });
          }
        }
        it('falls back to Nero when a streamed chapter remains beyond the final payload', async () => {
          const buffer = audiobook({ grouped: false, neroVersion: 1 });
          const table = buffer.indexOf('stco', buffer.indexOf('stco') + 4) + 12;
          buffer.writeUInt32BE(buffer.length + 16, table + 4);
          const stream = Readable.from([buffer], { objectMode: false });
          const metadata = await mm.parseStream(stream, 'audio/mp4', { includeChapters: true });
          expect(chapterList(metadata)).toStrictEqual(expectedNero);
          expect(metadata.quality.warnings.some(warning => warning.message.includes('Cannot read chapter track'))).toBe(
            true
          );
        });

        it('expands repeated time-to-sample entries with one sample per chunk', async () => {
          const metadata = await mm.parseBuffer(audiobook({ grouped: false }), 'audio/mp4', { includeChapters: true });
          expect(chapterList(metadata)).toStrictEqual(expected);
        });
        it('uses fixed sample sizes and the declared sample count', async () => {
          const metadata = await mm.parseBuffer(audiobook({ fixed: true }), 'audio/mp4', { includeChapters: true });
          expect(chapterList(metadata)).toStrictEqual([
            { title: 'Chapter 1', start: 0, end: 10_000, timeScale: 1_000 },
            { title: 'Chapter 2', start: 10_000, end: 20_000, timeScale: 1_000 }
          ]);
        });
        it('reads version 1 track and media headers', async () => {
          const metadata = await mm.parseBuffer(audiobook({ version: 1 }), 'audio/mp4', { includeChapters: true });
          expect(chapterList(metadata)).toStrictEqual(expected);
        });
        it('accepts a chapter track without a handler', async () => {
          const metadata = await mm.parseBuffer(audiobook({ handler: null }), 'audio/mp4', { includeChapters: true });
          expect(chapterList(metadata)).toStrictEqual(expected);
        });
        it('reads grouped chapter samples from a forward-only faststart stream', async () => {
          const metadata = await mm.parseStream(
            Readable.from([audiobook({ trailing: false })], { objectMode: false }),
            'audio/mp4',
            {
              includeChapters: true
            }
          );
          expect(chapterList(metadata)).toStrictEqual(expected);
        });
        for (const neroVersion of [0, 1]) {
          it(`falls back to Nero chpl version ${neroVersion} for a self-reference`, async () => {
            const metadata = await mm.parseBuffer(audiobook({ refs: [1], neroVersion }), 'audio/mp4', {
              includeChapters: true
            });
            expect(chapterList(metadata)).toStrictEqual(expectedNero);
          });
        }
        it('prefers a usable chapter track to a Nero list', async () => {
          const metadata = await mm.parseBuffer(audiobook({ neroVersion: 1 }), 'audio/mp4', { includeChapters: true });
          expect(chapterList(metadata)).toStrictEqual(expected);
        });
        it('falls back to Nero when a chapter track has no titles', async () => {
          const metadata = await mm.parseBuffer(audiobook({ emptyTitles: true, neroVersion: 1 }), 'audio/mp4', {
            includeChapters: true
          });
          expect(chapterList(metadata)).toStrictEqual(expectedNero);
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
            expect(chapterList(metadata)).toStrictEqual(expectedNero);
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
              expect(metadata.format.chapters).toHaveLength(Math.min(count, limit));
              expect(metadata.format.chapters.at(-1)?.start).toBe((Math.min(count, limit) - 1) * 1000);
              expect(metadata.format.chapters.at(-1)?.end).toBe(Math.min(count, limit) * 1000);
              expect(metadata.quality.warnings.some(warning => warning.message.includes('chapter limit'))).toBe(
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
              expect(chapterList(metadata)).toStrictEqual(expectedNero.slice(0, limit));
              expect(metadata.quality.warnings.some(warning => warning.message.includes('chapter limit'))).toBe(
                limit < 2
              );
            });
          }
        }

        it('bounds a large declared chapter count', async () => {
          const metadata = await mm.parseBuffer(audiobook({ chapterCount: 1_020 }), 'audio/mp4', {
            includeChapters: true
          });
          expect(metadata.format.chapters).toHaveLength(1_000);
          expect(metadata.format.chapters[999].start).toBe(999_000);
          expect(metadata.quality.warnings[0].message).toMatch(/chapter limit/);
        });
        it('retains a timestamp when a title sample is empty', async () => {
          const metadata = await mm.parseBuffer(audiobook({ emptyTitles: true }), 'audio/mp4', {
            includeChapters: true
          });
          expect(chapterList(metadata)).toStrictEqual(expected.map(chapter => ({ ...chapter, title: '' })));
        });
        it('does not use an audio track as a chapter track', async () => {
          const metadata = await mm.parseBuffer(audiobook({ handler: 'soun', neroVersion: 1 }), 'audio/mp4', {
            includeChapters: true
          });
          expect(chapterList(metadata)).toStrictEqual(expectedNero);
        });
        it('does not read Nero chapters unless requested', async () => {
          const metadata = await mm.parseBuffer(audiobook({ refs: [], neroVersion: 1 }), 'audio/mp4');
          expect(metadata.format.chapters).toBeUndefined();
        });
        it('only retains the first 32-bit chunk offset and no chunk runs unless chapters are requested', async () => {
          const data = audiobook({ grouped: false });
          const read = async (options: mm.IOptions) => {
            const parser = new MP4Parser(new MetadataCollector(), fromBuffer(data), options);
            await parser.parse();
            return Reflect.get(parser, 'tracks').get(2);
          };
          const full = await read({ includeChapters: true });
          expect(full.chunkOffsetTable).toHaveLength(3);
          expect(full.sampleToChunkTable.length).toBeGreaterThan(0);
          const track = await read({});
          expect(track.chunkOffsetTable).toStrictEqual([full.chunkOffsetTable[0]]);
          expect(track.sampleToChunkTable).toStrictEqual([]);
        });

        it('checks the entire chunk table even when only the first offset is needed', () => {
          const payload = Buffer.concat([u32(0), u32(2), u32(1), u32(2)]);
          expect(() => new StcoAtom(payload.length, 1, 1).get(payload, 0)).toThrow('exceeds entry limit');
          expect(() => new StcoAtom(payload.length - 4, 2, 1).get(payload, 0)).toThrow('mismatch number-of-entries');
        });

        it('decodes unsigned 32-bit chunk offsets above 2 GiB', () => {
          const payload = Buffer.concat([u32(0), u32(1), u32(0x80000000)]);
          expect(new StcoAtom(payload.length).get(payload, 0).entries).toStrictEqual([0x80000000]);
        });

        it('rejects fixed-width tables exceeding the allocation limit', () => {
          const payload = new Uint8Array(16);
          const view = new DataView(payload.buffer);
          view.setUint32(4, 2);
          expect(() => new StcoAtom(payload.length, 1).get(payload, 0)).to.throw(
            Mp4ContentError,
            'MP4 table entry count 2 exceeds entry limit 1'
          );
        });
        it('bounds title text to its own sample and decodes UTF-16', () => {
          const sample = text('Chapter 2', true);
          expect(new ChapterText(sample.length).get(sample, 0)).toBe('Chapter 2');
          const truncated = Buffer.from([0xff, 0xff, 0x41]);
          expect(new ChapterText(truncated.length).get(truncated, 0)).toBe('A');
        });
        it('preserves UTF-16LE chapter titles with accented characters and surrogate pairs', () => {
          const bytes = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Café 🌍', 'utf16le')]);
          const sample = Buffer.alloc(bytes.length + 2);
          sample.writeUInt16BE(bytes.length);
          sample.set(bytes, 2);
          expect(new ChapterText(sample.length).get(sample, 0)).toBe('Café 🌍');
        });
        for (const length of [0, 1]) {
          it(`returns an empty title when the ${length}-byte sample has no length field`, () => {
            expect(new ChapterText(length).get(Buffer.alloc(length), 0)).toBe('');
          });
        }
        it('does not decode bytes beyond a chapter sample embedded in a larger buffer', () => {
          const sample = Buffer.from([0xff, 0xff, 0x41]);
          const buffer = Buffer.concat([Buffer.from('prefix'), sample, Buffer.from('unrelated bytes')]);
          expect(new ChapterText(sample.length).get(buffer, 6)).toBe('A');
        });
        it('accepts the largest exact 64-bit chunk offset and rejects an inexact one', () => {
          const exact = BigInt(Number.MAX_SAFE_INTEGER);
          const payload = Buffer.concat([u32(0), u32(1), u64(exact)]);
          expect(new Co64Atom(payload.length).get(payload, 0).entries).toStrictEqual([Number.MAX_SAFE_INTEGER]);
          payload.writeBigUInt64BE(exact + 1n, 8);
          expect(() => new Co64Atom(payload.length).get(payload, 0)).toThrow(
            /Chunk offset exceeds Number.MAX_SAFE_INTEGER/
          );
        });
        for (const [description, bytes] of [
          ['missing full-box header', Buffer.alloc(4)],
          ['missing version-1 chapter count', Buffer.from([1, 0, 0, 0, 0, 0, 0, 0])],
          ['incomplete chapter timestamp', Buffer.concat([u32(0), Buffer.from([1]), Buffer.alloc(8)])]
        ] as const) {
          it(`returns no Nero chapters for a ${description}`, () => {
            expect(new ChapterListAtom(bytes.length).get(bytes, 0)).toStrictEqual([]);
          });
        }
        it('rejects an unsupported Nero chapter-list version', () => {
          const payload = Buffer.from([2, 0, 0, 0, 0]);
          expect(() => new ChapterListAtom(payload.length).get(payload, 0)).toThrow(/Unsupported chpl version: 2/);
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
          expect(token.get(buffer, 6)).toStrictEqual([{ title: 'Prelude', start: 0, timeScale: 10_000_000 }]);
          expect(token.isComplete).toBe(false);
        });
        it('accepts the largest exact Nero timestamp and rejects an inexact one', () => {
          const exact = BigInt(Number.MAX_SAFE_INTEGER);
          const payload = Buffer.concat([u32(0), Buffer.from([1]), u64(exact), Buffer.from([0])]);
          expect(new ChapterListAtom(payload.length).get(payload, 0)).toStrictEqual([
            { title: '', start: Number.MAX_SAFE_INTEGER, timeScale: 10_000_000 }
          ]);
          payload.writeBigUInt64BE(exact + 1n, 5);
          expect(() => new ChapterListAtom(payload.length).get(payload, 0)).toThrow(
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
              expect(token.get(payload, 0)).toStrictEqual(
                Array.from({ length: maxChapterCount }, (_, index) => ({
                  title: '',
                  start: index,
                  timeScale: 10_000_000,
                  ...(index + 1 < maxChapterCount ? { end: index + 1 } : {})
                }))
              );
              expect(token.isComplete).toBe(false);
              expect(warnings).toBe(1);
              expect(() => new ChapterListAtom(payload.length, maxChapterCount + 1).get(payload, 0)).toThrow(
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
                await expect(parse).rejects.toSatisfy(
                  error => error instanceof Mp4ContentError && /Missing chapter sample/.test(error.message)
                );
              } else {
                const metadata = await parse;
                expect(chapterList(metadata)).toStrictEqual(expectedNero);
                expect(metadata.quality.warnings.some(warning => /Missing chapter sample/.test(warning.message))).toBe(
                  true
                );
              }
            });
          }
        }
        it('finds chapters in a trailing movie after replaying indexed fragments', async () => {
          const buffer = audiobook({ trailing: true });
          const start = find(buffer, 'mdat')[0].start;
          const padding = box('mdat', Buffer.alloc(5));
          const first = Buffer.concat([buffer.subarray(0, start), box('moof'), box('free'), padding, padding]);
          // A misplaced mdat in the last fragment is also visited during the replay.
          const traf = box('traf', fullBox('tfhd', u32(3)), fullBox('trun', u32(1)));
          const prefix = Buffer.concat([first, box('moof', padding, traf), padding]);
          for (const table of find(buffer, 'stco')) {
            const at = table.start + 16;
            if (buffer.readUInt32BE(at - 4)) {
              buffer.writeUInt32BE(buffer.readUInt32BE(at) + prefix.length - start, at);
            }
          }
          const tfra = fullBox('tfra', u32(3), u32(0), u32(1), u32(0), u32(first.length), Buffer.of(1, 1, 1));
          const index = box('mfra', tfra, fullBox('mfro', u32(8 + tfra.length + 16)));
          const input = Buffer.concat([prefix, buffer.subarray(start), index]);
          const metadata = await mm.parseBuffer(input, 'audio/mp4', { includeChapters: true });
          expect(chapterList(metadata)).toStrictEqual(expected);
        });

        it('reads seekable chapter chunks in playback order across media boxes', async () => {
          const buffer = audiobook({ grouped: false, fixed: true });
          const at = find(buffer, 'stco').at(-1)!.start + 16;
          const first = buffer.readUInt32BE(at);
          const second = buffer.readUInt32BE(at + 4);
          const mdat = find(buffer, 'mdat')[0].start;
          // Put the second sample in its own box and reference it first.
          buffer.writeUInt32BE(second - mdat, mdat);
          buffer.writeUInt32BE(second + 8, at);
          buffer.writeUInt32BE(first, at + 4);
          const input = Buffer.concat([buffer.subarray(0, second), box('mdat', buffer.subarray(second))]);
          const { format } = await mm.parseBuffer(input, 'audio/mp4', { includeChapters: true });
          expect(format.chapters.map(chapter => chapter.title)).toStrictEqual(['Chapter 2', 'Chapter 1']);
        });

        it('rejects chapter samples that move backwards in a forward-only stream', async () => {
          const buffer = audiobook({ grouped: false });
          const at = buffer.indexOf('stco', buffer.indexOf('stco') + 4) + 12;
          buffer.writeUInt32BE(buffer.readUInt32BE(at), at + 4);
          await expect(
            mm.parseStream(Readable.from([buffer], { objectMode: false }), 'audio/mp4', { includeChapters: true })
          ).rejects.toSatisfy(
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
            expect(chapterList(metadata)).toStrictEqual([{ title: '', start: 0, end: 1_000, timeScale: 1_000 }]);
            expect(lengths).toStrictEqual([]);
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
          expect(expected?.[0].title).not.toBe('');
          expect(chapterList(metadata)).toStrictEqual(expected);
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
                    await expect(parse).rejects.toSatisfy(
                      error => error instanceof Mp4ContentError && /Invalid chapter track timescale/.test(error.message)
                    );
                  } else {
                    const metadata = await parse;
                    expect(metadata.format.duration).toBe(90);
                    expect(chapterList(metadata)).toStrictEqual(expectedNero);
                    expect(metadata.quality.warnings).toEqual(
                      expect.arrayContaining([
                        { message: 'Cannot read chapter track: Invalid chapter track timescale' }
                      ])
                    );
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
          await expect(mm.parseBuffer(buffer, 'audio/mp4', { includeChapters: true })).rejects.toThrow(Mp4ContentError);
        });
      });
    });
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
  it.each([null, new Uint8Array(7), new Uint8Array(48)])('rejects malformed or unsupported lists (case %#)', data => {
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

  it('gives the name, comment, description and language of a track from the tags of that track', async () => {
    let track = 0;
    const text = (value: string) =>
      atom('data', Buffer.concat([Buffer.from([0, 0, 0, 1, 0, 0, 0, 0]), Buffer.from(value)]));
    const freeform = (name: string, value: string) =>
      atom(
        '----',
        Buffer.concat([
          atom('mean', Buffer.concat([Buffer.alloc(4), Buffer.from('com.apple.iTunes')])),
          atom('name', Buffer.concat([Buffer.alloc(4), Buffer.from(name)])),
          text(value)
        ])
      );
    const items = Buffer.concat([
      atom('©nam', text('Track title')),
      atom('©cmt', text('First comment')),
      atom('©cmt', text('Second comment')),
      atom('desc', text('Track description')),
      freeform('LANGUAGE', 'nld')
    ]);
    const metadataBox = atom('udta', atom('meta', Buffer.concat([Buffer.alloc(4), atom('ilst', items)])));
    // Track 2 holds the chapters; the media header of both tracks leaves the language undetermined
    const data = alter(await fixture(), (box, payload) =>
      box.type === 'trak' && ++track === 2 ? Buffer.concat([payload, metadataBox]) : payload
    );
    const { format } = await parse(data, false);
    expect(format.trackInfo[1]).toMatchObject({
      name: 'Track title',
      comment: 'First comment',
      description: 'Track description',
      language: 'nld'
    });
    const { name, comment, description, language } = format.trackInfo[0];
    expect({ name, comment, description, language }, 'track without tags').toStrictEqual({
      name: undefined,
      comment: undefined,
      description: undefined,
      language: 'und'
    });
  });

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
