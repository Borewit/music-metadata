import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fromBuffer } from 'strtok3';
import { MetadataCollector } from '../lib/common/MetadataCollector.js';
import * as mm from '../lib/index.js';
import { parseBuffer } from '../lib/index.js';
import { ChapterTrackReferenceBox, Mp4ContentError, StcoAtom, StsdAtom, TrackRunBox } from '../lib/mp4/AtomToken.js';
import { MP4Parser } from '../lib/mp4/MP4Parser.js';
import { runIsolatedRegression } from './helpers/isolated-regression.js';
import { Parsers } from './helpers/metadata-parsers.js';
import { box } from './helpers/mp4-boxes.js';
import { samplePath } from './helpers/util.js';

const mp4Samples = path.join(samplePath, 'mp4');

describe('MPEG-4 format', () => {
  describe('MPEG-4 ALS identification', () => {
    // ALS reference sample from samples.ffmpeg.org/A-codecs/lossless/.
    for (const parser of Parsers) {
      it(`identifies the playable ALS sample with ${parser.description}`, async () => {
        const { format, quality } = await parser.parse(path.join(mp4Samples, 'luckynight-als.mp4'), 'audio/mp4');
        expect(format.codec).toBe('MPEG-4/ALS');
        expect(format.lossless).toBe(true);
        expect(format.sampleRate).toBe(44100);
        expect(format.numberOfChannels).toBe(2);
        expect(format.bitsPerSample).toBe(16);
        expect(format.duration).closeTo(60.48, 1e-6);
        expect(format.trackInfo).toHaveLength(1);
        expect(format.trackInfo[0]).toMatchObject({
          codecId: 'mp4a',
          codecName: 'MPEG-4/ALS',
          lossless: true,
          type: mm.TrackType.audio
        });
        expect(format.trackInfo[0].audio).toStrictEqual({ samplingFrequency: 44100, channels: 2, bitDepth: 16 });
        expect(quality.warnings).toHaveLength(0);
      });
    }
  });

  // https://github.com/Borewit/music-metadata/issues/744
  it('selects the audio track from mp4', async () => {
    const filePath = path.join(mp4Samples, 'issue-744.mp4');

    const { format } = await mm.parseFile(filePath);

    expect(format.container, 'format.container').toBe('isom/iso2/mp41');
    expect(format.codec, 'format.codec').toBe('MPEG-4/AAC');
    expect(format.numberOfChannels, 'format.numberOfChannels').toBe(2);
    expect(format.sampleRate, 'format.sampleRate').toBe(44100);
    expect(format.bitsPerSample, 'format.bitsPerSample').toBe(16);
    expect(format.duration!, 'format.duration').closeTo(360.8, 1 / 20);
    expect(format.hasAudio, 'format.hasAudio').toStrictEqual(true);
    expect(format.hasVideo, 'format.hasVideo').toStrictEqual(true);
  });

  it("'stsd' atom: Handle empty sample entry description", async () => {
    const filePath = path.join(mp4Samples, 'frag_bunny.mp4');
    const { format, common } = await mm.parseFile(filePath);

    expect(format.container, 'format.container').toBe('mp42/avc1/iso5');
    expect(format.codec, 'format.codec').toBe('MPEG-4/AAC');
    expect(format.hasAudio, 'format.hasAudio').toStrictEqual(true);
    expect(format.hasVideo, 'format.hasVideo').toStrictEqual(true);
    expect(format.duration!, 'format.duration').closeTo(60.13968253968254, 1 / 1000000);

    expect(common.title, 'common.title').toBe(undefined);
  });

  it('bitrate id4.m4a', async () => {
    const filePath = path.join(mp4Samples, 'id4.m4a');
    const { format } = await mm.parseFile(filePath, { duration: true });

    expect(format.container, 'format.container').toBe('M4A/isom/iso2');
    expect(format.codec, 'format.codec').toBe('MPEG-4/AAC');
    expect(format.hasAudio, 'format.hasAudio').toBe(true);
    expect(format.hasVideo, 'format.hasVideo').toBe(false);
    expect(format.bitrate!, 'format.bitrate').closeTo(147916, 1);
  });

  // https://github.com/Borewit/music-metadata/issues/2672
  it("'tkhd' atom version 1: keep track-id of each track distinct", async () => {
    // Version 1 tkhd atoms have 64-bit creation/modification times; reading the
    // track-id at the version 0 offset yields 0 for every track, making the
    // chapter text track overwrite the audio track.
    const filePath = path.join(mp4Samples, 'issue-2672.m4b');
    const { format } = await mm.parseFile(filePath);

    expect(format.container, 'format.container').toBe('isom/iso2/mp41');
    expect(format.codec, 'format.codec').toBe('MPEG-4/AAC');
    expect(format.codecProfile).toBe('xHE-AAC');
    expect(format.numberOfChannels, 'format.numberOfChannels').toBe(1);
    expect(format.sampleRate, 'format.sampleRate').toBe(44100);
    expect(format.duration!, 'format.duration').closeTo(4, 1 / 1000);
    expect(format.hasAudio, 'format.hasAudio').toBe(true);
    expect(format.hasVideo, 'format.hasVideo').toBe(false);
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

        expect(header.numberOfEntries, 'numberOfEntries').toBe(1);
        expect(
          table.map(entry => entry.dataFormat),
          'dataFormat'
        ).toStrictEqual(['mp4a']);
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

          expect(() => new StsdAtom(buf.length).get(buf, 0)).to.throw(
            Mp4ContentError,
            'Invalid stsd sample entry size'
          );
        });
      }

      it('accepts an empty table and a minimum-size sample entry', () => {
        const empty = sampleDescription();
        expect(new StsdAtom(empty.length).get(empty, 0).table).toHaveLength(0);
        const buf = sampleDescription(sampleEntry('mett', 16, 1));
        expect(new StsdAtom(buf.length).get(buf, 0).table).toStrictEqual([
          {
            dataFormat: 'mett',
            dataReferenceIndex: 1,
            description: undefined
          }
        ]);
      });

      it('rejects sample descriptions exceeding the table allocation limit', () => {
        const buf = sampleDescription(sampleEntry('mp4a', 16, 1), sampleEntry('mp4a', 16, 1));
        expect(() => new StsdAtom(buf.length, 1).get(buf, 0)).to.throw(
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
        expect(() => new ChapterTrackReferenceBox(5).get(new Uint8Array(5), 0)).to.throw(
          Mp4ContentError,
          'Invalid chapter track-reference length'
        );
        const payload = Buffer.alloc(8);
        payload.writeUInt32BE(1);
        payload.writeUInt32BE(2, 4);
        expect(new ChapterTrackReferenceBox(8, 2).get(payload, 0)).toStrictEqual([1, 2]);
        expect(() => new ChapterTrackReferenceBox(8, 1).get(payload, 0)).to.throw(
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
          await expect(parse).rejects.toSatisfy(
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

        expect(() => new StsdAtom(buf.length).get(buf, 0)).to.throw(Mp4ContentError, 'Truncated stsd sample entry');
      });

      it('checks the atom boundary at a nonzero offset, ignoring bytes after the atom', () => {
        const payload = sampleDescription(sampleEntry('mp4a', 36, 1));
        const buf = new Uint8Array(payload.length + 16);
        buf.set(payload, 8);

        expect(new StsdAtom(payload.length).get(buf, 8).table).toHaveLength(1);
        expect(() => new StsdAtom(payload.length - 1).get(buf, 8)).to.throw(
          Mp4ContentError,
          'Invalid stsd sample entry size'
        );
      });

      it('rejects a truncated stsd header', () => {
        expect(() => new StsdAtom(7).get(new Uint8Array(8), 0)).to.throw(Mp4ContentError, 'Truncated stsd header');
      });

      it('rejects a truncated sample entry size field', () => {
        const buf = sampleDescription(new Uint8Array(3));
        expect(() => new StsdAtom(buf.length).get(buf, 0)).to.throw(Mp4ContentError, 'Truncated stsd sample entry');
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

        expect(header.numberOfEntries, 'numberOfEntries').toBe(3);
        expect(
          table.map(entry => entry.dataFormat),
          'dataFormat'
        ).toStrictEqual(['mp4a', 'ac-3', 'alac']);
        expect(
          table.map(entry => entry.dataReferenceIndex),
          'dataReferenceIndex'
        ).toStrictEqual([1, 2, 3]);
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
        const header = box('mdhd', payload);
        return spec.extendedLanguage ? concat(header, box('elng', spec.extendedLanguage)) : header;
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
        header[0] = spec?.sampleDescriptionVersion ?? 0;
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
        sampleDescriptionVersion?: number;
        handlerAfterMinf?: boolean;
        metadataHandler?: string;
        metadataBeforeMedia?: boolean;
        descriptionCount?: number;
        noDescription?: boolean;
        language?: number;
        extendedLanguage?: Uint8Array;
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

      const descriptor = (tag: number, body: Uint8Array) => concat(Uint8Array.of(tag, body.length), body);
      const decoder = (specific: Uint8Array) =>
        descriptor(4, concat(Uint8Array.of(0x40, 0x15), new Uint8Array(11), specific));
      const es = (body: Uint8Array) => concat(new Uint8Array(4), descriptor(3, body));
      const config = (specific: Uint8Array) => es(concat(new Uint8Array(3), decoder(descriptor(5, specific))));

      describe('sound sample description version 2', () => {
        /** Ref: https://developer.apple.com/library/archive/documentation/QuickTime/QTFF/QTFFChap3/qtff3.html */
        function file(
          dataFormat: string,
          sampleRate: number,
          channels: number,
          bitsPerChannel: number,
          sampleEntryChildren?: Uint8Array
        ) {
          // The 16-byte sample entry base, the 8-byte version header and the 48 bytes of version 2
          const entrySize = 16 + 8 + 48;
          const data = mp4({ handler: 'soun', dataFormat, entrySize, audioVersion: 2, sampleEntryChildren });
          const view = new DataView(data.buffer, data.byteOffset);
          const entry = Buffer.from(data.buffer, data.byteOffset, data.length).indexOf(dataFormat) - 4;
          view.setUint16(entry + 24, 3); // The fixed values of version 0: 3 channels, 16 bits
          view.setUint16(entry + 26, 16);
          view.setUint32(entry + 32, 65536); // and a sample rate of 1 Hz
          view.setUint32(entry + 36, entrySize);
          view.setFloat64(entry + 40, sampleRate);
          view.setUint32(entry + 48, channels);
          view.setUint32(entry + 56, bitsPerChannel);
          return data;
        }

        it('keeps the version 2 sample rate even when AAC-LC signals a higher rate', async () => {
          const esds = box('esds', config(Uint8Array.of(0x10, 0x08))); // 96 kHz, mono
          const { format } = await mm.parseBuffer(file('mp4a', 48000, 2, 0, esds), 'video/quicktime');
          expect(format.sampleRate).toBe(48000);
          // The channel count confirms that the decoder configuration was read.
          expect(format.trackInfo[0].audio).toMatchObject({ samplingFrequency: 48000, channels: 1 });
        });

        it('reads the sample rate of Dolby TrueHD without an MLP specific box', async () => {
          const { format } = await mm.parseBuffer(file('mlpa', 48000, 2, 24), 'video/quicktime');
          expect(format.codec).toBe('Dolby TrueHD');
          expect(format.sampleRate).toBe(48000);
        });

        it.each([
          { dataFormat: 'lpcm', sampleRate: 96000, channels: 6, bitsPerChannel: 24 },
          { dataFormat: 'alac', sampleRate: 192000, channels: 2, bitsPerChannel: 0 },
          { dataFormat: 'mp4a', sampleRate: 88200, channels: 1, bitsPerChannel: 0 }
        ])(
          'reads $sampleRate Hz, $channels channels and $bitsPerChannel bits of $dataFormat',
          async ({ dataFormat, sampleRate, channels, bitsPerChannel }) => {
            const { format } = await mm.parseBuffer(
              file(dataFormat, sampleRate, channels, bitsPerChannel),
              'video/quicktime'
            );
            expect(format.sampleRate).toBe(sampleRate);
            expect(format.numberOfChannels).toBe(channels);
            expect(format.bitsPerSample).toBe(bitsPerChannel || undefined);
            expect(format.trackInfo[0].audio).toMatchObject({ samplingFrequency: sampleRate, channels });
            expect(format.trackInfo[0].audio?.bitDepth).toBe(bitsPerChannel || undefined);
          }
        );

        it('leaves the format unknown when the description is shorter than version 2', async () => {
          const { format } = await mm.parseBuffer(
            mp4({ handler: 'soun', dataFormat: 'lpcm', entrySize: 36, audioLike: true, audioVersion: 2 }),
            'video/quicktime'
          );
          expect(format.sampleRate).toBeUndefined();
          expect(format.numberOfChannels).toBeUndefined();
        });

        it.each([
          // The format flags are those of `lpcm` only: without them `twos` is big-endian
          ['twos', 16, 'pcm_s16be'],
          ['in24', 24, 'pcm_s24be'],
          ['lpcm', 16, 'pcm_s16le']
        ])('names the codec of %s without format flags', async (dataFormat, bits, codec) => {
          const { format } = await mm.parseBuffer(file(dataFormat, 48000, 2, bits), 'video/quicktime');
          expect(format.audioCodec).toEqual({ name: codec, id: dataFormat });
        });
      });

      describe('uncompressed audio', () => {
        function pcmFile(dataFormat: string, sampleEntryChildren?: Uint8Array, handler = 'soun'): Uint8Array {
          // The sample entry has 16 bits per sample
          return mp4({ handler, dataFormat, entrySize: 36, audioLike: true, sampleEntryChildren });
        }

        it.each([
          { dataFormat: 'raw ', bits: 16 },
          { dataFormat: 'twos', bits: 16 },
          { dataFormat: 'sowt', bits: 16 },
          { dataFormat: 'in24', bits: 24 },
          { dataFormat: 'in32', bits: 32 },
          { dataFormat: 'fl32', bits: 32 },
          { dataFormat: 'fl64', bits: 64 }
        ])('reads $dataFormat as PCM of $bits bits', async ({ dataFormat, bits }) => {
          const { format } = await mm.parseBuffer(pcmFile(dataFormat), 'video/quicktime');
          expect(format.codec).toBe('PCM');
          expect(format.lossless).toBe(true);
          expect(format.bitsPerSample).toBe(bits);
          expect(format.trackInfo[0]).toMatchObject({
            codecId: dataFormat,
            codecName: 'PCM',
            lossless: true,
            audio: { bitDepth: bits }
          });
        });

        it.each(['ipcm', 'fpcm'])('reads the bits per sample of %s from the PCM configuration', async dataFormat => {
          // Version and flags, little-endian, 32 bits
          const { format } = await mm.parseBuffer(
            pcmFile(dataFormat, box('pcmC', new Uint8Array([0, 0, 0, 0, 1, 32]))),
            'audio/mp4'
          );
          expect(format.codec).toBe('PCM');
          expect(format.bitsPerSample).toBe(32);
        });

        it('keeps the bits of the sample entry without a PCM configuration', async () => {
          const { format } = await mm.parseBuffer(pcmFile('ipcm'), 'audio/mp4');
          expect(format.bitsPerSample).toBe(16);
        });

        it.each([
          { file: 'pcm-192khz.m4a', writer: 'afconvert', order: 'after', sampleRate: 192000 },
          { file: 'pcm-96khz.mp4', writer: 'FFmpeg', order: 'before', sampleRate: 96000 }
        ])(
          'reads the sampling rate box $order the PCM configuration, as $writer writes it',
          async ({ file, sampleRate }) => {
            // The sample entry has 48000 Hz and 16 bits
            const { format } = await mm.parseFile(path.join(mp4Samples, file));
            expect(format.sampleRate).toBe(sampleRate);
            expect(format.bitsPerSample).toBe(24);
            expect(format.trackInfo[0].audio).toMatchObject({ samplingFrequency: sampleRate, bitDepth: 24 });
          }
        );

        it.each([
          { name: 'is truncated', length: 4 },
          { name: 'has no sample rate', length: 8 }
        ])('keeps the rate of the sample entry when the sampling rate box $name', async ({ length }) => {
          const children = concat(
            box('srat', new Uint8Array(length)),
            box('pcmC', new Uint8Array([0, 0, 0, 0, 1, 24]))
          );
          const { format } = await mm.parseBuffer(pcmFile('ipcm', children), 'audio/mp4');
          expect(format.sampleRate).toBe(timeScale);
          expect(format.bitsPerSample).toBe(24);
        });

        it('does not take uncompressed video for PCM', async () => {
          const { format } = await mm.parseBuffer(pcmFile('raw ', undefined, 'vide'), 'video/quicktime');
          expect(format.codec).toBeUndefined();
          expect(format.trackInfo[0].codecName).toBe('<raw >');
        });

        it.each([
          { dataFormat: 'alaw', codec: 'ALaw 2:1', bits: 8 },
          { dataFormat: 'ulaw', codec: 'uLaw 2:1', bits: 8 },
          { dataFormat: 'ima4', codec: 'IMA 4:1', bits: 4 },
          { dataFormat: 'ms\x00\x02', codec: 'ADPCM', bits: 4 },
          { dataFormat: 'ms\x00\x11', codec: 'DVI_ADPCM', bits: 4 }
        ])('reads $codec of $bits bits', async ({ dataFormat, codec, bits }) => {
          const { format } = await mm.parseBuffer(pcmFile(dataFormat), 'video/quicktime');
          expect(format.codec).toBe(codec);
          expect(format.lossless).toBe(false);
          // As WAV and AIFF-C report it: the bits of a stored sample
          expect(format.bitsPerSample).toBe(bits);
          expect(format.trackInfo[0].audio?.bitDepth).toBe(bits);
        });

        it('keeps the bits of the sample entry for a codec without a fixed sample size', async () => {
          const { format } = await mm.parseBuffer(pcmFile('ms\x00\x31'), 'video/quicktime');
          expect(format.codec).toBe('GSM610');
          expect(format.bitsPerSample).toBe(16);
        });
      });

      describe('audio stored in packets (sound sample description version 1)', () => {
        function packetFile(
          samplesPerPacket: number,
          bytesPerFrame: number,
          fixedSampleSize = 1,
          descriptionCount = 1
        ): Uint8Array {
          const dataFormat = 'ms\x00\x02';
          // The 16-byte sample entry base, the version header, version 0 and the four fields of version 1
          const data = mp4({
            handler: 'soun',
            dataFormat,
            entrySize: 16 + 8 + 12 + 16,
            audioLike: true,
            audioVersion: 1,
            timeScale: 44100,
            duration: 44100,
            fixedSampleSize,
            sampleCount: 44792,
            descriptionCount
          });
          const view = new DataView(data.buffer, data.byteOffset);
          const entry = Buffer.from(data.buffer, data.byteOffset, data.length).indexOf(dataFormat, 0, 'latin1') - 4;
          view.setUint32(entry + 36, samplesPerPacket);
          view.setUint32(entry + 44, bytesPerFrame);
          return data;
        }

        it('takes the size of the audio from its packets, not from the number of samples', async () => {
          // As FFmpeg writes one second of Microsoft ADPCM: 22 packets of 2036 samples in 1024 bytes
          const { format } = await mm.parseBuffer(packetFile(2036, 1024), 'video/quicktime');
          expect(format.duration).toBe(1);
          expect(format.bitrate).toBe(22 * 1024 * 8);
          expect(format.trackInfo[0].bitrate).toBe(22 * 1024 * 8);
        });

        it.each([
          { name: 'a sample is its own packet', file: packetFile(1, 1), bytes: 44792 },
          { name: 'the packets have no size', file: packetFile(2036, 0), bytes: 44792 },
          { name: 'the samples have a size of their own', file: packetFile(2036, 1024, 2), bytes: 2 * 44792 },
          { name: 'the track has several sample descriptions', file: packetFile(2036, 1024, 1, 2), bytes: 44792 }
        ])('keeps the size of the samples when $name', async ({ file, bytes }) => {
          const { format } = await mm.parseBuffer(file, 'video/quicktime');
          expect(format.bitrate).toBe(bytes * 8);
        });
      });

      describe('audio identified by a WAVE format tag', () => {
        function waveCodecFile(dataFormat: string, handler = 'soun'): Uint8Array {
          return mp4({ handler, dataFormat, entrySize: 36, audioLike: handler === 'soun' });
        }

        it.each([
          { dataFormat: 'ms\x00\x02', codec: 'ADPCM', lossless: false },
          { dataFormat: 'ms\x00\x11', codec: 'DVI_ADPCM', lossless: false },
          { dataFormat: 'ms\x00\x31', codec: 'GSM610', lossless: false },
          { dataFormat: 'ms\x00\x55', codec: 'MPEG-1 layer 3', lossless: false },
          { dataFormat: 'ms\x00\x01', codec: 'PCM', lossless: true }
        ])('reads $codec', async ({ dataFormat, codec, lossless }) => {
          const { format } = await mm.parseBuffer(waveCodecFile(dataFormat), 'video/quicktime');
          expect(format.codec).toBe(codec);
          expect(format.lossless).toBe(lossless);
          expect(format.hasAudio).toBe(true);
          expect(format.trackInfo[0]).toMatchObject({ codecId: dataFormat, codecName: codec });
        });

        it('leaves the codec unknown for an unknown format tag', async () => {
          const { format } = await mm.parseBuffer(waveCodecFile('ms\x12\x34'), 'video/quicktime');
          expect(format.codec).toBeUndefined();
          expect(format.hasAudio).toBe(true);
        });

        it.each(['ms\x00\x02', 'ms\x00\x55'])(
          'does not take a video format for a WAVE format tag',
          async dataFormat => {
            const { format } = await mm.parseBuffer(waveCodecFile(dataFormat, 'vide'), 'video/quicktime');
            expect(format.codec).toBeUndefined();
          }
        );
      });

      describe('sample rate above the range of the sample entry', () => {
        /** Ref: https://github.com/macosforge/alac/blob/master/ALACMagicCookieDescription.txt */
        function alacSpecificBox(sampleRate: number): Uint8Array {
          const payload = new Uint8Array(4 + 24); // version and flags, ALACSpecificConfig
          new DataView(payload.buffer).setUint32(4 + 20, sampleRate);
          return box('alac', payload);
        }

        /** Ref: https://github.com/xiph/flac/blob/master/doc/isoflac.txt, 3.3.2 FLAC Specific Box */
        function flacSpecificBox(sampleRate: number): Uint8Array {
          const payload = new Uint8Array(4 + 4 + 34); // version and flags, block header, STREAMINFO
          const view = new DataView(payload.buffer);
          view.setUint32(4, 0x80000022); // last block, type STREAMINFO, 34 bytes
          view.setUint32(8 + 10, sampleRate * 4096); // 20-bit sample rate
          return box('dfLa', payload);
        }

        const codecs = [
          { dataFormat: 'alac', specificBox: alacSpecificBox },
          { dataFormat: 'fLaC', specificBox: flacSpecificBox }
        ];

        function audioFile(dataFormat: string, audioSampleRate: number, sampleEntryChildren: Uint8Array): Uint8Array {
          return mp4({
            handler: 'soun',
            dataFormat,
            entrySize: 36,
            audioLike: true,
            audioSampleRate,
            sampleEntryChildren
          });
        }

        describe('mlpa', () => {
          // Unlike the other codecs, the sample entry has the sample rate as a 32-bit integer
          function trueHdFile(entryRate: number, sampleEntryChildren: Uint8Array = new Uint8Array()): Uint8Array {
            const data = audioFile('mlpa', entryRate >>> 16, sampleEntryChildren);
            const entry = Buffer.from(data).indexOf('mlpa') - 4;
            new DataView(data.buffer, data.byteOffset).setUint16(entry + 34, entryRate & 0xffff);
            return data;
          }
          const mlpSpecificBox = (rate: number) => box('dmlp', Uint8Array.of(rate << 4, 0, 0, 0, 0, 0, 0, 0, 0, 0));

          it.each([
            { rate: 0, sampleRate: 48000 },
            { rate: 1, sampleRate: 96000 },
            { rate: 2, sampleRate: 192000 },
            { rate: 8, sampleRate: 44100 },
            { rate: 9, sampleRate: 88200 },
            { rate: 10, sampleRate: 176400 }
          ])('reads $sampleRate Hz from the MLP specific box', async ({ rate, sampleRate }) => {
            const { format } = await mm.parseBuffer(trueHdFile(0, mlpSpecificBox(rate)), 'audio/mp4');
            expect(format.codec).toBe('Dolby TrueHD');
            expect(format.lossless).toBe(true);
            expect(format.sampleRate).toBe(sampleRate);
            expect(format.trackInfo[0].audio?.samplingFrequency).toBe(sampleRate);
          });

          it.each([
            { name: 'is missing', children: undefined },
            { name: 'is empty', children: box('dmlp') },
            { name: 'has no sample rate', children: mlpSpecificBox(15) }
          ])('reads the rate of the sample entry when the MLP specific box $name', async ({ children }) => {
            for (const sampleRate of [44100, 192000]) {
              const { format } = await mm.parseBuffer(trueHdFile(sampleRate, children), 'audio/mp4');
              expect(format.sampleRate).toBe(sampleRate);
            }
          });
        });

        describe.each(codecs)('$dataFormat', ({ dataFormat, specificBox }) => {
          it.each([
            { entryRate: 44100, sampleRate: 176400 },
            { entryRate: 48000, sampleRate: 96000 },
            { entryRate: 48000, sampleRate: 192000 },
            { entryRate: 0, sampleRate: 96000 }
          ])(
            'reads $sampleRate Hz from the codec configuration, not $entryRate Hz',
            async ({ entryRate, sampleRate }) => {
              const { format } = await mm.parseBuffer(
                audioFile(dataFormat, entryRate, specificBox(sampleRate)),
                'audio/mp4'
              );
              expect(format.sampleRate).toBe(sampleRate);
              expect(format.trackInfo[0].audio?.samplingFrequency).toBe(sampleRate);
            }
          );

          it('reads the bits per sample from the codec configuration', async () => {
            const child = specificBox(96000);
            if (dataFormat === 'alac') {
              child[8 + 4 + 5] = 24;
            } else {
              // 5 bits, one less than the bits per sample, after the sample rate and the channels
              child[8 + 8 + 12] |= (24 - 1) >> 4;
              child[8 + 8 + 13] |= ((24 - 1) & 0xf) << 4;
            }
            const { format } = await mm.parseBuffer(audioFile(dataFormat, 48000, child), 'audio/mp4');
            expect(format.bitsPerSample).toBe(24);
            expect(format.trackInfo[0].audio?.bitDepth).toBe(24);

            // QuickTime has the codec configuration in a 'wave' box
            const wave = box('wave', box('frma', new Uint8Array(4)), child, new Uint8Array([0, 0, 0, 8, 0, 0, 0, 0]));
            const quickTime = await mm.parseBuffer(audioFile(dataFormat, 48000, wave), 'video/quicktime');
            expect(quickTime.format.bitsPerSample).toBe(24);
            expect(quickTime.format.sampleRate).toBe(96000);
          });

          it('finds the codec configuration after another box', async () => {
            const children = concat(box('btrt', new Uint8Array(12)), specificBox(96000));
            const { format } = await mm.parseBuffer(audioFile(dataFormat, 48000, children), 'audio/mp4');
            expect(format.sampleRate).toBe(96000);
          });

          it.each([
            { name: 'is missing', children: new Uint8Array() },
            { name: 'is truncated', children: box(dataFormat === 'alac' ? 'alac' : 'dfLa', new Uint8Array(8)) },
            { name: 'has no sample rate', children: specificBox(0) },
            { name: 'follows an invalid box', children: concat(new Uint8Array(8), specificBox(96000)) }
          ])('keeps the rate of the sample entry when the codec configuration $name', async ({ children }) => {
            const { format } = await mm.parseBuffer(audioFile(dataFormat, 48000, children), 'audio/mp4');
            expect(format.sampleRate).toBe(48000);
          });

          it('reads a codec configuration with a 64-bit size', async () => {
            const child = specificBox(96000);
            const size = new Uint8Array(8);
            new DataView(size.buffer).setUint32(4, child.length + size.length);
            const children = concat(new Uint8Array([0, 0, 0, 1]), child.subarray(4, 8), size, child.subarray(8));
            const { format } = await mm.parseBuffer(audioFile(dataFormat, 48000, children), 'audio/mp4');
            expect(format.sampleRate).toBe(96000);
          });

          it('reads a codec configuration which extends to the end of the sample entry', async () => {
            const child = specificBox(96000);
            child.fill(0, 0, 4);
            const { format } = await mm.parseBuffer(audioFile(dataFormat, 48000, child), 'audio/mp4');
            expect(format.sampleRate).toBe(96000);
          });

          it('keeps the rate of the sample entry when a 64-bit size is out of range', async () => {
            const child = concat(new Uint8Array([0, 0, 0, 1]), specificBox(96000).subarray(4, 8), new Uint8Array(8));
            const { format: tooSmall } = await mm.parseBuffer(audioFile(dataFormat, 48000, child), 'audio/mp4');
            expect(tooSmall.sampleRate).toBe(48000);
            child.fill(0xff, 8);
            const { format: tooLarge } = await mm.parseBuffer(audioFile(dataFormat, 48000, child), 'audio/mp4');
            expect(tooLarge.sampleRate).toBe(48000);
          });
        });

        it('reads the number of channels from the ALAC configuration', async () => {
          // Apple writes 2 channels in the sample entry of an MP4 file, whatever their number is
          const { format } = await mm.parseFile(path.join(mp4Samples, 'alac-mono.m4a'));
          expect(format.numberOfChannels).toBe(1);
          expect(format.trackInfo[0].audio?.channels).toBe(1);
        });

        it('keeps the channels of the sample entry when the ALAC configuration has none', async () => {
          const { format } = await mm.parseBuffer(audioFile('alac', 48000, alacSpecificBox(48000)), 'audio/mp4');
          expect(format.numberOfChannels).toBe(2);
        });

        it('keeps the rate of the sample entry when STREAMINFO declares another length', async () => {
          const child = flacSpecificBox(96000);
          child[8 + 4 + 3] = 35;
          const { format } = await mm.parseBuffer(audioFile('fLaC', 48000, child), 'audio/mp4');
          expect(format.sampleRate).toBe(48000);
        });
      });

      it.each([
        { dataFormat: 'ec-3', codec: 'E-AC-3', lossless: false },
        { dataFormat: 'fLaC', codec: 'FLAC', lossless: true },
        { dataFormat: 'Opus', codec: 'Opus', lossless: false },
        { dataFormat: 'ac-4', codec: 'AC-4', lossless: false }
      ])('identifies $codec audio from the $dataFormat sample entry', async ({ dataFormat, codec, lossless }) => {
        const input = mp4({ handler: 'soun', dataFormat, entrySize: 36, audioLike: true });
        const { format } = await mm.parseBuffer(input, 'audio/mp4');

        expect(format.codec).toBe(codec);
        expect(format.lossless).toBe(lossless);
        expect(format.hasAudio).toBe(true);
        expect(format.trackInfo).toHaveLength(1);
        expect(format.trackInfo[0]).toMatchObject({
          type: mm.TrackType.audio,
          codecId: dataFormat,
          codecName: codec,
          lossless
        });
      });

      describe('channels of Opus', () => {
        /** Ref: https://opus-codec.org/docs/opus_in_isobmff.html#4.3.2, Opus Specific Box */
        function opusSpecificBox(version: number, channels: number, length = 11): Uint8Array {
          const payload = new Uint8Array(length);
          payload.set([version, channels]);
          return box('dOps', payload);
        }

        function parse(sampleEntryChildren: Uint8Array) {
          return mm.parseBuffer(
            mp4({ handler: 'soun', dataFormat: 'Opus', entrySize: 36, audioLike: true, sampleEntryChildren }),
            'audio/mp4'
          );
        }

        it('reads the number of channels from the Opus specific box', async () => {
          // Apple writes 2 channels in the sample entry of mono as well
          const { format, tracks } = await mm.parseFile(path.join(mp4Samples, 'opus-mono.mp4'));
          expect(format.numberOfChannels).toBe(1);
          expect(tracks[0].audio?.channels).toBe(1);
        });

        it('finds the Opus specific box after another box', async () => {
          const { format } = await parse(concat(box('btrt', new Uint8Array(12)), opusSpecificBox(0, 6)));
          expect(format.numberOfChannels).toBe(6);
        });

        it.each([
          { name: 'is missing', children: new Uint8Array() },
          { name: 'is empty', children: box('dOps') },
          { name: 'is too short', children: opusSpecificBox(0, 1, 10) },
          { name: 'does not fit in the sample entry', children: opusSpecificBox(0, 1).subarray(0, -1) },
          { name: 'has an unknown version', children: opusSpecificBox(1, 1) },
          { name: 'has no channels', children: opusSpecificBox(0, 0) }
        ])('keeps the channels of the sample entry when the Opus specific box $name', async ({ children }) => {
          const { format } = await parse(children);
          expect(format.numberOfChannels).toBe(2);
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
                  expect(metadata.format.trackInfo).toStrictEqual(expected.format.trackInfo);
                  expect(metadata.format.codec).toBe(expected.format.codec);
                  expect(metadata.format.bitrate).toBe(expected.format.bitrate);
                  expect(metadata.native.iTunes).toStrictEqual([{ id: 'date', value: '2026' }]);
                  const atomPath = nested ? `moov.stbl.${name}` : name;
                  expect(metadata.quality.warnings).toContainEqual({
                    message: `Ignoring track-specific atom ${atomPath} outside a track`
                  });
                });
              }
            }

            it(`ignores ${name} before any track and preserves the following track (${source})`, async () => {
              const expected = await parse(mp4(audioTrack));
              const metadata = await parse(concat(orphan, mp4(audioTrack)));
              expect(metadata.format.trackInfo).toStrictEqual(expected.format.trackInfo);
              expect(metadata.format.codec).toBe(expected.format.codec);
              expect(metadata.quality.warnings).toContainEqual({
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
              it(parser.description, async () => {
                const { format } = await parser.parse(path.join(mp4Samples, filename), 'video/mp4');
                expect(format.hasAudio, 'format.hasAudio').toBe(hasAudio);
                expect(format.hasVideo, 'format.hasVideo').toBe(hasVideo);
                if (hasAudio) {
                  expect(format.sampleRate).toBe(8000);
                  expect(format.numberOfChannels).toBe(1);
                  expect(format.duration, 'The fixture contains media').toBeGreaterThan(0);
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
            expect(handlerOffset).toBeGreaterThan(0);
            expect(data.toString('ascii', handlerOffset + 12, handlerOffset + 16)).toBe('soun');
            // Simulate the missing-handler edge case by replacing its box with equal-sized
            // padding. Preserve all sample data, box lengths and chunk offsets.
            data.write('free', handlerOffset, 'ascii');
            const { format } = streamInput
              ? await mm.parseStream(Readable.from([data], { objectMode: false }), 'audio/mp4')
              : await mm.parseBuffer(data, 'audio/mp4');
            expect(format.hasAudio).toBe(true);
            expect(format.hasVideo).toBe(false);
            expect(format.sampleRate).toBe(expected.format.sampleRate);
            expect(format.numberOfChannels).toBe(expected.format.numberOfChannels);
            expect(format.duration).toBe(expected.format.duration);
            expect(format.trackInfo).toStrictEqual(expected.format.trackInfo);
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
            expect(format.hasAudio).toBe(false);
            expect(format.hasVideo).toBe(hasVideo);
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
              it(parser.description, async () => {
                const { format } = await parser.parse(filePath, 'video/mp4');
                expect(format.hasVideo).toBe(true);
                expect(format.hasAudio).toBe(false);
                expect(format.trackInfo).toStrictEqual(expected.trackInfo);
                expect(format.trackInfo[0].type).toBe(mm.TrackType.video);
                expect(format.trackInfo[0].video).toStrictEqual({ pixelWidth: 720, pixelHeight: 576, frameRate: 25 });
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
        expect(format.hasAudio).toBe(false);
        expect(format.duration).toBe(2);
        expect(format.containerDuration).toBe(2);
        expect(format.overallBitrate).toBe((buffer.length * 8) / 2);
        expect(format.trackInfo[0]).toMatchObject({ type: mm.TrackType.video, duration: 2, bitrate: 20000 });
        expect(format.trackInfo[0].video).toStrictEqual({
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
          expect(format.trackInfo[0].timeBase).toStrictEqual({ numerator: 1, denominator: 90000 });
          expect(format.trackInfo[1].timeBase).toStrictEqual({ numerator: 1, denominator: 48000 });
          expect(format.trackInfo[1].audio?.samplingFrequency).toBe(44100);
          expect(format.trackInfo[0].duration).toBe(2);
          expect(format.trackInfo[1].duration).toBe(1);
        });
      }

      it('omits an invalid media time base without substituting the movie clock', async () => {
        const { format } = await mm.parseBuffer(mp4({ ...videoTrack, timeScale: 0, movieDuration: 3000 }), 'video/mp4');
        expect(format.trackInfo[0].timeBase).toBeUndefined();
      });

      it('uses the movie duration for overall bitrate while retaining the audio summary', async () => {
        const buffer = mp4(
          { ...videoTrack, duration: timeScale * 2, movieDuration: 3000 },
          { handler: 'soun', dataFormat: 'mp4a', entrySize: 36, audioLike: true }
        );
        const { format } = await mm.parseBuffer(buffer, { mimeType: 'video/mp4' });
        expect(format.duration).toBe(1);
        expect(format.trackInfo[0].duration).toBe(2);
        expect(format.containerDuration).toBe(3);
        expect(format.overallBitrate).toBe((buffer.length * 8) / 3);
      });

      it('does not use a shorter audio duration when the video duration is unknown', async () => {
        const buffer = mp4(
          { ...videoTrack, timeScale: 0 },
          { handler: 'soun', dataFormat: 'mp4a', entrySize: 36, audioLike: true }
        );
        const { format } = await mm.parseBuffer(buffer, { mimeType: 'video/mp4' });
        expect(format.duration).toBe(1);
        expect(format.containerDuration).toBeUndefined();
        expect(format.overallBitrate).toBeUndefined();
      });

      it('omits overall bitrate when a stream has no known file size', async () => {
        const buffer = mp4(videoTrack);
        const { format } = await mm.parseStream(Readable.from([buffer], { objectMode: false }), {
          mimeType: 'video/mp4'
        });
        expect(format.containerDuration).toBe(1);
        expect(format.overallBitrate).toBeUndefined();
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
        expect(format.trackInfo[0]).toMatchObject({ duration: 2, bitrate: 20000 });
        expect(format.trackInfo[0].video.frameRate).toBe(25);
      });

      it('uses tkhd presentation duration when media timing is absent', async () => {
        const { format } = await mm.parseBuffer(
          mp4({ ...videoTrack, timeScale: 0, movieDuration: 3000, trackDuration: 2500 }),
          { mimeType: 'video/mp4' }
        );
        expect(format.trackInfo[0].duration).toBe(2.5);
        expect(format.containerDuration).toBe(3);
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
            expect(format.duration).toBe(2);
            expect(format.containerDuration).toBe(2);
            expect(format.trackInfo[0].duration).toBe(2);
          } else {
            expect(format.duration).toBeUndefined();
            expect(format.containerDuration).toBeUndefined();
            expect(format.trackInfo[0].duration).toBeUndefined();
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
          expect(format.trackInfo[0]).toMatchObject({ duration: 0.2, bitrate: 20000 });
          expect(format.trackInfo[0].video.frameRate).toBe(15);
          expect(format.containerDuration).toBe(5.2);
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
            expect(format.trackInfo[0]).toMatchObject({ duration: 2, bitrate: 1200 });
            expect(format.trackInfo[0].video.frameRate).toBe(1);
            expect(format.containerDuration).toBe(2);
            expect(format.overallBitrate).toBe((buffer.length * 8) / 2);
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
        expect(format.trackInfo[0]).toMatchObject({ duration: 2, bitrate: 1200 });
        expect(format.trackInfo[0].video.frameRate).toBe(1.5);
        expect(format.containerDuration).toBe(4);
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
        expect(format.trackInfo[0]).toMatchObject({ duration: 2, bitrate: 1200 });
        expect(format.trackInfo[0].video.frameRate).toBe(1.5);
        expect(format.containerDuration).toBe(2);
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
        expect(format.trackInfo[0].duration).toBe(2);
        expect(format.trackInfo[0].bitrate).toBeUndefined();
        expect(format.containerDuration).toBe(2);
      });

      for (const useTrex of [false, true]) {
        it(`supports default-only video fragments (${useTrex ? 'trex' : 'tfhd'} defaults)`, async () => {
          const defaults = { duration: 40, size: 100 };
          const buffer = concat(
            mp4({ ...videoTrack, timeScale: 1000, duration: 0, ...(useTrex ? { fragmentDefaults: defaults } : {}) }),
            fragment({ count: 50, ...(useTrex ? {} : defaults) })
          );
          const { format } = await mm.parseBuffer(buffer, { mimeType: 'video/mp4' });
          expect(format.trackInfo[0]).toMatchObject({ duration: 2, bitrate: 20000 });
          expect(format.trackInfo[0].video.frameRate).toBe(25);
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
        expect(format.trackInfo[0]).toMatchObject({ duration: 400, bitrate: 20000 });
        expect(format.containerDuration).toBe(405);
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
          expect(run).toMatchObject({
            sampleCount: count,
            duration: fields & 1 ? 3 : 0,
            size: fields & 2 ? 33 : 0,
            timingComplete: !(fields & 1),
            explicitSampleCount: fields ? count : 0,
            dataOffset: 123,
            firstSampleFlags: 456
          });
          expect(run).not.toHaveProperty('samples');
          if (width) {
            expect(() => new TrackRunBox(data.length - 1).get(data, 0)).to.throw(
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
        expect(format.trackInfo[0]).toMatchObject({ duration: 0xffffffff / 1000, bitrate: 8000 });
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
            expect(format.trackInfo[0].duration).closeTo((count * 40 + 100_000) / 1000, 1e-9);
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
        expect(() => new StcoAtom(data.length).get(data, 0)).to.throw(
          Mp4ContentError,
          'MP4 table entry count 5000001 exceeds entry limit 5000000'
        );
      });

      it('still limits user tag values independently of media structures', async () => {
        const data = box('moov', box('date', textEncoder.encode('2025')), box('date', textEncoder.encode('2026')));
        await expect(mm.parseBuffer(data, 'video/mp4', { maxMetadataEntries: 1 })).rejects.toThrow(
          /MP4 metadata value count/
        );
        const metadata = await mm.parseBuffer(data, 'video/mp4', { maxMetadataEntries: 2 });
        expect(metadata.native.iTunes).toHaveLength(2);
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
          expect(format.trackInfo[0]).toMatchObject({ duration: 8, bitrate: 20000 });
          expect(format.trackInfo[0].video.frameRate).toBe(25);
        } finally {
          Array.prototype.push = originalPush;
        }
        expect(retainedFragments).toBe(0);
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
        await expect(mm.parseBuffer(nested, { mimeType: 'video/mp4' })).rejects.toThrow(
          /MP4 atom nesting exceeds limit 64/
        );
      });

      it('leaves timing unknown when fragment defaults are missing', async () => {
        const buffer = concat(mp4({ ...videoTrack, timeScale: 1000, duration: 0 }), fragment({ count: 50 }));
        const { format } = await mm.parseBuffer(buffer, { mimeType: 'video/mp4' });
        expect(format.trackInfo[0].duration).toBeUndefined();
        expect(format.trackInfo[0].bitrate).toBeUndefined();
        expect(format.overallBitrate).toBeUndefined();
      });

      it('rejects fragment sample counts exceeding their payload', async () => {
        const buffer = concat(
          mp4({ ...videoTrack, duration: 0 }),
          fragment({ count: 2, samples: [{ duration: 40, size: 100 }] })
        );
        await expect(mm.parseBuffer(buffer, { mimeType: 'video/mp4' })).rejects.toThrow(/Invalid trun sample count/);
      });

      it('continues fragment timing when a later run omits tfdt', async () => {
        const buffer = concat(
          mp4({ ...videoTrack, timeScale: 1000, duration: 0 }),
          fragment({ decodeTimeVersion: 0, decodeTime: 5000n, samples: [{ duration: 100, size: 100 }] }),
          fragment({ omitDecodeTime: true, samples: [{ duration: 100, size: 150 }] })
        );
        const { format } = await mm.parseBuffer(buffer, { mimeType: 'video/mp4' });
        expect(format.trackInfo[0]).toMatchObject({ duration: 0.2, bitrate: 10000 });
        expect(format.trackInfo[0].video.frameRate).toBe(10);
        expect(format.containerDuration).toBe(5.2);
      });

      it('ignores an empty run before aggregating a valid run', async () => {
        const buffer = concat(
          mp4({ ...videoTrack, timeScale: 1000, duration: 0 }),
          fragment({ omitDecodeTime: true, count: 0 }),
          fragment({ omitDecodeTime: true, samples: [{ duration: 100, size: 250 }] })
        );
        const { format } = await mm.parseBuffer(buffer, { mimeType: 'video/mp4' });
        expect(format.trackInfo[0]).toMatchObject({ duration: 0.1, bitrate: 20000 });
        expect(format.trackInfo[0].video.frameRate).toBe(10);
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
        expect(Reflect.get(track, 'frameRate')).toBeUndefined();
      });

      for (const useTrex of [false, true]) {
        it(`applies ${useTrex ? 'trex' : 'tfhd'} defaults to samples carrying only flags`, async () => {
          const defaults = { duration: 40, size: 100 };
          const buffer = concat(
            mp4({ ...videoTrack, timeScale: 1000, duration: 0, ...(useTrex ? { fragmentDefaults: defaults } : {}) }),
            fragment({ samples: [{ flags: 0 }, { flags: 0 }], ...(useTrex ? {} : defaults) })
          );
          const { format } = await mm.parseBuffer(buffer, { mimeType: 'video/mp4' });
          expect(format.trackInfo[0]).toMatchObject({ duration: 0.08, bitrate: 20000 });
          expect(format.trackInfo[0].video.frameRate).toBe(25);
          expect(format.containerDuration).toBe(0.08);
        });
      }

      it('prefers per-sample values over tfhd and tfhd defaults over trex', async () => {
        const buffer = concat(
          mp4({ ...videoTrack, timeScale: 1000, duration: 0, fragmentDefaults: { duration: 10, size: 10 } }),
          fragment({ duration: 40, size: 100, samples: [{ duration: 100, size: 200 }] }),
          fragment({ omitDecodeTime: true, duration: 50, size: 150, samples: [{ flags: 0 }] })
        );
        const { format } = await mm.parseBuffer(buffer, { mimeType: 'video/mp4' });
        expect(format.trackInfo[0]).toMatchObject({ duration: 0.15, bitrate: (350 * 8) / 0.15 });
        expect(format.trackInfo[0].video.frameRate).toBe(2 / 0.15);
      });

      it('keeps known media duration when fragment timing is shorter', async () => {
        const buffer = concat(
          mp4({ ...videoTrack, timeScale: 1000, duration: 5000 }),
          fragment({ samples: [{ duration: 100, size: 100 }] })
        );
        const { format } = await mm.parseBuffer(buffer, { mimeType: 'video/mp4' });
        expect(format.trackInfo[0]).toMatchObject({ duration: 5, bitrate: 160 });
        expect(format.containerDuration).toBe(5);
      });

      for (const duration of [undefined, 0]) {
        it(`leaves per-sample timing unknown for ${duration === undefined ? 'missing' : 'zero'} duration`, async () => {
          const buffer = concat(
            mp4({ ...videoTrack, timeScale: 1000, duration: 0 }),
            fragment({ samples: [{ duration, size: 100 }] })
          );
          const { format } = await mm.parseBuffer(buffer, { mimeType: 'video/mp4' });
          expect(format.trackInfo[0].duration).toBeUndefined();
          expect(format.trackInfo[0].video.frameRate).toBeUndefined();
          expect(format.trackInfo[0].bitrate).toBeUndefined();
          expect(format.containerDuration).toBeUndefined();
        });
      }

      it('retains per-sample timing without inventing missing sizes', async () => {
        const buffer = concat(
          mp4({ ...videoTrack, timeScale: 1000, duration: 0 }),
          fragment({ samples: [{ duration: 100 }] })
        );
        const { format } = await mm.parseBuffer(buffer, { mimeType: 'video/mp4' });
        expect(format.trackInfo[0].duration).toBe(0.1);
        expect(format.trackInfo[0].video.frameRate).toBe(10);
        expect(format.trackInfo[0].bitrate).toBeUndefined();
        expect(format.containerDuration).toBe(0.1);
      });

      it('omits fragment statistics exceeding safe integer precision', async () => {
        const buffer = concat(
          mp4({ ...videoTrack, timeScale: 1000, duration: 0 }),
          fragment({ count: 0xffffffff, duration: 0xffffffff, size: 0xffffffff })
        );
        const { format } = await mm.parseBuffer(buffer, { mimeType: 'video/mp4' });
        expect(format.trackInfo[0].duration).toBeUndefined();
        expect(format.trackInfo[0].video.frameRate).toBeUndefined();
        expect(format.trackInfo[0].bitrate).toBeUndefined();
        expect(format.containerDuration).toBeUndefined();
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
          await expect(mm.parseBuffer(buffer, { mimeType: 'video/mp4' })).rejects.toThrow(/Truncated tfdt box/);
        });
      }

      it('rejects unsupported tfdt versions', async () => {
        const buffer = concat(mp4(videoTrack), box('moof', box('traf', box('tfdt', Uint8Array.from([2, 0, 0, 0])))));
        await expect(mm.parseBuffer(buffer, { mimeType: 'video/mp4' })).rejects.toThrow(/Invalid tfdt version/);
      });

      it('rejects unsafe tfdt decode times', async () => {
        const buffer = concat(mp4(videoTrack), fragment({ decodeTime: 0x20000000000000n }));
        await expect(mm.parseBuffer(buffer, { mimeType: 'video/mp4' })).rejects.toThrow(/Unsafe tfdt decode time/);
      });

      it('rejects truncated trex defaults', async () => {
        const buffer = concat(mp4(videoTrack), box('moov', box('mvex', box('trex', new Uint8Array(23)))));
        await expect(mm.parseBuffer(buffer, { mimeType: 'video/mp4' })).rejects.toThrow(/Truncated trex box/);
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
        expect(format.trackInfo[0]).toMatchObject({ duration: 0.1, bitrate: 8000 });
        expect(format.containerDuration).toBe(0.1);
      });

      describe('MPEG-4 decoder configuration bounds', () => {
        const als = Uint8Array.from([0xf8, 0x80]); // Escaped Audio Object Type 36.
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

        // FFmpeg halves rates that do not fit in the 16.16 sample entry. The AAC configuration keeps the full rate.
        it.each([
          { entryRate: 48000, specific: [0x10, 0x08], sampleRate: 96000, channels: 1 },
          { entryRate: 44100, specific: [0x10, 0x90], sampleRate: 88200, channels: 2 },
          { entryRate: 48000, specific: [0x17, 0x80, 0xbb, 0x80, 0x10], sampleRate: 96000, channels: 2 }
        ])('reads AAC-LC at $sampleRate Hz from $specific', async ({ entryRate, specific, sampleRate, channels }) => {
          const { format } = await mm.parseBuffer(
            mp4({
              handler: 'soun',
              dataFormat: 'mp4a',
              entrySize: 36,
              audioLike: true,
              audioSampleRate: entryRate,
              sampleEntryChildren: box('esds', config(Uint8Array.from(specific)))
            }),
            'audio/mp4'
          );
          expect(format.sampleRate).toBe(sampleRate);
          expect(format.trackInfo[0].audio).toMatchObject({ samplingFrequency: sampleRate, channels });
        });

        // SBR doubles the sample rate of the core, PS turns its single channel into stereo.
        it.each(['he-aac.m4a', 'he-aac-v2.m4a'])(
          'reads the rate and the channels which %s is played with',
          async file => {
            const { format } = await mm.parseFile(path.join(mp4Samples, file));
            expect(format).toMatchObject({ sampleRate: 44100, numberOfChannels: 2 });
            expect(format.trackInfo[0].audio).toMatchObject({
              samplingFrequency: 22050,
              outputSamplingFrequency: 44100,
              channels: 2
            });
          }
        );

        it.each([
          {
            name: 'six channels, which PS cannot have',
            specific: [0x13, 0xb0, 0x56, 0xe5, 0xa5, 0x48, 0x80],
            channels: 6
          },
          {
            // As afconvert writes it for quadraphonic audio
            name: 'a program config element',
            specific: [0x13, 0x80, 0x05, 0xc4, 0x04, 0x00, 0x21, 0x10, 0x00, 0x56, 0xe5, 0xa0],
            channels: 4
          },
          {
            name: 'a comment before it which holds the same bytes',
            specific: [0x13, 0x80, 0x05, 0xc4, 0x04, 0x00, 0x21, 0x10, 0x03, 0x56, 0xe5, 0x98, 0x56, 0xe5, 0xa0],
            channels: 4
          },
          { name: 'an explicit core rate', specific: [0x17, 0x80, 0x2b, 0x11, 0x10, 0x56, 0xe5, 0xa0], channels: 2 },
          { name: 'eight channels', specific: [0x13, 0xb8, 0x56, 0xe5, 0xa0], channels: 8 },
          { name: 'a reserved channel number', specific: [0x13, 0xc0, 0x56, 0xe5, 0xa0], channels: 2 },
          {
            name: 'an explicit output rate and PS behind it',
            specific: [0x13, 0x88, 0x56, 0xe5, 0xf8, 0x05, 0x62, 0x25, 0x48, 0x80],
            channels: 2
          },
          { name: 'an explicit output rate', specific: [0x13, 0x88, 0x56, 0xe5, 0xf8, 0x05, 0x62, 0x20], channels: 1 },
          { name: 'PS which is not present', specific: [0x13, 0x88, 0x56, 0xe5, 0xa5, 0x48, 0x00], channels: 1 },
          { name: 'bytes which are not PS', specific: [0x13, 0x88, 0x56, 0xe5, 0xa5, 0x40, 0x80], channels: 1 }
        ])('reads the rate of SBR with $name', async ({ specific, channels }) => {
          const { format } = await mm.parseBuffer(
            mp4({
              handler: 'soun',
              dataFormat: 'mp4a',
              entrySize: 36,
              audioLike: true,
              audioSampleRate: 22050,
              sampleEntryChildren: box('esds', config(Uint8Array.from(specific)))
            }),
            'audio/mp4'
          );
          expect(format).toMatchObject({ sampleRate: 44100, numberOfChannels: channels });
        });

        it.each([
          ['a truncated frequency index', [0x10]],
          ['a truncated explicit frequency', [0x17, 0x80, 0xbb, 0x80]],
          ['a reserved index', [0x16, 0x90]],
          ['a lower core rate with implicit SBR', [0x13, 0x90]],
          ['an extension which says that SBR is not present', [0x13, 0x90, 0x56, 0xe5, 0x18]],
          ['a truncated extension', [0x13, 0x90, 0x56, 0xe5]],
          ['a reserved index in the extension', [0x13, 0x90, 0x56, 0xe5, 0xe8]],
          ['a truncated explicit rate in the extension', [0x13, 0x90, 0x56, 0xe5, 0xf8, 0x05, 0x62]],
          ['an object type without an extension', [0x13, 0x90, 0x56, 0xe1, 0x98]],
          ['bytes which are no extension', [0x13, 0x90, 0x12, 0xe5, 0x98]],
          ['an explicit core rate with the bytes of an extension', [0x17, 0x80, 0x56, 0xe5, 0x90]],
          [
            'a comment with the bytes of an extension',
            [0x13, 0x80, 0x05, 0xc4, 0x04, 0x00, 0x21, 0x10, 0x03, 0x56, 0xe5, 0x98]
          ],
          ['another object type', [0x28, 0x10]]
        ] as const)('keeps the sample entry rate for %s', async (_, specific) => {
          const { format } = await parse(box('esds', config(Uint8Array.from(specific))));
          expect(format.sampleRate).toBe(timeScale);
          expect(format.trackInfo[0].audio?.samplingFrequency).toBe(timeScale);
        });

        for (const type of [0, 2, 5, 29, 35, 63]) {
          it(`preserves the AAC fallback for Audio Object Type ${type}`, async () => {
            const specific =
              type < 32 ? Uint8Array.of(type << 3) : Uint8Array.of(0xf8 | ((type - 32) >> 3), (type - 32) << 5);
            const { format } = await parse(box('esds', config(specific)));
            expect(format.codec).toBe('MPEG-4/AAC');
            expect(format.codecProfile).toBeUndefined();
            expect(format.lossless).toBe(false);
            expect(format.trackInfo[0]).toMatchObject({ codecName: 'MPEG-4/AAC', lossless: false });
          });
        }

        it.each([
          { objectType: 0, codec: undefined },
          { objectType: 2, codec: 'aac', profile: 'LC' },
          { objectType: 5, codec: 'aac', profile: 'HE-AAC' },
          { objectType: 8, codec: undefined }, // CELP
          { objectType: 29, codec: 'aac', profile: 'HE-AACv2' },
          { objectType: 32, codec: 'mp1' },
          { objectType: 33, codec: 'mp2' },
          { objectType: 34, codec: 'mp3' },
          { objectType: 35, codec: 'dst' },
          { objectType: 36, codec: 'mp4als' },
          { objectType: 42, codec: 'aac', profile: 'xHE-AAC' },
          { objectType: 63, codec: undefined }
        ])('names the codec $codec for Audio Object Type $objectType', async ({ objectType, codec, profile }) => {
          const specific =
            objectType < 31
              ? Uint8Array.of(objectType << 3, 0)
              : Uint8Array.of(0xf8 | ((objectType - 32) >> 3), ((objectType - 32) & 7) << 5);
          const { format } = await parse(box('esds', config(specific)));
          const expected = { ...(codec ? { name: codec } : {}), id: 'mp4a', ...(profile ? { profile } : {}) };
          expect(format.audioCodec).toEqual(expected);
          expect(format.trackInfo[0].codec).toEqual(expected);
        });

        it.each([
          ['dtsc', false, undefined],
          ['dtse', false, 'DTS Express'],
          // DTS-HD, lossy or lossless: the sample entry does not tell which
          ['dtsh', undefined, undefined],
          ['dtsl', true, 'DTS-HD MA']
        ])('reads DTS from a %s sample entry', async (dataFormat, lossless, profile) => {
          const { format } = await mm.parseBuffer(
            mp4({ handler: 'soun', dataFormat, entrySize: 36, audioLike: true }),
            'audio/mp4'
          );
          expect(format.audioCodec).toEqual({ name: 'dts', id: dataFormat, ...(profile ? { profile } : {}) });
          expect(format.trackInfo[0].codec).toEqual(format.audioCodec);
          expect(format.lossless).toBe(lossless);
          expect(format.trackInfo[0].lossless).toBe(lossless);
        });

        // AAC-LC with channelConfiguration 0. The sample entry says stereo, the PCE describes the speakers.
        it.each([
          ['mono', [0x11, 0x80, 0x04, 0xc4, 0, 0, 0, 0], 1],
          ['quad', [0x11, 0x80, 0x04, 0xc4, 0x04, 0, 0x21, 0x10, 0], 4],
          ['a 5.1 layout', [0x11, 0x80, 0x04, 0xc8, 0x05, 0, 0x01, 0x08, 0x80, 0], 6],
          ['a 6.1 layout', [0x11, 0x80, 0x04, 0xc8, 0x48, 0, 0x20, 0, 0xc4, 0x40, 0], 7],
          ['an explicit frequency', [0x17, 0x80, 0x5d, 0xc0, 0, 0x04, 0xc8, 0x05, 0, 0x01, 0x08, 0x80, 0], 6],
          ['a core coder delay and mixdowns', [0x11, 0x82, 0, 0x60, 0x13, 0x20, 0x14, 0x04, 0x21, 0, 0x84, 0x40, 0], 6]
        ] as const)('counts the AAC channels in a program config element with %s', async (_, specific, channels) => {
          const { format } = await parse(box('esds', config(Uint8Array.from(specific))));
          expect(format.numberOfChannels).toBe(channels);
          expect(format.trackInfo[0].audio?.channels).toBe(channels);
        });

        it.each([
          ['another profile', [0x11, 0x80, 0x08, 0xc4, 0, 0, 0, 0]],
          ['a reserved frequency index', [0x11, 0x80, 0x07, 0x44, 0, 0, 0, 0]],
          ['no channels', [0x11, 0x80, 0x04, 0xc0, 0, 0, 0, 0]]
        ] as const)('ignores an AAC-LC program config element with %s', async (_, specific) => {
          const { format } = await parse(box('esds', config(Uint8Array.from(specific))));
          expect(format.numberOfChannels).toBe(2);
        });

        it('keeps the sample entry channel count for an incomplete AAC program config element', async () => {
          const specific = Uint8Array.of(0x11, 0x80, 0x04, 0xc4, 0x04, 0, 0x21, 0x10, 1, 0x41);
          for (let length = 2; length < specific.length; ++length) {
            const { format } = await parse(box('esds', config(specific.subarray(0, length))));
            expect(format.numberOfChannels).toBe(2);
            expect(format.trackInfo[0].audio?.channels).toBe(2);
          }
        });

        it.each([
          [0x69, 'MPEG-2 layer 3'],
          [0x6b, 'MPEG-1 layer 3'],
          [0xa9, 'DTS'],
          [0xdd, 'Vorbis']
        ])('identifies audio other than MPEG-4 from object type indication %i', async (indication, codec) => {
          const data = es(
            concat(new Uint8Array(3), descriptor(4, concat(Uint8Array.of(indication, 0x15), new Uint8Array(11))))
          );
          const { format } = await parse(box('esds', data));
          expect(format.codec).toBe(codec);
          expect(format.lossless).toBe(false);
          expect(format.trackInfo[0]).toMatchObject({ codecId: 'mp4a', codecName: codec, lossless: false });
        });

        it.each([
          ['.mp2', 'MPEG-1 layer 2'],
          ['samr', 'AMR'],
          ['sawb', 'AMR-WB'],
          ['agsm', 'GSM 06.10']
        ])('names the codec of a %s sample entry', async (dataFormat, codec) => {
          const { format } = await mm.parseBuffer(
            mp4({ handler: 'soun', dataFormat, entrySize: 36, audioLike: true }),
            'audio/mp4'
          );
          expect(format.codec).toBe(codec);
          expect(format.lossless).toBe(false);
          expect(format.trackInfo[0]).toMatchObject({ codecId: dataFormat, codecName: codec, lossless: false });
        });

        it('reads an MP4 file with MP3 audio', async () => {
          const { format } = await mm.parseFile(path.join(mp4Samples, 'mp3-in-mp4.m4a'));
          expect(format.codec).toBe('MPEG-1 layer 3');
          expect(format.sampleRate).toBe(48000);
        });

        it('reads an MP4 file with Vorbis audio above 65535 Hz', async () => {
          const { format } = await mm.parseFile(path.join(mp4Samples, 'vorbis-96khz.mp4'));
          // The sample entry has a sample rate of 48000 Hz
          expect(format).toMatchObject({ codec: 'Vorbis', lossless: false, sampleRate: 96000, numberOfChannels: 2 });
          expect(format.trackInfo[0].audio?.samplingFrequency).toBe(96000);
        });

        // The size of the first header packet is in Xiph lacing: values of 255 are added to the last value
        const vorbis = (rate: number, sizes = [30, 60], id = '\x01vorbis') => {
          const identification = Buffer.alloc(30);
          identification.write(id, 'latin1');
          identification[11] = 2;
          identification.writeUInt32LE(rate, 12);
          return concat(Uint8Array.of(2, ...sizes), identification);
        };

        it.each([
          ['a comment header of 300 bytes', vorbis(96000, [30, 255, 45]), 96000],
          ['no sample rate', vorbis(0), timeScale],
          ['another first packet', vorbis(96000, [30, 60], '\x03vorbis'), timeScale],
          ['a truncated identification header', vorbis(96000).subarray(0, 32), timeScale],
          ['an identification packet of 7 bytes', vorbis(96000, [7, 60]), timeScale],
          ['sizes without an end', Uint8Array.of(2, 255, 255), timeScale],
          ['another number of packets', Uint8Array.of(1, 30), timeScale]
        ])('reads the sample rate of Vorbis headers with %s', async (_, headers, sampleRate) => {
          const specific = concat(Uint8Array.of(0xdd, 0x15), new Uint8Array(11), descriptor(5, headers));
          const { format } = await parse(box('esds', es(concat(new Uint8Array(3), descriptor(4, specific)))));
          expect(format).toMatchObject({ codec: 'Vorbis', sampleRate });
        });

        it.each([
          ['no', []],
          ['an unfinished', [5]],
          ['a truncated', [5, 30, 2]]
        ])('keeps the sample rate of the sample entry with %s Vorbis decoder specific info', async (_, bytes) => {
          const specific = concat(Uint8Array.of(0xdd, 0x15), new Uint8Array(11), Uint8Array.from(bytes));
          const { format } = await parse(box('esds', es(concat(new Uint8Array(3), descriptor(4, specific)))));
          expect(format).toMatchObject({ codec: 'Vorbis', sampleRate: timeScale });
        });

        it('identifies USAC from escaped Audio Object Type 42', async () => {
          const { format } = await parse(box('esds', config(Uint8Array.of(0xf9, 0x48, 0x24, 0x21))));
          expect(format.codec).toBe('MPEG-4/AAC');
          expect(format.codecProfile).toBe('xHE-AAC');
          expect(format.lossless).toBe(false);
        });

        it('reads xHE-AAC from an esds inside a QuickTime wave box', async () => {
          const { format } = await mm.parseFile(path.join(mp4Samples, 'usac.mov'));
          expect(format).toMatchObject({
            codec: 'MPEG-4/AAC',
            codecProfile: 'xHE-AAC',
            sampleRate: 44100,
            numberOfChannels: 1,
            lossless: false
          });
        });

        it('reads an esds from a QuickTime wave box', async () => {
          const mp3 = es(
            concat(new Uint8Array(3), descriptor(4, concat(Uint8Array.of(0x6b, 0x15), new Uint8Array(11))))
          );
          const wave = box(
            'wave',
            box('frma', textEncoder.encode('mp4a')),
            box('mp4a', new Uint8Array(4)),
            box('esds', mp3),
            Uint8Array.of(0, 0, 0, 8, 0, 0, 0, 0)
          );
          const { format } = await parse(wave);
          expect(format.codec).toBe('MPEG-1 layer 3');
        });

        it.each([
          ['a truncated terminator', box('wave', box('frma', textEncoder.encode('mp4a')), new Uint8Array(4))],
          ['an oversized child box', box('wave', Uint8Array.of(0, 0, 1, 0, 0, 0, 0, 0))],
          ['a truncated esds', box('wave', box('esds', new Uint8Array(3)))]
        ])('keeps the sample entry codec when a wave box has %s', async (_, wave) => {
          expect((await parse(wave)).format.codec).toBe('MPEG-4/AAC');
        });

        it.each([
          ['without one', box('frma', textEncoder.encode('mp4a'))],
          ['with another one', box('esds', config(Uint8Array.of(0xf9, 0x48, 0x24, 0x21)))]
        ])('reads the esds of the sample entry after a wave box %s', async (_, child) => {
          const { format } = await parse(concat(box('wave', child), box('esds', config(als))));
          expect(format.codec).toBe('MPEG-4/ALS');
          expect(format.codecProfile).toBeUndefined();
        });

        for (const reverse of [false, true]) {
          it(`keeps audio summary fields on the same track (reverse=${reverse})`, async () => {
            const { format } = await mm.parseFile(path.join(mp4Samples, reverse ? 'alac-usac.m4a' : 'usac-alac.m4a'));
            expect(format.codecProfile).toBe(reverse ? 'xHE-AAC' : undefined);
            expect(format.sampleRate).toBe(reverse ? 44100 : 48000);
            expect(format.lossless).toBe(!reverse);
            expect(format.numberOfChannels).toBe(1);
            expect(format.bitsPerSample).toBe(16);
          });
        }

        it('reads the version 2 sound description of a later audio track', async () => {
          // An xHE-AAC track of 44.1 kHz, and a track of 64-bit PCM at 96 kHz which FFmpeg describes with version 2
          const { format } = await mm.parseFile(path.join(mp4Samples, 'usac-pcm-v2.mov'));
          expect(format.trackInfo.map(track => track.audio)).toStrictEqual([
            { samplingFrequency: 44100, channels: 1, bitDepth: 16 },
            { samplingFrequency: 96000, channels: 1, bitDepth: 64 }
          ]);
          expect(format.sampleRate).toBe(96000);
          expect(format.bitsPerSample).toBe(64);
          expect(format.numberOfChannels).toBe(1);
        });

        it('clears summary values when a later audio track has no sound description or known codec', async () => {
          const data = await fs.promises.readFile(path.join(mp4Samples, 'usac-pcm-v2.mov'));
          // Sound sample description version 3 does not exist
          const entry = data.indexOf('lpcm');
          data.writeUInt16BE(3, entry + 12);
          data.write('xxxx', entry, 'latin1');
          const { format } = await mm.parseBuffer(data, 'video/quicktime');
          expect(format.trackInfo).toHaveLength(2);
          expect(format.codecProfile).toBeUndefined();
          expect(format.sampleRate).toBeUndefined();
          expect(format.bitsPerSample).toBeUndefined();
          expect(format.numberOfChannels).toBeUndefined();
          expect(format.lossless).toBeUndefined();
          expect(format.trackInfo[0].audio?.samplingFrequency).toBe(44100);
          expect(format.trackInfo[0].lossless).toBe(false);
          expect(format.trackInfo[1].audio?.samplingFrequency).toBeUndefined();
        });

        it('preserves ALAC identification', async () => {
          const { format } = await mm.parseBuffer(
            mp4({ handler: 'soun', dataFormat: 'alac', entrySize: 36, audioLike: true }),
            'audio/mp4'
          );
          expect(format.codec).toBe('ALAC');
          expect(format.lossless).toBe(true);
          expect(format.trackInfo[0]).toMatchObject({ codecName: 'ALAC', lossless: true });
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
          expect(format.codec).toBe('MPEG-4/ALS');
        });

        it('handles audio sample entry version 1, which lacks the fields of QuickTime', async () => {
          const { format } = await mm.parseBuffer(
            mp4({
              handler: 'soun',
              dataFormat: 'mp4a',
              entrySize: 36,
              audioLike: true,
              audioVersion: 1,
              sampleDescriptionVersion: 1,
              sampleEntryChildren: box('esds', config(als))
            }),
            'audio/mp4'
          );
          expect(format.codec).toBe('MPEG-4/ALS');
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
            expect(format.codec).toBe('MPEG-4/ALS');
          });
        }

        it('honors dependency, URL and OCR fields before nested descriptors', async () => {
          const optional = Uint8Array.from([0, 1, 0xe0, 0, 2, 3, 97, 98, 99, 0, 3]);
          const { format } = await parse(box('esds', es(concat(optional, decoder(descriptor(5, als))))));
          expect(format.codec).toBe('MPEG-4/ALS');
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
          expect((await parse(box('esds', data))).format.codec).toBe('MPEG-4/ALS');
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
            expect((await parse(box('esds', data))).format.codec).toBe('MPEG-4/AAC');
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
            await expect(parse(box('esds', data))).rejects.toThrow(Mp4ContentError);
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
            await expect(parse(data)).rejects.toThrow(Mp4ContentError);
          });
        }

        it('rejects a truncated version-1 sample entry', async () => {
          await expect(
            mm.parseBuffer(
              mp4({ handler: 'soun', dataFormat: 'mp4a', entrySize: 36, audioLike: true, audioVersion: 1 }),
              'audio/mp4'
            )
          ).rejects.toThrow(Mp4ContentError);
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
        expect(format.trackInfo).toHaveLength(1);
        expect(format.trackInfo[0]).toMatchObject({ id: 1, type: mm.TrackType.audio, codecId: 'mp4a' });
      });

      it('reports tracks without sample descriptions', async () => {
        const { format } = await mm.parseBuffer(mp4({ ...videoTrack, noDescription: true }), { mimeType: 'video/mp4' });
        expect(format.trackInfo).toHaveLength(1);
        expect(format.trackInfo[0]).toMatchObject({ id: 1, type: mm.TrackType.video, duration: 1 });
        expect(format.trackInfo[0].codecName).toBeUndefined();
        expect(format.hasAudio).toBe(false);
        expect(format.hasVideo).toBe(true);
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
          expect(format.trackInfo[0].type).toBe(type);
          expect(format.trackInfo[0].audio).toBeUndefined();
        });
      }

      it('keeps an unknown handler unclassified', async () => {
        const { format } = await mm.parseBuffer(
          mp4({ handler: 'zzzz', dataFormat: 'test', entrySize: 36, audioLike: true }),
          { mimeType: 'video/mp4' }
        );
        expect(format.trackInfo[0].type).toBeUndefined();
        expect(format.trackInfo[0].audio).toBeUndefined();
        expect(format.hasAudio).toBe(false);
      });

      // ffmpeg -bitexact -f lavfi -i anullsrc=r=8000:cl=mono -t 0.001 -map 0:a -map 0:a -map 0:a
      //   -c:a pcm_s16le -metadata:s:a:0 language=eng -metadata:s:a:1 language=spa -fflags +bitexact quicktime-languages.mov
      for (const parser of Parsers) {
        it(`reads QuickTime track languages with ${parser.description}`, async () => {
          const { tracks } = await parser.parse(path.join(mp4Samples, 'quicktime-languages.mov'), 'video/quicktime');
          expect(tracks.map(track => track.language)).toEqual(['eng', 'spa', undefined]);
        });
      }

      it('interprets Macintosh codes only for the QuickTime major brand', async () => {
        const file = mp4(
          videoTrack,
          { ...videoTrack, language: 6 },
          { ...videoTrack, language: 127 },
          { ...videoTrack, language: 132 }
        );
        file.set(textEncoder.encode('qt  '), 16); // compatible brand only
        const iso = await mm.parseBuffer(file, { mimeType: 'video/quicktime' });
        expect(iso.tracks.map(track => track.language)).toEqual([undefined, undefined, undefined, undefined]);
        file.set(textEncoder.encode('qt  '), 8);
        const mov = await mm.parseBuffer(file, { mimeType: 'video/mp4' });
        expect(mov.tracks.map(track => track.language)).toEqual(['eng', 'spa', undefined, 'que']);
      });

      it('keeps the script of Macintosh languages with more than one writing system', async () => {
        const file = mp4(...[49, 50, 57, 58].map(language => ({ ...videoTrack, language })));
        file.set(textEncoder.encode('qt  '), 8);
        const { tracks } = await mm.parseBuffer(file, { mimeType: 'video/quicktime' });
        expect(tracks.map(track => track.language)).toEqual(['az-Cyrl', 'az-Arab', 'mn-Mong', 'mn-Cyrl']);
      });

      it('preserves private-use, grandfathered and extended language tags in QuickTime', async () => {
        const tags = ['x-Studio-1', 'i-klingon', 'sgn-BE-FR', 'zh-cmn-Hans', 'x', 'x-commentary', 'i-unknown'];
        const file = mp4(
          ...tags.map(tag => ({
            ...videoTrack,
            language: 6,
            extendedLanguage: textEncoder.encode(`\0\0\0\0${tag}\0`)
          }))
        );
        file.set(textEncoder.encode('qt  '), 8);
        const { tracks } = await mm.parseBuffer(file, { mimeType: 'video/quicktime' });
        expect(tracks.map(track => track.language)).toEqual([...tags.slice(0, 4), 'spa', 'spa', 'spa']);
      });

      it('prefers a valid extended language tag on its own track', async () => {
        const eng = (5 << 10) | (14 << 5) | 7;
        const file = mp4(
          { ...videoTrack, language: 6, extendedLanguage: textEncoder.encode('\0\0\0\0es-419\0') },
          { ...videoTrack, language: eng, extendedLanguage: textEncoder.encode('\0\0\0\0fr-CA\0') },
          { ...videoTrack, language: eng, extendedLanguage: textEncoder.encode('\0\0\0\0not a tag\0') },
          { ...videoTrack, language: eng }
        );
        const iso = await mm.parseBuffer(file, { mimeType: 'video/mp4' });
        expect(iso.tracks.map(track => track.language)).toEqual([undefined, 'eng', 'eng', 'eng']);
        file.set(textEncoder.encode('qt  '), 8);
        const { tracks } = await mm.parseBuffer(file, { mimeType: 'video/quicktime' });
        expect(tracks.map(track => track.language)).toEqual(['es-419', 'fr-CA', 'eng', 'eng']);
      });

      it('ignores malformed and oversized extended language tags without losing the next track', async () => {
        const specs = [
          new Uint8Array(0),
          new Uint8Array(5),
          textEncoder.encode('\0\0\0\0fr-CA'),
          textEncoder.encode('\x01\0\0\0fr-CA\0'),
          textEncoder.encode('\0\0\0\0fr\0CA\0'),
          new Uint8Array(4096)
        ].map(extendedLanguage => ({ ...videoTrack, language: 6, extendedLanguage }));
        const file = mp4(...specs, { ...videoTrack, language: 0x8000 | 0x15c7 }, { ...videoTrack, language: 11 });
        file.set(textEncoder.encode('qt  '), 8);
        const { tracks } = await mm.parseBuffer(file, { mimeType: 'video/quicktime' }, { maxMemoryAllocation: 1024 });
        expect(tracks.map(track => track.language)).toEqual([...specs.map(() => 'spa'), undefined, 'jpn']);
      });

      it('decodes packed ISO language codes', async () => {
        const language = (5 << 10) | (14 << 5) | 7; // eng
        const { format } = await mm.parseBuffer(mp4({ ...videoTrack, language }), { mimeType: 'video/mp4' });
        expect(format.trackInfo[0].language).toBe('eng');
      });

      for (const spec of [
        { ...videoTrack, timeScale: 0 },
        { ...videoTrack, duration: 0xffffffff }
      ]) {
        it(`omits unknown duration (scale=${spec.timeScale ?? timeScale}, duration=${spec.duration ?? timeScale})`, async () => {
          const { format } = await mm.parseBuffer(mp4(spec), { mimeType: 'video/mp4' });
          expect(format.trackInfo[0].duration).toBeUndefined();
          expect(format.trackInfo[0].bitrate).toBeUndefined();
        });
      }

      for (const sizes of [{ fixedSampleSize: 100, sampleCount: 3 }, { sampleSizes: [50, 150, 100] }]) {
        it(`calculates a track bitrate from ${sizes.sampleSizes ? 'variable' : 'fixed'} sample sizes`, async () => {
          const { format } = await mm.parseBuffer(mp4({ ...videoTrack, ...sizes }), { mimeType: 'video/mp4' });
          expect(format.trackInfo[0].duration).toBe(1);
          expect(format.trackInfo[0].bitrate).toBe(2400);
        });
      }

      // A metadata sample entry is not an AudioSampleEntry, and may be shorter than one
      for (const entrySize of [16, 18, 24, 34, 36]) {
        it(`parses a metadata sample entry of ${entrySize} bytes`, async () => {
          const buf = mp4(videoTrack, { handler: 'meta', dataFormat: 'djmd', entrySize });

          const { format } = await mm.parseBuffer(buf, { mimeType: 'video/mp4' });

          expect(format.hasVideo, 'format.hasVideo').toBe(true);
          expect(format.numberOfChannels, 'format.numberOfChannels').toBeUndefined();
        });
      }

      it('does not derive audio properties from a metadata track', async () => {
        const buf = mp4(videoTrack, { handler: 'meta', dataFormat: 'djmd', entrySize: 36, audioLike: true });

        const { format } = await mm.parseBuffer(buf, { mimeType: 'video/mp4' });

        expect(format.numberOfChannels, 'format.numberOfChannels').toBeUndefined();
        expect(format.sampleRate, 'format.sampleRate').toBeUndefined();
        expect(format.bitsPerSample, 'format.bitsPerSample').toBeUndefined();
        expect(format.trackInfo[1].audio, 'metadata track is not described as audio').toBeUndefined();
      });

      it('derives audio properties from a sound track', async () => {
        const buf = mp4(videoTrack, { handler: 'soun', dataFormat: 'mp4a', entrySize: 36, audioLike: true });

        const { format } = await mm.parseBuffer(buf, { mimeType: 'video/mp4' });

        expect(format.numberOfChannels, 'format.numberOfChannels').toBe(2);
        expect(format.sampleRate, 'format.sampleRate').toBe(timeScale);
        expect(format.bitsPerSample, 'format.bitsPerSample').toBe(16);
      });

      it('reports the data format of a non-audio track', async () => {
        const buf = mp4(videoTrack, { handler: 'meta', dataFormat: 'djmd', entrySize: 20 });

        const { format } = await mm.parseBuffer(buf, { mimeType: 'video/mp4' });

        expect(format.trackInfo[0].codecName, 'video track codec name').toBe('<avc1>');
        expect(format.trackInfo[1].codecName, 'metadata track codec name').toBe('<djmd>');
      });

      describe('codec name of a video track', () => {
        /** An `esds` box with a decoder configuration of the given object type indication, for a visual stream */
        const visual = 0x11;
        const audio = 0x15;
        const decoderConfig = (indication: number, streamType: number) =>
          concat(Uint8Array.of(4, 13, indication, streamType), new Uint8Array(11));
        const esds = (indication: number, streamType = visual, ...more: Uint8Array[]) =>
          box(
            'esds',
            concat(
              Uint8Array.of(0, 0, 0, 0, 3, 3 + 15 * (1 + more.length), 0, 1, 0),
              decoderConfig(indication, streamType),
              ...more
            )
          );
        const parse = (dataFormat: string, sampleEntryChildren?: Uint8Array) =>
          mm.parseBuffer(
            mp4(
              { handler: 'vide', dataFormat, entrySize: 86, sampleEntryChildren },
              { handler: 'soun', dataFormat: 'mp4a', entrySize: 36, audioLike: true }
            ),
            { mimeType: 'video/mp4' }
          );

        it.each([
          ['MPEG-4 Visual', 'mp4v', esds(0x20)],
          ['MPEG-2 Video', 'mp4v', esds(0x61)],
          ['MPEG-1 Video', 'mp4v', esds(0x6a)],
          ['JPEG', 'mp4v', esds(0x6c)],
          ['PNG', 'mp4v', concat(box('pasp', new Uint8Array(8)), esds(0x6d))],
          ['JPEG', 'jpeg', undefined],
          ['PNG', 'png ', undefined],
          ['<mp4v>', 'mp4v', undefined],
          ['<mp4v>', 'mp4v', esds(0xff)],
          // The decoder configuration of an audio stream
          ['<mp4v>', 'mp4v', esds(0x20, audio)],
          // The decoder configuration of the video follows another one
          ['MPEG-4 Visual', 'mp4v', esds(0x20, audio, decoderConfig(0x20, visual))],
          ['MPEG-2 Video', 'mp4v', esds(0xff, visual, decoderConfig(0x61, visual))],
          ['<mp4v>', 'mp4v', box('esds', new Uint8Array(3))]
        ])('is %s for sample entry %s', async (codecName, dataFormat, children) => {
          const { format, quality } = await parse(dataFormat, children);
          expect(format.trackInfo[0]).toMatchObject({ codecId: dataFormat, codecName });
          expect(format.codec, 'the codec of the audio').toBe('MPEG-4/AAC');
          expect(quality.warnings).toEqual([]);
        });

        it.each([
          ['issue-744.mp4', 'JPEG'],
          ['mp4-video.mp4', 'MPEG-4 Visual']
        ])('is read from %s', async (file, codecName) => {
          const { format } = await mm.parseFile(path.join(mp4Samples, file));
          expect(format.trackInfo.find(track => track.codecId === 'mp4v')?.codecName).toBe(codecName);
        });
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

        expect(format.numberOfChannels, 'format.numberOfChannels').toBe(2);
        expect(format.sampleRate, 'format.sampleRate').toBe(timeScale);
      });
    });
  });
});

// Timing fixture from OpenClaw's Matrix send integration test:
// https://github.com/openclaw/openclaw/blob/2e4b2fe92921559886f22afbbe6da34abadf2d50/extensions/matrix/src/matrix/send.test.ts
function makeAacTimingFixture(mediaTicks: number, edits: readonly (number | undefined)[]): Buffer {
  const timescale = 48_000;
  function words(...values: number[]): Buffer {
    const buffer = Buffer.alloc(values.length * 4);
    values.forEach((value, index) => {
      buffer.writeUInt32BE(value, index * 4);
    });
    return buffer;
  }

  const movieTicks = Math.max(...edits.map(ticks => ticks ?? mediaTicks));
  const mvhd = box('mvhd', words(0, 0, 0, timescale, movieTicks), Buffer.alloc(80));
  const tracks = edits.map((ticks, index) => {
    const tkhd = box('tkhd', words(3, 0, 0, index + 1, 0, ticks ?? mediaTicks), Buffer.alloc(60));
    const edts = ticks === undefined ? Buffer.alloc(0) : box('edts', box('elst', words(0, 1, ticks, 448, 0x00010000)));
    const mdhd = box('mdhd', words(0, 0, 0, timescale, mediaTicks, 0));
    const hdlr = box('hdlr', words(0, 0), Buffer.from('soun'), Buffer.alloc(13));
    const mp4a = box('mp4a', words(0, 1, 0, 0, 0x00010010, 0, timescale * 65536));
    const stbl = box('stbl', box('stsd', words(0, 1), mp4a));
    return box('trak', tkhd, edts, box('mdia', mdhd, hdlr, box('minf', stbl)));
  });
  return Buffer.concat([box('ftyp', Buffer.from('isom'), words(0), Buffer.from('isom')), box('moov', mvhd, ...tracks)]);
}

describe('OpenClaw integration: Matrix MP4 AAC duration', () => {
  it.each([
    { name: 'edited AAC', mediaTicks: 26_624, edits: [24_000], durationMs: 555, containerDurationMs: 500 },
    {
      name: 'two edited AAC tracks',
      mediaTicks: 26_624,
      edits: [24_000, 25_200],
      durationMs: 555,
      containerDurationMs: 525
    },
    { name: 'unedited AAC', mediaTicks: 14_336, edits: [undefined], durationMs: 299, containerDurationMs: 299 }
  ])(
    'reports track and presentation durations for $name',
    async ({ mediaTicks, edits, durationMs, containerDurationMs }) => {
      const buffer = makeAacTimingFixture(mediaTicks, edits);
      const { format } = await parseBuffer(
        buffer,
        { mimeType: 'audio/mp4', size: buffer.byteLength, path: 'clip.m4a' },
        { duration: true, skipCovers: true }
      );
      expect(format.codec).toBe('MPEG-4/AAC');
      expect(format.trackInfo).toHaveLength(edits.length);
      expect(Math.round((format.containerDuration ?? Number.NaN) * 1000)).toBe(containerDurationMs);
      expect(Math.round((format.duration ?? Number.NaN) * 1000)).toBe(durationMs);
    }
  );
});

describe('picture of an MP4 video track', () => {
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(100, 1)]);
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(100, 2)]);

  const words = (...values: number[]) => {
    const buffer = Buffer.alloc(values.length * 4);
    values.forEach((value, index) => {
      buffer.writeUInt32BE(value, index * 4);
    });
    return buffer;
  };

  interface ITrack {
    samples: Buffer[];
    dataFormat?: string;
    handler?: string;
    /** IDs of the chapter tracks */
    chapters?: number[];
    /** Replaces the position in the file of the first sample */
    offset?: number;
    /** Replaces the size of the samples */
    sizes?: number[];
    /** Same size for all samples, without a table */
    fixedSize?: number;
  }

  function trackBox(id: number, track: ITrack, offset: number): Buffer {
    const { samples, dataFormat = 'jpeg', handler = 'vide', fixedSize = 0 } = track;
    const sizes = track.sizes ?? samples.map(sample => sample.length);
    const entry = box(dataFormat, words(0, 1), Buffer.alloc(70));
    const stbl = box(
      'stbl',
      box('stsd', words(0, 1), entry),
      fixedSize ? box('stsz', words(0, fixedSize, sizes.length)) : box('stsz', words(0, 0, sizes.length, ...sizes)),
      box('stts', words(0, 1, sizes.length, 1000)),
      box('stsc', words(0, 1, 1, Math.max(sizes.length, 1), 1)),
      box('stco', words(0, 1, track.offset ?? offset))
    );
    return box(
      'trak',
      box('tkhd', words(1, 0, 0, id), Buffer.alloc(68)),
      track.chapters ? box('tref', box('chap', Buffer.concat(track.chapters.map(id => words(id))))) : Buffer.alloc(0),
      box(
        'mdia',
        box('mdhd', words(0, 0, 0, 1000, 1000 * sizes.length, 0)),
        box('hdlr', words(0, 0), Buffer.from(handler), Buffer.alloc(13)),
        box('minf', stbl)
      )
    );
  }

  /** An MP4 file of the given tracks: the media data has the samples of each track in turn */
  function mp4(tracks: ITrack[], mediaDataFirst = false): Buffer {
    const ftyp = box('ftyp', Buffer.from('isom'), words(0), Buffer.from('isom'));
    const mdat = box('mdat', ...tracks.flatMap(track => track.samples));
    const moov = (offset: number) =>
      box(
        'moov',
        ...tracks.map((track, index) => {
          const before = tracks.slice(0, index).flatMap(previous => previous.samples);
          return trackBox(index + 1, track, offset + Buffer.concat(before).length);
        })
      );
    const start = ftyp.length + 8 + (mediaDataFirst ? 0 : moov(0).length);
    return Buffer.concat(mediaDataFirst ? [ftyp, mdat, moov(start)] : [ftyp, moov(start), mdat]);
  }

  const fromStream = (data: Buffer, options?: mm.IOptions) =>
    mm.parseStream(Readable.from([data], { objectMode: false }), { mimeType: 'video/mp4', size: data.length }, options);
  const fromData = (data: Buffer, options?: mm.IOptions) => mm.parseBuffer(data, 'video/mp4', options);
  const pictures = ({ format }: mm.IAudioMetadata) => format.trackInfo.map(track => track.video?.picture);

  describe.each([
    ['a buffer', fromData],
    ['a stream', fromStream]
  ])('from %s', (_source, parse) => {
    it.each([
      ['image/jpeg', 'jpeg', jpeg],
      ['image/png', 'png ', png]
    ])('is the first image of the track: %s', async (mimeType, dataFormat, image) => {
      const metadata = await parse(mp4([{ dataFormat, samples: [image, Buffer.from('another image')] }]));
      expect(pictures(metadata)).toEqual([{ format: mimeType, data: Uint8Array.from(image) }]);
      expect(metadata.common.picture, 'the picture is not a cover').toBeUndefined();
      expect(metadata.quality.warnings).toEqual([]);
    });

    it('has the size which all images of the track have', async () => {
      const metadata = await parse(mp4([{ samples: [jpeg, jpeg], fixedSize: jpeg.length }]));
      expect(pictures(metadata)[0]?.data).toEqual(Uint8Array.from(jpeg));
    });

    it('is read for each track, in any order of the images', async () => {
      const [first, second] = [{ samples: [jpeg] }, { samples: [png], dataFormat: 'png ' }];
      const data = mp4([first, second]);
      const [jpegOffset, pngOffset] = [data.indexOf(jpeg), data.indexOf(png)];
      const swapped = mp4([
        { ...second, samples: [jpeg], sizes: [png.length], offset: pngOffset },
        { ...first, samples: [png], sizes: [jpeg.length], offset: jpegOffset }
      ]);
      expect(pictures(await parse(data)).map(picture => picture?.format)).toEqual(['image/jpeg', 'image/png']);
      expect(pictures(await parse(swapped)).map(picture => picture?.format)).toEqual(['image/png', 'image/jpeg']);
    });

    it('is not read with skipCovers', async () => {
      expect(pictures(await parse(mp4([{ samples: [jpeg] }]), { skipCovers: true }))).toEqual([undefined]);
    });

    it.each<[string, ITrack]>([
      ['data which is no JPEG or PNG image', { samples: [Buffer.from('GIF89a no image of this track')] }],
      ['an empty sample', { samples: [Buffer.alloc(0)] }],
      ['no samples', { samples: [] }],
      ['another codec', { samples: [jpeg], dataFormat: 'avc1' }],
      ['another kind of track', { samples: [jpeg], handler: 'meta' }]
    ])('is not set for %s', async (_case, track) => {
      const metadata = await parse(mp4([track]));
      expect(pictures(metadata)).toEqual([undefined]);
      expect(metadata.quality.warnings).toEqual([]);
    });

    it('is limited in size, for all tracks together', async () => {
      const track = { samples: [Buffer.concat([jpeg, Buffer.alloc(3000)])] };
      const metadata = await parse(mp4([track, track]), { maxMemoryAllocation: 5000 });
      expect(pictures(metadata).map(picture => picture?.format)).toEqual(['image/jpeg', undefined]);
      expect(metadata.quality.warnings).toEqual([
        { message: expect.stringContaining('Cannot read the picture of track 2: Metadata size 6208 exceeds') }
      ]);
      const large = { samples: [Buffer.concat([jpeg, Buffer.alloc(6000)])] };
      const afterLarge = await parse(mp4([large, track]), { maxMemoryAllocation: 5000 });
      expect(pictures(afterLarge).map(picture => picture?.format)).toEqual([undefined, 'image/jpeg']);
    });

    it('counts data which is no image for the size limit', async () => {
      const noImage = { samples: [Buffer.alloc(3000)] };
      const metadata = await parse(mp4([noImage, noImage, { samples: [jpeg] }]), { maxMemoryAllocation: 5000 });
      expect(pictures(metadata).map(picture => picture?.format)).toEqual([undefined, undefined, 'image/jpeg']);
      expect(metadata.quality.warnings).toEqual([
        { message: expect.stringContaining('Cannot read the picture of track 2: Metadata size 6000 exceeds') }
      ]);
    });
  });

  it('is read when the media data comes first, but not from a stream, which has passed it', async () => {
    const data = mp4([{ samples: [jpeg] }], true);
    expect(pictures(await fromData(data))[0]?.format).toBe('image/jpeg');
    expect(pictures(await fromStream(data))).toEqual([undefined]);
  });

  it('is not set when the image is outside the file', async () => {
    const metadata = await fromData(mp4([{ samples: [jpeg], sizes: [5000] }]));
    expect(pictures(metadata)).toEqual([undefined]);
    expect(metadata.quality.warnings).toEqual([{ message: 'Cannot read the picture of track 1: End-Of-Stream' }]);
    expect(pictures(await fromStream(mp4([{ samples: [jpeg], sizes: [5000] }])))).toEqual([undefined]);
  });

  it('is read from a stream with a large number of chapter track references', async () => {
    const chapters = Array.from({ length: 200_000 }, (_, index) => 1000 + index);
    const data = mp4([{ samples: [Buffer.from('audio')], handler: 'soun', chapters }, { samples: [jpeg] }]);
    const metadata = await fromStream(data, { includeChapters: true });
    expect(pictures(metadata)[1]?.format).toBe('image/jpeg');
  });

  it('is read from a stream when the chapters follow it', async () => {
    const title = Buffer.concat([Buffer.from([0, 5]), Buffer.from('Intro')]);
    const text = { samples: [title], dataFormat: 'text', handler: 'text' };
    const data = mp4([{ samples: [Buffer.from('audio')], handler: 'soun', chapters: [3] }, { samples: [jpeg] }, text]);
    const metadata = await fromStream(data, { includeChapters: true });
    expect(pictures(metadata)[1]?.format).toBe('image/jpeg');
    expect(metadata.common.chapters?.map(chapter => chapter.title)).toEqual(['Intro']);
  });

  it('is the first frame of a Motion JPEG video', async () => {
    const file = path.join(samplePath, 'video', 'motion-jpeg-v3-a2.mov');
    const [video, audio] = (await mm.parseFile(file)).format.trackInfo;
    expect(video.video?.picture?.format).toBe('image/jpeg');
    expect(audio.video).toBeUndefined();
  });
});
