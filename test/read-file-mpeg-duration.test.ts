import fs from 'node:fs';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { fromBuffer } from 'strtok3';
import * as mm from '../lib/index.js';
import { ExtendedLameHeader } from '../lib/mpeg/ExtendedLameHeader.js';
import { MpegFrameHeader } from '../lib/mpeg/MpegFrameHeader.js';
import { Parsers } from './helpers/metadata-parsers.js';
import { SourceStream, samplePath } from './helpers/util.js';

describe('MPEG audio duration', () => {
  const issueDir = path.join(samplePath);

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
      it('gives no size-based estimate when scanning is not requested', async () => {
        const { format } = await mm.parseFile(filename);
        expect(format.codecProfile).toBe('VBR');
        expect(format.duration).toBeUndefined();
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

    describe('FFmpeg Info/Xing encoder-tag false sync (issue #2924)', () => {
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
        expect(format.duration, 'the tone, without the samples the encoder added').toBe(1);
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
            expect(format.duration).toBe(1);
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

    it('bases the VBR duration on the frame count if the duration flag is set', async () => {
      const filePath = path.join(issueDir, 'mp3/Dethklok-mergeTagHeaders.mp3');
      // Wrap stream around buffer, to prevent the `stream.path` is provided
      const buffer = fs.readFileSync(filePath);
      const stream = new SourceStream(buffer);

      const metadata = await mm.parseStream(stream, { mimeType: 'audio/mpeg' }, { duration: true });
      // Changed expected result from 34.66 to 34.64, to 34,69 (strtok3@10.2.0) after updating strtok3
      expect(metadata.format.duration!).closeTo(34.69, 5 / 1000);
    });
  });
});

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

describe('MP3 duration', () => {
  const mp3SamplePath = path.join(samplePath, 'mp3');

  describe('Duration', () => {
    describe('Duration flag behaviour', () => {
      describe('MP3/CBR without Xing header', () => {
        const filePath = path.join(mp3SamplePath, 'Sleep Away.mp3');

        describe('duration=false', () => {
          for (const parser of Parsers) {
            it(parser.description, async () => {
              const { format } = await parser.parse(filePath, 'audio/mpeg', { duration: false });
              expect(format.duration, "Don't expect a duration").toBeUndefined();
            });
          }
        });

        describe('duration=true', { timeout: 15000 }, () => {
          for (const parser of Parsers) {
            it(parser.description, async () => {
              const { format } = await parser.parse(filePath, 'audio/mpeg', { duration: true });
              expect(format.duration!, 'Expect a duration').closeTo(durationSleepAwayMp3, 1 / 10);
              expect(format.numberOfSamples, 'format.numberOfSamples').toBe(8831232);
            });
          }
        });
      });
    });

    describe('CBR with ID3v2 and APEv2 tags (GH-56)', () => {
      /* --------------------------------------------------------
       TAG headers:
        - ID3v2.3 at position 0, length is 191 bytes
        - APE v2.0 at position 5973245, length is 206 bytes

       MPEG-length:	   5973054
       Sample-rate:	     44100
       frame_size:	       417
       Samples per frame	1152

       No errors found in file.

       Summary:
       ===============
       Total number of frames: 14291, unpadded: 584, padded: 13707
       File is CBR. Bitrate of each frame is 128 kbps.
       Exact length: 06:13

       Audacity:   16463232
       Previous single-frame-size estimate: 16462080
       --------------------------------------------------------*/

      const filePath = path.join(samplePath, 'mp3/regress-GH-56.mp3');

      for (const parser of Parsers) {
        it(parser.description, async () => {
          const { format } = await parser.parse(filePath, 'audio/mpeg');
          const expectedTags = parser.randomRead ? ['ID3v2.3', 'APEv2'] : ['ID3v2.3'];
          expect(format.tagTypes, 'format.tagTypes').toStrictEqual(expectedTags);
          expect(format.sampleRate, 'format.sampleRate').toBe(44100);
          expect(format.duration, 'format.duration').toBe(16463232 / format.sampleRate);
        });
      }
    });

    describe('Duration from all MPEG frames', () => {
      it('decodes id3v2-duration-allframes', async () => {
        /**
         * Audacity:         64512 samples (counts 56 frames??)
         * ---------------------------
         * MPEG-length:	     47647
         * Sample-rate:	     44100
         * frame_size:	       835
         * Samples per frame	1152
         *
         * Summary:
         * ===============
         * Total number of frames: 57, unpadded: 5, padded: 52
         * File is CBR. Bitrate of each frame is 256 kbps.
         * Exact length: 00:01
         */
        const filePath = path.join(samplePath, 'mp3/id3v2-duration-allframes.mp3');

        function checkFormat(format) {
          expect(format.tagTypes, 'format.tagTypes').toStrictEqual(['ID3v2.3']);
          expect(format.bitrate, 'format.bitrate').toBe(256000);
          expect(format.numberOfChannels, 'format.numberOfChannels').toBe(2);
          expect(format.sampleRate, 'format.sampleRate').toBe(44100);
          expect(format.duration, 'format.duration (test duration=true)').toBe((57 * 1152) / format.sampleRate);
          expect(format.container, 'format.container').toBe('MPEG');
          expect(format.codec, 'format.codec').toBe('MPEG 1 Layer 3');
          expect(format.tool, 'format.tool').toBe('LAME 3.98.4');
        }

        function checkCommon(common) {
          expect(common.title, 'common.album').toBe('Turkish Rondo');
          expect(common.album, 'common.title').toBe('Piano Classics');
          expect(common.year, 'common.year').toBe(0);
          expect(common.artist, 'common.artist').toStrictEqual('Aubrey Hilliard');
          expect(common.composers, 'common.composer').toStrictEqual(['Mozart']);
          expect(common.trackNumber, 'common.track').toStrictEqual(1);
          expect(common.genres, 'common.genre').toStrictEqual(['Classical']);
          expect(common.discNumber, 'common.disk').toBeUndefined();
          expect(common.picture, 'common.picture').toStrictEqual(undefined);
        }

        const result = await mm.parseFile(filePath, { duration: true });
        checkFormat(result.format);
        checkCommon(result.common);
      });
    });
  });

  describe('Xing header', () => {
    describe('CRC-protected first frame', () => {
      // Encoded with libmp3lame 3.100: 0.1 seconds of 440 Hz stereo audio at 44.1 kHz.
      // Xing/Info remains at byte 36, including when the first frame has a two-byte CRC.
      for (const [tag, profile] of [
        ['info', 'CBR'],
        ['xing', 'V4']
      ]) {
        describe(`${tag} header`, () => {
          for (const parser of Parsers) {
            it(parser.description, async () => {
              const filePath = path.join(mp3SamplePath, `crc-${tag}.mp3`);
              const { format, quality } = await parser.parse(filePath, 'audio/mpeg');

              expect(format.codec).toBe('MPEG 1 Layer 3');
              expect(format.codecProfile).toBe(profile);
              expect(format.sampleRate).toBe(44100);
              expect(format.numberOfChannels).toBe(2);
              expect(format.tool).toBe('LAME 3.100');
              expect(format.numberOfSamples).toBe(5 * 1152);
              expect(format.duration).toBe(0.1);
              expect(quality.warnings).toHaveLength(0);
            });
          }
        });
      }
    });

    it('handles a Xing header without LAME extension', async () => {
      const filePath = path.join(mp3SamplePath, 'Solace.mp3');
      const { format } = await mm.parseFile(filePath, { duration: true });
      expect(format.container, 'format.container').toBe('MPEG');
      expect(format.codec, 'format.codec').toBe('MPEG 1 Layer 3');
      expect(format.tagTypes, 'format.tagTypes').toStrictEqual(['ID3v2.3', 'ID3v1']);
    });

    it('calculates the bitrate of a partial file from the Xing header', async () => {
      // 71 kB of a file of 9.5 MB; FFprobe gives the same bitrate
      const { format } = await mm.parseFile(path.join(mp3SamplePath, 'Solace.mp3'));
      expect(format.duration).toBeCloseTo(280.08, 2);
      expect(format.bitrate).toBeCloseTo(270775, 0);
    });

    it('calculates the bitrate of a file with a Xing header without the quality', async () => {
      const data = await fs.promises.readFile(path.join(mp3SamplePath, 'crc-xing.mp3'));
      const withQuality = await mm.parseBuffer(data, 'audio/mpeg');
      // The quality is the last field: without its flag the header ends before it
      const flags = data.indexOf('Xing') + 7;
      expect(data[flags] & 8).toBe(8);
      data[flags] &= ~8;

      const { format } = await mm.parseBuffer(data, 'audio/mpeg');
      // Not the 32 kbit/s of the frame which holds the Xing header
      expect(format.bitrate).toBeCloseTo(108596.25, 2);
      expect(format.bitrate).toBe(withQuality.format.bitrate);
    });

    describe('Lame extension', () => {
      it('track peak', async () => {
        const filePath = path.join(mp3SamplePath, 'lame-peak.mp3');
        const { format } = await mm.parseFile(filePath, { duration: true });

        expect(format.container, 'format.container').toBe('MPEG');
        expect(format.codec, 'format.codec').toBe('MPEG 1 Layer 3');
        expect(format.codecProfile, 'format.codecProfile').toBe('CBR');
        expect(format.tool, 'format.tool').toBe('LAME 3.99r');
        expect(format.trackPeakLevel!, 'format.trackPeakLevel').closeTo(0.21857, 5 / 1000000);
        expect(format.trackGain, 'format.trackGain').toBe(6.8);
        expect(format.albumGain, 'format.albumGain').toBeUndefined();
      });

      it('reads the music length and both checksums', () => {
        const file = fs.readFileSync(path.join(mp3SamplePath, 'lame-peak.mp3'));
        const { music_length, music_crc, header_crc } = ExtendedLameHeader.get(file, file.indexOf('LAME') + 9);
        expect(music_length, 'the file holds nothing but the audio').toBe(file.length);
        expect(music_crc).toBe(0x6764); // CRC-16 of the frames after this one
        expect(header_crc).toBe(0xde52); // CRC-16 of the first 190 bytes of this frame
      });

      it('does not take the music length, a number of bytes, for a duration', async () => {
        const file = fs.readFileSync(path.join(mp3SamplePath, 'lame-peak.mp3'));
        file.writeUInt32BE(0, file.indexOf('Info') + 12); // unknown number of bytes
        const { format } = await mm.parseBuffer(file, 'audio/mpeg');
        expect(format.duration).toBe(format.numberOfSamples! / 44100);
      });
    });

    describe('Samples the encoder added', () => {
      // A tone of one second: 40 frames of 1152 samples, of which 576 before the tone and 1404 after it
      const readTone = () => fs.readFileSync(path.join(mp3SamplePath, 'ffmpeg-info-false-sync.mp3'));
      const allFrames = (40 * 1152) / 44100;

      it('reads the encoder delay and padding', () => {
        const file = readTone();
        const { encoder_delay, encoder_padding } = ExtendedLameHeader.get(file, file.indexOf('Lavc') + 9);
        expect(encoder_delay).toBe(576);
        expect(encoder_padding).toBe(1404);
      });

      for (const encoder of ['LAME3.100', 'Lavc62.28', 'Lavf58.45']) {
        it(`leaves them out of the duration (${encoder})`, async () => {
          const file = readTone();
          file.write(encoder, file.indexOf('Lavc'), 'latin1');
          const { format } = await mm.parseBuffer(file, 'audio/mpeg');
          expect(format.duration).toBe(1);
          expect(format.trackInfo[0].duration).toBe(1);
          expect(format.numberOfSamples, 'all samples of the frames').toBe(40 * 1152);
        });
      }

      it('counts all samples without the header of a known encoder', async () => {
        const file = readTone();
        file.fill(0, file.indexOf('Lavc'), file.indexOf('Lavc') + 4);
        const { format } = await mm.parseBuffer(file, 'audio/mpeg');
        expect(format.duration).toBe(allFrames);
      });

      it('ignores a delay and padding which exceed the audio', async () => {
        const file = readTone();
        file.writeUInt32BE(2, file.indexOf('Info') + 8); // number of frames
        file.fill(0xff, file.indexOf('Lavc') + 21, file.indexOf('Lavc') + 24);
        const { format } = await mm.parseBuffer(file, 'audio/mpeg');
        expect(format.duration).toBe((2 * 1152) / 44100);
      });

      it('calculates a variable bitrate from the duration of all frames', async () => {
        const file = readTone();
        file.write('Xing', file.indexOf('Info'));
        const { format } = await mm.parseBuffer(file, 'audio/mpeg');
        expect(format.bitrate).toBe((file.readUInt32BE(file.indexOf('Xing') + 12) * 8) / allFrames);
      });
    });

    it('handles an invalid LAME version', async () => {
      const filePath = path.join(mp3SamplePath, 'issue-828.mp3');

      const { format } = await mm.parseFile(filePath);

      expect(format.container).toBe('MPEG');
      expect(format.codec).toBe('MPEG 1 Layer 3');
      expect(format.tool).toBe('LAME ZyK! ');
    });
  });

  describe('Expect format.numberOfSamples', async () => {
    for (const durationFlag of [false, true]) {
      it(`duration=${durationFlag}`, async () => {
        const filePath = path.join(mp3SamplePath, 'lame-peak.mp3');
        const { format } = await mm.parseFile(filePath, { duration: durationFlag });

        expect(format.container).toBe('MPEG');
        expect(format.codec, '(format.codec').toBe('MPEG 1 Layer 3');
        // The Info header counts 4 frames, which leaves out the frame of that header itself
        expect(format.numberOfSamples, 'format.numberOfSamples').toBe(4 * 1152);
        // The LAME tag counts 576 samples before the audio and 1315 after it
        expect(format.duration, 'format.duration').toBe((4 * 1152 - 576 - 1315) / 44100);
      });
    }
  });
});
