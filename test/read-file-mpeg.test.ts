import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { fromBuffer } from 'strtok3';
import type { IPopularimeter } from '../lib/id3v2/FrameParser.js';
import { ID3v24TagMapper } from '../lib/id3v2/ID3v24TagMapper.js';
import * as mm from '../lib/index.js';
import { MpegContentError, MpegFrameHeader } from '../lib/mpeg/MpegFrameHeader.js';
import { Parsers } from './helpers/metadata-parsers.js';
import { SourceStream, samplePath } from './helpers/util.js';

describe('MPEG CBR duration', () => {
  it('estimates whole frames for an MP3 with mixed frame padding and no Xing header', async () => {
    // A 10-second 440 Hz sine encoded by LAME as 32 kbps mono CBR without Xing or ID3 tags.
    // FFprobe counts 384 frames of 1152 samples each, with frame sizes of 104 and 105 bytes.
    const filePath = path.join(samplePath, 'mp3/cbr-mixed-padding.mp3');
    const { format } = await mm.parseFile(filePath, { duration: false });
    const numberOfSamples = 384 * 1152;

    expect(format.codecProfile).toBe('CBR');
    expect(format.numberOfSamples).toBe(numberOfSamples);
    expect(format.duration).toBe(numberOfSamples / 44100);
  });
});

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
              duration,
              skipPostHeaders: true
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

  it('should reject a reserved MPEG version with a content error', () => {
    expect(() => new MpegFrameHeader(Uint8Array.of(0xff, 0xeb, 0x90, 0x00))).to.throw(
      MpegContentError,
      'Cannot determine bit-rate'
    );
  });

  it('should parse MPEG-1 Audio Layer II ', async () => {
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

    const { format } = await mm.parseFile(filePath, { duration: true });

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

    it('should sync efficient from a stream', async () => {
      const streamReader = new SourceStream(buf);

      await expect(mm.parseStream(streamReader, { mimeType: 'audio/mpeg' }, { duration: true })).resolves.toBeDefined();
    });

    it('should sync efficient, from a file', async () => {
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

  describe('mpeg parsing fails for irrelevant attributes #14', () => {
    it("should decode 04 - You Don't Know.mp3", async () => {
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

      const result = await mm.parseFile(filePath, { duration: true });

      checkFormat(result.format);
      checkCommon(result.common);
      checkID3v23(result.nativeTyped['ID3v2.3']);
      checkID3v1(result.nativeTyped.ID3v1);
    });

    it("should decode 07 - I'm Cool.mp3", async () => {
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

      const result = await mm.parseFile(filePath, { duration: true });

      checkFormat(result.format);
      checkCommon(result.common);
      checkID3v23(result.nativeTyped['ID3v2.3']);
    });
  });

  /**
   * Related to issue #38
   */
  describe('Handle corrupt MPEG-frames', () => {
    it('should handle corrupt frame causing negative frame data left', async () => {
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

      const metadata = await mm.parseFile(filePath, { duration: true });
      checkFormat(metadata.format);
    });
  });

  const issueDir = path.join(samplePath);

  /**
   * Related to issue #39
   */
  describe('Multiple ID3 tags: ID3v2.3, ID3v2.4 & ID3v1', () => {
    function checkFormat(format: mm.IFormat, expectedDuration: number) {
      expect(format.tagTypes, 'format.tagTypes').toStrictEqual(['ID3v2.3', 'ID3v2.4', 'ID3v1']);
      expect(format.duration, 'format.duration').toBe(expectedDuration);
      expect(format.container, 'format.container').toStrictEqual('MPEG');
      expect(format.codec, 'format.codec').toStrictEqual('MPEG 1 Layer 3');
      expect(format.lossless, 'format.lossless').toBe(false);
      expect(format.sampleRate, 'format.sampleRate = 44.1 kHz').toBe(44100);
      expect(format.bitrate, 'format.bitrate = 160 kbit/sec').toBe(320000);
      expect(format.numberOfChannels, 'format.numberOfChannels 2 (stereo)').toBe(2);
    }

    it('should parse multiple tag headers: ID3v2.3, ID3v2.4 & ID3v1', async () => {
      const metadata = await mm.parseFile(path.join(issueDir, 'mp3/id3-multi-02.mp3'));
      checkFormat(metadata.format, 230.29551020408164);
    });

    /**
     * Test on multiple headers: ID3v1, ID3v2.3, ID3v2.4 & ID3v2.4 ( 2x ID3v2.4 !! )
     */
    it('should decode mp3_01 with 2x ID3v2.4 header', async () => {
      // ToDo: currently second ID3v2.4 is overwritten. Either make both headers accessible or generate warning
      const metadata = await mm.parseFile(path.join(issueDir, 'mp3/id3-multi-01.mp3'));
      checkFormat(metadata.format, 0.1306122448979592);
    });
  });

  /**
   * Test decoding popularimeter
   */
  describe('POPM decoding', () => {
    it('check mapping function', () => {
      expect(
        ID3v24TagMapper.toRating({ email: 'user1@bla.com', rating: 0 } as IPopularimeter),
        'unknown rating'
      ).toStrictEqual({
        source: 'user1@bla.com',
        rating: undefined
      });
      expect(
        ID3v24TagMapper.toRating({ email: 'user1@bla.com', rating: 1 } as IPopularimeter),
        'lowest rating'
      ).toStrictEqual({
        source: 'user1@bla.com',
        rating: 0 / 255
      });
      expect(
        ID3v24TagMapper.toRating({ email: 'user1@bla.com', rating: 255 } as IPopularimeter),
        'highest rating'
      ).toStrictEqual({
        source: 'user1@bla.com',
        rating: 1
      });
    });

    it("from 'Yeahs-It's Blitz!.mp3'", async () => {
      const metadata = await mm.parseFile(path.join(issueDir, "mp3/02-Yeahs-It's Blitz! 2.mp3"), {
        duration: false
      });
      const idv23 = metadata.nativeTyped['ID3v2.3'];
      expect(idv23.POPM[0], 'ID3v2.3 POPM').toStrictEqual({ email: 'no@email', rating: 128, counter: 0 });
      expect(metadata.common.rating![0].rating!, 'Common rating').closeTo(0.5, 1 / (2 * 254));
    });

    it("from 'id3v2-lyrics.mp3'", async () => {
      const metadata = await mm.parseFile(path.join(issueDir, 'mp3/id3v2-lyrics.mp3'), { duration: false });
      const idv23 = metadata.nativeTyped['ID3v2.3'];
      // Native rating value
      expect(idv23.POPM[0], 'ID3v2.3 POPM').toStrictEqual({ email: 'MusicBee', rating: 255, counter: 0 });
      // Common rating value
      expect(metadata.common.rating![0].rating!, 'Common rating').closeTo(1, 0);
    });

    it('decode POPM without a counter field', async () => {
      const filePath = path.join(issueDir, 'mp3/issue-100.mp3');

      const metadata = await mm.parseFile(filePath, { duration: true });
      const idv23 = metadata.nativeTyped['ID3v2.3'];
      expect(idv23.POPM[0], 'ID3v2.3 POPM').toStrictEqual({
        counter: undefined,
        email: 'Windows Media Player 9 Series',
        rating: 255
      });
    });
  });

  describe('Calculate / read duration', () => {
    describe('a stream which ends before the fourth frame', () => {
      // Two MPEG 2.5 Layer III frames of 576 samples at 8 kHz, between an ID3v2.4 tag and an ID3v1 tag
      const filePath = path.join(samplePath, 'mp3', 'pr-544-id3v24.mp3');
      for (const duration of [true, false]) {
        for (const parser of Parsers) {
          it(`${parser.description} counts its frames (duration: ${duration})`, async () => {
            const { format } = await parser.parse(filePath, 'audio/mpeg', { duration });
            expect(format.numberOfSamples, 'format.numberOfSamples').toBe(2 * 576);
            expect(format.duration!, 'format.duration').closeTo(0.144, 1e-9);
          });
        }
      }

      /** MPEG 2.5 Layer III frame of 72 bytes: 8 kbit/s, 8 kHz, 576 samples */
      const shortFrame = () => {
        const frame = Buffer.alloc(72);
        frame.set([0xff, 0xe3, 0x18, 0x64]);
        return frame;
      };

      for (const count of [1, 2, 3]) {
        it(`counts ${count} frames without a trailing tag`, async () => {
          const data = Buffer.concat(Array.from({ length: count }, shortFrame));
          for (const duration of [true, false]) {
            const { format } = await mm.parseBuffer(data, 'audio/mpeg', { duration });
            expect(format.numberOfSamples, `format.numberOfSamples (duration: ${duration})`).toBe(count * 576);
            expect(format.duration!, `format.duration (duration: ${duration})`).closeTo(count * 0.072, 1e-9);
          }
        });
      }

      it('takes the samples per frame from the last complete frame', async () => {
        // Two complete frames, then only the header of an MPEG-1 frame of 1152 samples
        const data = Buffer.concat([shortFrame(), shortFrame(), Buffer.from([0xff, 0xfb, 0x90, 0x64])]);
        for (const duration of [true, false]) {
          const { format } = await mm.parseBuffer(data, 'audio/mpeg', { duration });
          expect(format.numberOfSamples, `format.numberOfSamples (duration: ${duration})`).toBe(2 * 576);
          expect(format.duration!, `format.duration (duration: ${duration})`).closeTo(0.144, 1e-9);
          expect(format.codec, `format.codec (duration: ${duration})`).toBe('MPEG 2.5 Layer 3');
        }
      });

      it('reports no duration when junk after the frames resets the count', async () => {
        // Two invalid frame headers after two frames: the re-sync discards the frames counted
        const junk = Buffer.from([0xff, 0xe0, 0, 0, 0xff, 0xe0, 0, 0]);
        const { format } = await mm.parseBuffer(Buffer.concat([shortFrame(), shortFrame(), junk]), 'audio/mpeg');
        expect(format.duration, 'format.duration').toBeUndefined();
      });

      it('keeps the counted samples, not an estimate from the file size', async () => {
        // MPEG-1 Layer III frames of 417 bytes (128 kbit/s, 44.1 kHz): an Info frame without flags,
        // one audio frame, then 417 bytes of zeros
        const frame = () => {
          const data = Buffer.alloc(417);
          data.set([0xff, 0xfb, 0x90, 0x64]);
          return data;
        };
        const info = frame();
        info.write('Info', 36, 'latin1');
        const { format } = await mm.parseBuffer(Buffer.concat([info, frame(), Buffer.alloc(417)]), 'audio/mpeg');
        expect(format.numberOfSamples, 'format.numberOfSamples').toBe(2 * 1152);
        expect(format.duration!, 'format.duration').closeTo((2 * 1152) / 44100, 1e-9);
      });
    });

    describe('headerless late VBR', () => {
      const filename = path.join(issueDir, 'mp3', 'late-vbr-no-xing.mp3');
      it('returns live MPEG metadata without waiting for duration or EOF', async () => {
        const stream = new PassThrough();
        stream.write(fs.readFileSync(filename));
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const { format, common } = await Promise.race([
            mm.parseStream(stream, 'audio/mpeg', { duration: false, skipPostHeaders: true }),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error('Parser waited for live audio EOF')), 1000);
            })
          ]);
          expect(common.title).toBe('Late bitrate change');
          expect(format.sampleRate).toBe(44100);
          expect(format.duration).toBeUndefined();
          expect(stream.readableEnded).toBe(false);
        } finally {
          clearTimeout(timer);
          stream.destroy();
        }
      });
      for (const parser of Parsers) {
        it(`scans past the initial CBR region (${parser.description})`, async () => {
          const { format, common } = await parser.parse(filename, 'audio/mpeg', {
            duration: true
          });
          expect(common.title).toBe('Late bitrate change');
          expect(format.numberOfSamples).toBe(156 * 1152);
          expect(format.duration).toBe((156 * 1152) / 44100);
          expect(format.codecProfile).toBe('VBR');
        });
      }
      for (const missing of [1, 20]) {
        it(`does not count a partial final MPEG frame missing ${missing} bytes`, async () => {
          const data = fs.readFileSync(filename);
          const { format } = await mm.parseBuffer(data.subarray(0, -missing), 'audio/mpeg', { duration: true });
          expect(format.numberOfSamples).toBe(155 * 1152);
          expect(format.duration).toBe((155 * 1152) / 44100);
        });
      }
      it('keeps the size-based fast estimate when scanning is not requested', async () => {
        const { format } = await mm.parseFile(filename);
        expect(format.codecProfile).toBe('CBR');
        expect(format.duration!).toBeLessThan(3);
      });
      for (const tagged of [false, true]) {
        it(`counts a complete 104-byte last frame${tagged ? ' before ID3v1' : ''}`, async () => {
          // Remove the last two complete frames (261 + 208 bytes), leaving a valid frame boundary.
          const file = fs.readFileSync(filename).subarray(0, -469);
          const footer = Buffer.alloc(128);
          footer.write('TAG');
          const data = tagged ? Buffer.concat([file, footer]) : file;
          const { format } = await mm.parseBuffer(data, 'audio/mpeg', { duration: true });
          expect(format.numberOfSamples).toBe(154 * 1152);
          expect(format.duration).toBe((154 * 1152) / 44100);
        });
      }
      for (const source of ['buffer', 'sized stream', 'unknown-size stream'] as const) {
        it(`preserves ID3v1 after an incomplete last frame (${source})`, async () => {
          // Leave the final 104-byte frame ten bytes short, followed by a real ID3v1 tag.
          const file = fs.readFileSync(filename).subarray(0, -469 - 10);
          const footer = Buffer.alloc(128);
          footer.write('TAG');
          footer.write('Retained footer artist', 33);
          const data = Buffer.concat([file, footer]);
          const metadata =
            source === 'buffer'
              ? await mm.parseBuffer(data, 'audio/mpeg', { duration: true })
              : await mm.parseStream(
                  Readable.from([data], { objectMode: false }),
                  { mimeType: 'audio/mpeg', size: source === 'sized stream' ? data.length : undefined },
                  { duration: true }
                );
          expect(metadata.format.numberOfSamples).toBe(153 * 1152);
          expect(metadata.format.duration).toBe((153 * 1152) / 44100);
          // The current ID3v1 reader needs a known total size.
          if (source !== 'unknown-size stream') {
            expect(metadata.common.artist).toBe('Retained footer artist');
          }
        });
      }
      it('does not classify a differing fourth complete frame as CBR', async () => {
        const file = fs.readFileSync(filename);
        const tagEnd = 10 + file[9];
        let offset = tagEnd;
        for (let frame = 0; frame < 3; ++frame) {
          offset += new MpegFrameHeader(file.subarray(offset, offset + 4)).frameSize;
        }
        const data = Buffer.concat([file.subarray(0, offset), file.subarray(tagEnd + 32600)]);
        const fast = await mm.parseBuffer(data, 'audio/mpeg');
        expect(fast.format.codecProfile).not.toBe('CBR');
        expect(fast.format.duration).toBeUndefined();
        const scanned = await mm.parseBuffer(data, 'audio/mpeg', { duration: true });
        expect(scanned.format.numberOfSamples).toBe(81 * 1152);
        expect(scanned.format.codecProfile).toBe('VBR');
      });
      it('preserves complete-frame metadata when the fourth frame is truncated', async () => {
        const file = fs.readFileSync(filename);
        let offset = 10 + file[9];
        for (let frame = 0; frame < 3; ++frame) {
          offset += new MpegFrameHeader(file.subarray(offset, offset + 4)).frameSize;
        }
        const data = Buffer.from(file.subarray(0, offset + 200));
        data[offset + 2] |= 0x04; // Reject a partial frame with a different sample rate.
        const { format } = await mm.parseStream(Readable.from([data], { objectMode: false }), 'audio/mpeg', {
          duration: true
        });
        expect(format.numberOfSamples).toBe(3 * 1152);
        expect(format.sampleRate).toBe(44100);
        expect(format.duration).toBe((3 * 1152) / 44100);
      });
      for (const randomAccess of [false, true]) {
        it(`honors a short custom tokenizer read (random access=${randomAccess})`, async () => {
          const data = fs.readFileSync(filename);
          const frameOffset = 10 + data[9] + 32600;
          const tokenizer = fromBuffer(data);
          tokenizer.supportsRandomAccess = () => randomAccess;
          let closed = false;
          tokenizer.close = async () => {
            closed = true;
          };
          const read = tokenizer.readBuffer.bind(tokenizer);
          const ignore = tokenizer.ignore.bind(tokenizer);
          const peek = tokenizer.peekBuffer.bind(tokenizer);
          // The source ends within the frame at frameOffset, before its advertised size.
          tokenizer.peekBuffer = async (buffer, options) => {
            const available = frameOffset + 50 - (options?.position ?? tokenizer.position);
            const length = Math.min(options?.length ?? buffer.length, Math.max(0, available));
            return length === 0 ? 0 : peek(buffer, { ...options, length, mayBeLess: true });
          };
          if (randomAccess) {
            tokenizer.readBuffer = (buffer, options) =>
              options?.length === 1 && options.position! > frameOffset ? Promise.resolve(0) : read(buffer, options);
          } else {
            tokenizer.ignore = length =>
              tokenizer.position > frameOffset && length > 32 ? ignore(length - 1) : ignore(length);
          }
          const { format } = await mm.parseFromTokenizer(tokenizer, { duration: true });
          expect(format.numberOfSamples).toBe(78 * 1152);
          expect(format.bitrate).toBe(128000);
          expect(closed, 'caller owns the tokenizer').toBe(false);
        });
      }
      it('ignores the rate and channel mode of a truncated final frame', async () => {
        const file = fs.readFileSync(filename);
        const frameOffset = 10 + file[9] + 32600;
        const data = Buffer.from(file.subarray(0, frameOffset + 200));
        data[frameOffset + 2] |= 0x04; // 48 kHz instead of 44.1 kHz
        data[frameOffset + 3] &= 0x3f; // Stereo instead of mono
        for (const stream of [false, true]) {
          const { format } = stream
            ? await mm.parseStream(Readable.from([data], { objectMode: false }), 'audio/mpeg', { duration: true })
            : await mm.parseBuffer(data, 'audio/mpeg', { duration: true });
          expect(format.sampleRate).toBe(44100);
          expect(format.numberOfChannels).toBe(1);
          expect(format.bitrate).toBe(128000);
          expect(format.duration).toBe((78 * 1152) / 44100);
        }
      });
      it('does not classify a truncated differing-bitrate frame as VBR', async () => {
        const file = fs.readFileSync(filename);
        const tagEnd = 10 + file[9];
        // The complete two-second CBR portion is 32600 bytes; the next frame needs 731 bytes.
        const data = file.subarray(0, tagEnd + 32600 + 200);
        const { format } = await mm.parseBuffer(data, 'audio/mpeg', { duration: true });
        expect(format.numberOfSamples).toBe(78 * 1152);
        expect(format.codecProfile).toBe('CBR');
        expect(format.bitrate).toBe(128000);
      });
    });
    describe('VBR read from Xing header', () => {
      const filePath = path.join(issueDir, 'mp3/id3v2-xheader.mp3');

      for (const parser of Parsers) {
        it(parser.description, async () => {
          const { format } = await parser.parse(filePath, 'audio/mpeg', { duration: false });
          expect(format.duration).toBe(0.4963265306122449);
        });
      }
    });

    describe('FFmpeg Info/Xing encoder-tag false sync #2924', () => {
      // Generated with FFmpeg from a one-second 440 Hz tone, libmp3lame at 128 kbps,
      // with -map_metadata -1 -id3v2_version 0. The Lavc tag CRC (bytes 34–35)
      // is patched to FF F1 to reproduce a false ADTS sync inside the Info frame.
      const filename = path.join(issueDir, 'mp3', 'ffmpeg-info-false-sync.mp3');

      function checkMetadata({ format, quality }: mm.IAudioMetadata) {
        expect(format.container).toBe('MPEG');
        expect(format.codec).toBe('MPEG 1 Layer 3');
        expect(format.codecProfile).toBe('CBR');
        expect(format.sampleRate).toBe(44100);
        expect(format.numberOfChannels).toBe(1);
        expect(format.bitrate).toBe(128000);
        expect(format.duration).toBe((40 * 1152) / 44100);
        expect(quality.warnings, 'encoder-tag bytes must not be parsed as audio headers').toStrictEqual([]);
      }

      for (const duration of [false, true]) {
        for (const parser of Parsers) {
          it(`skips the remaining Info frame (${parser.description}, duration=${duration})`, async () => {
            checkMetadata(await parser.parse(filename, 'audio/mpeg', { duration }));
          });
        }
      }

      for (const tag of ['Info', 'Xing']) {
        for (const source of ['buffer', 'stream']) {
          it(`warns and resyncs when the ${tag} header exceeds its frame (${source})`, async () => {
            const data = fs.readFileSync(filename);
            data.write(tag, data.indexOf('Info'));
            // Advertise a 104-byte first frame instead of 417 bytes: the parsed
            // Info/Xing fields occupy 141 bytes, leaving a negative remainder.
            data[2] = (data[2] & 0x0f) | 0x10;
            const encoder = data.indexOf('Lavc');
            data.fill(0, encoder + 34, encoder + 36);
            const { format, quality } =
              source === 'buffer'
                ? await mm.parseBuffer(data, 'audio/mpeg', { duration: true })
                : await mm.parseStream(Readable.from([data], { objectMode: false }), 'audio/mpeg', { duration: true });
            expect(format.codec).toBe('MPEG 1 Layer 3');
            expect(format.sampleRate).toBe(44100);
            expect(format.duration).toBe((40 * 1152) / 44100);
            expect(quality.warnings).toStrictEqual([{ message: 'Frame 1 corrupt: negative frameDataLeft' }]);
          });
        }
        for (const sync of [0xf0, 0xf1, 0xf8, 0xf9]) {
          it(`ignores FF ${sync.toString(16)} in the ${tag} encoder tag and padding`, async () => {
            const data = fs.readFileSync(filename);
            data.write(tag, data.indexOf('Info'));
            const encoder = data.indexOf('Lavc');
            // Establish a clean baseline for both CBR Info and VBR Xing metadata.
            data.fill(0, encoder + 34, encoder + 36);
            const expected = await mm.parseBuffer(data, 'audio/mpeg', { duration: true });
            data[encoder + 34] = 0xff;
            data[encoder + 35] = sync;
            // Also cover an apparent MPEG header in the unused frame padding.
            // Info/Xing has no formal specification; the frame layout reference
            // is http://gabriel.mp3-tech.org/mp3infotag.html (LAME tag CRC field).
            data.set([0xff, 0xfb, 0x90, 0xc0], encoder + 36);
            const actual = await mm.parseBuffer(data, 'audio/mpeg', { duration: true });
            expect(actual.format).toStrictEqual(expected.format);
            expect(actual.quality.warnings).toStrictEqual([]);
          });
        }
      }
    });

    it('VBR: based on frame count if duration flag is set', async () => {
      const filePath = path.join(issueDir, 'mp3/Dethklok-mergeTagHeaders.mp3');
      // Wrap stream around buffer, to prevent the `stream.path` is provided
      const buffer = fs.readFileSync(filePath);
      const stream = new SourceStream(buffer);

      const metadata = await mm.parseStream(stream, { mimeType: 'audio/mpeg' }, { duration: true });
      // Changed expected result from 34.66 to 34.64, to 34,69 (strtok3@10.2.0) after updating strtok3
      expect(metadata.format.duration!).closeTo(34.69, 5 / 1000);
    });
  });

  it('It should be able to decode MPEG 2.5 Layer III', async () => {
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
