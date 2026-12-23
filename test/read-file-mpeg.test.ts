import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { fromBuffer } from 'strtok3';
import { assert, expect } from 'vitest';
import type { IPopularimeter } from '../lib/id3v2/FrameParser.js';
import { ID3v24TagMapper } from '../lib/id3v2/ID3v24TagMapper.js';
import * as mm from '../lib/index.js';
import { MpegContentError, MpegFrameHeader } from '../lib/mpeg/MpegFrameHeader.js';
import { Parsers } from './helpers/metadata-parsers.js';
import { SourceStream, samplePath } from './helpers/util.js';

const t = assert;

describe('MPEG CBR duration', () => {
  it('estimates whole frames for an MP3 with mixed frame padding and no Xing header', async () => {
    // A 10-second 440 Hz sine encoded by LAME as 32 kbps mono CBR without Xing or ID3 tags.
    // FFprobe counts 384 frames of 1152 samples each, with frame sizes of 104 and 105 bytes.
    const filePath = path.join(samplePath, 'mp3/cbr-mixed-padding.mp3');
    const { format } = await mm.parseFile(filePath, { duration: false });
    const numberOfSamples = 384 * 1152;

    assert.strictEqual(format.codecProfile, 'CBR');
    assert.strictEqual(format.numberOfSamples, numberOfSamples);
    assert.strictEqual(format.duration, numberOfSamples / 44100);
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
          assert.equal(metadata.format.duration, (100 * 1152) / 44100);
          assert.equal(metadata.format.numberOfSamples, 100 * 1152);
          assert.equal(metadata.format.codecProfile, 'VBR');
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
          assert.deepEqual(actual.format, fallback.format);
          assert.notEqual(actual.format.numberOfSamples, declaredFrames * header.samplesPerFrame);
          assert.notEqual(actual.format.duration, (declaredFrames * header.samplesPerFrame) / header.samplingRate);
          assert.notEqual(actual.format.codecProfile, 'VBR');
        });
      }
    }
  });

  it('should reject a reserved MPEG version with a content error', () => {
    assert.throws(
      () => new MpegFrameHeader(Uint8Array.of(0xff, 0xeb, 0x90, 0x00)),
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

    t.deepEqual(format.tagTypes, ['ID3v2.3', 'ID3v1'], 'Tags: ID3v1 & ID3v2.3');
    t.strictEqual(format.container, 'MPEG', 'format.container = MPEG');
    t.strictEqual(format.codec, 'MPEG 1 Layer 2', 'format.codec = MPEG-1 Audio Layer II');
    t.strictEqual(format.bitrate, 128000, 'format.bitrate = 128 kbit/sec');
    t.strictEqual(format.sampleRate, 44100, 'format.sampleRate = 44.1 kHz');
    t.strictEqual(format.numberOfSamples, 23040, 'format.numberOfSamples = 23040');
    t.strictEqual(format.duration, 0.5224489795918368, 'duration [seconds]'); // validated 2017-04-09
    assert.isTrue(format.hasAudio, 'format.hasAudio');
    assert.isFalse(format.hasVideo, 'format.hasVideo');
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
        t.deepEqual(format.tagTypes, ['ID3v2.3', 'ID3v1'], 'format.tagTypes');
        t.strictEqual(format.sampleRate, 44100, 'format.sampleRate = 44.1 kHz');
        t.strictEqual(format.numberOfSamples, 9098496, 'format.numberOfSamples'); // FooBar says 3:26.329 seconds (9.099.119 samples)
        t.approximately(format.duration!, 206.3, 1 / 10, 'format.duration'); // FooBar says 3:26.329 seconds (9.099.119 samples)
        t.approximately(format.bitrate!, 320000, 1, 'average of one frame of 224 kbit/s, and the others of 320 kbit/s');
        t.strictEqual(format.numberOfChannels, 2, 'format.numberOfChannels 2 (stereo)');

        // t.strictEqual(format.codec, 'LAME3.91', 'format.codec');
        // t.strictEqual(format.codecProfile, 'CBR', 'format.codecProfile');
      }

      function checkCommon(common: mm.ICommonTagsResult) {
        t.strictEqual(common.title, "You Don't Know", 'common.title');
        t.strictEqual(common.artist, 'Reel Big Fish', 'common.artists');
        t.strictEqual(common.artists, undefined, 'a display credit is not an artist list');
        t.strictEqual(common.albumArtist, 'Reel Big Fish', 'common.albumartist');
        t.strictEqual(common.album, 'Why Do They Rock So Hard?', 'common.album');
        t.strictEqual(common.year, 1998, 'common.year');
        t.strictEqual(common.trackNumber, 4, 'common.track.no');
        t.strictEqual(common.trackTotal, undefined, 'common.track.of');
        t.strictEqual(common.discNumber, undefined, 'common.disk.no');
        t.strictEqual(common.discTotal, undefined, 'common.disk.of');
        t.deepEqual(common.genres, ['Ska-Punk'], 'common.genre');
        t.deepEqual(
          common.comments,
          [
            {
              descriptor: '',
              language: 'eng',
              text: 'Jive'
            }
          ],
          'common.genre'
        );
      }

      function checkID3v1(id3v1: mm.ITypedNativeTagDict<mm.IID3v1NativeTagMap>) {
        t.deepEqual(id3v1.artist, ['Reel Big Fish'], 'id3v1.artist');
        t.deepEqual(id3v1.title, ["You Don't Know"], 'id3v1.title');
        t.deepEqual(id3v1.album, ['Why Do They Rock So Hard?'], 'id3v1.album');
        t.deepEqual(id3v1.year, ['1998'], '(id3v1.year');
        t.deepEqual(id3v1.track, [4], 'id3v1.track');
        t.deepEqual(id3v1.comment, ['000010DF 00000B5A 00007784'], 'id3v1.comment');
      }

      function checkID3v23(id3v23: mm.ITypedNativeTagDict<mm.IID3v23NativeTagMap>) {
        t.deepEqual(id3v23.TPE2, ['Reel Big Fish'], 'native: TPE2');
        t.deepEqual(id3v23.TIT2, ["You Don't Know"], 'native: TIT2');
        t.deepEqual(id3v23.TALB, ['Why Do They Rock So Hard?'], 'native: TALB');
        t.deepEqual(id3v23.TPE1, ['Reel Big Fish'], 'native: TPE1');
        t.deepEqual(id3v23.TCON, ['Ska-Punk'], 'native: TCON');
        t.deepEqual(id3v23.TYER, ['1998'], 'native: TYER');
        t.deepEqual(id3v23.TCOM, ['CA'], 'native: TCOM'); // ToDo: common property?
        t.deepEqual(id3v23.TRCK, ['04'], 'native: TRCK');
        t.deepEqual(id3v23.COMM, [{ descriptor: '', language: 'eng', text: 'Jive' }], 'native: COMM');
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
        t.deepEqual(format.tagTypes, ['ID3v2.3', 'ID3v1'], 'format.type');
        t.strictEqual(format.sampleRate, 44100, 'format.sampleRate = 44.1 kHz');
        // t.strictEqual(format.numberOfSamples, 8040655, 'format.numberOfSamples'); // FooBar says 8.040.655 samples
        t.approximately(format.duration!, 200.9, 1 / 10, 'format.duration'); // FooBar says 3:26.329 seconds
        t.strictEqual(format.bitrate, 320000, 'format.bitrate = 128 kbit/sec');
        t.strictEqual(format.numberOfChannels, 2, 'format.numberOfChannels 2 (stereo)');
        // t.strictEqual(format.codec, 'LAME3.98r', 'format.codec'); // 'LAME3.91' found on position 81BCF=531407// 'LAME3.91' found on position 81BCF=531407
        // t.strictEqual(format.codecProfile, 'CBR', 'format.codecProfile');
      }

      function checkCommon(common: mm.ICommonTagsResult) {
        t.strictEqual(common.title, "I'm Cool", 'common.title');
        t.strictEqual(common.artist, 'Reel Big Fish', 'common.artists');
        t.strictEqual(common.artists, undefined, 'a display credit is not an artist list');
        t.strictEqual(common.albumArtist, 'Reel Big Fish', 'common.albumartist');
        t.strictEqual(common.album, 'Why Do They Rock So Hard?', 'common.album');
        t.strictEqual(common.year, 1998, 'common.year');
        t.strictEqual(common.trackNumber, 7, 'common.track.no');
        t.strictEqual(common.trackTotal, undefined, 'common.track.of');
        t.strictEqual(common.discNumber, undefined, 'common.disk.no');
        t.strictEqual(common.discTotal, undefined, 'common.disk.of');
        t.deepEqual(common.genres, ['Ska-Punk'], 'common.genre');
        t.deepEqual(common.comments, [{ descriptor: '', language: 'eng', text: 'Jive' }], 'common.comment');
      }

      function checkID3v23(native: mm.ITypedNativeTagDict<mm.IID3v23NativeTagMap>) {
        t.deepEqual(native.TPE2, ['Reel Big Fish'], 'native: TPE2');
        t.deepEqual(native.TIT2, ["I'm Cool"], 'native: TIT2');
        t.deepEqual(native.TALB, ['Why Do They Rock So Hard?'], 'native: TALB');
        t.deepEqual(native.TPE1, ['Reel Big Fish'], 'native: TPE1');
        t.deepEqual(native.TCON, ['Ska-Punk'], 'native: TCON');
        t.deepEqual(native.TYER, ['1998'], 'native: TYER');
        t.deepEqual(native.TCOM, ['CA'], 'native: TCOM');
        t.deepEqual(native.TRCK, ['07'], 'native: TRCK');
        t.deepEqual(native.COMM, [{ descriptor: '', language: 'eng', text: 'Jive' }], 'native: COMM');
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
    it('should handle corrupt frame causing negative frame data left', () => {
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
        t.deepEqual(format.tagTypes, ['ID3v2.3', 'ID3v1'], 'format.type');
        t.strictEqual(format.sampleRate, 44100, 'format.sampleRate = 44.1 kHz');
        t.strictEqual(format.codecProfile, 'VBR', 'format.codecProfile');
        t.approximately(format.bitrate!, 215702, 1, 'average of the frames which are counted');
        t.strictEqual(format.numberOfChannels, 2, 'format.numberOfChannels 2 (stereo)');
      }

      return mm.parseFile(filePath, { duration: true }).then(metadata => {
        checkFormat(metadata.format);
      });
    });
  });

  const issueDir = path.join(samplePath);

  /**
   * Related to issue #39
   */
  describe('Multiple ID3 tags: ID3v2.3, ID3v2.4 & ID3v1', () => {
    function checkFormat(format: mm.IFormat, expectedDuration: number) {
      t.deepEqual(format.tagTypes, ['ID3v2.3', 'ID3v2.4', 'ID3v1'], 'format.tagTypes');
      t.strictEqual(format.duration, expectedDuration, 'format.duration');
      t.deepEqual(format.container, 'MPEG', 'format.container');
      t.deepEqual(format.codec, 'MPEG 1 Layer 3', 'format.codec');
      t.strictEqual(format.lossless, false, 'format.lossless');
      t.strictEqual(format.sampleRate, 44100, 'format.sampleRate = 44.1 kHz');
      t.strictEqual(format.bitrate, 320000, 'format.bitrate = 160 kbit/sec');
      t.strictEqual(format.numberOfChannels, 2, 'format.numberOfChannels 2 (stereo)');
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
      assert.deepEqual(
        ID3v24TagMapper.toRating({ email: 'user1@bla.com', rating: 0 } as IPopularimeter),
        {
          source: 'user1@bla.com',
          rating: undefined
        },
        'unknown rating'
      );
      assert.deepEqual(
        ID3v24TagMapper.toRating({ email: 'user1@bla.com', rating: 1 } as IPopularimeter),
        {
          source: 'user1@bla.com',
          rating: 0 / 255
        },
        'lowest rating'
      );
      assert.deepEqual(
        ID3v24TagMapper.toRating({ email: 'user1@bla.com', rating: 255 } as IPopularimeter),
        {
          source: 'user1@bla.com',
          rating: 1
        },
        'highest rating'
      );
    });

    it("from 'Yeahs-It's Blitz!.mp3'", async () => {
      const metadata = await mm.parseFile(path.join(issueDir, "mp3/02-Yeahs-It's Blitz! 2.mp3"), {
        duration: false
      });
      const idv23 = metadata.nativeTyped['ID3v2.3'];
      assert.deepEqual(idv23.POPM[0], { email: 'no@email', rating: 128, counter: 0 }, 'ID3v2.3 POPM');
      assert.approximately(metadata.common.rating![0].rating!, 0.5, 1 / (2 * 254), 'Common rating');
    });

    it("from 'id3v2-lyrics.mp3'", async () => {
      const metadata = await mm.parseFile(path.join(issueDir, 'mp3/id3v2-lyrics.mp3'), { duration: false });
      const idv23 = metadata.nativeTyped['ID3v2.3'];
      // Native rating value
      assert.deepEqual(idv23.POPM[0], { email: 'MusicBee', rating: 255, counter: 0 }, 'ID3v2.3 POPM');
      // Common rating value
      assert.approximately(metadata.common.rating![0].rating!, 1, 0, 'Common rating');
    });

    it('decode POPM without a counter field', async () => {
      const filePath = path.join(issueDir, 'mp3/issue-100.mp3');

      const metadata = await mm.parseFile(filePath, { duration: true });
      const idv23 = metadata.nativeTyped['ID3v2.3'];
      assert.deepEqual(
        idv23.POPM[0],
        {
          counter: undefined,
          email: 'Windows Media Player 9 Series',
          rating: 255
        },
        'ID3v2.3 POPM'
      );
    });
  });

  describe('Calculate / read duration', () => {
    describe('a stream which ends before the fourth frame', () => {
      // Two MPEG 2.5 Layer III frames of 576 samples at 8 kHz, between an ID3v2.4 tag and an ID3v1 tag
      const filePath = path.join(samplePath, 'mp3', 'pr-544-id3v24.mp3');
      for (const duration of [true, false]) {
        Parsers.forEach(parser => {
          it(`${parser.description} counts its frames (duration: ${duration})`, async context => {
            const { format } = await parser.parse(() => context.skip(), filePath, 'audio/mpeg', { duration });
            assert.strictEqual(format.numberOfSamples, 2 * 576, 'format.numberOfSamples');
            assert.approximately(format.duration!, 0.144, 1e-9, 'format.duration');
          });
        });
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
            assert.strictEqual(format.numberOfSamples, count * 576, `format.numberOfSamples (duration: ${duration})`);
            assert.approximately(format.duration!, count * 0.072, 1e-9, `format.duration (duration: ${duration})`);
          }
        });
      }

      it('takes the samples per frame from the last complete frame', async () => {
        // Two complete frames, then only the header of an MPEG-1 frame of 1152 samples
        const data = Buffer.concat([shortFrame(), shortFrame(), Buffer.from([0xff, 0xfb, 0x90, 0x64])]);
        for (const duration of [true, false]) {
          const { format } = await mm.parseBuffer(data, 'audio/mpeg', { duration });
          assert.strictEqual(format.numberOfSamples, 2 * 576, `format.numberOfSamples (duration: ${duration})`);
          assert.approximately(format.duration!, 0.144, 1e-9, `format.duration (duration: ${duration})`);
          assert.strictEqual(format.codec, 'MPEG 2.5 Layer 3', `format.codec (duration: ${duration})`);
        }
      });

      it('reports no duration when junk after the frames resets the count', async () => {
        // Two invalid frame headers after two frames: the re-sync discards the frames counted
        const junk = Buffer.from([0xff, 0xe0, 0, 0, 0xff, 0xe0, 0, 0]);
        const { format } = await mm.parseBuffer(Buffer.concat([shortFrame(), shortFrame(), junk]), 'audio/mpeg');
        assert.isUndefined(format.duration, 'format.duration');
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
        assert.strictEqual(format.numberOfSamples, 2 * 1152, 'format.numberOfSamples');
        assert.approximately(format.duration!, (2 * 1152) / 44100, 1e-9, 'format.duration');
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
          assert.strictEqual(common.title, 'Late bitrate change');
          assert.strictEqual(format.sampleRate, 44100);
          assert.isUndefined(format.duration);
          assert.isFalse(stream.readableEnded);
        } finally {
          clearTimeout(timer);
          stream.destroy();
        }
      });
      for (const parser of Parsers) {
        it(`scans past the initial CBR region (${parser.description})`, async context => {
          const { format, common } = await parser.parse(() => context.skip(), filename, 'audio/mpeg', {
            duration: true
          });
          assert.strictEqual(common.title, 'Late bitrate change');
          assert.strictEqual(format.numberOfSamples, 156 * 1152);
          assert.strictEqual(format.duration, (156 * 1152) / 44100);
          assert.strictEqual(format.codecProfile, 'VBR');
        });
      }
      for (const missing of [1, 20]) {
        it(`does not count a partial final MPEG frame missing ${missing} bytes`, async () => {
          const data = fs.readFileSync(filename);
          const { format } = await mm.parseBuffer(data.subarray(0, -missing), 'audio/mpeg', { duration: true });
          assert.strictEqual(format.numberOfSamples, 155 * 1152);
          assert.strictEqual(format.duration, (155 * 1152) / 44100);
        });
      }
      it('keeps the size-based fast estimate when scanning is not requested', async () => {
        const { format } = await mm.parseFile(filename);
        assert.strictEqual(format.codecProfile, 'CBR');
        assert.isBelow(format.duration!, 3);
      });
      for (const tagged of [false, true]) {
        it(`counts a complete 104-byte last frame${tagged ? ' before ID3v1' : ''}`, async () => {
          // Remove the last two complete frames (261 + 208 bytes), leaving a valid frame boundary.
          const file = fs.readFileSync(filename).subarray(0, -469);
          const footer = Buffer.alloc(128);
          footer.write('TAG');
          const data = tagged ? Buffer.concat([file, footer]) : file;
          const { format } = await mm.parseBuffer(data, 'audio/mpeg', { duration: true });
          assert.strictEqual(format.numberOfSamples, 154 * 1152);
          assert.strictEqual(format.duration, (154 * 1152) / 44100);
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
          assert.strictEqual(metadata.format.numberOfSamples, 153 * 1152);
          assert.strictEqual(metadata.format.duration, (153 * 1152) / 44100);
          // The current ID3v1 reader needs a known total size.
          if (source !== 'unknown-size stream') {
            assert.strictEqual(metadata.common.artist, 'Retained footer artist');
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
        assert.notStrictEqual(fast.format.codecProfile, 'CBR');
        assert.isUndefined(fast.format.duration);
        const scanned = await mm.parseBuffer(data, 'audio/mpeg', { duration: true });
        assert.strictEqual(scanned.format.numberOfSamples, 81 * 1152);
        assert.strictEqual(scanned.format.codecProfile, 'VBR');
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
        assert.strictEqual(format.numberOfSamples, 3 * 1152);
        assert.strictEqual(format.sampleRate, 44100);
        assert.strictEqual(format.duration, (3 * 1152) / 44100);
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
          assert.strictEqual(format.numberOfSamples, 78 * 1152);
          assert.strictEqual(format.bitrate, 128000);
          assert.isFalse(closed, 'caller owns the tokenizer');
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
          assert.strictEqual(format.sampleRate, 44100);
          assert.strictEqual(format.numberOfChannels, 1);
          assert.strictEqual(format.bitrate, 128000);
          assert.strictEqual(format.duration, (78 * 1152) / 44100);
        }
      });
      it('does not classify a truncated differing-bitrate frame as VBR', async () => {
        const file = fs.readFileSync(filename);
        const tagEnd = 10 + file[9];
        // The complete two-second CBR portion is 32600 bytes; the next frame needs 731 bytes.
        const data = file.subarray(0, tagEnd + 32600 + 200);
        const { format } = await mm.parseBuffer(data, 'audio/mpeg', { duration: true });
        assert.strictEqual(format.numberOfSamples, 78 * 1152);
        assert.strictEqual(format.codecProfile, 'CBR');
        assert.strictEqual(format.bitrate, 128000);
      });
    });
    describe('VBR read from Xing header', () => {
      const filePath = path.join(issueDir, 'mp3/id3v2-xheader.mp3');

      Parsers.forEach(parser => {
        it(parser.description, async context => {
          const { format } = await parser.parse(() => context.skip(), filePath, 'audio/mpeg', { duration: false });
          assert.strictEqual(format.duration, 0.4963265306122449);
        });
      });
    });

    describe('FFmpeg Info/Xing encoder-tag false sync #2924', () => {
      // Generated with FFmpeg from a one-second 440 Hz tone, libmp3lame at 128 kbps,
      // with -map_metadata -1 -id3v2_version 0. The Lavc tag CRC (bytes 34–35)
      // is patched to FF F1 to reproduce a false ADTS sync inside the Info frame.
      const filename = path.join(issueDir, 'mp3', 'ffmpeg-info-false-sync.mp3');

      function checkMetadata({ format, quality }: mm.IAudioMetadata) {
        assert.strictEqual(format.container, 'MPEG');
        assert.strictEqual(format.codec, 'MPEG 1 Layer 3');
        assert.strictEqual(format.codecProfile, 'CBR');
        assert.strictEqual(format.sampleRate, 44100);
        assert.strictEqual(format.numberOfChannels, 1);
        assert.strictEqual(format.bitrate, 128000);
        assert.strictEqual(format.duration, (40 * 1152) / 44100);
        assert.deepEqual(quality.warnings, [], 'encoder-tag bytes must not be parsed as audio headers');
      }

      for (const duration of [false, true]) {
        for (const parser of Parsers) {
          it(`skips the remaining Info frame (${parser.description}, duration=${duration})`, async context => {
            checkMetadata(await parser.parse(() => context.skip(), filename, 'audio/mpeg', { duration }));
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
            assert.strictEqual(format.codec, 'MPEG 1 Layer 3');
            assert.strictEqual(format.sampleRate, 44100);
            assert.strictEqual(format.duration, (40 * 1152) / 44100);
            assert.deepEqual(quality.warnings, [{ message: 'Frame 1 corrupt: negative frameDataLeft' }]);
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
            assert.deepEqual(actual.format, expected.format);
            assert.deepEqual(actual.quality.warnings, []);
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
      assert.approximately(metadata.format.duration!, 34.69, 5 / 1000);
    });
  });

  it('It should be able to decode MPEG 2.5 Layer III', async () => {
    const filePath = path.join(issueDir, 'mp3', 'issue-347.mp3');
    const { format } = await mm.parseFile(filePath);
    assert.strictEqual(format.container, 'MPEG', 'format.container');
    assert.strictEqual(format.codec, 'MPEG 2.5 Layer 3', 'format.codec');
    assert.strictEqual(format.codecProfile, 'CBR', 'format.codec');
    assert.deepEqual(format.numberOfChannels, 1, 'format.numberOfChannels');
    assert.deepEqual(format.sampleRate, 8000, 'format.sampleRate');
    assert.deepEqual(format.tagTypes, [], 'format.tagTypes');
  });
});
