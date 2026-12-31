import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { fromBuffer, fromStream } from 'strtok3';
import { MetadataCollector } from '../lib/common/MetadataCollector.js';
import type { IFormat } from '../lib/index.js';
import * as mm from '../lib/index.js';
import { AdtsFrameHeader } from '../lib/mpeg/AdtsFrameHeader.js';
import { MpegParser } from '../lib/mpeg/MpegParser.js';
import { Parsers } from './helpers/metadata-parsers.js';
import { readSample, sampleFile, samplePath } from './helpers/util.js';

const aacSamplePath = path.join(samplePath, 'aac');

describe('Parse ADTS/AAC', () => {
  it('returns live ADTS metadata without waiting for duration or EOF', async () => {
    const data = await readFile(path.join(aacSamplePath, 'short-final-frame.aac'));
    const stream = new PassThrough();
    stream.write(data);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const { format } = await Promise.race([
        mm.parseStream(stream, 'audio/aac', { duration: false, skipPostHeaders: true }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Parser waited for live audio EOF')), 1000);
        })
      ]);
      expect(format.audioCodec?.name).toBe('aac');
      expect(format.sampleRate).toBe(44100);
      expect(format.duration).toBeUndefined();
      expect(stream.readableEnded).toBe(false);
    } finally {
      clearTimeout(timer);
      stream.destroy();
    }
  });

  describe('program configuration element', () => {
    // Two frames written by FFmpeg, of which only the first one has the element
    const fixture = 'aac/adts-2.1-pce.aac';
    const readFrames = async () => {
      const data = await readSample(fixture);
      return { withPce: data.subarray(0, 28), withoutPce: data.subarray(28) };
    };

    for (const parser of Parsers) {
      it(`reads the channel count from a 2.1 AAC stream (${parser.description})`, async () => {
        const { format, tracks } = await parser.parse(sampleFile(fixture), 'audio/aac', { duration: true });
        expect(format.numberOfChannels).toBe(3);
        expect(tracks[0].audio?.channels).toBe(3);
        expect(format.numberOfSamples).toBe(2 * 1024);
      });
    }

    it.each([1, 4])('finds the first element after %i frames without one', async frames => {
      const { withPce, withoutPce } = await readFrames();
      const data = Buffer.concat([...new Array<Uint8Array>(frames).fill(withoutPce), withPce, withoutPce]);
      const { format } = await mm.parseBuffer(data, 'audio/aac', { duration: true });
      expect(format.numberOfChannels).toBe(3);
      expect(format.numberOfSamples).toBe((frames + 2) * 1024);
    });

    it('leaves the channel count unknown when the comment of the element runs past the frame', async () => {
      const { withPce, withoutPce } = await readFrames();
      const truncated = Uint8Array.from(withPce.subarray(0, 14));
      truncated[4] = 14 >> 3; // aac_frame_length
      truncated[5] = ((14 & 7) << 5) | (truncated[5] & 31);
      const data = Buffer.concat([truncated, withoutPce]);
      const { format, tracks } = await mm.parseBuffer(data, 'audio/aac', { duration: true });
      expect(format.numberOfChannels).toBeUndefined();
      expect(tracks[0].audio?.channels).toBeUndefined();
      expect(format.numberOfSamples).toBe(2 * 1024);
    });

    it('does not use the element of an incomplete last frame', async () => {
      const { withPce, withoutPce } = await readFrames();
      const data = Buffer.concat([withoutPce, withPce.subarray(0, -1)]);
      const { format } = await mm.parseBuffer(data, 'audio/aac', { duration: true });
      expect(format.numberOfChannels).toBeUndefined();
      expect(format.numberOfSamples).toBe(1024);
    });
  });

  describe('complete final frames', () => {
    const filename = path.join(aacSamplePath, 'short-final-frame.aac');
    for (const parser of Parsers) {
      it(`counts the 12-byte final frame (${parser.description})`, async () => {
        const { format, common } = await parser.parse(filename, 'audio/aac', { duration: true });
        expect(common.title).toBe('ADTS short final frame');
        expect(format.numberOfSamples).toBe(88 * 1024);
        expect(format.duration).toBe((88 * 1024) / 44100);
      });
    }
    for (const source of ['buffer', 'stream', 'advertised stream']) {
      for (let missing = 1; missing <= 12; ++missing) {
        it(`excludes an incomplete or absent final frame, missing ${missing} bytes (${source})`, async () => {
          const file = await readFile(filename);
          const data = file.subarray(0, file.length - missing);
          const { format } =
            source === 'buffer'
              ? await mm.parseBuffer(data, 'audio/aac', { duration: true })
              : await mm.parseStream(
                  Readable.from([data], { objectMode: false }),
                  {
                    mimeType: 'audio/aac',
                    size: source === 'advertised stream' ? file.length : undefined
                  },
                  { duration: true }
                );
          expect(format.numberOfSamples).toBe(87 * 1024);
          expect(format.duration).toBe((87 * 1024) / 44100);
        });
      }
    }
    it('keeps the complete-frame sample rate for a differing partial final frame', async () => {
      const file = await readFile(filename);
      const data = Buffer.from(file.subarray(0, file.length - 1));
      const partialFrame = data.length - 11;
      // Move the truncated final frame to 48 kHz; only complete frames may set the rate.
      data[partialFrame + 2] = (data[partialFrame + 2] & 0xc3) | (3 << 2);
      const { format } = await mm.parseBuffer(data, 'audio/aac', { duration: true });
      expect(format.sampleRate).toBe(44100);
      expect(format.numberOfSamples).toBe(87 * 1024);
      expect(format.duration).toBe((87 * 1024) / 44100);
    });
    it('retains the default three-frame fast path', async () => {
      const { format } = await mm.parseFile(filename);
      expect(format.duration).toBeUndefined();
      expect(format.audioCodec?.profile).toBe('LC');
    });
    for (const frames of [1, 2, 3]) {
      it(`provides duration for a short ${frames}-frame clip`, async () => {
        const file = await readFile(filename);
        let end = 10 + file[9];
        for (let i = 0; i < frames; i++) {
          end += ((file[end + 3] & 3) << 11) | (file[end + 4] << 3) | (file[end + 5] >> 5);
        }
        const { format } = await mm.parseBuffer(file.subarray(0, end), 'audio/aac', { duration: true });
        expect(format.numberOfSamples).toBe(frames * 1024);
        expect(format.duration).toBe((frames * 1024) / 44100);
      });
    }
    it('retains an ADTS sync byte across the lookahead boundary', async () => {
      const file = await readFile(filename);
      const tagEnd = 10 + file[9];
      const data = Buffer.concat([file.subarray(0, tagEnd), Buffer.alloc(1023), file.subarray(tagEnd)]);
      const { format } = await mm.parseBuffer(data, 'audio/aac', { duration: true });
      expect(format.numberOfSamples).toBe(88 * 1024);
    });
    it('counts the frames of a long stream in lookaheads, not one read per frame', async () => {
      const file = await readFile(filename);
      const audio = file.subarray(10 + file[9]);
      const copies = 40;
      const data = Buffer.concat(Array.from({ length: copies }, () => audio));
      const tokenizer = fromBuffer(data);
      let reads = 0;
      for (const method of ['readBuffer', 'peekBuffer'] as const) {
        const read = tokenizer[method].bind(tokenizer);
        tokenizer[method] = async (buffer, options) => {
          ++reads;
          return read(buffer, options);
        };
      }
      const metadata = new MetadataCollector();
      await new MpegParser(metadata, tokenizer, { duration: true }).parseAudioData();
      expect(metadata.format.numberOfSamples).toBe(copies * 88 * 1024);
      expect(metadata.format.sampleRate).toBe(44100);
      expect(reads, 'reads').toBeLessThan((copies * 88) / 10);
    });
    for (const source of ['buffer', 'stream']) {
      it(`excludes a partial frame reported by a custom ${source} tokenizer`, async () => {
        const file = await readFile(filename);
        const data = file.subarray(10 + file[9], file.length - 1);
        const tokenizer =
          source === 'buffer' ? fromBuffer(data) : await fromStream(Readable.from([data], { objectMode: false }));
        if (source === 'buffer') {
          tokenizer.fileInfo.size = data.length + 1;
          const read = tokenizer.readBuffer.bind(tokenizer);
          tokenizer.readBuffer = async (buffer, options) =>
            options?.position === data.length ? 0 : read(buffer, options);
        } else {
          const ignore = tokenizer.ignore.bind(tokenizer);
          tokenizer.ignore = async length => (tokenizer.position + length > data.length ? 0 : ignore(length));
        }
        const close = tokenizer.close.bind(tokenizer);
        tokenizer.close = async () => expect.fail('parser must not close a caller-owned tokenizer');
        try {
          const metadata = new MetadataCollector();
          await new MpegParser(metadata, tokenizer, { duration: true }).parseAudioData();
          expect(metadata.format.numberOfSamples).toBe(87 * 1024);
        } finally {
          await close();
        }
      });
    }
    for (const [length, crc] of [
      [0, false],
      [6, false],
      [7, false],
      [8, true],
      [9, true]
    ] as const) {
      it(`rejects frame length ${length} smaller than its ${crc ? 'CRC' : 'unprotected'} header`, async () => {
        const file = await readFile(filename);
        const data = Buffer.from(file);
        const offset = 10 + data[9];
        data[offset + 1] = crc ? 0xf0 : 0xf1;
        data[offset + 3] &= 0xfc;
        data[offset + 4] = length >> 3;
        data[offset + 5] = (data[offset + 5] & 31) | ((length & 7) << 5);
        await expect(mm.parseBuffer(data, 'audio/aac', { duration: true })).rejects.toThrowError(
          `Invalid ADTS frame length: ${length}`
        );
      });
    }
  });
  describe('frame boundaries within a lookahead', () => {
    // One 48 kHz stereo AAC-LC frame of silence generated by FFmpeg.
    const frame = Buffer.from('fff14c8001bffc211004608c1c', 'hex');
    // The parser reads four frames individually before counting the next frames in a batch.
    const prefix = Buffer.concat(new Array<Buffer>(6).fill(frame));

    it('honours a change to 44.1 kHz after several complete frames', async () => {
      const last = Buffer.from(frame);
      last[2] = 0x50;
      const { format } = await mm.parseBuffer(Buffer.concat([prefix, last]), 'audio/aac', { duration: true });
      expect(format.sampleRate).toBe(44100);
      expect(format.numberOfSamples).toBe(7 * 1024);
    });

    it('excludes a truncated frame with the high bits of the length set', async () => {
      const last = Buffer.from(frame);
      last[3] |= 1; // 2061 bytes declared, only 13 available
      const { format } = await mm.parseBuffer(Buffer.concat([prefix, last]), 'audio/aac', { duration: true });
      expect(format.numberOfSamples).toBe(6 * 1024);
    });

    it('rejects a protected frame containing only its nine-byte header', async () => {
      const last = Buffer.from('fff04c80013ffc0000', 'hex');
      await expect(mm.parseBuffer(Buffer.concat([prefix, last]), 'audio/aac', { duration: true })).rejects.toThrowError(
        'Invalid ADTS frame length: 9'
      );
    });
  });
  describe('trailing ID3v1 tags', () => {
    const id3v1File = path.join(aacSamplePath, 'id3v1.aac');
    const id3v23File = path.join(aacSamplePath, 'id3v23-mpeg2.aac');

    for (const parser of Parsers) {
      it(`exposes an ID3v1-only tag after a duration scan (${parser.description})`, async () => {
        const { format, common, native } = await parser.parse(id3v1File, 'audio/aac', {
          duration: true
        });
        expect(format.tagTypes).toStrictEqual(['ID3v1']);
        expect(format.numberOfSamples).toBe(14 * 1024);
        expect(common.title).toBe('ADTS ID3v1 title');
        expect(common.artist).toBe('ADTS ID3v1 artist');
        expect(common.album).toBe('ADTS ID3v1 album');
        expect(common.comments).toStrictEqual([{ text: 'ID3v1 comment' }]);
        expect(common.year).toBe(2026);
        expect(common.trackNumber).toBe(5);
        expect(common.genres, 'an unknown ID3v1 genre must stay undefined').toBeUndefined();
        expect(native.ID3v1).toBeDefined();
      });

      it(`keeps the ID3v1 tag after a leading ID3v2.3 duration scan (${parser.description})`, async () => {
        const { format, common, native } = await parser.parse(id3v23File, 'audio/aac', {
          duration: true
        });
        expect(format.tagTypes).toStrictEqual(['ID3v2.3', 'ID3v1']);
        expect(common.title).toBe('Legacy AAC title');
        expect(common.comments).toStrictEqual([{ text: 'Legacy side tag' }]);
        expect(common.trackNumber).toStrictEqual(3);
        expect(native.ID3v1).toStrictEqual([
          { id: 'title', value: 'Legacy AAC title' },
          { id: 'artist', value: 'AAC writer fixture' },
          { id: 'album', value: 'Writer round-trip' },
          { id: 'comment', value: 'Legacy side tag' },
          { id: 'track', value: 3 },
          { id: 'year', value: '2026' }
        ]);
      });
    }
  });

  it('treats reserved sampling-frequency indices as unknown', () => {
    for (const thirdByte of [0x74, 0x78, 0x7c]) {
      const header = new AdtsFrameHeader(Uint8Array.of(0xff, 0xf1, thirdByte, 0x80));
      expect(header.samplingRate).toBeNull();
    }
  });

  function checkFormat(
    format: IFormat,
    dataFormat: string,
    codec: string,
    profile: string,
    sampleRate: number,
    channels: number,
    bitrate: number,
    samples: number
  ) {
    expect(format.container, 'format.container').toBe(dataFormat);
    expect(format.audioCodec?.name, 'format.audioCodec.name').toBe(codec);
    expect(format.audioCodec?.profile, 'format.audioCodec.profile').toBe(profile);
    expect(format.lossless, 'format.lossless').toBe(false);
    expect(format.sampleRate, 'format.sampleRate').toBe(sampleRate);
    expect(format.numberOfChannels, 'format.numberOfChannels').toBe(channels);
    expect(format.bitrate!, 'format.bitrate').closeTo(bitrate, 500);
    expect(format.numberOfSamples, `format.numberOfSamples = ${samples} samples`).toBe(samples);
    expect(format.duration!, 'format.duration').closeTo(samples / sampleRate, 0.1);
    expect(format.hasAudio, 'format.hasAudio').toBe(true);
    expect(format.hasVideo, 'format.hasVideo').toBe(false);
  }

  describe('parse: adts-mpeg4.aac AAC-LC, 16.0 kHz, 2 channels, 3 kBit', () => {
    for (const parser of Parsers) {
      it(parser.description, async () => {
        const { format } = await parser.parse(path.join(aacSamplePath, 'adts-mpeg4.aac'), 'audio/aac', {
          duration: true
        });
        checkFormat(format, 'ADTS/MPEG-4', 'aac', 'LC', 16000, 1, 20399, 257024);
      });
    }
  });

  describe('parse: adts-mpeg4-2.aac: AAC-LC, 44.1 kHz, 2 channels', () => {
    for (const parser of Parsers) {
      it(parser.description, async () => {
        const { format } = await parser.parse(path.join(aacSamplePath, 'adts-mpeg4-2.aac'), 'audio/aac', {
          duration: true
        });
        checkFormat(format, 'ADTS/MPEG-4', 'aac', 'LC', 44100, 2, 128000, 14336);
      });
    }
  });

  describe('parse: adts-sf-escape.aac: explicit sampling-frequency index (15)', () => {
    // When the ADTS sampling-frequency index is the escape value (15), the rate is
    // not encoded in the fixed header and cannot be derived from the lookup table.
    // It must surface as an unknown rate, never as a bogus negative value that
    // propagates into a negative bitrate (issue #2644).
    for (const parser of Parsers) {
      it(parser.description, async () => {
        const { format } = await parser.parse(path.join(aacSamplePath, 'adts-sf-escape.aac'), 'audio/aac', {
          duration: true
        });
        expect(format.container, 'format.container').toBe('ADTS/MPEG-4');
        expect(format.audioCodec?.name, 'format.audioCodec.name').toBe('aac');
        expect(format.sampleRate, 'format.sampleRate should be unknown').toBeUndefined();
        expect(format.bitrate, 'format.bitrate cannot be calculated without a sampling rate').toBeUndefined();
      });
    }
  });
});

describe('ADTS/AAC after junk which holds an MPEG frame header', () => {
  it('does not take the version of MPEG for the profile of AAC', async () => {
    const aac = await readFile(path.join(samplePath, 'aac', 'adts-mpeg4.aac'));
    // MPEG-1 Layer III, 128 kb/s, 44.1 kHz: a frame of 417 bytes
    const falseFrame = Buffer.alloc(417);
    falseFrame.set([0xff, 0xfb, 0x90, 0x00]);
    const { format } = await mm.parseBuffer(Buffer.concat([falseFrame, aac]), 'audio/aac');
    expect(format.audioCodec).toEqual({ name: 'aac', profile: 'LC' });
    expect(mm.getCodecDisplayName(format.audioCodec)).toBe('AAC LC');
  });
});

describe('ADTS/AAC after a false frame and a sync which is rejected', () => {
  it('has the profile of the frames which follow', async () => {
    const aac = await readFile(path.join(samplePath, 'aac', 'adts-mpeg4.aac'));
    // The first frame of the file, with the profile changed from LC to Main
    const frameLength = ((aac[3] & 3) << 11) | (aac[4] << 3) | (aac[5] >> 5);
    const falseFrame = Buffer.from(aac.subarray(0, frameLength));
    falseFrame[2] &= 0x3f;
    const junk = Buffer.from([0xff, 0xe0, 0, 0, 0xff, 0xe0, 0, 0]);
    const { format } = await mm.parseBuffer(Buffer.concat([falseFrame, junk, aac]), 'audio/aac');
    expect(format.audioCodec).toEqual({ name: 'aac', profile: 'LC' });
  });
});
