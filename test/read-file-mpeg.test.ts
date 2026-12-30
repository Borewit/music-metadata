import fs from 'node:fs';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import * as mm from '../lib/index.js';
import { MpegContentError, MpegFrameHeader } from '../lib/mpeg/MpegFrameHeader.js';
import { Parsers } from './helpers/metadata-parsers.js';
import { SourceStream, samplePath } from './helpers/util.js';

describe('Parse MPEG', () => {
  for (const mode of [0, 0xc0]) {
    for (const crc of [0xfa, 0xfb]) {
      it(`recovers VBRI duration with channel mode ${mode} and protection ${crc}`, async () => {
        const frame = Buffer.alloc(417);
        frame.set([0xff, crc, 0x90, mode]);
        frame.write('VBRI', 36);
        frame.writeUInt16BE(1, 40);
        frame.writeUInt32BE(41700, 46);
        frame.writeUInt32BE(100, 50);
        const data = Buffer.concat([frame, frame, frame, frame]);
        for (const duration of [false, true]) {
          const metadata = await mm.parseBuffer(data, 'audio/mpeg', { duration });
          expect(metadata.format.duration).toBe((100 * 1152) / 44100);
          expect(metadata.format.numberOfSamples).toBe(100 * 1152);
          expect(metadata.format.codecProfile).toBe('VBR');
        }
      });
    }
  }

  describe('invalid VBRI recovery headers', () => {
    const source = fs.readFileSync(path.join(samplePath, 'mp3/silence-2s-16000 [no-tags].CBR-128.mp3'));
    // Corrupt only a copy of a real MPEG audio fixture; leave its frame boundaries intact.
    const header = new MpegFrameHeader(source.subarray(0, 4));
    const declaredFrames = 10000;
    const makeCandidate = () => {
      const data = Buffer.from(source);
      data.write('VBRI', 36);
      data.writeUInt16BE(1, 40);
      data.writeUInt32BE(source.length, 46);
      data.writeUInt32BE(declaredFrames, 50);
      return data;
    };

    for (const invalid of ['version', 'frames', 'bytes', 'truncated']) {
      for (const duration of [false, true]) {
        it(`uses the non-VBRI fallback for ${invalid} (duration=${duration})`, async () => {
          let candidate = makeCandidate();
          if (invalid === 'version') {
            candidate.writeUInt16BE(2, 40);
          } else if (invalid === 'frames') {
            candidate.writeUInt32BE(0, 50);
          } else if (invalid === 'bytes') {
            candidate.writeUInt32BE(header.frameSize - 1, 46);
          } else {
            // Leading junk ensures synchronization reaches the partial first frame.
            candidate = Buffer.concat([Buffer.alloc(200), candidate.subarray(0, 61)]);
          }
          const control = Buffer.from(candidate);
          control.fill(0, invalid === 'truncated' ? 236 : 36, invalid === 'truncated' ? 240 : 40);
          // Unknown-size streams exercise the bounded peek even for a truncated frame.
          const parse = (data: Buffer) =>
            mm.parseStream(Readable.from([data], { objectMode: false }), 'audio/mpeg', {
              duration
            });
          const actual = await parse(candidate);
          const fallback = await parse(control);
          expect(actual.format).toStrictEqual(fallback.format);
          expect(actual.format.numberOfSamples).not.toBe(declaredFrames * header.samplesPerFrame);
          expect(actual.format.duration).not.toBe((declaredFrames * header.samplesPerFrame) / header.samplingRate);
          expect(actual.format.codecProfile).not.toBe('VBR');
        });
      }
    }
  });

  it('rejects a reserved MPEG version with a content error', () => {
    expect(() => new MpegFrameHeader(Uint8Array.of(0xff, 0xeb, 0x90, 0x00))).to.throw(
      MpegContentError,
      'Cannot determine bit-rate'
    );
  });

  it('parses MPEG-1 Audio Layer II', async () => {
    /**
     * No errors found in file.
     *
     * ---------------------------
     * MPEG-length:        8359
     * Sample-rate:       44100
     * frame_size:         418
     * Samples per frame  1152
     *
     * Summary:
     * ===============
     * Total number of frames: 20, unpadded: 1, padded: 19
     * File is CBR. Bitrate of each frame is 128 kbps.
     * Exact length: 00:00
     *
     * FooBar: 22559 samples
     * Audacity: 23040 samples (assumed to be correct)
     *
     * Using CBR calculation: 23392.29375; same as Mutagen
     */
    const filePath = path.join(samplePath, 'mp3/layer2/1971 - 003 - Sweet - Co-Co - CannaPower.mp2');

    const { format } = await mm.parseFile(filePath, { includePostHeaders: true, duration: true });

    expect(format.tagTypes, 'Tags: ID3v1 & ID3v2.3').toStrictEqual(['ID3v2.3', 'ID3v1']);
    expect(format.container, 'format.container = MPEG').toBe('MPEG');
    expect(format.codec, 'format.codec = MPEG-1 Audio Layer II').toBe('MPEG 1 Layer 2');
    expect(format.bitrate, 'format.bitrate = 128 kbit/sec').toBe(128000);
    expect(format.sampleRate, 'format.sampleRate = 44.1 kHz').toBe(44100);
    expect(format.numberOfSamples, 'format.numberOfSamples = 23040').toBe(23040);
    expect(format.duration, 'duration [seconds]').toBe(0.5224489795918368); // validated 2017-04-09
    expect(format.hasAudio, 'format.hasAudio').toBe(true);
    expect(format.hasVideo, 'format.hasVideo').toBe(false);
  });

  describe('MPEG frame sync efficiency', () => {
    const emptyStreamSize = 5 * 1024 * 1024;
    const buf = new Uint8Array(emptyStreamSize).fill(0);

    it('syncs efficiently from a stream', async () => {
      const streamReader = new SourceStream(buf);

      await expect(mm.parseStream(streamReader, { mimeType: 'audio/mpeg' }, { duration: true })).resolves.toBeDefined();
    });

    it('syncs efficiently from a file', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-zeroes-'));
      const tmpFilePath = path.join(tmpDir, 'zeroes.mp3');

      fs.writeFileSync(tmpFilePath, buf);
      try {
        await expect(mm.parseFile(tmpFilePath, { duration: true })).resolves.toBeDefined();
      } finally {
        fs.rmSync(tmpDir, { recursive: true });
      }
    });
  });

  describe('MPEG parsing does not fail for irrelevant attributes (issue #14)', () => {
    it("decodes 04 - You Don't Know.mp3", async () => {
      /**
       * File has id3v2.3 & id3v1 tags
       * First frame is 224 kbps, rest 320 kbps
       * After id3v2.3, lots of 0 padding
       */

      const filePath = path.join(samplePath, "mp3/04 - You Don't Know.mp3");

      function checkFormat(format: mm.IFormat) {
        expect(format.tagTypes, 'format.tagTypes').toStrictEqual(['ID3v2.3', 'ID3v1']);
        expect(format.sampleRate, 'format.sampleRate = 44.1 kHz').toBe(44100);
        expect(format.numberOfSamples, 'format.numberOfSamples').toBe(9098496); // FooBar says 3:26.329 seconds (9.099.119 samples)
        expect(format.duration!, 'format.duration').closeTo(206.3, 1 / 10); // FooBar says 3:26.329 seconds (9.099.119 samples)
        expect(format.bitrate!, 'average of one frame of 224 kbit/s, and the others of 320 kbit/s').closeTo(320000, 1);
        expect(format.numberOfChannels, 'format.numberOfChannels 2 (stereo)').toBe(2);

        // t.strictEqual(format.codec, 'LAME3.91', 'format.codec');
        // t.strictEqual(format.codecProfile, 'CBR', 'format.codecProfile');
      }

      function checkCommon(common: mm.ICommonTagsResult) {
        expect(common.title, 'common.title').toBe("You Don't Know");
        expect(common.artist, 'common.artists').toBe('Reel Big Fish');
        expect(common.artists, 'a display credit is not an artist list').toBe(undefined);
        expect(common.albumArtist, 'common.albumartist').toBe('Reel Big Fish');
        expect(common.album, 'common.album').toBe('Why Do They Rock So Hard?');
        expect(common.year, 'common.year').toBe(1998);
        expect(common.trackNumber, 'common.track.no').toBe(4);
        expect(common.trackTotal, 'common.track.of').toBe(undefined);
        expect(common.discNumber, 'common.disk.no').toBe(undefined);
        expect(common.discTotal, 'common.disk.of').toBe(undefined);
        expect(common.genres, 'common.genre').toStrictEqual(['Ska-Punk']);
        expect(common.comments, 'common.genre').toStrictEqual([
          {
            descriptor: '',
            language: 'eng',
            text: 'Jive'
          }
        ]);
      }

      function checkID3v1(id3v1: mm.ITypedNativeTagDict<mm.IID3v1NativeTagMap>) {
        expect(id3v1.artist, 'id3v1.artist').toStrictEqual(['Reel Big Fish']);
        expect(id3v1.title, 'id3v1.title').toStrictEqual(["You Don't Know"]);
        expect(id3v1.album, 'id3v1.album').toStrictEqual(['Why Do They Rock So Hard?']);
        expect(id3v1.year, '(id3v1.year').toStrictEqual(['1998']);
        expect(id3v1.track, 'id3v1.track').toStrictEqual([4]);
        expect(id3v1.comment, 'id3v1.comment').toStrictEqual(['000010DF 00000B5A 00007784']);
      }

      function checkID3v23(id3v23: mm.ITypedNativeTagDict<mm.IID3v23NativeTagMap>) {
        expect(id3v23.TPE2, 'native: TPE2').toStrictEqual(['Reel Big Fish']);
        expect(id3v23.TIT2, 'native: TIT2').toStrictEqual(["You Don't Know"]);
        expect(id3v23.TALB, 'native: TALB').toStrictEqual(['Why Do They Rock So Hard?']);
        expect(id3v23.TPE1, 'native: TPE1').toStrictEqual(['Reel Big Fish']);
        expect(id3v23.TCON, 'native: TCON').toStrictEqual(['Ska-Punk']);
        expect(id3v23.TYER, 'native: TYER').toStrictEqual(['1998']);
        expect(id3v23.TCOM, 'native: TCOM').toStrictEqual(['CA']); // ToDo: common property?
        expect(id3v23.TRCK, 'native: TRCK').toStrictEqual(['04']);
        expect(id3v23.COMM, 'native: COMM').toStrictEqual([{ descriptor: '', language: 'eng', text: 'Jive' }]);
      }

      const result = await mm.parseFile(filePath, { duration: true, includePostHeaders: true });

      checkFormat(result.format);
      checkCommon(result.common);
      checkID3v23(result.nativeTyped['ID3v2.3']);
      checkID3v1(result.nativeTyped.ID3v1);
    });

    it("decodes 07 - I'm Cool.mp3", async () => {
      // 'LAME3.91' found on position 81BCF=531407

      const filePath = path.join(samplePath, "mp3/07 - I'm Cool.mp3");

      function checkFormat(format: mm.IFormat) {
        expect(format.tagTypes, 'format.type').toStrictEqual(['ID3v2.3', 'ID3v1']);
        expect(format.sampleRate, 'format.sampleRate = 44.1 kHz').toBe(44100);
        // t.strictEqual(format.numberOfSamples, 8040655, 'format.numberOfSamples'); // FooBar says 8.040.655 samples
        expect(format.duration!, 'format.duration').closeTo(200.9, 1 / 10); // FooBar says 3:26.329 seconds
        expect(format.bitrate, 'format.bitrate = 128 kbit/sec').toBe(320000);
        expect(format.numberOfChannels, 'format.numberOfChannels 2 (stereo)').toBe(2);
        // t.strictEqual(format.codec, 'LAME3.98r', 'format.codec'); // 'LAME3.91' found on position 81BCF=531407// 'LAME3.91' found on position 81BCF=531407
        // t.strictEqual(format.codecProfile, 'CBR', 'format.codecProfile');
      }

      function checkCommon(common: mm.ICommonTagsResult) {
        expect(common.title, 'common.title').toBe("I'm Cool");
        expect(common.artist, 'common.artists').toBe('Reel Big Fish');
        expect(common.artists, 'a display credit is not an artist list').toBe(undefined);
        expect(common.albumArtist, 'common.albumartist').toBe('Reel Big Fish');
        expect(common.album, 'common.album').toBe('Why Do They Rock So Hard?');
        expect(common.year, 'common.year').toBe(1998);
        expect(common.trackNumber, 'common.track.no').toBe(7);
        expect(common.trackTotal, 'common.track.of').toBe(undefined);
        expect(common.discNumber, 'common.disk.no').toBe(undefined);
        expect(common.discTotal, 'common.disk.of').toBe(undefined);
        expect(common.genres, 'common.genre').toStrictEqual(['Ska-Punk']);
        expect(common.comments, 'common.comment').toStrictEqual([{ descriptor: '', language: 'eng', text: 'Jive' }]);
      }

      function checkID3v23(native: mm.ITypedNativeTagDict<mm.IID3v23NativeTagMap>) {
        expect(native.TPE2, 'native: TPE2').toStrictEqual(['Reel Big Fish']);
        expect(native.TIT2, 'native: TIT2').toStrictEqual(["I'm Cool"]);
        expect(native.TALB, 'native: TALB').toStrictEqual(['Why Do They Rock So Hard?']);
        expect(native.TPE1, 'native: TPE1').toStrictEqual(['Reel Big Fish']);
        expect(native.TCON, 'native: TCON').toStrictEqual(['Ska-Punk']);
        expect(native.TYER, 'native: TYER').toStrictEqual(['1998']);
        expect(native.TCOM, 'native: TCOM').toStrictEqual(['CA']);
        expect(native.TRCK, 'native: TRCK').toStrictEqual(['07']);
        expect(native.COMM, 'native: COMM').toStrictEqual([{ descriptor: '', language: 'eng', text: 'Jive' }]);
      }

      const result = await mm.parseFile(filePath, {
        duration: true,
        estimateDuration: false,
        includePostHeaders: true
      });

      checkFormat(result.format);
      checkCommon(result.common);
      checkID3v23(result.nativeTyped['ID3v2.3']);
    });
  });

  /**
   * Related to issue #38
   */
  describe('Corrupt MPEG frames', () => {
    it('handles a corrupt frame causing negative frame data left', async () => {
      /* ------------[outofbounds.mp3]-------------------------------------------
       Frame 2 header expected at byte 2465, but found at byte 3343.
       Frame 1 (bytes 2048-3343) was 1295 bytes long (expected 417 bytes).

       Frame 17 header expected at byte 19017, but found at byte 19019.
       Frame 16 (bytes 17972-19019) was 1047 bytes long (expected 1045 bytes).

       Frame 18 header expected at byte 20064, but found at byte 21107.
       Frame 17 (bytes 19019-21107) was 2088 bytes long (expected 1045 bytes).

       Summary:
       ===============
       Total number of frames: 19, unpadded: 3, padded: 16
       File is VBR. Average bitrate is 309 kbps.
       Exact length: 00:00
       ------------------------------------------------------------------------*/
      const filePath = path.join(samplePath, 'mp3/outofbounds.mp3');

      function checkFormat(format: mm.IFormat) {
        expect(format.tagTypes, 'format.type').toStrictEqual(['ID3v2.3', 'ID3v1']);
        expect(format.sampleRate, 'format.sampleRate = 44.1 kHz').toBe(44100);
        expect(format.codecProfile, 'format.codecProfile').toBe('VBR');
        expect(format.bitrate!, 'average of the frames which are counted').closeTo(215702, 1);
        expect(format.numberOfChannels, 'format.numberOfChannels 2 (stereo)').toBe(2);
      }

      const metadata = await mm.parseFile(filePath, { includePostHeaders: true, duration: true });
      checkFormat(metadata.format);
    });
  });

  const issueDir = path.join(samplePath);

  it('decodes MPEG 2.5 Layer III', async () => {
    const filePath = path.join(issueDir, 'mp3', 'issue-347.mp3');
    const { format } = await mm.parseFile(filePath);
    expect(format.container, 'format.container').toBe('MPEG');
    expect(format.codec, 'format.codec').toBe('MPEG 2.5 Layer 3');
    expect(format.codecProfile, 'format.codec').toBe('CBR');
    expect(format.numberOfChannels, 'format.numberOfChannels').toStrictEqual(1);
    expect(format.sampleRate, 'format.sampleRate').toStrictEqual(8000);
    expect(format.tagTypes, 'format.tagTypes').toStrictEqual([]);
  });
});

/**
 * Duration in seconds of
 * Audecity 3:20.568
 * FooBar: 3:20.556 (8.844.527 samples); 44100 Hz => 200.5561678004535 seconds
 *
 * t.strictEqual(result.format.duration, 200.59591666666665); // previous
 * t.strictEqual(result.format.duration, 200.5561678004535); // FooBar
 *
 *  If MPEG Layer II is accepted, it will give back third frame with a different frame length;
 *  therefore it start counting actual parsable frames ending up on ~66.86
 *  Changed to 200.25469387755103 after `MpegParser.frameLength` was correctly set
 *
 */
const durationSleepAwayMp3 = 200.3;

describe('Parse MP3 files', () => {
  const mp3SamplePath = path.join(samplePath, 'mp3');

  describe('MPEG sync after leading non-audio bytes', () => {
    for (const length of [1024, 65535]) {
      for (const parser of Parsers) {
        it(`recovers after ${length} bytes following ID3 (${parser.description})`, async () => {
          const metadata = await parser.parse(path.join(mp3SamplePath, `leading-junk-${length}.mp3`), 'audio/mpeg', {
            duration: true
          });
          expect(metadata.common.title).toBe('TagLib parity tone');
          expect(metadata.format.container).toBe('MPEG');
          expect(metadata.format.codec).toBe('MPEG 1 Layer 3');
          expect(metadata.format.sampleRate).toBe(44100);
          expect(metadata.format.numberOfChannels).toBe(2);
          expect(metadata.format.bitrate).toBe(128000);
          expect(metadata.format.numberOfSamples).toBe(14976);
          expect(metadata.format.duration).toBe(14976 / 44100);
          expect(metadata.quality.warnings).toHaveLength(0);
        });
      }
    }

    it('recovers a sync word split across tiny unknown-size stream chunks', async () => {
      const data = await readFile(path.join(mp3SamplePath, 'leading-junk-65535.mp3'));
      const stream = Readable.from(
        (function* () {
          // The first sync byte is at offset 65574: the last byte of a 25-byte chunk.
          for (let offset = 0; offset < data.length; offset += 25) {
            yield data.subarray(offset, offset + 25);
          }
        })(),
        { objectMode: false }
      );
      try {
        const metadata = await mm.parseStream(stream, 'audio/mpeg', { duration: true });
        expect(metadata.common.title).toBe('TagLib parity tone');
        expect(metadata.format.codec).toBe('MPEG 1 Layer 3');
        expect(metadata.format.numberOfSamples).toBe(14976);
        expect(metadata.format.duration).toBe(14976 / 44100);
        expect(metadata.quality.warnings).toHaveLength(0);
      } finally {
        stream.destroy();
      }
    });
  });

  it('handles an MP3 without any tags', async () => {
    const filePath = path.join(mp3SamplePath, 'notags.mp3');
    const { format, native } = await mm.parseFile(filePath, { includeChapters: true });
    expect(format.container).toBe('MPEG');
    expect(format.codec).toBe('MPEG 2 Layer 3');
    expect(Object.keys(native).length, 'Should be empty').toBe(0);
  });

  describe('Test patterns for ISO/MPEG', () => {
    it('ISO/MPEG 1 Layer 1', async () => {
      // http://mpgedit.org/mpgedit/mpgedit/testdata/mpegdata.html#ISO_m1l1
      const samples = [
        { filename: 'fl1.mp1', bitRate: 384, sampleRate: 32000, channels: 2 },
        { filename: 'fl2.mp1', bitRate: 384, sampleRate: 44100, channels: 2 },
        { filename: 'fl3.mp1', bitRate: 384, sampleRate: 48000, channels: 2 },
        { filename: 'fl4.mp1', bitRate: 32, sampleRate: 32000, channels: 1 },
        { filename: 'fl5.mp1', bitRate: 448, sampleRate: 48000, channels: 2 },
        { filename: 'fl6.mp1', bitRate: 384, sampleRate: 44100, channels: 2 },
        { filename: 'fl7.mp1', bitRate: 384, sampleRate: 44100, channels: 2 },
        { filename: 'fl8.mp1', bitRate: 384, sampleRate: 44100, channels: 2 }
      ];

      for (const sample of samples) {
        const { format } = await mm.parseFile(path.join(mp3SamplePath, 'layer1', sample.filename), { duration: true });
        expect(format.container, 'format.container').toBe('MPEG');
        expect(format.codec, `'${sample.filename}' format.codec`).toBe('MPEG 1 Layer 1');
        expect(format.bitrate, `'${sample.filename}' format.bitrate`).toBe(sample.bitRate * 1000);
        expect(format.sampleRate, `'${sample.filename}' format.sampleRate`).toBe(sample.sampleRate);
        expect(format.numberOfChannels, `'${sample.filename}' format.channels`).toBe(sample.channels);
        expect(format.hasAudio, 'format.hasAudio').toBe(true);
        expect(format.hasVideo, 'format.hasVideo').toBe(false);
      }
    });

    it('ISO/MPEG 1 Layer 2', async () => {
      // http://mpgedit.org/mpgedit/mpgedit/testdata/mpegdata.html#ISO_m1l2
      const samples = [
        { filename: 'fl10.mp2', bitRate: 192, sampleRate: 32000, channels: 2 },
        { filename: 'fl11.mp2', bitRate: 192, sampleRate: 44100, channels: 2 },
        { filename: 'fl12.mp2', bitRate: 192, sampleRate: 48000, channels: 2 },
        { filename: 'fl13.mp2', bitRate: 32, sampleRate: 32000, channels: 1 },
        { filename: 'fl14.mp2', bitRate: 384, sampleRate: 48000, channels: 2 },
        { filename: 'fl15.mp2', bitRate: 384, sampleRate: 48000, channels: 2 },
        { filename: 'fl16.mp2', bitRate: 256, sampleRate: 48000, channels: 2 }
      ];

      for (const sample of samples) {
        const { format } = await mm.parseFile(path.join(mp3SamplePath, 'layer2', sample.filename), { duration: true });
        expect(format.container, 'format.container').toBe('MPEG');
        expect(format.codec, `'${sample.filename}' format.codec`).toBe('MPEG 1 Layer 2');
        expect(format.bitrate, `'${sample.filename}' format.bitrate`).toBe(sample.bitRate * 1000);
        expect(format.sampleRate, `'${sample.filename}' format.sampleRate`).toBe(sample.sampleRate);
        expect(format.numberOfChannels, `'${sample.filename}' format.channels`).toBe(sample.channels);
      }
    });

    // http://mpgedit.org/mpgedit/mpgedit/testdata/mpegdata.html#ISO_m1l2
    it('ISO/MPEG 1 Layer 3', async () => {
      const samples = [
        { filename: 'compl.mp3', bitRate: 64, sampleRate: 48000, channels: 1 },
        { filename: 'he_32khz.mp3', sampleRate: 32000, channels: 1 },
        { filename: 'he_44khz.mp3', sampleRate: 44100, channels: 1 },
        { filename: 'he_48khz.mp3', sampleRate: 48000, channels: 1 },
        { filename: 'he_mode.mp3', sampleRate: 44100, channels: 1 },
        { filename: 'hecommon.mp3', bitRate: 128, sampleRate: 44100, channels: 2 },
        { filename: 'si.mp3', bitRate: 64, sampleRate: 44100, channels: 1 },
        { filename: 'si.mp3', bitRate: 64, sampleRate: 44100, channels: 1 },
        { filename: 'si_huff.mp3', bitRate: 64, sampleRate: 44100, channels: 1 },
        { filename: 'sin1k0db.mp3', bitRate: 128, sampleRate: 44100, channels: 2 }
      ];

      for (const sample of samples) {
        const { format } = await mm.parseFile(path.join(mp3SamplePath, 'layer3', sample.filename), { duration: true });
        expect(format.container, 'format.container').toBe('MPEG');
        expect(format.codec, `'${sample.filename}' format.codec`).toBe('MPEG 1 Layer 3');
        if (sample.bitRate) {
          expect(format.bitrate, `'${sample.filename}' format.bitrate`).toBe(sample.bitRate * 1000);
        }
        expect(format.sampleRate, `'${sample.filename}' format.sampleRate`).toBe(sample.sampleRate);
        expect(format.numberOfChannels, `'${sample.filename}' format.channels`).toBe(sample.channels);
      }
    });
  });

  it('handles the audio-frame-header-bug sample', async () => {
    const filePath = path.join(samplePath, 'mp3/audio-frame-header-bug.mp3');

    const result = await mm.parseFile(filePath, { duration: true });
    expect(result.format.duration!).closeTo(durationSleepAwayMp3, 1 / 10);
  });

  // The audio is preceded by junk, in which a few bytes read as an ADTS frame
  it.each(['Sleep Away.mp3', "07 - I'm Cool.mp3"])(
    'does not take the profile of a false ADTS sync for that of the MPEG audio: %s',
    async sample => {
      for (const options of [{}, { duration: true }]) {
        const { format } = await mm.parseFile(path.join(mp3SamplePath, sample), options);
        expect(format.codec).toBe('MPEG 1 Layer 3');
        expect(format.codecProfile ?? '').not.toContain('AAC');
        expect(format.trackInfo[0].codecProfile ?? '').not.toContain('AAC');
      }
    }
  );

  it('parses Sleep Away.mp3', async () => {
    const filePath = path.join(mp3SamplePath, 'Sleep Away.mp3');

    const metadata = await mm.parseFile(filePath, { duration: true });
    const { format, common } = metadata;

    expect(format.container, 'format.container').toStrictEqual('MPEG');
    expect(format.codec, 'format.codec').toStrictEqual('MPEG 1 Layer 3');
    expect(format.sampleRate, 'format.sampleRate').toBe(44100);
    expect(format.numberOfChannels, 'format.numberOfChannels').toBe(2);

    expect(common.title).toBe('Sleep Away');
    expect(common.artist).toBe('Bob Acri');
    expect(common.composers).toStrictEqual(['Robert R. Acri']);
    expect(common.genres).toStrictEqual(['Jazz']);

    expect(common.picture!.length, 'should contain the cover').toBe(1);
    const picture = common.picture![0];
    expect(picture.description).toBe('thumbnail');
    expect(picture.format).toBe('image/jpeg');
    expect(picture.data.length).toBe(27852);
  });

  // https://github.com/Borewit/music-metadata/issues/430
  it('handles a preceding ADTS frame with an (invalid) frame length of 0 bytes', async () => {
    const filePath = path.join(mp3SamplePath, 'adts-0-frame.mp3');

    const { format, common } = await mm.parseFile(filePath, { includePostHeaders: true, duration: true });

    await mm.parseFile(filePath, { includePostHeaders: true });

    expect(format.container, 'format.container').toBe('MPEG');
    expect(format.codec, 'format.codec').toBe('MPEG 1 Layer 3');
    expect(format.codecProfile, 'format.codecProfile').toBe('V2');
    expect(format.tool, 'format.tool').toBe('LAME 3.97b');
    expect(format.tagTypes, 'format.tagTypes').toStrictEqual(['ID3v2.3', 'ID3v1']);

    expect(common.title, 'common.title').toBe('Jan Pillemann Otze');
    expect(common.artist, 'common.artist').toBe('Mickie Krause');
    expect(format.duration!, 'format.duration').closeTo(217.86, 0.005);
  });

  it('handles a corrupt LAME header', async () => {
    const filePath = path.join(mp3SamplePath, 'issue-554.mp3');

    const { format, quality } = await mm.parseFile(filePath, { duration: true });

    expect(format.container, 'format.container').toBe('MPEG');
    expect(format.codec, 'format.codec').toBe('MPEG 2 Layer 3');
    expect(format.duration!, 'format.duration').closeTo(817.92, 1 / 200);
    expect(format.sampleRate, 'format.sampleRate').toBe(22050);

    expect(quality.warnings, "quality.warnings includes: 'Corrupt LAME header'").toEqual(
      expect.arrayContaining([{ message: 'Corrupt LAME header' }])
    );
  });

  describe('handles an incomplete MP3 file', () => {
    const filePath = path.join(samplePath, 'mp3/incomplete.mp3');

    function checkFormat(format: mm.IFormat) {
      expect(format.tagTypes, 'format.tagTypes').toStrictEqual(['ID3v2.3', 'ID3v1']);
      expect(format.duration!, 'format.duration').closeTo(61.73, 1 / 100);
      expect(format.container, 'format.container').toBe('MPEG');
      expect(format.codec, 'format.codec').toBe('MPEG 2 Layer 3');
      expect(format.lossless, 'format.lossless').toBe(false);
      expect(format.sampleRate, 'format.sampleRate = 44.1 kHz').toBe(22050);
      expect(format.bitrate, 'format.bitrate = 128 kbit/sec').toBe(64000);
      expect(format.numberOfChannels, 'format.numberOfChannels 2 (stereo)').toBe(2);
    }

    it('decodes from a file', async () => {
      const metadata = await mm.parseFile(filePath, { includePostHeaders: true });
      checkFormat(metadata.format);
    });
  });
});
