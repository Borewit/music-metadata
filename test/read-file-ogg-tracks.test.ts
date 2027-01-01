import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fromBuffer } from 'strtok3';
import { MetadataCollector } from '../lib/common/MetadataCollector.js';
import * as mm from '../lib/index.js';
import { OggParser } from '../lib/ogg/OggParser.js';
import { samplePath } from './helpers/util.js';

const { TrackType } = mm;

describe('format.trackInfo of Ogg', () => {
  describe('Ogg', () => {
    for (const { filename, hasAudio, hasVideo } of [
      { filename: 'audio.vorbis.ogg', hasAudio: true, hasVideo: false },
      { filename: 'audio.opus.ogg', hasAudio: true, hasVideo: false },
      { filename: 'audio.speex.ogg', hasAudio: true, hasVideo: false },
      { filename: 'audio.flac.ogg', hasAudio: true, hasVideo: false },
      { filename: 'ogg-vorbis-skeleton-v3.ogg', hasAudio: true, hasVideo: false },
      { filename: 'ogg-theora-skeleton-v3.ogg', hasAudio: false, hasVideo: true },
      { filename: 'short.ogv', hasAudio: true, hasVideo: true }
    ]) {
      it(`finalizes media presence in the Ogg parser for ${filename}`, async () => {
        const data = await readFile(path.join(samplePath, 'ogg', filename));
        const updates: { hasAudio: boolean[]; hasVideo: boolean[] } = { hasAudio: [], hasVideo: [] };
        const options = {
          observer: (event: mm.IMetadataEvent) => {
            if (event.tag.type === 'format' && (event.tag.id === 'hasAudio' || event.tag.id === 'hasVideo')) {
              updates[event.tag.id].push(event.tag.value as boolean);
            }
          }
        };
        const metadata = new MetadataCollector(options);
        await new OggParser(metadata, fromBuffer(data), options).parse();
        expect(metadata.format.hasAudio).toBe(hasAudio);
        expect(metadata.format.hasVideo).toBe(hasVideo);
        expect(updates.hasAudio).toStrictEqual([hasAudio]);
        expect(updates.hasVideo).toStrictEqual([hasVideo]);
      });
    }

    for (const codec of ['vorbis', 'opus', 'speex', 'flac']) {
      it(codec, async () => {
        const { format } = await mm.parseFile(path.join(samplePath, 'ogg', `audio.${codec}.ogg`), { duration: true });
        expect(format.trackInfo).toHaveLength(1);
        const [track] = format.trackInfo;
        expect(track.type).toBe(TrackType.audio);
        expect(track.id).toBeTypeOf('number');
        expect(track.codecName).toBe(format.codec);
        expect(track.audio.channels).toBe(format.numberOfChannels);
        expect(track.audio.samplingFrequency).toBe(format.sampleRate);
        expect(track.duration).toBe(format.duration);
        if (codec === 'opus') {
          expect(track.audio.outputSamplingFrequency).toBe(48000);
        }
      });
    }

    /** A page with a payload has a 27-byte header and one lacing value; Opus track bitrates include both */
    const pageFraming = 28;

    function page(serial: number, flags: number, granule: number, data: Uint8Array = new Uint8Array()): Uint8Array {
      const result = new Uint8Array(27 + (data.length > 0 ? 1 : 0) + data.length);
      const view = new DataView(result.buffer);
      result.set(new TextEncoder().encode('OggS'));
      result[5] = flags;
      view.setBigUint64(6, granule < 0 ? 0xffffffffffffffffn : BigInt(granule), true);
      view.setUint32(14, serial, true);
      if (data.length > 0) {
        result[26] = 1;
        result[27] = data.length;
        result.set(data, 28);
      }
      return result;
    }
    function opusIdentification(): Uint8Array {
      const data = new Uint8Array(19);
      data.set(new TextEncoder().encode('OpusHead'));
      data[8] = 1;
      data[9] = 2;
      const view = new DataView(data.buffer);
      view.setUint16(10, 312, true);
      view.setUint32(12, 48000, true);
      return data;
    }

    function opusComments(): Uint8Array {
      const data = new Uint8Array(16);
      data.set(new TextEncoder().encode('OpusTags'));
      return data;
    }

    it('accepts separate pending Ogg packets whose total exceeds the per-packet limit', async () => {
      const data = Buffer.concat([
        page(1, 2, 0, opusIdentification()),
        page(2, 2, 0, opusIdentification()),
        page(1, 0, 0, new Uint8Array(200)),
        page(2, 0, 0, new Uint8Array(200))
      ]);
      const metadata = await mm.parseBuffer(data, 'audio/ogg', { maxMemoryAllocation: 256 });
      expect(metadata.format.trackInfo).toHaveLength(2);
    });

    it('stops before exceeding the configured logical Ogg stream limit', async () => {
      const pages = Array.from({ length: 5 }, (_, index) => page(index + 1, 2, 0, opusIdentification()));
      const tokenizer = fromBuffer(Buffer.concat(pages));
      const metadata = new MetadataCollector({});
      await new OggParser(metadata, tokenizer, { maxMetadataEntries: 4 }).parse();
      expect(metadata.format.trackInfo).toHaveLength(4);
      expect(tokenizer.position).toBe(pages.slice(0, 4).reduce((sum, value) => sum + value.length, 0) + 27);
      expect(metadata.quality.warnings.some(warning => warning.message.startsWith('Corrupt Ogg content'))).toBe(true);
    });

    for (const videoFirst of [false, true]) {
      it(`preserves video presence when mixing Theora and Opus (video first=${videoFirst})`, async () => {
        const sample = await readFile(path.join(samplePath, 'ogg', 'ogg-theora-skeleton-v3.ogg'));
        const identificationOffset = sample.indexOf(Buffer.from([0x80, ...Buffer.from('theora')]));
        expect(identificationOffset).toBeGreaterThanOrEqual(0);
        const video = page(2, 2, 0, sample.subarray(identificationOffset, identificationOffset + 42));
        const audio = page(1, 2, 0, opusIdentification());
        const data = Buffer.concat([
          ...(videoFirst ? [video, audio] : [audio, video]),
          page(1, 0, 0, opusComments()),
          page(2, 4, 0),
          page(1, 4, 96000)
        ]);
        const updates: boolean[] = [];
        const { format } = await mm.parseBuffer(
          data,
          { mimeType: 'audio/ogg' },
          {
            observer: event => {
              if (event.tag.type === 'format' && event.tag.id === 'hasVideo') {
                updates.push(event.tag.value as boolean);
              }
            }
          }
        );
        expect(format.hasAudio).toBe(true);
        expect(format.hasVideo).toBe(true);
        expect(updates).toStrictEqual([true]);
        expect(format.trackInfo.map(track => track.type)).to.have.members([TrackType.audio, TrackType.video]);
      });
    }

    it('keeps Opus audio and track bitrates independent of Skeleton and input size', async () => {
      const opusPages = [
        page(1, 2, 0, opusIdentification()),
        page(1, 0, 0, opusComments()),
        page(1, 4, 96000 + 312, new Uint8Array(40))
      ];
      const bare = Buffer.concat(opusPages);
      const skeleton = Buffer.concat([
        page(10, 2, 0, new TextEncoder().encode('fishead')),
        ...opusPages,
        page(10, 4, 0, new Uint8Array(80))
      ]);
      for (const data of [bare, skeleton]) {
        for (const streamInput of [false, true]) {
          const { format } = streamInput
            ? await mm.parseStream(
                Readable.from([data], { objectMode: false }),
                { mimeType: 'audio/ogg' },
                { duration: true }
              )
            : await mm.parseBuffer(data, { mimeType: 'audio/ogg' }, { duration: true });
          expect(format.bitrate).toBe(((pageFraming + 40) * 8) / 2);
          expect(format.trackInfo).toHaveLength(1);
          expect(format.trackInfo[0]).toMatchObject({
            id: 1,
            duration: 2,
            bitrate: ((3 * pageFraming + 19 + 16 + 40) * 8) / 2
          });
        }
      }
    });

    it('keeps the track rate but omits the audio rate when the OpusTags header is missing', async () => {
      const data = Buffer.concat([page(1, 2, 0, opusIdentification()), page(1, 4, 96000 + 312, new Uint8Array(40))]);
      const { format } = await mm.parseBuffer(data, 'audio/ogg', { duration: true });
      expect(format.bitrate).toBeUndefined();
      expect(format.trackInfo[0]).toMatchObject({ duration: 2, bitrate: (data.length * 8) / 2 });
    });

    it('omits Opus bitrate when scanning stops before the complete stream', async () => {
      const pages = [page(1, 2, 0, opusIdentification()), page(1, 0, 0, opusComments())];
      for (let sequence = 2; sequence < 15; ++sequence) {
        const data = page(1, sequence === 14 ? 4 : 0, 312 + (sequence - 1) * 48000, new Uint8Array(40));
        new DataView(data.buffer).setUint32(18, sequence, true);
        pages.push(data);
      }
      const data = Buffer.concat(pages);
      const early = await mm.parseBuffer(data, { mimeType: 'audio/ogg' });
      expect(early.format.trackInfo[0].duration).toBeUndefined();
      expect(early.format.trackInfo[0].bitrate).toBeUndefined();
      const complete = await mm.parseBuffer(data, { mimeType: 'audio/ogg' }, { duration: true });
      expect(complete.format.trackInfo[0].duration).toBe(13);
      expect(complete.format.trackInfo[0].bitrate).toBe(((15 * pageFraming + 19 + 16 + 13 * 40) * 8) / 13);
    });

    it('keeps both Opus bitrates when the last stream lacks an EOS flag at EOF', async () => {
      const data = Buffer.concat([
        page(1, 2, 0, opusIdentification()),
        page(2, 2, 0, opusIdentification()),
        page(1, 0, 0, opusComments()),
        page(2, 0, 0, opusComments()),
        page(1, 4, 96000 + 312, new Uint8Array(40)),
        page(2, 0, 48000 + 312, new Uint8Array(80))
      ]);
      const { format } = await mm.parseBuffer(data, { mimeType: 'audio/ogg' }, { duration: true });
      expect(format.trackInfo[0]).toMatchObject({
        id: 1,
        duration: 2,
        bitrate: ((3 * pageFraming + 19 + 16 + 40) * 8) / 2
      });
      expect(format.trackInfo[1]).toMatchObject({
        id: 2,
        duration: 1,
        bitrate: (3 * pageFraming + 19 + 16 + 80) * 8
      });
      // The file plays as long as its longest stream; the bitrate is that of the audio stream the format describes
      expect(format.duration).toBe(2);
      expect(format.bitrate).toBe((pageFraming + 80) * 8);
    });

    it('keeps an Opus bitrate when EOS coincides with the early-stop threshold', async () => {
      const pages = [page(1, 2, 0, opusIdentification()), page(1, 0, 0, opusComments())];
      for (let sequence = 2; sequence <= 13; ++sequence) {
        const next = page(1, sequence === 13 ? 4 : 0, 312 + (sequence - 1) * 48000, new Uint8Array(40));
        new DataView(next.buffer).setUint32(18, sequence, true);
        pages.push(next);
      }
      const data = Buffer.concat(pages);
      const early = await mm.parseBuffer(data, { mimeType: 'audio/ogg' });
      const complete = await mm.parseBuffer(data, { mimeType: 'audio/ogg' }, { duration: true });
      expect(early.format.trackInfo[0].duration).toBe(12);
      expect(early.format.trackInfo[0].bitrate).toBe(((14 * pageFraming + 19 + 16 + 12 * 40) * 8) / 12);
      expect(early.format.trackInfo).toStrictEqual(complete.format.trackInfo);
    });

    it('keeps a completed Opus bitrate when another logical stream stops early', async () => {
      const pages = [
        page(1, 2, 0, opusIdentification()),
        page(2, 2, 0, opusIdentification()),
        page(1, 0, 0, opusComments()),
        page(2, 0, 0, opusComments()),
        page(1, 4, 96000 + 312, new Uint8Array(40))
      ];
      for (let sequence = 2; sequence <= 14; ++sequence) {
        const next = page(2, sequence === 14 ? 4 : 0, 312 + (sequence - 1) * 48000, new Uint8Array(80));
        new DataView(next.buffer).setUint32(18, sequence, true);
        pages.push(next);
      }
      const { format } = await mm.parseBuffer(Buffer.concat(pages), { mimeType: 'audio/ogg' });
      expect(format.trackInfo[0]).toMatchObject({
        id: 1,
        duration: 2,
        bitrate: ((3 * pageFraming + 19 + 16 + 40) * 8) / 2
      });
      expect(format.trackInfo[1].bitrate).toBeUndefined();
      expect(format.duration).toBe(2);
      expect(format.bitrate).toBe(((pageFraming + 40) * 8) / 2);
    });

    it('calculates separate Opus bitrates in multiplexed streams', async () => {
      const data = Buffer.concat([
        page(1, 2, 0, opusIdentification()),
        page(2, 2, 0, opusIdentification()),
        page(1, 0, 0, opusComments()),
        page(2, 0, 0, opusComments()),
        page(1, 4, 96000 + 312, new Uint8Array(40)),
        page(2, 4, 48000 + 312, new Uint8Array(80))
      ]);
      const { format } = await mm.parseBuffer(data, { mimeType: 'audio/ogg' }, { duration: true });
      expect(format.trackInfo[0]).toMatchObject({
        id: 1,
        duration: 2,
        bitrate: ((3 * pageFraming + 19 + 16 + 40) * 8) / 2
      });
      expect(format.trackInfo[1]).toMatchObject({ id: 2, duration: 1, bitrate: (3 * pageFraming + 19 + 16 + 80) * 8 });
      // The file plays as long as its longest stream; the bitrate is that of the audio stream the format describes
      expect(format.duration).toBe(2);
      expect(format.bitrate).toBe((pageFraming + 80) * 8);
    });

    function theora(revision = 1, shift = 6, denominator = 1): Uint8Array {
      const data = new Uint8Array(42);
      data[0] = 0x80;
      data.set(new TextEncoder().encode('theora'), 1);
      data.set([3, 2, revision], 7);
      const view = new DataView(data.buffer);
      view.setUint16(10, 40);
      view.setUint16(12, 30);
      data.set([0, 2, 128, 0, 1, 224], 14);
      view.setUint32(22, 25);
      view.setUint32(26, denominator);
      view.setUint16(40, shift << 5);
      return data;
    }

    for (const videoFirst of [false, true]) {
      it(`reports the duration of the longer Theora video (video first=${videoFirst})`, async () => {
        const video = page(2, 2, 0, theora());
        const audio = page(1, 2, 0, opusIdentification());
        const data = Buffer.concat([
          ...(videoFirst ? [video, audio] : [audio, video]),
          page(1, 0, 0, opusComments()),
          page(2, 4, 75 * 64),
          page(1, 4, 96000 + 312)
        ]);
        const { format } = await mm.parseBuffer(data, { mimeType: 'video/ogg' }, { duration: true });
        expect(format.duration).toBe(3);
        expect(format.trackInfo.find(track => track.type === TrackType.audio).duration).toBe(2);
        expect(format.trackInfo.find(track => track.type === TrackType.video).duration).toBe(3);
        expect(format.containerDuration).toBe(3);
        expect(format.overallBitrate).toBe((data.length * 8) / 3);
      });
    }

    for (const revision of [0, 1]) {
      it(`decodes Theora granules for version 3.2.${revision}`, async () => {
        const granule = (50 - Number(revision === 0)) * 64;
        const data = Buffer.concat([page(1, 2, 0, theora(revision)), page(1, 4, granule, Uint8Array.from([0, 1]))]);
        const { format } = await mm.parseBuffer(data, { mimeType: 'video/ogg' }, { duration: true });
        expect(format.trackInfo[0]).toMatchObject({ duration: 2, bitrate: 176 });
        expect(format.trackInfo[0].video.frameRate).toBe(25);
        expect(format.containerDuration).toBe(2);
        expect(format.overallBitrate).toBe((data.length * 8) / 2);
      });
    }

    describe('duration of a Theora video from the final pages', () => {
      function sequenced(value: Uint8Array, sequence: number): Uint8Array {
        new DataView(value.buffer).setUint32(18, sequence, true);
        return value;
      }

      /**
       * Three seconds of Theora video and two seconds of Opus audio, in more pages than a parser reads by default.
       * @param tail The final pages; by default the last page of the audio and that of the video
       */
      function video(tail?: Uint8Array[]): { data: Uint8Array; headerSize: number } {
        const headers = [page(2, 2, 0, theora()), page(1, 2, 0, opusIdentification()), page(1, 0, 0, opusComments())];
        const pages = Array.from({ length: 300 }, (_, index) =>
          sequenced(page(2, 0, Math.floor(index / 4) * 64, new Uint8Array(255)), index + 1)
        );
        tail ??= [sequenced(page(1, 4, 96000 + 312), 2), sequenced(page(2, 4, 75 * 64), 301)];
        return {
          data: Buffer.concat([...headers, ...pages, ...tail]),
          headerSize: headers.reduce((sum, value) => sum + value.length, 0)
        };
      }

      const durations = (format: mm.IFormat) => format.trackInfo.map(track => track.duration);

      it('gives the duration of each stream without reading the pages in between', async () => {
        const { data, headerSize } = video();
        const tokenizer = fromBuffer(data);
        const metadata = new MetadataCollector({});
        await new OggParser(metadata, tokenizer, {}).parse();
        // The video stream comes first
        expect(durations(metadata.format)).toStrictEqual([3, 2]);
        expect(metadata.format.duration, 'format.duration').toBe(2);
        expect(tokenizer.position, 'position: behind the headers').toBe(headerSize);
        expect(
          metadata.format.trackInfo[0].bitrate,
          'bitrate of the video: the sizes of its pages are not known'
        ).toBeUndefined();
        expect(metadata.format.trackInfo[1].bitrate, 'bitrate of the audio').toBeUndefined();
        expect(metadata.quality.warnings).toHaveLength(0);
      });

      it('reads all pages with the `duration` option, for the bitrate of each stream', async () => {
        const { data } = video();
        const tokenizer = fromBuffer(data);
        const metadata = new MetadataCollector({});
        await new OggParser(metadata, tokenizer, { duration: true }).parse();
        expect(durations(metadata.format)).toStrictEqual([3, 2]);
        expect(tokenizer.position, 'position: the end of the file').toBe(data.length);
        expect(metadata.format.trackInfo[0].bitrate, 'bitrate of the video').toBe(((42 + 300 * 255) * 8) / 3);
      });

      it('gives no duration for a stream which is not read until its end', async () => {
        const { data } = video();
        const { format } = await mm.parseStream(Readable.from([data], { objectMode: false }), {
          mimeType: 'video/ogg'
        });
        expect(durations(format)).toStrictEqual([undefined, undefined]);
      });

      it('does not take a final page which does not end the stream', async () => {
        for (const tail of [
          // The video has no final page
          [sequenced(page(1, 4, 96000 + 312), 2), sequenced(page(2, 0, 75 * 64), 301)],
          // The final page of the audio is missing
          [sequenced(page(2, 4, 75 * 64), 301)],
          // A stream which is not known follows
          [sequenced(page(1, 4, 96000 + 312), 2), sequenced(page(2, 4, 75 * 64), 301), page(3, 4, 0)]
        ]) {
          const { format } = await mm.parseBuffer(video(tail).data, { mimeType: 'video/ogg' });
          expect(durations(format)).toStrictEqual([undefined, undefined]);
        }
      });
    });

    it('retains the last valid Theora granule when the final page has none', async () => {
      const data = Buffer.concat([page(1, 2, 0, theora()), page(1, 0, 50 * 64), page(1, 4, -1)]);
      const { format } = await mm.parseBuffer(data, { mimeType: 'video/ogg' }, { duration: true });
      expect(format.trackInfo[0].duration).toBe(2);
    });

    it('uses the last Theora granule when EOF arrives before EOS', async () => {
      const data = Buffer.concat([page(1, 2, 0, theora()), page(1, 0, 50 * 64, Uint8Array.from([0, 1]))]);
      const { format, quality } = await mm.parseBuffer(data, { mimeType: 'video/ogg' }, { duration: true });
      expect(format.trackInfo[0]).toMatchObject({ duration: 2, bitrate: 176 });
      expect(format.containerDuration).toBe(2);
      expect(quality.warnings.some(warning => warning.message.includes('before reaching last page'))).toBe(true);
    });

    it('omits Theora bitrate when scanning stops early after a valid granule', async () => {
      const pages = [page(1, 2, 0, theora())];
      for (let sequence = 1; sequence <= 14; ++sequence) {
        const next = page(1, sequence === 14 ? 4 : 0, (sequence === 14 ? 75 : 50) * 64, Uint8Array.from([0, 1]));
        new DataView(next.buffer).setUint32(18, sequence, true);
        pages.push(next);
      }
      const data = Buffer.concat(pages);
      const early = await mm.parseBuffer(data, { mimeType: 'video/ogg' });
      expect(early.format.trackInfo[0].duration).toBeUndefined();
      expect(early.format.trackInfo[0].bitrate).toBeUndefined();
      const complete = await mm.parseBuffer(data, { mimeType: 'video/ogg' }, { duration: true });
      expect(complete.format.trackInfo[0]).toMatchObject({ duration: 3, bitrate: ((42 + 14 * 2) * 8) / 3 });
    });

    it('keeps Theora bitrate when EOS coincides with the early-stop threshold', async () => {
      const pages = [page(1, 2, 0, theora())];
      for (let sequence = 1; sequence <= 13; ++sequence) {
        const next = page(1, sequence === 13 ? 4 : 0, 50 * 64, Uint8Array.from([0, 1]));
        new DataView(next.buffer).setUint32(18, sequence, true);
        pages.push(next);
      }
      const data = Buffer.concat(pages);
      const early = await mm.parseBuffer(data, { mimeType: 'video/ogg' });
      const complete = await mm.parseBuffer(data, { mimeType: 'video/ogg' }, { duration: true });
      expect(early.format.trackInfo[0]).toMatchObject({ duration: 2, bitrate: ((42 + 13 * 2) * 8) / 2 });
      expect(early.format.trackInfo).toStrictEqual(complete.format.trackInfo);
    });

    it('handles Theora granule shifts beyond 32-bit arithmetic', async () => {
      const data = Buffer.concat([page(1, 2, 0, theora(1, 31)), page(1, 4, 50 * 2 ** 31)]);
      const { format } = await mm.parseBuffer(data, { mimeType: 'video/ogg' }, { duration: true });
      expect(format.trackInfo[0].duration).toBe(2);
    });

    it('leaves invalid Theora frame timing unknown', async () => {
      const data = Buffer.concat([page(1, 2, 0, theora(1, 6, 0)), page(1, 4, 50 * 64)]);
      const { format } = await mm.parseBuffer(data, { mimeType: 'video/ogg' }, { duration: true });
      expect(format.trackInfo[0].duration).toBeUndefined();
      expect(format.trackInfo[0].video.frameRate).toBeUndefined();
      expect(format.overallBitrate).toBeUndefined();
    });

    it('scans Theora timing past metadata pages when duration is requested', async () => {
      const pages = [page(1, 2, 0, theora())];
      for (let sequence = 1; sequence <= 14; ++sequence) {
        const next = page(1, sequence === 14 ? 4 : 0, sequence === 14 ? 50 * 64 : -1);
        new DataView(next.buffer).setUint32(18, sequence, true);
        pages.push(next);
      }
      const data = Buffer.concat(pages);
      const early = await mm.parseBuffer(data, { mimeType: 'video/ogg' });
      expect(early.format.trackInfo[0].duration).toBeUndefined();
      const complete = await mm.parseBuffer(data, { mimeType: 'video/ogg' }, { duration: true });
      expect(complete.format.trackInfo[0].duration).toBe(2);
    });

    function identification(rate: number, channels: number): Uint8Array {
      const result = new Uint8Array(30);
      result.set(new TextEncoder().encode('vorbis'), 1);
      result[0] = 1;
      result[11] = channels;
      new DataView(result.buffer).setUint32(12, rate, true);
      result[29] = 1;
      return result;
    }

    it("uses each audio stream's own sample rate to calculate its duration", async () => {
      const data = Buffer.concat([
        page(1, 2, 0, identification(48000, 2)),
        page(2, 2, 0, identification(22050, 1)),
        page(1, 4, 96000),
        page(2, 4, 22050)
      ]);
      const { format } = await mm.parseBuffer(data, { mimeType: 'audio/ogg' }, { duration: true });
      expect(format.trackInfo).toHaveLength(2);
      expect(format.trackInfo[0]).toMatchObject({ id: 1, duration: 2 });
      expect(format.trackInfo[0].audio).toStrictEqual({
        samplingFrequency: 48000,
        channels: 2,
        numberOfSamples: 96000
      });
      expect(format.trackInfo[1]).toMatchObject({ id: 2, duration: 1 });
      expect(format.trackInfo[1].audio).toStrictEqual({
        samplingFrequency: 22050,
        channels: 1,
        numberOfSamples: 22050
      });
    });

    it('does not describe Skeleton metadata as a video track', async () => {
      const data = Buffer.concat([
        page(10, 2, 0, new TextEncoder().encode('fishead')),
        page(1, 2, 0, identification(48000, 2)),
        page(10, 4, 0),
        page(1, 4, 96000)
      ]);
      const { format } = await mm.parseBuffer(data, { mimeType: 'audio/ogg' }, { duration: true });
      expect(format.trackInfo).toHaveLength(1);
      expect(format.trackInfo[0]).toMatchObject({ id: 1, type: TrackType.audio, duration: 2 });
      expect(format.hasVideo).toBe(false);
    });

    it('returns video and overall statistics consistently across file, buffer and stream APIs', async () => {
      const file = path.join(samplePath, 'ogg', 'short.ogv');
      const data = await readFile(file);
      const options = { duration: true };
      const expected = (await mm.parseFile(file, options)).format;
      const results = await Promise.all([
        mm.parseBuffer(data, { path: file }, options),
        mm.parseStream(Readable.from([data], { objectMode: false }), { path: file, size: data.length }, options),
        mm.parseWebStream(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(data);
              controller.close();
            }
          }),
          { mimeType: 'video/ogg', size: data.length },
          options
        )
      ]);
      for (const { format } of results) {
        expect(format.trackInfo).toStrictEqual(expected.trackInfo);
        expect(format.containerDuration).toBe(expected.containerDuration);
        expect(format.overallBitrate).toBe(expected.overallBitrate);
      }
      const unknownSize = await mm.parseStream(Readable.from([data], { objectMode: false }), { path: file }, options);
      expect(unknownSize.format.containerDuration).toBe(expected.containerDuration);
      expect(unknownSize.format.overallBitrate).toBeUndefined();
    });

    it('reports the size of the Theora picture, not of the coded frame', async () => {
      // 320x180 with a pixel aspect ratio of 4:3; the coded frame is 320x192, a multiple of 16
      const { format } = await mm.parseFile(path.join(samplePath, 'ogg', 'theora-320x180.ogv'));
      expect(format.trackInfo[0].video).toStrictEqual({
        pixelWidth: 320,
        pixelHeight: 180,
        displayWidth: 427,
        displayHeight: 180,
        frameRate: 5
      });
    });

    it('keeps multiplexed audio and video properties separate', async () => {
      const { format } = await mm.parseFile(path.join(samplePath, 'ogg', 'short.ogv'), { duration: true });
      expect(format.trackInfo).toHaveLength(2);
      const [video, audio] = format.trackInfo;
      expect(video).toMatchObject({ id: 6499, type: TrackType.video, codecName: 'Theora' });
      expect(video.video).toStrictEqual({
        pixelWidth: 640,
        pixelHeight: 480,
        displayWidth: 640,
        displayHeight: 480,
        frameRate: 30
      });
      expect(video.audio).toBeUndefined();
      expect(audio).toMatchObject({ id: 8012, type: TrackType.audio, codecName: 'Vorbis I' });
      expect(audio.bitrate, 'average').closeTo(64995.5, 1);
      expect(audio.audio).toStrictEqual({ channels: 2, samplingFrequency: 44100, numberOfSamples: 253952 });
      expect(audio.duration).closeTo(5.75855, 0.00001);
      expect(video.duration).closeTo(5.5666667, 0.000001);
      expect(video.bitrate).closeTo(1994257.72455, 0.001);
      expect(format.containerDuration).toBe(audio.duration);
      expect(format.overallBitrate).closeTo(2017786, 1);
      expect(format.hasAudio).toBe(true);
      expect(format.hasVideo).toBe(true);
    });
  });
});
