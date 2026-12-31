import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { EndOfStreamError, fromBuffer, fromStream } from 'strtok3';
import type { ICommonTagsResult, IFormat } from '../lib/index.js';
import * as mm from '../lib/index.js';
import { WavPackContentError } from '../lib/wavpack/WavPackParser.js';
import { BlockHeaderToken } from '../lib/wavpack/WavPackToken.js';
import { Parsers } from './helpers/metadata-parsers.js';
import { samplePath } from './helpers/util.js';

const wavpackSamplePath = path.join(samplePath, 'wavpack');

describe('Parse WavPack (audio/x-wavpack)', () => {
  it.each(['unknown-count-zero.wv', 'DSD128.wv'])(
    'reads %s without buffering the compressed audio as metadata',
    async filename => {
      const file = await readFile(path.join(wavpackSamplePath, filename));
      const options = { maxMemoryAllocation: 1024 };
      const expected = await mm.parseBuffer(file, 'audio/wavpack');
      const buffer = await mm.parseBuffer(file, 'audio/wavpack', options);
      const stream = await mm.parseStream(
        Readable.from([file], { objectMode: false }),
        { mimeType: 'audio/wavpack', size: file.length },
        options
      );
      for (const result of [buffer, stream]) {
        expect(result.format).toStrictEqual(expected.format);
        expect(result.native).toStrictEqual(expected.native);
      }
    }
  );

  it('takes the audio format from the first block with samples after a metadata block', async () => {
    const file = await readFile(path.join(wavpackSamplePath, 'unknown-count-zero.wv'));
    const metadata = Buffer.alloc(36);
    file.copy(metadata, 0, 0, 10);
    metadata.writeUInt32LE(metadata.length - 8, 4);
    metadata.writeUInt32LE(0xffffffff, 12);
    metadata.writeUInt32LE(0xffffffff, 28);
    metadata[33] = 1; // ID_DUMMY with one word of padding
    const empty = await mm.parseBuffer(metadata, 'audio/x-wavpack');
    expect(empty.format.container).toBe('WavPack');
    expect(empty.format.sampleRate).toBeUndefined();
    expect(empty.format.duration).toBeUndefined();

    const { format } = await mm.parseBuffer(Buffer.concat([metadata, file]), 'audio/x-wavpack');
    expect(format.bitsPerSample).toBe(16);
    expect(format.sampleRate).toBe(44100);
    expect(format.duration).toBe(2);
  });

  it('reads the checksum after the last sample without changing the audio rate', async () => {
    const file = await readFile(path.join(wavpackSamplePath, 'unknown-count-zero.wv'));
    const second = file.readUInt32LE(4) + 8;
    const end = second + file.readUInt32LE(second + 4) + 8;
    const checksum = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
    const trailer = Buffer.concat([
      file.subarray(0, 32),
      Buffer.from([0x67, 2, 0x80, 0xbb, 0, 0]), // ID_SAMPLE_RATE, 48000 Hz
      Buffer.from([0x26, 8]), // ID_MD5_CHECKSUM
      checksum
    ]);
    trailer.writeUInt32LE(trailer.length - 8, 4);
    trailer.writeUInt32LE(88200, 16);
    trailer.writeUInt32LE(0, 20);
    const data = Buffer.concat([file.subarray(0, end), trailer, file.subarray(end)]);
    const { format } = await mm.parseStream(Readable.from([data], { objectMode: false }), 'audio/x-wavpack');
    expect(format.audioMD5).toEqual(new Uint8Array(checksum));
    expect(format.sampleRate).toBe(44100);
    expect(format.duration).toBe(2);
    expect(format.tagTypes).toContain('APEv2');
  });

  it('reads the checksum of DSD audio, which is stored under the alternative id', async () => {
    const file = await readFile(path.join(wavpackSamplePath, 'DSD128.wv'));
    const checksum = Buffer.from('7b8ffd0fb04737248e7b0805de170e86', 'hex');
    const trailer = Buffer.concat([
      file.subarray(0, 32),
      Buffer.from([0x29, 8]), // ID_ALT_MD5_CHECKSUM
      checksum
    ]);
    trailer.writeUInt32LE(trailer.length - 8, 4);
    trailer.writeUInt32LE(0, 16);
    trailer.writeUInt32LE(0, 20); // no audio samples
    const { format } = await mm.parseBuffer(Buffer.concat([file, trailer]), 'audio/x-wavpack');
    expect(format.audioMD5).toEqual(new Uint8Array(checksum));
    expect(format.audioCodec?.name).toBe('wavpack');
    expect(format.audioCodec?.profile, 'format.audioCodec.profile').toBe('DSD');
    expect(format.sampleRate).toBe(5644800);
  });

  it('ignores a checksum which is not 16 bytes long', async () => {
    const file = await readFile(path.join(wavpackSamplePath, 'DSD128.wv'));
    for (const id of [0x26, 0x29]) {
      const trailer = Buffer.concat([file.subarray(0, 32), Buffer.from([id, 1, 0xab, 0xcd])]);
      trailer.writeUInt32LE(trailer.length - 8, 4);
      trailer.writeUInt32LE(0, 16);
      trailer.writeUInt32LE(0, 20); // no audio samples
      const { format } = await mm.parseBuffer(Buffer.concat([file, trailer]), 'audio/x-wavpack');
      expect(format.audioMD5).toBeUndefined();
      expect(format.duration).toBeCloseTo(0.1);
    }
  });

  it('rejects a short skip when a metadata trailer lacks its padding byte', async () => {
    const file = await readFile(path.join(wavpackSamplePath, 'unknown-count-zero.wv'));
    const audio = file.subarray(0, file.readUInt32LE(4) + 8);
    const trailer = Buffer.from(file.subarray(0, 32));
    trailer.writeUInt32LE(28, 4); // 24 header bytes plus a four-byte metadata sub-block
    trailer.writeUInt32LE(44100, 16);
    trailer.writeUInt32LE(0, 20);
    const stream = Readable.from([audio, trailer, Buffer.from([0x40, 1, 0])], { objectMode: false });
    const tokenizer = await fromStream(stream, { fileInfo: { mimeType: 'audio/x-wavpack' } });
    tokenizer.ignore = length => tokenizer.readBuffer(new Uint8Array(length), { mayBeLess: true });
    try {
      await expect(mm.parseFromTokenizer(tokenizer)).rejects.toThrowError(EndOfStreamError);
    } finally {
      await tokenizer.close();
    }
  });

  describe('unknown sample counts', () => {
    it('measures a cut from its first audio index and ignores the original total', async () => {
      const file = await readFile(path.join(wavpackSamplePath, 'unknown-count-zero.wv'));
      const cut = file.subarray(file.readUInt32LE(4) + 8);
      cut.writeUInt32LE(88200, 12);
      const { format, quality } = await mm.parseStream(Readable.from([cut], { objectMode: false }), 'audio/x-wavpack');
      expect(format.container).toBe('WavPack');
      expect(format.sampleRate).toBe(44100);
      expect(format.numberOfSamples).toBe(44100);
      expect(format.duration).toBe(1);
      expect(quality.warnings).toStrictEqual([]);
    });

    it('derives duration from the optional sample-rate metadata', async () => {
      const file = Buffer.from(await readFile(path.join(wavpackSamplePath, 'unknown-count-zero.wv')));
      const rate = Buffer.from([0x67, 2, 0x44, 0xac, 0, 0]); // odd-sized ID_SAMPLE_RATE, 44100 Hz
      file.writeUInt32LE(file.readUInt32LE(4) + rate.length, 4);
      file.writeUInt32LE((file.readUInt32LE(24) | (15 << 23)) >>> 0, 24);
      const data = Buffer.concat([file.subarray(0, 32), rate, file.subarray(32)]);
      const { format } = await mm.parseBuffer(data, 'audio/x-wavpack');
      expect(format.sampleRate).toBe(44100);
      expect(format.duration).toBe(2);
    });
    it('retains the sample rate from metadata preceding a cut', async () => {
      const file = await readFile(path.join(wavpackSamplePath, 'unknown-count-zero.wv'));
      const cut = file.subarray(file.readUInt32LE(4) + 8);
      cut.writeUInt32LE((cut.readUInt32LE(24) | (15 << 23)) >>> 0, 24);
      const metadata = Buffer.concat([cut.subarray(0, 32), Buffer.from([0x67, 2, 0x44, 0xac, 0, 0])]);
      metadata.writeUInt32LE(metadata.length - 8, 4);
      metadata.writeUInt32LE(0, 20); // no audio samples
      const { format } = await mm.parseBuffer(Buffer.concat([metadata, cut]), 'audio/x-wavpack');
      expect(format.sampleRate).toBe(44100);
      expect(format.duration).toBe(1);
    });
    it('rejects a stream with a missing odd-size metadata padding byte', async () => {
      const file = await readFile(path.join(wavpackSamplePath, 'unknown-count-zero.wv'));
      const header = Buffer.from(file.subarray(0, 32));
      header.writeUInt32LE(28, 4); // 24 header bytes plus a four-byte metadata sub-block
      const data = Buffer.concat([header, Buffer.from([0x40, 1, 0])]); // odd-sized ID_DUMMY without padding
      let rejection: unknown;
      try {
        await mm.parseStream(Readable.from([data], { objectMode: false }), 'audio/x-wavpack');
      } catch (error) {
        rejection = error;
      }
      expect(rejection).toBeInstanceOf(EndOfStreamError);
    });
    it('finishes a stream without a trailing APE tag', async () => {
      const file = await readFile(path.join(wavpackSamplePath, 'unknown-count-zero.wv'));
      const second = file.readUInt32LE(4) + 8;
      const end = second + file.readUInt32LE(second + 4) + 8;
      const { format } = await mm.parseStream(
        Readable.from([file.subarray(0, end)], { objectMode: false }),
        'audio/x-wavpack'
      );
      expect(format.duration).toBe(2);
    });
    it('preserves caller-owned input and tokenizer lifetime', async () => {
      const file = await readFile(path.join(wavpackSamplePath, 'unknown-count-sentinel.wv'));
      const original = Buffer.from(file);
      const tokenizer = fromBuffer(file);
      const close = tokenizer.close.bind(tokenizer);
      tokenizer.close = async () => expect.fail('must not close caller-owned input');
      try {
        const result = await mm.parseFromTokenizer(tokenizer);
        expect(result.format.duration).toBe(2);
        expect(file).toStrictEqual(original);
      } finally {
        await close();
      }
    });
    for (const [filename, samples] of [
      ['unknown-count-zero.wv', 88200],
      ['unknown-count-sentinel.wv', 88200],
      ['unknown-count-multichannel.wv', 8820]
    ] as const) {
      for (const parser of Parsers) {
        it(`derives a complete extent for ${filename} (${parser.description})`, async () => {
          const { format } = await parser.parse(path.join(wavpackSamplePath, filename), 'audio/x-wavpack');
          expect(format.numberOfSamples).toBe(samples);
          expect(format.duration).toBe(samples / 44100);
        });
      }
    }
    for (const source of ['buffer', 'stream']) {
      for (const defect of ['gap', 'incomplete group', 'truncated block']) {
        it(`does not invent a total from a ${defect} (${source})`, async () => {
          const file = await readFile(path.join(wavpackSamplePath, 'unknown-count-zero.wv'));
          const data = Buffer.from(file);
          const nextBlock = data.readUInt32LE(4) + 8;
          if (defect === 'gap') {
            data.writeUInt32LE(44101, nextBlock + 16);
          }
          if (defect === 'incomplete group') {
            data.writeUInt32LE(data.readUInt32LE(nextBlock + 24) & ~0x1000, nextBlock + 24);
          }
          const input = defect === 'truncated block' ? data.subarray(0, nextBlock + 40) : data;
          const parse =
            source === 'buffer'
              ? mm.parseBuffer(input, 'audio/x-wavpack')
              : mm.parseStream(Readable.from([input], { objectMode: false }), 'audio/x-wavpack');
          if (defect === 'truncated block') {
            let rejected = false;
            try {
              await parse;
            } catch {
              rejected = true;
            }
            expect(rejected).toBe(true);
          } else {
            expect((await parse).format.duration).toBeUndefined();
          }
        });
      }
    }

    function insertSubBlock(file: Buffer, subBlock: Buffer): Buffer {
      file.writeUInt32LE(file.readUInt32LE(4) + subBlock.length, 4);
      return Buffer.concat([file.subarray(0, 32), subBlock, file.subarray(32)]);
    }

    it('rejects an odd-sized sub-block with zero words', async () => {
      const file = await readFile(path.join(wavpackSamplePath, 'unknown-count-zero.wv'));
      const data = insertSubBlock(file, Buffer.from([0x40, 0])); // ID_DUMMY cannot have padding without a payload
      await expect(mm.parseBuffer(data, 'audio/x-wavpack')).rejects.toThrowError(
        'Invalid WavPack metadata sub-block size'
      );
    });

    it('rejects a DSD sub-block in a PCM block', async () => {
      const file = await readFile(path.join(wavpackSamplePath, 'unknown-count-zero.wv'));
      const data = insertSubBlock(file, Buffer.from([0x0e, 1, 0, 0])); // ID_DSD_BLOCK without the DSD flag
      await expect(mm.parseBuffer(data, 'audio/x-wavpack')).rejects.toThrowError(
        'Only expect DSD block if DSD-flag is set'
      );
    });

    it('rejects a truncated DSD metadata sub-block', async () => {
      const file = Buffer.from(await readFile(path.join(wavpackSamplePath, 'unknown-count-zero.wv')));
      const data = insertSubBlock(file, Buffer.from([0x0e, 0])); // ID_DSD_BLOCK with an empty payload
      let rejection: unknown;
      try {
        await mm.parseBuffer(data, 'audio/x-wavpack');
      } catch (error) {
        rejection = error;
      }
      expect(rejection).toBeInstanceOf(WavPackContentError);
      expect((rejection as Error).message).toBe('Truncated WavPack DSD metadata');
    });

    it('rejects a truncated sample-rate metadata sub-block', async () => {
      const file = Buffer.from(await readFile(path.join(wavpackSamplePath, 'unknown-count-zero.wv')));
      const data = insertSubBlock(file, Buffer.from([0x27, 1, 0, 0])); // ID_SAMPLE_RATE with two of three bytes
      let rejection: unknown;
      try {
        await mm.parseBuffer(data, 'audio/x-wavpack');
      } catch (error) {
        rejection = error;
      }
      expect(rejection).toBeInstanceOf(WavPackContentError);
      expect((rejection as Error).message).toBe('Truncated WavPack sample rate');
    });

    it('rejects a stream when skipping a non-initial block ends early', async () => {
      const file = await readFile(path.join(wavpackSamplePath, 'unknown-count-zero.wv'));
      const secondBlock = file.readUInt32LE(4) + 8;
      const tokenizer = await fromStream(Readable.from([file], { objectMode: false }));
      const ignore = tokenizer.ignore.bind(tokenizer);
      tokenizer.ignore = async length => (tokenizer.position < secondBlock ? ignore(length) : 0);
      const close = tokenizer.close.bind(tokenizer);
      let rejection: unknown;
      try {
        await mm.parseFromTokenizer(tokenizer);
      } catch (error) {
        rejection = error;
      } finally {
        await close();
      }
      expect(rejection).toBeInstanceOf(EndOfStreamError);
    });

    for (const filename of ['DSD128.wv', 'DSD128 high compression.wv']) {
      it(`derives DSD bit-sample totals for ${filename}`, async () => {
        const data = Buffer.from(await readFile(path.join(wavpackSamplePath, filename)));
        for (let offset = 0; offset + 32 <= data.length && data.toString('ascii', offset, offset + 4) === 'wvpk'; ) {
          data.writeUInt32LE(0xffffffff, offset + 12);
          offset += data.readUInt32LE(offset + 4) + 8;
        }
        const { format } = await mm.parseBuffer(data, 'audio/x-wavpack');
        expect(format.numberOfSamples).toBe(564480);
        expect(format.duration).toBe(0.1);
      });
    }
    it('reads 40-bit counts/indexes without shifts truncating the high byte', () => {
      const data = Buffer.alloc(32);
      data.write('wvpk');
      data[10] = 1;
      data[11] = 2;
      data.writeUInt32LE(123, 12);
      data.writeUInt32LE(456, 16);
      const header = BlockHeaderToken.get(data, 0);
      expect(header.totalSamples).toBe(2 * 0xffffffff + 123);
      expect(header.blockIndex).toBe(0x100000000 + 456);
      data.writeUInt32LE(0xffffffff, 12);
      expect(BlockHeaderToken.get(data, 0).totalSamples).toBe(-1);
    });
  });
  it.each([
    [2, 4, 20],
    [1, 4, 12],
    [2, 0, 24]
  ])(
    'subtracts the shift from the stored bytes per sample (%i, shift %i)',
    async (storedBytes, shift, bitsPerSample) => {
      const file = Buffer.from(await readFile(path.join(wavpackSamplePath, 'unknown-count-multichannel.wv')));
      const flags = file.readUInt32LE(24) & ~0x3e003; // BYTES_STORED and SHIFT_MASK
      file.writeUInt32LE((flags | storedBytes | (shift << 13)) >>> 0, 24);
      const { format } = await mm.parseBuffer(file, 'audio/x-wavpack');
      expect(format.bitsPerSample).toBe(bitsPerSample);
    }
  );
  describe('number of channels', () => {
    for (const parser of Parsers) {
      it(`adds up the channels of the blocks of a multichannel file (${parser.description})`, async () => {
        const filePath = path.join(wavpackSamplePath, 'unknown-count-multichannel.wv');
        const { format } = await parser.parse(filePath, 'audio/x-wavpack');
        expect(format.numberOfChannels).toBe(6);
      });
    }

    it('counts a mono block as one channel', async () => {
      const file = Buffer.from(await readFile(path.join(wavpackSamplePath, 'unknown-count-multichannel.wv')));
      const secondBlock = file.readUInt32LE(4) + 8;
      file.writeUInt32LE((file.readUInt32LE(secondBlock + 24) | 4) >>> 0, secondBlock + 24); // MONO_FLAG
      const { format } = await mm.parseBuffer(file, 'audio/x-wavpack');
      expect(format.numberOfChannels).toBe(5);
    });
  });
  describe('codec: WavPack', () => {
    function checkFormat(format: IFormat) {
      expect(format.container, 'format.container').toBe('WavPack');
      expect(format.tagTypes, 'format.tagTypes').toStrictEqual(['APEv2']);
      expect(format.duration!, 'format.duration').closeTo(2.123, 1 / 1000);
      expect(format.audioCodec?.name, 'format.audioCodec.name').toBe('wavpack');
      expect(format.audioCodec?.profile, 'format.audioCodec.profile').toBeUndefined();
      expect(format.hasAudio, 'format.hasAudio').toBe(true);
      expect(format.hasVideo, 'format.hasVideo').toBe(false);
    }

    function checkCommon(common: ICommonTagsResult) {
      expect(common.title, 'common.title').toBe("Sinner's Prayer");
      expect(common.artists, 'common.artist').toStrictEqual(['Beth Hart', 'Joe Bonamassa']);
    }

    const wv1 = path.join(wavpackSamplePath, "MusicBrainz - Beth Hart - Sinner's Prayer.wv");

    for (const parser of Parsers) {
      it(parser.description, async () => {
        const { format, common } = await parser.parse(wv1, 'audio/x-wavpack');
        checkFormat(format);
        checkCommon(common);
      });
    }
  });

  describe('codec: DSD128', () => {
    function checkFormat(format: IFormat) {
      expect(format.container, 'format.container').toBe('WavPack');
      expect(format.audioCodec?.name, 'format.audioCodec.name').toBe('wavpack');
      expect(format.audioCodec?.profile, 'format.audioCodec.profile').toBe('DSD');
      expect(format.numberOfSamples, 'format.numberOfSamples').toStrictEqual(564480);
      expect(format.sampleRate, 'format.sampleRate').toBe(5644800);
      expect(format.duration, 'format.duration').toBe(0.1);
      expect(format.tagTypes, 'format.tagTypes').toStrictEqual([]);
    }

    const wv1 = path.join(wavpackSamplePath, 'DSD128.wv');

    for (const parser of Parsers) {
      it(parser.description, async () => {
        const { format } = await parser.parse(wv1, 'audio/x-wavpack');
        checkFormat(format);
      });
    }
  });

  describe('codec: DSD128 compressed', () => {
    function checkFormat(format: IFormat) {
      expect(format.container, 'format.container').toBe('WavPack');
      expect(format.audioCodec?.name, 'format.audioCodec.name').toBe('wavpack');
      expect(format.audioCodec?.profile, 'format.audioCodec.profile').toBe('DSD');
      expect(format.numberOfSamples, 'format.numberOfSamples').toStrictEqual(564480);
      expect(format.sampleRate, 'format.sampleRate').toBe(5644800);
      expect(format.duration, 'format.duration').toBe(0.1);
      expect(format.tagTypes, 'format.tagTypes').toStrictEqual([]);
      expect(format.bitrate!).closeTo(4810400, 1);
    }

    const wv1 = path.join(wavpackSamplePath, 'DSD128 high compression.wv');

    for (const parser of Parsers) {
      it(parser.description, async () => {
        const { format } = await parser.parse(wv1, 'audio/x-wavpack');
        checkFormat(format);
      });
    }
  });
});
