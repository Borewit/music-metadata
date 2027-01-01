import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fromBuffer } from 'strtok3';
import * as mm from '../lib/index.js';
import { Parsers } from './helpers/metadata-parsers.js';
import { SourceStream, samplePath } from './helpers/util.js';

const amrSamplePath = path.join(samplePath, 'amr');

/** AMR 12.2 kbit/s speech frame: frame type 7, 32 bytes including the frame header */
const speechFrame = (): Buffer => {
  const frame = Buffer.alloc(32);
  frame[0] = (7 << 3) | 0x04;
  return frame;
};

/** AMR NO_DATA frame: frame type 15, only the frame header */
const noDataFrame = (): Buffer => Buffer.from([(15 << 3) | 0x04]);

function frames(count: number, frame: () => Buffer = speechFrame): Buffer {
  return Buffer.concat(Array.from({ length: count }, frame));
}

function multiChannelHeader(magic: string, channels: number): Buffer {
  const chanDesc = Buffer.alloc(4);
  chanDesc.writeUInt32BE(channels, 0);
  return Buffer.concat([Buffer.from(magic, 'latin1'), chanDesc]);
}

function parseSynthetic(data: Buffer, options: mm.IOptions = { duration: true }): Promise<mm.IAudioMetadata> {
  return mm.parseBuffer(new Uint8Array(data), { mimeType: 'audio/amr' }, options);
}

describe('Parse AMR (Adaptive Multi-Rate)', () => {
  // Frame counts checked against the samples decoded by OpenCORE and FFmpeg: 160 samples per AMR frame, 320 per AMR-WB frame
  const samples = [
    // Recordings of 12.2 kbit/s speech frames of 32 bytes
    ...[
      { file: 'sample.amr', frames: 1765 },
      { file: 'gs-16b-1c-8000hz.amr', frames: 792 },
      { file: 'ff-16b-1c-8000hz.amr', frames: 9355 }
    ].map(({ file, frames }) => ({
      file,
      mimeType: 'audio/amr',
      codec: 'amr_nb',
      sampleRate: 8000,
      duration: frames / 50,
      numberOfSamples: frames * 160,
      bitrate: 8 * 50 * 32
    })),
    {
      file: 'sine-1s.amr',
      mimeType: 'audio/amr',
      codec: 'amr_nb',
      sampleRate: 8000,
      duration: 1.02,
      numberOfSamples: 8160,
      bitrate: (8 * 51 * 32) / 1.02
    },
    {
      file: 'sine-1s.awb',
      mimeType: 'audio/amr-wb',
      codec: 'amr_wb',
      sampleRate: 16000,
      duration: 1,
      numberOfSamples: 16000,
      bitrate: 8 * 50 * 61
    },
    {
      // Discontinuous transmission: 28 speech, 4 SID and 19 NO_DATA frames
      file: 'dtx-1s.amr',
      mimeType: 'audio/amr',
      codec: 'amr_nb',
      sampleRate: 8000,
      duration: 1.02,
      numberOfSamples: 8160,
      bitrate: (8 * (28 * 32 + 4 * 6 + 19)) / 1.02
    }
  ];

  for (const sample of samples) {
    describe(sample.file, () => {
      for (const parser of Parsers) {
        it(`${parser.description} with the duration option`, async () => {
          const { format } = await parser.parse(path.join(amrSamplePath, sample.file), sample.mimeType, {
            duration: true
          });
          expect(format.container, 'format.container').toBe(sample.codec === 'amr_wb' ? 'AMR-WB' : 'AMR');
          expect(format.audioCodec?.name, 'format.audioCodec.name').toBe(sample.codec);
          expect(format.lossless, 'format.lossless').toBe(false);
          expect(format.sampleRate, 'format.sampleRate').toBe(sample.sampleRate);
          expect(format.numberOfChannels, 'format.numberOfChannels').toBe(1);
          expect(format.hasAudio, 'format.hasAudio').toBe(true);
          expect(format.hasVideo, 'format.hasVideo').toBe(false);
          expect(format.duration!, 'format.duration').closeTo(sample.duration, 1e-9);
          expect(format.numberOfSamples, 'format.numberOfSamples').toBe(sample.numberOfSamples);
          expect(format.bitrate!, 'format.bitrate').closeTo(sample.bitrate, 1e-6);
          expect(format.trackInfo.length, 'one audio track').toStrictEqual(1);
        });
      }

      it('gives the duration without the duration option', async () => {
        // Estimated from the file size, or counted when the file is small
        const { format } = await mm.parseFile(path.join(amrSamplePath, sample.file));
        expect(format.duration!, 'format.duration').closeTo(sample.duration, 1e-9);
      });
    });
  }

  describe('without the duration option or a known size', () => {
    it('reports no duration for a stream of unknown size', async () => {
      // A stream of a buffer has no path from which the size could be read
      const stream = new SourceStream(await readFile(path.join(amrSamplePath, 'sine-1s.amr')));
      const { format } = await mm.parseStream(stream, { mimeType: 'audio/amr' });
      expect(format.audioCodec?.name, 'format.audioCodec.name').toBe('amr_nb');
      expect(format.duration, 'format.duration').toBeUndefined();
    });

    it('counts the frames of a stream of unknown size with the duration option', async () => {
      const stream = new SourceStream(await readFile(path.join(amrSamplePath, 'sine-1s.amr')));
      const { format } = await mm.parseStream(stream, { mimeType: 'audio/amr' }, { duration: true });
      expect(format.duration!, 'format.duration').closeTo(1.02, 1e-9);
    });
  });

  it('rejects content without an AMR magic number', async () => {
    await expect(parseSynthetic(Buffer.from('#!NOTAMR\n'))).rejects.toThrow('Invalid AMR magic number');
  });

  describe('multi-channel storage format', () => {
    it('counts the frame-blocks of an AMR file', async () => {
      const { format } = await parseSynthetic(Buffer.concat([multiChannelHeader('#!AMR_MC1.0\n', 2), frames(20)]));
      expect(format.audioCodec?.name, 'format.audioCodec.name').toBe('amr_nb');
      expect(format.numberOfChannels, 'format.numberOfChannels').toBe(2);
      expect(format.duration!, 'format.duration').closeTo(0.2, 1e-9);
      expect(format.numberOfSamples, 'format.numberOfSamples').toBe(1600);
    });

    it('reads the channel count of an AMR-WB file, ignoring the reserved bits', async () => {
      const header = multiChannelHeader('#!AMR-WB_MC1.0\n', 0xfffffff3);
      const { format } = await parseSynthetic(Buffer.concat([header, Buffer.alloc(9 * 6, (9 << 3) | 0x04)]));
      expect(format.audioCodec?.name, 'format.audioCodec.name').toBe('amr_wb');
      expect(format.numberOfChannels, 'format.numberOfChannels').toBe(3);
      expect(format.duration!, 'format.duration').closeTo(0.06, 1e-9);
    });

    it('rejects a channel count of zero', async () => {
      await expect(parseSynthetic(multiChannelHeader('#!AMR_MC1.0\n', 0))).rejects.toThrow(
        'Invalid number of channels: 0'
      );
    });
  });

  describe('frame walk', () => {
    it('counts NO_DATA frames as 20 ms each', async () => {
      const { format } = await parseSynthetic(
        Buffer.concat([Buffer.from('#!AMR\n'), frames(3), frames(7, noDataFrame)])
      );
      expect(format.duration!, 'format.duration').closeTo(0.2, 1e-9);
    });

    it('stops at a frame type with an unknown size', async () => {
      const invalid = Buffer.from([(12 << 3) | 0x04]);
      const metadata = await parseSynthetic(Buffer.concat([Buffer.from('#!AMR\n'), frames(5), invalid, frames(5)]));
      expect(metadata.format.duration!, 'format.duration').closeTo(0.1, 1e-9);
      expect(metadata.quality.warnings[0].message).toContain('Invalid AMR frame type 12 at offset 166');
    });

    it('counts the frames of a small file without the duration option', async () => {
      // One complete frame and 31 bytes of the next: the bitrate is the one of the complete frame
      const data = Buffer.concat([Buffer.from('#!AMR\n'), frames(2)]);
      const metadata = await parseSynthetic(data.subarray(0, data.length - 1), {});
      expect(metadata.format.duration!, 'format.duration').closeTo(0.02, 1e-9);
      expect(metadata.format.bitrate!, 'format.bitrate').closeTo(8 * 50 * 32, 1e-6);
      expect(metadata.quality.warnings[0]?.message).toContain('Truncated AMR frame');
    });

    it('does not estimate the duration from the file size when the frame sizes vary', async () => {
      // Silence stored in NO_DATA frames: the size of the file does not give the duration
      const data = Buffer.concat([Buffer.from('#!AMR\n'), frames(100), frames(100, noDataFrame), frames(100)]);
      expect((await parseSynthetic(data, {})).format.duration, 'format.duration').toBeUndefined();
      expect((await parseSynthetic(data)).format.duration!, 'format.duration with the option').closeTo(6, 1e-9);
    });

    it('estimates the duration as without the duration option, with the estimateDuration option', async () => {
      const options: mm.IOptions = { duration: true, estimateDuration: true };
      // More audio than is walked for an estimate
      const constant = Buffer.concat([Buffer.from('#!AMR\n'), frames(10000)]);
      const bytesRead = async (parseOptions: mm.IOptions) => {
        let total = 0;
        const tokenizer = fromBuffer(new Uint8Array(constant), { fileInfo: { mimeType: 'audio/amr' } });
        const readBuffer = tokenizer.readBuffer.bind(tokenizer);
        tokenizer.readBuffer = async (buffer, readOptions) => {
          const read = await readBuffer(buffer, readOptions);
          total += read;
          return read;
        };
        expect((await mm.parseFromTokenizer(tokenizer, parseOptions)).format.duration).toBe(200);
        return total;
      };
      expect(await bytesRead(options), 'only the leading frames').toBeLessThan(5000);
      expect(await bytesRead({ duration: true }), 'all frames').toBeGreaterThan(300000);
      // Frame sizes which vary: no estimate from the file size, the frames are counted
      const varying = Buffer.concat([Buffer.from('#!AMR\n'), frames(100), frames(5000, noDataFrame), frames(100)]);
      expect((await parseSynthetic(varying, options)).format.duration).toBe(104);
      expect((await parseSynthetic(varying, {})).format.duration).toBeUndefined();
      // A stream of unknown size: the frames are counted
      const stream = new SourceStream(constant);
      expect((await mm.parseStream(stream, { mimeType: 'audio/amr' }, options)).format.duration).toBe(200);
    });

    it('does not count a truncated last frame', async () => {
      const data = Buffer.concat([Buffer.from('#!AMR\n'), frames(5)]);
      const metadata = await parseSynthetic(data.subarray(0, data.length - 1));
      expect(metadata.format.duration!, 'format.duration').closeTo(0.08, 1e-9);
      expect(metadata.quality.warnings[0].message).toContain('Truncated AMR frame');
    });

    it('walks frames across the blocks it reads', async () => {
      // 5000 frames of 32 bytes span several blocks of 64 KiB, with frames split at block boundaries
      const { format } = await parseSynthetic(Buffer.concat([Buffer.from('#!AMR\n'), frames(5000)]));
      expect(format.duration!, 'format.duration').closeTo(100, 1e-9);
    });

    it('reports no duration for a file with only a header', async () => {
      const { format } = await parseSynthetic(Buffer.from('#!AMR\n'));
      expect(format.audioCodec?.name, 'format.audioCodec.name').toBe('amr_nb');
      expect(format.duration, 'format.duration').toBeUndefined();
    });
  });

  it('advertises the AMR MIME types', () => {
    expect(mm.getSupportedMimeTypes()).toEqual(expect.arrayContaining(['audio/amr', 'audio/amr-wb']));
  });
});
