import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { EndOfStreamError, fromBuffer, fromFile, fromStream } from 'strtok3';
import { StringType, UINT32_BE } from 'token-types';
import { MetadataCollector } from '../lib/common/MetadataCollector.js';
import * as mm from '../lib/index.js';
import { MpegFrameHeader } from '../lib/mpeg/MpegFrameHeader.js';
import { MpegFrameReader } from '../lib/mpeg/MpegFrameReader.js';
import { MpegParser } from '../lib/mpeg/MpegParser.js';
import { readXingHeader } from '../lib/mpeg/XingTag.js';

function makeFrame(version = 0xfb, mode = 0, bitrate = 0x90): Buffer {
  const prefix = Buffer.from([0xff, version, bitrate, mode]);
  const header = new MpegFrameHeader(prefix);
  const frame = Buffer.alloc(header.frameSize);
  frame.set(prefix);
  return frame;
}

function makeXing(flags: number): Buffer {
  const parts = [Buffer.alloc(4)];
  parts[0].writeUInt32BE(flags);
  if (flags & 1) {
    const frames = Buffer.alloc(4);
    frames.writeUInt32BE(123);
    parts.push(frames);
  }
  if (flags & 2) {
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32BE(41700);
    parts.push(bytes);
  }
  if (flags & 4) {
    parts.push(Buffer.from(Array.from({ length: 100 }, (_, i) => i)));
  }
  if (flags & 8) {
    const scale = Buffer.alloc(4);
    scale.writeUInt32BE(70);
    parts.push(scale);
  }
  const extended = Buffer.alloc(27);
  extended.writeUInt32BE(2 ** 22, 2);
  extended.writeUInt16BE(0x2c44, 6); // Radio replay gain, +6.8 dB.
  extended.writeUInt16BE(0x2c44, 8); // Album replay gain, +6.8 dB.
  extended.writeUInt32BE(123000, 20);
  parts.push(Buffer.from('LAME3.99r'), extended);
  return Buffer.concat(parts);
}

const sources = ['buffer', 'sized stream', 'unknown-size stream', 'web stream'] as const;
async function parse(data: Buffer, source: (typeof sources)[number]) {
  if (source === 'buffer') {
    return mm.parseBuffer(data, 'audio/mpeg', { duration: true, estimateDuration: false });
  }
  // Split transport chunks independently of both frame and lookahead boundaries.
  const chunks = Array.from({ length: Math.ceil(data.length / 73) }, (_, i) => data.subarray(i * 73, (i + 1) * 73));
  if (source === 'web stream') {
    return mm.parseWebStream(
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of chunks) {
            controller.enqueue(chunk);
          }
          controller.close();
        }
      }),
      { mimeType: 'audio/mpeg', size: data.length },
      { duration: true, estimateDuration: false }
    );
  }
  return mm.parseStream(
    Readable.from(chunks, { objectMode: false }),
    { mimeType: 'audio/mpeg', size: source === 'sized stream' ? data.length : undefined },
    { duration: true, estimateDuration: false }
  );
}

describe('MPEG lookahead regressions', () => {
  for (const offset of [0, 900, 963, 1000, 1021, 1022, 1023, 1024, 2047]) {
    for (const source of sources) {
      it(`preserves headers and frame counts at offset ${offset} (${source})`, async () => {
        const frame = makeFrame();
        const data = Buffer.concat([Buffer.alloc(offset), ...new Array(8).fill(frame)]);
        const metadata = await parse(data, source);
        expect(metadata.format.codec).toBe('MPEG 1 Layer 3');
        expect(metadata.format.numberOfSamples).toBe(8 * 1152);
        expect(metadata.format.duration).toBe((8 * 1152) / 44100);
        expect(metadata.quality.warnings).toStrictEqual([]);
      });
    }
  }

  for (const version of [0xfb, 0xfa, 0xf3, 0xf2, 0xe3, 0xe2]) {
    for (const mode of [0, 0xc0]) {
      it(`preserves Info duration and CRC/side-info offsets (${version.toString(16)}, ${mode})`, async () => {
        const frame = makeFrame(version, mode);
        const header = new MpegFrameHeader(frame);
        frame.write('Info', 4 + header.sideInfoLength);
        makeXing(3).copy(frame, 8 + header.sideInfoLength);
        // The first CRC is inside side information; later CRCs precede it.
        const data = Buffer.concat(new Array(6).fill(frame));
        for (const source of ['buffer', 'unknown-size stream'] as const) {
          const metadata = await parse(data, source);
          expect(metadata.format.duration).toBe((123 * header.samplesPerFrame) / header.samplingRate);
          expect(metadata.format.tool).toBe('LAME 3.99r');
          expect(metadata.format.trackGain).toBe(6.8);
          expect(metadata.format.albumGain).toBe(6.8);
          expect(metadata.format.trackPeakLevel).toBe(0.5);
          expect(metadata.format.numberOfChannels).toBe(header.numberOfChannels);
          expect(metadata.quality.warnings).toStrictEqual([]);
        }
      });
    }
  }

  for (const source of sources) {
    it(`counts short final frames and excludes a truncated different-bitrate frame (${source})`, async () => {
      const full = makeFrame();
      const short = makeFrame(0xfb, 0, 0x10);
      const partial = makeFrame(0xfb, 0, 0xa0).subarray(0, 200);
      const data = Buffer.concat([...new Array(6).fill(full), short, partial]);
      const { format } = await parse(data, source);
      expect(format.numberOfSamples).toBe(7 * 1152);
      expect(format.duration).toBe((7 * 1152) / 44100);
      expect(format.bitrate).toBe(((data.length - partial.length) * 8) / format.duration!);
      expect(format.codecProfile).toBe('VBR');
    });
  }

  for (const tagged of [false, true]) {
    it(`reuses trailer discovery with duration enabled (ID3v1 ${tagged ? 'present' : 'absent'})`, async () => {
      const frame = makeFrame();
      frame.write('Info', 36);
      makeXing(3).copy(frame, 40);
      const audio = Buffer.concat(new Array<Buffer>(20).fill(frame));
      const tag = Buffer.alloc(128);
      tag.write('TAGTrailer title');
      const data = tagged ? Buffer.concat([audio, tag]) : audio;
      const tokenizer = fromBuffer(data, { fileInfo: { mimeType: 'audio/mpeg' } });
      const peek = tokenizer.peekBuffer.bind(tokenizer);
      const tailReads: number[] = [];
      tokenizer.peekBuffer = (buffer, options) => {
        const position = options?.position ?? tokenizer.position;
        if (position >= data.length - 160) {
          tailReads.push(position - data.length);
        }
        return peek(buffer, options);
      };

      const { format, common } = await mm.parseFromTokenizer(tokenizer, { duration: true, includePostHeaders: true });
      expect(format.duration).toBe((123 * 1152) / 44100);
      expect(common.title).toBe(tagged ? 'Trailer title' : undefined);
      expect(tailReads).toStrictEqual(tagged ? [-160, -128] : [-160]);
      expect(tokenizer.position).toBe(data.length);
    });
  }

  it('counts the frames of a full scan per lookahead, not per frame', async () => {
    // Alternate two bitrates: no Info header and not constant, so every frame has to be counted.
    const frames = Array.from({ length: 4000 }, (_, index) => makeFrame(0xfb, 0, index % 2 ? 0x90 : 0xa0));
    const tokenizer = fromBuffer(Buffer.concat(frames));
    let calls = 0;
    for (const method of ['peekBuffer', 'readBuffer', 'ignore'] as const) {
      const original = tokenizer[method].bind(tokenizer) as (...args: unknown[]) => unknown;
      (tokenizer as unknown as Record<string, unknown>)[method] = (...args: unknown[]) => {
        ++calls;
        return original(...args);
      };
    }
    const { format } = await mm.parseFromTokenizer(tokenizer, { duration: true, estimateDuration: false });
    expect(format.numberOfSamples).toBe(frames.length * 1152);
    expect(calls).toBeLessThan(frames.length / 10);
  });

  it('counts only the frames a short ignore has consumed', async () => {
    const frames = Array.from({ length: 4000 }, (_, index) => makeFrame(0xfb, 0, index % 2 ? 0x90 : 0xa0));
    const tokenizer = fromBuffer(Buffer.concat(frames));
    const ignore = tokenizer.ignore.bind(tokenizer);
    // The source gives out within the eighth frame, although the lookahead showed more.
    const consumed = frames[4].length + frames[5].length + frames[6].length + 100;
    tokenizer.ignore = length => ignore(length > 10000 ? consumed : length);
    const { format } = await mm.parseFromTokenizer(tokenizer, { duration: true, estimateDuration: false });
    expect(format.numberOfSamples).toBe(7 * 1152);
  });

  for (const source of ['sized stream', 'unknown-size stream'] as const) {
    it(`finds ID3v1 behind an incomplete frame when the last lookahead is full (${source})`, async () => {
      const footer = Buffer.alloc(128);
      footer.write('TAG');
      // After four frames, the remaining 1024 bytes exactly fill the lookahead of a stream.
      const data = Buffer.concat([
        ...Array.from({ length: 6 }, () => makeFrame()),
        makeFrame(0xfb, 0, 0x10).subarray(0, 62),
        footer
      ]);
      const { format } = await parse(data, source);
      expect(format.numberOfSamples).toBe(6 * 1152);
    });
  }

  it('does not derive a duration from the file size when the bitrate changes after four frames', async () => {
    // No Xing or Info header, and a quiet start: the first frames share a bitrate.
    const quiet = Array.from({ length: 12 }, () => makeFrame(0xfb, 0, 0x10));
    const loud = Array.from({ length: 200 }, () => makeFrame(0xfb, 0, 0xe0));
    const vbr = await mm.parseBuffer(Buffer.concat([...quiet, ...loud]), 'audio/mpeg');
    expect(vbr.format.codecProfile).toBe('VBR');
    expect(vbr.format.duration).toBeUndefined();

    const cbr = await mm.parseBuffer(Buffer.concat([...loud, ...loud]), 'audio/mpeg');
    expect(cbr.format.codecProfile).toBe('CBR');
    expect(cbr.format.duration).toBe((400 * 1152) / 44100);
  });

  it.each([3, 400])('gives the average bitrate when the first of %i frames have different bitrates', async count => {
    const data = Buffer.concat(
      Array.from({ length: count }, (_, index) => makeFrame(0xfb, 0, index % 2 === 0 ? 0xe0 : 0x50))
    );
    const { format } = await mm.parseBuffer(data, 'audio/mpeg', { duration: true, estimateDuration: false });
    expect(format.codecProfile).toBe('VBR');
    expect(format.duration).toBe((count * 1152) / 44100);
    expect(format.bitrate!).closeTo((data.length * 8) / format.duration!, 0.001);
  });

  it('keeps the bitrate of a short stream when the incomplete last frame has another one', async () => {
    const data = Buffer.concat([makeFrame(), makeFrame(), makeFrame(0xfb, 0, 0xe0).subarray(0, 200)]);
    const { format } = await mm.parseBuffer(data, 'audio/mpeg', { duration: true, estimateDuration: false });
    expect(format.numberOfSamples).toBe(2 * 1152);
    expect(format.bitrate).toBe(128000);
    expect(format.codecProfile).toBeUndefined();
  });

  describe('after a re-sync at an invalid frame header', () => {
    const invalid = Buffer.alloc(50);
    invalid.set([0xff, 0xfb, 0xf0]);

    it.each([{}, { duration: true, estimateDuration: false }])(
      'does not take the bitrate of a discarded frame into account (%j)',
      async options => {
        const data = Buffer.concat([makeFrame(0xfb, 0, 0xe0), invalid, makeFrame(), makeFrame()]);
        const { format } = await mm.parseBuffer(data, 'audio/mpeg', options);
        expect(format.numberOfSamples).toBe(2 * 1152);
        expect(format.bitrate).toBe(128000);
        expect(format.codecProfile).toBeUndefined();
      }
    );

    it.each([
      ['the number of frames', 1],
      ['the number of frames and bytes, which gives the duration', 3]
    ])('gives the average bitrate of the stream with a Xing header which follows, with %s', async (_fields, flags) => {
      const header = makeFrame();
      const frames = new Array<Buffer>(99).fill(makeFrame(0xfb, 0, 0xe0));
      header.write('Xing', 36);
      header.writeUInt32BE(flags, 40);
      header.writeUInt32BE(100, 44);
      if (flags & 2) {
        header.writeUInt32BE(header.length + Buffer.concat(frames).length, 48);
      }
      const stream = [header, ...frames];
      // The frames which are discarded were counted, to calculate the duration
      const discarded = (flags & 2 ? [0x90, 0x90, 0x90, 0x90, 0x90] : [0x90, 0xe0, 0x50, 0x90, 0xe0]).map(bitrate =>
        makeFrame(0xfb, 0, bitrate)
      );
      const { format } = await mm.parseBuffer(Buffer.concat([...discarded, invalid, ...stream]), 'audio/mpeg', {
        duration: true,
        estimateDuration: false
      });
      expect(format.duration).toBe((100 * 1152) / 44100);
      expect(format.bitrate!).closeTo((Buffer.concat(stream).length * 8) / format.duration!, 0.001);
    });
  });

  it('does not count a trailing APEv2 tag as audio', async () => {
    const frames = Array.from({ length: 100 }, (_, index) => makeFrame(0xfb, 0, index % 2 === 0 ? 0xe0 : 0x50));
    const audio = Buffer.concat(frames);
    const tagged = Buffer.concat([audio, Buffer.from('APETAGEX'), Buffer.alloc(50000)]);
    const { format } = await mm.parseBuffer(tagged, 'audio/mpeg', { duration: true, estimateDuration: false });
    expect(format.bitrate).toBe((audio.length * 8) / format.duration!);
  });

  it('counts MPEG frames from a lookahead after a frame which reads as ADTS', async () => {
    // An ADTS header of a frame of 64 bytes: AAC LC, 44.1 kHz, stereo
    const adts = Buffer.alloc(64);
    adts.set([0xff, 0xf1, 0x50, 0x80, 64 >> 3, ((64 & 7) << 5) | 0x1f, 0xfc]);
    const count = 2000;
    const frame = makeFrame(0xfb, 0, 0xe0);
    const stream = Buffer.concat([adts, Buffer.alloc(100), ...Array.from({ length: count }, () => frame)]);
    const tokenizer = fromBuffer(stream);
    let reads = 0;
    for (const method of ['peekBuffer', 'readBuffer'] as const) {
      const original = tokenizer[method].bind(tokenizer);
      tokenizer[method] = (buffer, options) => {
        ++reads;
        return original(buffer, options);
      };
    }
    const { format } = await mm.parseFromTokenizer(tokenizer, { duration: true, estimateDuration: false });
    // The frame which reads as ADTS is counted as a frame
    expect(format.numberOfSamples).toBe((count + 1) * 1152);
    // Not a read for each frame
    expect(reads).toBeLessThan(100);
  });

  describe('estimateCbrDuration', () => {
    // Junk between the frames counts towards the estimate from the file size, not towards the frame count.
    const frames = Array.from({ length: 400 }, () => makeFrame(0xfb, 0, 0xe0));
    const cbr = Buffer.concat([...frames.slice(0, 200), Buffer.alloc(frames[0].length * 10), ...frames.slice(200)]);
    const options = { duration: true, estimateDuration: false, estimateCbrDuration: true };

    it('estimates the duration of a constant bitrate stream from the file size, without counting all frames', async () => {
      const counted = await mm.parseBuffer(cbr, 'audio/mpeg', { duration: true, estimateDuration: false });
      expect(counted.format.duration).toBe((400 * 1152) / 44100);

      const tokenizer = fromBuffer(cbr);
      let calls = 0;
      for (const method of ['peekBuffer', 'readBuffer', 'ignore'] as const) {
        const original = tokenizer[method].bind(tokenizer) as (...args: unknown[]) => unknown;
        (tokenizer as unknown as Record<string, unknown>)[method] = (...args: unknown[]) => {
          ++calls;
          return original(...args);
        };
      }
      const { format } = await mm.parseFromTokenizer(tokenizer, options);
      const estimated = await mm.parseBuffer(cbr, 'audio/mpeg');
      expect(format.codecProfile).toBe('CBR');
      expect(format.duration).toBe(estimated.format.duration);
      expect(format.duration).toBe((410 * 1152) / 44100);
      expect(calls).toBeLessThan(40);
    });

    it('counts all frames when the bitrate changes within the lookahead', async () => {
      const quiet = Array.from({ length: 12 }, () => makeFrame(0xfb, 0, 0x10));
      const { format } = await mm.parseBuffer(Buffer.concat([...quiet, ...frames]), 'audio/mpeg', options);
      expect(format.codecProfile).toBe('VBR');
      expect(format.numberOfSamples).toBe(412 * 1152);
    });

    it('counts all frames when only the fourth frame has a different bitrate', async () => {
      const mixed = [...frames];
      mixed[3] = makeFrame(0xfb, 0, 0x10);
      const { format } = await mm.parseBuffer(Buffer.concat(mixed), 'audio/mpeg', options);
      expect(format.codecProfile).toBe('VBR');
      expect(format.numberOfSamples).toBe(400 * 1152);
    });

    it('counts all frames of a stream of unknown size, as there is no size to estimate from', async () => {
      const { format } = await mm.parseStream(Readable.from([cbr], { objectMode: false }), 'audio/mpeg', options);
      expect(format.duration).toBe((400 * 1152) / 44100);
    });

    it('estimates the duration when the stream is re-synced after counting had started', async () => {
      const quiet = Array.from({ length: 8 }, (_, index) => makeFrame(0xfb, 0, index === 3 ? 0xe0 : 0x10));
      const junk = Buffer.alloc(frames[0].length, 0xff);
      const resynced = Buffer.concat([...quiet, junk, ...frames]);
      const counted = await mm.parseBuffer(resynced, 'audio/mpeg', { duration: true, estimateDuration: false });
      expect(counted.format.duration).toBeDefined();
      const { format } = await mm.parseBuffer(resynced, 'audio/mpeg', options);
      expect(format.codecProfile).toBe('CBR');
      expect(format.duration).toBe((400 * 1152) / 44100);
    });

    it('changes nothing without the duration option', async () => {
      const without = await mm.parseBuffer(cbr, 'audio/mpeg', { estimateCbrDuration: true });
      const estimated = await mm.parseBuffer(cbr, 'audio/mpeg');
      expect(without.format).toStrictEqual(estimated.format);
    });
  });

  describe('estimateVbrDuration', () => {
    const options = { duration: true, estimateDuration: false, estimateVbrDuration: true };
    const quiet = makeFrame(0xfb, 0, 0x10);
    const loud = makeFrame(0xfb, 0, 0xe0);
    // A quiet intro, followed by music of which the bitrate varies
    const vbr = [
      ...new Array<Buffer>(400).fill(quiet),
      ...Array.from({ length: 6000 }, (_, index) => (index % 3 === 0 ? makeFrame() : loud))
    ];
    const duration = (vbr.length * 1152) / 44100;

    async function parseCounted(data: Buffer, parseOptions: mm.IOptions) {
      const tokenizer = fromBuffer(data);
      let bytes = 0;
      for (const method of ['peekBuffer', 'readBuffer'] as const) {
        const original = tokenizer[method].bind(tokenizer);
        tokenizer[method] = async (buffer, readOptions) => {
          const count = await original(buffer, readOptions);
          bytes += count;
          return count;
        };
      }
      const { format } = await mm.parseFromTokenizer(tokenizer, parseOptions);
      return { format, bytes };
    }

    it('estimates the duration from samples spread over the file', async () => {
      const data = Buffer.concat(vbr);
      const { format, bytes } = await parseCounted(data, options);
      expect(format.codecProfile).toBe('VBR');
      expect(format.duration).not.toBe(duration);
      expect(Math.abs((format.duration as number) / duration - 1)).toBeLessThan(0.1);
      expect(format.numberOfSamples).toBe(Math.round((format.duration as number) * 44100));
      expect(format.bitrate).toBeCloseTo((data.length * 8) / (format.duration as number), 6);
      expect(bytes).toBeLessThan(data.length / 8);
    });

    it('leaves an ID3v1 tag out of the estimate', async () => {
      const data = Buffer.concat(vbr);
      const tag = Buffer.alloc(128);
      tag.write('TAG');
      const { format } = await mm.parseBuffer(Buffer.concat([data, tag]), 'audio/mpeg', options);
      const untagged = await mm.parseBuffer(data, 'audio/mpeg', options);
      expect(format.duration).toBe(untagged.format.duration);
      expect(format.bitrate).toBe(untagged.format.bitrate);
    });

    it('leaves an APEv2 tag out of the estimate', async () => {
      const data = Buffer.concat(vbr);
      // One binary item, such as a cover, of a size which would add a fifth to the estimate
      const value = Buffer.alloc(Math.floor(data.length / 5));
      const item = Buffer.concat([Buffer.alloc(8), Buffer.from('Cover Art (Front)\0'), value]);
      item.writeUInt32LE(value.length);
      item.writeUInt32LE(1 << 1, 4);
      const footer = Buffer.alloc(32);
      footer.write('APETAGEX');
      footer.writeUInt32LE(2000, 8);
      footer.writeUInt32LE(item.length + footer.length, 12);
      footer.writeUInt32LE(1, 16);
      const tagged = await mm.parseBuffer(Buffer.concat([data, item, footer]), 'audio/mpeg', options);
      const untagged = await mm.parseBuffer(data, 'audio/mpeg', options);
      expect(tagged.native.APEv2).toHaveLength(1);
      expect(tagged.format.duration).toBe(untagged.format.duration);
      expect(tagged.format.bitrate).toBe(untagged.format.bitrate);
    });

    it('estimates the duration by default', async () => {
      const data = Buffer.concat(vbr);
      const byDefault = await parseCounted(data, { duration: true });
      expect(byDefault).toStrictEqual(await parseCounted(data, { duration: true, estimateDuration: true }));
      expect(byDefault.bytes).toBeLessThan(data.length / 8);
    });

    it('counts all frames without the option, of a stream, and of a small file', async () => {
      const data = Buffer.concat(vbr);
      const counted = await mm.parseBuffer(data, 'audio/mpeg', { duration: true, estimateDuration: false });
      expect(counted.format.duration).toBe(duration);
      const stream = Readable.from([data], { objectMode: false });
      const streamed = await mm.parseStream(stream, { mimeType: 'audio/mpeg', size: data.length }, options);
      expect(streamed.format.duration).toBe(duration);
      const small = await mm.parseBuffer(Buffer.concat(vbr.slice(0, 500)), 'audio/mpeg', options);
      expect(small.format.numberOfSamples).toBe(500 * 1152);
    });

    it('counts all frames when part of the file is not audio', async () => {
      const data = Buffer.concat([...vbr, Buffer.alloc(2_000_000)]);
      const { format } = await mm.parseBuffer(data, 'audio/mpeg', options);
      expect(format.duration).toBe(duration);
    });

    it('counts all frames of a constant bitrate stream', async () => {
      const { format } = await mm.parseBuffer(Buffer.concat(new Array(1000).fill(loud)), 'audio/mpeg', options);
      expect(format.codecProfile).toBe('CBR');
      expect(format.numberOfSamples).toBe(1000 * 1152);
    });

    it('is enabled by estimateDuration, along with estimateCbrDuration', async () => {
      // Different frames at the start, as the constant bitrate of leading silence is covered below
      const varying = Buffer.concat(vbr.slice(400));
      const constant = Buffer.concat(new Array(2000).fill(loud));
      const both = { duration: true, estimateDuration: true };
      const cbrOptions = { duration: true, estimateDuration: false, estimateCbrDuration: true };
      const vbrResult = await parseCounted(varying, both);
      expect(vbrResult.format).toStrictEqual((await parseCounted(varying, options)).format);
      expect(vbrResult.bytes).toBeLessThan(varying.length / 8);
      const cbrResult = await parseCounted(constant, both);
      expect(cbrResult.format).toStrictEqual((await parseCounted(constant, cbrOptions)).format);
      expect(cbrResult.bytes).toBeLessThan(constant.length / 8);
    });

    it('does not take leading silence of a variable bitrate stream for a constant bitrate', async () => {
      const silence = new Array<Buffer>(10000).fill(quiet);
      const data = Buffer.concat([...silence, ...vbr]);
      const expected = duration + (silence.length * 1152) / 44100;
      for (const both of [{ estimateDuration: true }, { estimateCbrDuration: true, estimateVbrDuration: true }]) {
        const { format, bytes } = await parseCounted(data, { duration: true, estimateDuration: false, ...both });
        expect(format.codecProfile).toBe('VBR');
        expect(Math.abs((format.duration as number) / expected - 1)).toBeLessThan(0.1);
        // The silence is not counted before the estimate
        expect(bytes).toBeLessThan(400_000);
      }
    });

    it('counts all frames of a stream of known size, which has no middle to confirm a constant bitrate', async () => {
      const both = { duration: true, estimateDuration: true };
      const tag = Buffer.alloc(128);
      tag.write('TAG');
      for (const { frames, profile } of [
        { frames: vbr, profile: 'VBR' },
        { frames: new Array<Buffer>(1000).fill(loud), profile: 'CBR' },
        // The end of the audio is known from the lookahead
        { frames: new Array<Buffer>(6).fill(quiet), profile: 'CBR' }
      ]) {
        const data = Buffer.concat([...frames, tag]);
        const stream = Readable.from([data], { objectMode: false });
        const { format } = await mm.parseStream(stream, { mimeType: 'audio/mpeg', size: data.length }, both);
        expect(format.codecProfile).toBe(profile);
        expect(format.numberOfSamples).toBe(frames.length * 1152);
      }
    });

    it.each([
      { name: 'a small', quietFrames: 1000, loudFrames: 100 },
      // Large enough to sample, with a gap which only the sample from the middle hits
      { name: 'a large', quietFrames: 10000, loudFrames: 1000 }
    ])('counts all frames when the middle of $name file is not audio', async ({ quietFrames, loudFrames }) => {
      const data = Buffer.concat([
        ...new Array<Buffer>(quietFrames).fill(quiet),
        Buffer.alloc(65536),
        ...new Array<Buffer>(loudFrames).fill(loud)
      ]);
      const both = { duration: true, estimateDuration: true };
      const { format } = await mm.parseBuffer(data, 'audio/mpeg', both);
      const counted = await mm.parseBuffer(data, 'audio/mpeg', { duration: true, estimateDuration: false });
      expect(format).toStrictEqual(counted.format);
      expect(format.codecProfile).toBe('VBR');
      expect(format.numberOfSamples).toBe((quietFrames + loudFrames) * 1152);
    });

    it('changes nothing without the duration option', async () => {
      const data = Buffer.concat(vbr);
      const { format } = await mm.parseBuffer(data, 'audio/mpeg');
      for (const estimate of [{ estimateVbrDuration: true }, { estimateDuration: true }]) {
        expect((await mm.parseBuffer(data, 'audio/mpeg', estimate)).format).toStrictEqual(format);
      }
    });
  });

  describe('APEv2 tag at the end of the file', () => {
    // One binary item, such as a cover
    const value = Buffer.alloc(100_000);
    const item = Buffer.concat([Buffer.alloc(8), Buffer.from('Cover Art (Front)\0'), value]);
    item.writeUInt32LE(value.length);
    item.writeUInt32LE(1 << 1, 4);
    const footer = Buffer.alloc(32);
    footer.write('APETAGEX');
    footer.writeUInt32LE(2000, 8);
    footer.writeUInt32LE(item.length + footer.length, 12);
    footer.writeUInt32LE(1, 16);
    const apeTag = Buffer.concat([item, footer]);
    const id3v1Tag = Buffer.alloc(128);
    id3v1Tag.write('TAG');
    // The optional header repeats the footer, and is not part of the size of the tag
    const footerOfHeader = Buffer.from(footer);
    footerOfHeader.writeUInt32LE(2 ** 31, 20);
    const header = Buffer.from(footer);
    header.writeUInt32LE(2 ** 31 + 2 ** 29, 20);
    const apeTagWithHeader = Buffer.concat([header, item, footerOfHeader]);

    for (const { name, trailer } of [
      { name: 'an APEv2 tag', trailer: apeTag },
      { name: 'an APEv2 tag with a header', trailer: apeTagWithHeader },
      { name: 'an APEv2 and an ID3v1 tag', trailer: Buffer.concat([apeTag, id3v1Tag]) }
    ]) {
      it(`leaves ${name} out of the duration of a constant bitrate file`, async () => {
        // 48 kHz: frames of an exact size, without padding
        const data = Buffer.concat([...new Array<Buffer>(1000).fill(makeFrame(0xfb, 0, 0x94)), trailer]);
        for (const options of [
          {},
          { duration: true, estimateDuration: false, estimateCbrDuration: true },
          { duration: true, estimateDuration: true }
        ]) {
          const { format, native } = await mm.parseBuffer(data, 'audio/mpeg', options);
          expect(native.APEv2).toHaveLength(1);
          expect(format.codecProfile).toBe('CBR');
          expect(format.numberOfSamples).toBe(1000 * 1152);
          expect(format.duration).toBe(24);
        }
      });

      it(`leaves ${name} out of the bitrate of a file with a Xing header`, async () => {
        const first = makeFrame();
        const { sideInfoLength } = new MpegFrameHeader(first);
        first.write('Xing', 4 + sideInfoLength);
        makeXing(0b1011).copy(first, 8 + sideInfoLength);
        const audio = Buffer.concat([first, ...new Array<Buffer>(123).fill(makeFrame())]);
        const plain = await mm.parseBuffer(audio, 'audio/mpeg');
        const tagged = await mm.parseBuffer(Buffer.concat([audio, trailer]), 'audio/mpeg');
        expect(plain.format.codecProfile).toMatch(/^V/);
        expect(tagged.format.bitrate).toBe(plain.format.bitrate);
        expect(tagged.format.duration).toBe(plain.format.duration);
      });
    }

    it('ignores an APEv2 tag which claims to start before the audio', async () => {
      const id3v2Tag = Buffer.alloc(1024);
      id3v2Tag.set([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 7, 0x76]); // 'ID3', 1014 bytes of padding
      const audio = Buffer.concat(new Array<Buffer>(1000).fill(makeFrame(0xfb, 0, 0x94)));
      const corrupt = Buffer.from(footer);
      corrupt.writeUInt32LE(audio.length + 512, 12);
      const { format } = await mm.parseBuffer(Buffer.concat([id3v2Tag, audio, corrupt]), 'audio/mpeg');
      expect(format.duration).toBe(24);
    });
  });

  describe('leading silence of a variable bitrate file', () => {
    const quiet = makeFrame(0xfb, 0, 0x10);
    const loud = makeFrame(0xfb, 0, 0xe0);
    const data = Buffer.concat([...new Array<Buffer>(400).fill(quiet), ...new Array<Buffer>(1000).fill(loud)]);

    it('gives no duration without the duration option', async () => {
      const { format } = await mm.parseBuffer(data, 'audio/mpeg');
      expect(format.codecProfile).toBe('VBR');
      expect(format.duration).toBeUndefined();
      expect(format.numberOfSamples).toBeUndefined();
    });

    it('counts all frames with estimateCbrDuration', async () => {
      const { format } = await mm.parseBuffer(data, 'audio/mpeg', {
        duration: true,
        estimateDuration: false,
        estimateCbrDuration: true
      });
      expect(format.codecProfile).toBe('VBR');
      expect(format.numberOfSamples).toBe(1400 * 1152);
    });

    it('keeps the estimate when the middle of the file has no frames to tell', async () => {
      const gap = Buffer.concat([
        ...new Array<Buffer>(1000).fill(quiet),
        Buffer.alloc(65536),
        ...new Array<Buffer>(1000).fill(quiet)
      ]);
      for (const options of [{}, { duration: true, estimateDuration: false, estimateCbrDuration: true }]) {
        const { format } = await mm.parseBuffer(gap, 'audio/mpeg', options);
        expect(format.codecProfile).toBe('CBR');
        expect(format.duration).toBeGreaterThan((2000 * 1152) / 44100);
      }
    });
  });

  it('ignores the bitrate of a last frame which is cut off by the end of the file', async () => {
    const quiet = Array.from({ length: 12 }, () => makeFrame(0xfb, 0, 0x10));
    const truncated = makeFrame(0xfb, 0, 0xe0).subarray(0, 4);
    const { format } = await mm.parseBuffer(Buffer.concat([...quiet, truncated]), 'audio/mpeg');
    expect(format.codecProfile).toBe('CBR');
    expect(format.duration).toBeDefined();
  });

  it('compares the bitrate of a frame which is cut off by the lookahead', async () => {
    const loud = Array.from({ length: 200 }, () => makeFrame(0xfb, 0, 0xe0));
    // Whichever frame the lookahead cuts off, the bitrate change at its header is seen.
    for (let count = 140; count <= 160; ++count) {
      const quiet = Array.from({ length: count }, () => makeFrame(0xfb, 0, 0x10));
      const { format } = await mm.parseBuffer(Buffer.concat([...quiet, ...loud]), 'audio/mpeg');
      const frames = `${count} frames before the bitrate changes`;
      if (format.codecProfile === 'CBR') {
        // The change is beyond the lookahead: no frame of the higher bitrate starts in it.
        expect(count * quiet[0].length, frames).toBeGreaterThan(16 * 1024);
      } else {
        expect(format.codecProfile, frames).toBe('VBR');
        expect(format.duration, frames).toBeUndefined();
      }
    }
  });

  it('does not search stale bytes after a short final peek', async () => {
    const frame = makeFrame();
    const tokenizer = fromBuffer(Buffer.concat([...new Array(6).fill(frame), Buffer.alloc(200)]));
    const metadata = new MetadataCollector({ duration: true });
    await new MpegParser(metadata, tokenizer, { duration: true }).parseAudioData();
    expect(metadata.format.numberOfSamples).toBe(6 * 1152);
    expect(tokenizer.position, 'junk must not expose a sync from the previous window').toBe(6 * frame.length);
  });

  it('does not mistake the end of a reused window for stream EOF', async () => {
    const frame = makeFrame();
    const data = Buffer.concat(new Array<Buffer>(8).fill(frame));
    // This looks like ID3v1 at the end of the initial window, not at physical EOF.
    data.write('TAG', 1024 - 128);
    const metadata = await parse(data, 'unknown-size stream');
    expect(metadata.format.numberOfSamples).toBe(8 * 1152);
    expect(metadata.format.duration).toBe((8 * 1152) / 44100);
    expect(metadata.quality.warnings).toStrictEqual([]);
  });

  it('checks the physical end of a short file with an overstated size', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'mpeg-lookahead-'));
    const filename = path.join(directory, 'short-truncated.mp3');
    const frame = makeFrame();
    // Two complete frames and a third which misses its last byte
    await writeFile(filename, Buffer.concat([frame, frame, frame.subarray(0, -1)]));
    const tokenizer = await fromFile(filename);
    tokenizer.fileInfo.size = 3 * frame.length;
    try {
      for (const duration of [true, false]) {
        tokenizer.setPosition(0);
        const metadata = new MetadataCollector({ duration });
        await new MpegParser(metadata, tokenizer, { duration }).parseAudioData();
        expect(metadata.format.numberOfSamples, `numberOfSamples (duration: ${duration})`).toBe(2 * 1152);
        expect(metadata.format.duration, `duration (duration: ${duration})`).toBe((2 * 1152) / 44100);
      }
    } finally {
      await tokenizer.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('takes the format of the last complete frame of a short file with an overstated size', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'mpeg-lookahead-'));
    const filename = path.join(directory, 'short-mixed.mp3');
    // Two MPEG 2.5 frames of 72 bytes at 8 kHz, then an MPEG-1 frame at 44.1 kHz which misses its last byte
    const short = makeFrame(0xe3, 0x64, 0x18);
    const long = makeFrame();
    await writeFile(filename, Buffer.concat([short, short, long.subarray(0, -1)]));
    const tokenizer = await fromFile(filename);
    tokenizer.fileInfo.size = 2 * short.length + long.length;
    try {
      for (const duration of [true, false]) {
        tokenizer.setPosition(0);
        const metadata = new MetadataCollector({ duration });
        await new MpegParser(metadata, tokenizer, { duration }).parseAudioData();
        expect(metadata.format.numberOfSamples, `numberOfSamples (duration: ${duration})`).toBe(2 * 576);
        expect(metadata.format.sampleRate, `sampleRate (duration: ${duration})`).toBe(8000);
        expect(metadata.format.duration, `duration (duration: ${duration})`).toBe(0.144);
      }
    } finally {
      await tokenizer.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('reports no duration for a single incomplete frame with an overstated size', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'mpeg-lookahead-'));
    const filename = path.join(directory, 'single-truncated.mp3');
    const frame = makeFrame();
    await writeFile(filename, frame.subarray(0, -1));
    const tokenizer = await fromFile(filename);
    tokenizer.fileInfo.size = frame.length;
    try {
      const metadata = new MetadataCollector({ duration: true });
      await new MpegParser(metadata, tokenizer, { duration: true }).parseAudioData();
      expect(metadata.format.duration).toBeUndefined();
    } finally {
      await tokenizer.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('still checks the physical end of a file with an overstated size', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'mpeg-lookahead-'));
    const filename = path.join(directory, 'truncated.mp3');
    const frame = makeFrame();
    const data = Buffer.concat([...new Array(6).fill(frame), frame.subarray(0, -1)]);
    await writeFile(filename, data);
    const tokenizer = await fromFile(filename);
    tokenizer.fileInfo.size = 7 * frame.length;
    try {
      const metadata = new MetadataCollector({ duration: true });
      await new MpegParser(metadata, tokenizer, { duration: true }).parseAudioData();
      expect(metadata.format.numberOfSamples).toBe(6 * 1152);
      expect(metadata.format.duration).toBe((6 * 1152) / 44100);
    } finally {
      await tokenizer.close();
      await rm(directory, { recursive: true });
    }
  });

  it('preserves the source token allocation guard when parsing LAME headers', async () => {
    const frame = makeFrame();
    frame.write('Info', 36);
    makeXing(3).copy(frame, 40);
    const tokenizer = fromBuffer(Buffer.concat(new Array(6).fill(frame)), { maxBufferSize: 20 });
    const metadata = new MetadataCollector({});
    await expect(new MpegParser(metadata, tokenizer, {}).parseAudioData()).rejects.toThrow(/maxBufferSize 20/);
  });

  it('retains live stream behavior without requiring more than the existing lookahead', async () => {
    const stream = new PassThrough();
    const frame = makeFrame();
    stream.write(Buffer.concat(new Array(6).fill(frame)));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const metadata = await Promise.race([
        mm.parseStream(stream, 'audio/mpeg', {}),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Waited for live audio EOF')), 1000);
        })
      ]);
      expect(metadata.format.sampleRate).toBe(44100);
      expect(stream.readableEnded).toBe(false);
    } finally {
      clearTimeout(timer);
      stream.destroy();
    }
  });
});

describe('MPEG frame reader', () => {
  it('reuses only complete expected sync boundaries, not junk or short tails', async () => {
    const data = Buffer.alloc(1024);
    data.set([0xff, 0xfb, 0x90, 0], 860);
    data.set([0xff, 0xfb, 0x90, 0], 900);
    const tokenizer = fromBuffer(data);
    const reader = new MpegFrameReader(tokenizer);
    await reader.refresh();
    expect(reader.syncBuffer(), 'junk requires a new lookahead').toBeUndefined();
    tokenizer.setPosition(860);
    expect(reader.syncBuffer()?.length).toBe(164);
    tokenizer.setPosition(900);
    expect(reader.syncBuffer(), 'short tails require a fresh physical EOF check').toBeUndefined();
  });

  for (const prefix of [0, 77, 960, 1022]) {
    for (let flags = 0; flags < 16; ++flags) {
      it(`keeps Xing fields, LAME gains and owned TOC bytes (${prefix}, flags=${flags})`, async () => {
        const data = Buffer.concat([Buffer.alloc(prefix), makeXing(flags), Buffer.alloc(1024)]);
        const tokenizer = fromBuffer(data);
        const reader = new MpegFrameReader(tokenizer);
        await reader.refresh();
        await tokenizer.ignore(prefix);
        const expectedSource = fromBuffer(data);
        await expectedSource.ignore(prefix);
        const expected = await readXingHeader(expectedSource);
        const actual = await readXingHeader(reader);
        expect(actual).toStrictEqual(expected);
        expect(tokenizer.position).toBe(expectedSource.position);
        expect(actual.lame?.extended?.track_gain?.adjustment).toBe(6.8);
        reader.buffer.fill(0xff);
        expect(actual.toc, 'TOC must not alias reusable lookahead').toStrictEqual(expected.toc);
      });
    }
  }

  it('avoids underlying reads for cached tokens, but still consumes stream bytes', async () => {
    const data = Buffer.alloc(2048);
    data.writeUInt32BE(123, 10);
    const tokenizer = await fromStream(Readable.from([data], { objectMode: false }));
    const reader = new MpegFrameReader(tokenizer);
    await reader.refresh();
    await tokenizer.ignore(10);
    expect(await reader.peekToken(UINT32_BE)).toBe(123); // Establish the source's token-length guard.
    const read = tokenizer.readBuffer.bind(tokenizer);
    const ignore = tokenizer.ignore.bind(tokenizer);
    let consuming = false;
    tokenizer.ignore = async (length): Promise<number> => {
      consuming = true;
      try {
        return await ignore(length);
      } finally {
        consuming = false;
      }
    };
    tokenizer.readBuffer = (buffer, options): Promise<number> => {
      if (!consuming) {
        throw new Error('Duplicate read inside existing lookahead');
      }
      return read(buffer, options);
    };
    tokenizer.peekBuffer = async (): Promise<number> => {
      throw new Error('Duplicate peek inside existing lookahead');
    };
    expect(await reader.peekToken(UINT32_BE)).toBe(123);
    expect(tokenizer.position, 'peek never consumes').toBe(10);
    expect(await reader.readToken(UINT32_BE)).toBe(123);
    const bytes = new Uint8Array(3);
    expect(await reader.readBuffer(bytes)).toBe(3);
    expect(tokenizer.position, 'cached reads consume bytes on the original stream').toBe(17);
    await tokenizer.close();
  });

  it('rejects a short cached ignore before decoding a token', async () => {
    const tokenizer = fromBuffer(Buffer.alloc(1024));
    const reader = new MpegFrameReader(tokenizer);
    await reader.refresh();
    await reader.peekToken(UINT32_BE);
    const ignore = tokenizer.ignore.bind(tokenizer);
    tokenizer.ignore = length => ignore(length - 1);
    await expect(reader.readToken(UINT32_BE)).rejects.toThrow(EndOfStreamError);
  });

  it('invalidates lookahead when a refresh fails', async () => {
    const tokenizer = fromBuffer(Buffer.alloc(1024));
    const reader = new MpegFrameReader(tokenizer);
    await reader.refresh();
    tokenizer.peekBuffer = async (): Promise<number> => {
      throw new Error('Transport failure');
    };
    await expect(reader.refresh()).rejects.toThrow(/Transport failure/);
    expect(reader.length).toBe(0);
    await expect(reader.peekToken(new StringType(4, 'ascii'))).rejects.toThrow(/Transport failure/);
  });

  it('does not bypass the advertised size guard for cached tokens', async () => {
    const tokenizer = fromBuffer(Buffer.alloc(1024));
    const reader = new MpegFrameReader(tokenizer);
    await reader.refresh();
    await reader.peekToken(UINT32_BE);
    tokenizer.fileInfo.size = 3;
    await expect(reader.peekToken(UINT32_BE)).rejects.toThrow(EndOfStreamError);
    await expect(reader.readToken(UINT32_BE)).rejects.toThrow(EndOfStreamError);
    expect(tokenizer.position).toBe(0);
  });

  it('does not bypass a caller-supplied tokenizer allocation limit', async () => {
    const tokenizer = fromBuffer(Buffer.alloc(1024), { maxBufferSize: 3 });
    const reader = new MpegFrameReader(tokenizer);
    await reader.refresh(); // Caller-owned lookahead is not subject to a token allocation limit.
    await reader.peekToken(new StringType(3, 'ascii'));
    await expect(reader.peekToken(UINT32_BE)).rejects.toThrow(/maxBufferSize 3/);
    await expect(reader.readToken(UINT32_BE)).rejects.toThrow(/maxBufferSize 3/);
    expect(tokenizer.position).toBe(0);
  });

  it('preserves buffer reads beyond an understated advertised size', async () => {
    const data = Buffer.from(Array.from({ length: 1024 }, (_, i) => i & 0xff));
    const tokenizer = fromBuffer(data);
    const reader = new MpegFrameReader(tokenizer);
    await reader.refresh();
    tokenizer.fileInfo.size = 3;
    const buffer = new Uint8Array(4);
    expect(await reader.peekBuffer(buffer)).toBe(4);
    expect(tokenizer.position).toBe(0);
    expect(await reader.readBuffer(buffer)).toBe(4);
    expect(tokenizer.position).toBe(4);
    expect(buffer).toStrictEqual(Uint8Array.of(0, 1, 2, 3));
  });

  it('keeps cached extended LAME gains at token-relative offsets', async () => {
    const xing = makeXing(15);
    const tokenizer = fromBuffer(Buffer.concat([xing, xing, Buffer.alloc(1024)]));
    const reader = new MpegFrameReader(tokenizer);
    await reader.refresh();
    const first = await readXingHeader(reader); // Validate each token length on the source.
    const readToken = tokenizer.readToken.bind(tokenizer);
    tokenizer.readToken = async <T>(): Promise<T> => {
      throw new Error('Repeated Xing token read inside lookahead');
    };
    const second = await readXingHeader(reader);
    expect(second).toStrictEqual(first);
    expect(second.lame?.extended?.track_gain?.adjustment).toBe(6.8);
    tokenizer.readToken = readToken;
  });
});
