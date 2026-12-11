import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { assert, expect } from 'vitest';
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
      codec: 'AMR',
      sampleRate: 8000,
      duration: frames / 50,
      numberOfSamples: frames * 160,
      bitrate: 8 * 50 * 32
    })),
    {
      file: 'sine-1s.amr',
      mimeType: 'audio/amr',
      codec: 'AMR',
      sampleRate: 8000,
      duration: 1.02,
      numberOfSamples: 8160,
      bitrate: (8 * 51 * 32) / 1.02
    },
    {
      file: 'sine-1s.awb',
      mimeType: 'audio/amr-wb',
      codec: 'AMR-WB',
      sampleRate: 16000,
      duration: 1,
      numberOfSamples: 16000,
      bitrate: 8 * 50 * 61
    },
    {
      // Discontinuous transmission: 28 speech, 4 SID and 19 NO_DATA frames
      file: 'dtx-1s.amr',
      mimeType: 'audio/amr',
      codec: 'AMR',
      sampleRate: 8000,
      duration: 1.02,
      numberOfSamples: 8160,
      bitrate: (8 * (28 * 32 + 4 * 6 + 19)) / 1.02
    }
  ];

  for (const sample of samples) {
    describe(sample.file, () => {
      Parsers.forEach(parser => {
        it(`${parser.description} with the duration option`, async context => {
          const { format } = await parser.parse(
            () => context.skip(),
            path.join(amrSamplePath, sample.file),
            sample.mimeType,
            { duration: true }
          );
          assert.strictEqual(format.container, sample.codec, 'format.container');
          assert.strictEqual(format.codec, sample.codec, 'format.codec');
          assert.strictEqual(format.lossless, false, 'format.lossless');
          assert.strictEqual(format.sampleRate, sample.sampleRate, 'format.sampleRate');
          assert.strictEqual(format.numberOfChannels, 1, 'format.numberOfChannels');
          assert.strictEqual(format.hasAudio, true, 'format.hasAudio');
          assert.strictEqual(format.hasVideo, false, 'format.hasVideo');
          assert.approximately(format.duration!, sample.duration, 1e-9, 'format.duration');
          assert.strictEqual(format.numberOfSamples, sample.numberOfSamples, 'format.numberOfSamples');
          assert.approximately(format.bitrate!, sample.bitrate, 1e-6, 'format.bitrate');
          assert.deepEqual(format.trackInfo.length, 1, 'one audio track');
        });
      });

      it('gives the duration without the duration option', async () => {
        // Estimated from the file size, or counted when the file is small
        const { format } = await mm.parseFile(path.join(amrSamplePath, sample.file));
        assert.approximately(format.duration!, sample.duration, 1e-9, 'format.duration');
      });
    });
  }

  describe('without the duration option or a known size', () => {
    it('reports no duration for a stream of unknown size', async () => {
      // A stream of a buffer has no path from which the size could be read
      const stream = new SourceStream(await readFile(path.join(amrSamplePath, 'sine-1s.amr')));
      const { format } = await mm.parseStream(stream, { mimeType: 'audio/amr' });
      assert.strictEqual(format.codec, 'AMR', 'format.codec');
      assert.isUndefined(format.duration, 'format.duration');
    });

    it('counts the frames of a stream of unknown size with the duration option', async () => {
      const stream = new SourceStream(await readFile(path.join(amrSamplePath, 'sine-1s.amr')));
      const { format } = await mm.parseStream(stream, { mimeType: 'audio/amr' }, { duration: true });
      assert.approximately(format.duration!, 1.02, 1e-9, 'format.duration');
    });
  });

  it('rejects content without an AMR magic number', async () => {
    await expect(parseSynthetic(Buffer.from('#!NOTAMR\n'))).rejects.toThrow('Invalid AMR magic number');
  });

  describe('multi-channel storage format', () => {
    it('counts the frame-blocks of an AMR file', async () => {
      const { format } = await parseSynthetic(Buffer.concat([multiChannelHeader('#!AMR_MC1.0\n', 2), frames(20)]));
      assert.strictEqual(format.codec, 'AMR', 'format.codec');
      assert.strictEqual(format.numberOfChannels, 2, 'format.numberOfChannels');
      assert.approximately(format.duration!, 0.2, 1e-9, 'format.duration');
      assert.strictEqual(format.numberOfSamples, 1600, 'format.numberOfSamples');
    });

    it('reads the channel count of an AMR-WB file, ignoring the reserved bits', async () => {
      const header = multiChannelHeader('#!AMR-WB_MC1.0\n', 0xfffffff3);
      const { format } = await parseSynthetic(Buffer.concat([header, Buffer.alloc(9 * 6, (9 << 3) | 0x04)]));
      assert.strictEqual(format.codec, 'AMR-WB', 'format.codec');
      assert.strictEqual(format.numberOfChannels, 3, 'format.numberOfChannels');
      assert.approximately(format.duration!, 0.06, 1e-9, 'format.duration');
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
      assert.approximately(format.duration!, 0.2, 1e-9, 'format.duration');
    });

    it('stops at a frame type with an unknown size', async () => {
      const invalid = Buffer.from([(12 << 3) | 0x04]);
      const metadata = await parseSynthetic(Buffer.concat([Buffer.from('#!AMR\n'), frames(5), invalid, frames(5)]));
      assert.approximately(metadata.format.duration!, 0.1, 1e-9, 'format.duration');
      assert.include(metadata.quality.warnings[0].message, 'Invalid AMR frame type 12 at offset 166');
    });

    it('counts the frames of a small file without the duration option', async () => {
      // One complete frame and 31 bytes of the next: the bitrate is the one of the complete frame
      const data = Buffer.concat([Buffer.from('#!AMR\n'), frames(2)]);
      const metadata = await parseSynthetic(data.subarray(0, data.length - 1), {});
      assert.approximately(metadata.format.duration!, 0.02, 1e-9, 'format.duration');
      assert.approximately(metadata.format.bitrate!, 8 * 50 * 32, 1e-6, 'format.bitrate');
      assert.include(metadata.quality.warnings[0]?.message, 'Truncated AMR frame');
    });

    it('does not estimate the duration from the file size when the frame sizes vary', async () => {
      // Silence stored in NO_DATA frames: the size of the file does not give the duration
      const data = Buffer.concat([Buffer.from('#!AMR\n'), frames(100), frames(100, noDataFrame), frames(100)]);
      assert.isUndefined((await parseSynthetic(data, {})).format.duration, 'format.duration');
      assert.approximately((await parseSynthetic(data)).format.duration!, 6, 1e-9, 'format.duration with the option');
    });

    it('does not count a truncated last frame', async () => {
      const data = Buffer.concat([Buffer.from('#!AMR\n'), frames(5)]);
      const metadata = await parseSynthetic(data.subarray(0, data.length - 1));
      assert.approximately(metadata.format.duration!, 0.08, 1e-9, 'format.duration');
      assert.include(metadata.quality.warnings[0].message, 'Truncated AMR frame');
    });

    it('walks frames across the blocks it reads', async () => {
      // 5000 frames of 32 bytes span several blocks of 64 KiB, with frames split at block boundaries
      const { format } = await parseSynthetic(Buffer.concat([Buffer.from('#!AMR\n'), frames(5000)]));
      assert.approximately(format.duration!, 100, 1e-9, 'format.duration');
    });

    it('reports no duration for a file with only a header', async () => {
      const { format } = await parseSynthetic(Buffer.from('#!AMR\n'));
      assert.strictEqual(format.codec, 'AMR', 'format.codec');
      assert.isUndefined(format.duration, 'format.duration');
    });
  });

  it('advertises the AMR MIME types', () => {
    assert.includeMembers(mm.getSupportedMimeTypes(), ['audio/amr', 'audio/amr-wb']);
  });
});
