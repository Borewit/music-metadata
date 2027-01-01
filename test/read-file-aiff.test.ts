import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fromBuffer } from 'strtok3';
import { AiffContentError } from '../lib/aiff/AiffToken.js';
import * as mm from '../lib/index.js';
import { parseBuffer, UnexpectedFileContentError } from '../lib/index.js';
import { Parsers } from './helpers/metadata-parsers.js';
import { sampleFile, samplePath } from './helpers/util.js';

describe('Parse AIFF (Audio Interchange File Format)', () => {
  const aiffSamplePath = path.join(samplePath, 'aiff');

  const ULAW = 'pcm_mulaw';

  for (const chunkId of ['ID3 ', 'NAME']) {
    it(`rejects a forged ${chunkId} chunk size before allocating`, async () => {
      const file = Buffer.alloc(20);
      file.write('FORM');
      file.writeUInt32BE(12, 4);
      file.write('AIFF', 8);
      file.write(chunkId, 12);
      file.writeUInt32BE(0xffffffff, 16);
      await expect(mm.parseBuffer(file, 'audio/aiff')).rejects.toThrowError({
        asymmetricMatch: (error: Error) =>
          error instanceof AiffContentError &&
          expect
            .stringContaining(`Chunk ${chunkId} size 4294967295 exceeds remaining FORM data`)
            .asymmetricMatch(error.message)
      });
    });
  }

  it('rejects a FORM size smaller than its type field', async () => {
    const file = Buffer.alloc(12);
    file.write('FORM');
    file.writeUInt32BE(3, 4);
    file.write('AIFF', 8);
    await expect(mm.parseBuffer(file, 'audio/aiff')).rejects.toThrowError({
      asymmetricMatch: (error: Error) =>
        error instanceof AiffContentError &&
        expect.stringContaining('Invalid FORM chunk size: 3').asymmetricMatch(error.message)
    });
  });

  function checkFormat(
    format: mm.IFormat,
    compressionType: string,
    sampleRate: number,
    channels: number,
    bitsPerSample: number,
    samples: number
  ) {
    const lossless = compressionType === 'pcm_s8';
    const dataFormat = lossless ? 'AIFF' : 'AIFF-C';
    expect(format.sampleRate, 'format.sampleRate should be defined').toBeDefined();
    const duration = samples / format.sampleRate;
    expect(format.container, `format.container = '${dataFormat}'`).toBe(dataFormat);
    expect(format.lossless, `format.lossless = ${lossless}`).toBe(lossless);
    expect(format.sampleRate, `format.sampleRate = ${sampleRate} kHz`).toBe(sampleRate);
    expect(format.bitsPerSample, `format.bitsPerSample = ${bitsPerSample} bit`).toBe(bitsPerSample);
    expect(format.numberOfChannels, `format.numberOfChannels = ${channels} channels`).toBe(channels);
    expect(format.numberOfSamples, `format.numberOfSamples = ${samples} samples`).toBe(samples);
    expect(format.duration, `format.duration = ${duration} sec.`).toBe(duration);
    expect(format.audioCodec?.name, `format.codec = ${compressionType}`).toBe(compressionType);
    expect(format.hasAudio, 'format.hasAudio').toBe(true);
    expect(format.hasVideo, 'format.hasVideo').toBe(false);
  }

  describe('Parse AIFF', () => {
    for (const parser of Parsers) {
      it(parser.description, async () => {
        // AIFF file, AIFF file, stereo 8-bit data
        // Source: http://www-mmsp.ece.mcgill.ca/Documents/AudioFormats/AIFF/Samples.html
        const { format } = await parser.parse(path.join(aiffSamplePath, 'M1F1-int8-AFsp.aif'), 'audio/aiff');
        checkFormat(format, 'pcm_s8', 8000, 2, 8, 23493);
        expect(format.bitrate!).closeTo(128000, 1e-6);
      });
    }
  });

  describe('Parse AIFF-C', () => {
    for (const parser of Parsers) {
      it(parser.description, async () => {
        // AIFF-C file, stereo A-law data (compression type: alaw)
        // Source: http://www-mmsp.ece.mcgill.ca/Documents/AudioFormats/AIFF/Samples.html
        const { format } = await parser.parse(path.join(aiffSamplePath, 'M1F1-AlawC-AFsp.aif'), 'audio/aiff');
        checkFormat(format, 'pcm_alaw', 8000, 2, 16, 23493);
        expect(format.bitrate!).closeTo(128000, 1e-6);
      });
    }

    // Issue: https://github.com/Borewit/music-metadata/issues/1211
    it('Uncompressed AIFC', async () => {
      const filePath = path.join(aiffSamplePath, 'hit-broken.aif');

      const { format } = await mm.parseFile(filePath);

      expect(format.container, 'format.container').toBe('AIFF-C');
      expect(format.audioCodec?.name, 'format.audioCodec.name').toBe('pcm_f32be');
      // The file names no compression
      expect(format.audioCodec?.description, 'format.audioCodec.description').toBeUndefined();
      expect(format.sampleRate, 'format.sampleRate').toBe(44100);
      expect(format.lossless, 'format.lossless').toBe(true);
    });

    it.each(['NONE', 'sowt', 'twos'])('reports %s AIFF-C as lossless', async compressionType => {
      const file = Buffer.alloc(42);
      file.write('FORM');
      file.writeUInt32BE(34, 4);
      file.write('AIFC', 8);
      file.write('COMM', 12);
      file.writeUInt32BE(22, 16);
      file.writeUInt16BE(1, 20); // Mono
      file.writeUInt16BE(16, 26); // Bits per sample
      file.set([0x40, 0x0b, 0xfa, 0x00], 28); // 8000 Hz, 80-bit extended
      file.write(compressionType, 38);

      const { format } = await mm.parseBuffer(file, 'audio/aiff');

      expect(format.container).toBe('AIFF-C');
      expect(format.lossless).toBe(true);
    });
  });

  describe('Parse perverse Files', () => {
    describe('AIFF-C file (9 samples) with an odd length intermediate chunk', () => {
      for (const parser of Parsers) {
        it(parser.description, async () => {
          const { format } = await parser.parse(path.join(aiffSamplePath, 'Pmiscck.aif'), 'audio/aiff');
          checkFormat(format, ULAW, 8000, 1, 16, 9);
        });
      }
    });

    describe('AIFF-C file with 0 samples (no SSND chunk)', () => {
      for (const parser of Parsers) {
        it(parser.description, async () => {
          const { format } = await parser.parse(path.join(aiffSamplePath, 'Pnossnd.aif'), 'audio/aiff');
          checkFormat(format, ULAW, 8000, 1, 16, 0);
        });
      }
    });

    describe('AIFF-C file (9 samples), SSND chunk has a 5 byte offset to the data and trailing junk in the SSND chunk', () => {
      for (const parser of Parsers) {
        it(parser.description, async () => {
          const { format } = await parser.parse(path.join(aiffSamplePath, 'Poffset.aif'), 'audio/aiff');
          checkFormat(format, ULAW, 8000, 1, 16, 9);
        });
      }
    });

    describe('AIFF-C file (9 samples) with SSND chunk ahead of the COMM chunk', () => {
      for (const parser of Parsers) {
        it(parser.description, async () => {
          const { format } = await parser.parse(path.join(aiffSamplePath, 'Porder.aif'), 'audio/aiff');
          checkFormat(format, ULAW, 8000, 1, 16, 9);
        });
      }
    });

    describe('AIFF-C file (9 samples) with trailing junk after the FORM chunk', () => {
      for (const parser of Parsers) {
        it(parser.description, async () => {
          const { format } = await parser.parse(path.join(aiffSamplePath, 'Ptjunk.aif'), 'audio/aiff');
          checkFormat(format, ULAW, 8000, 1, 16, 9);
        });
      }
    });

    describe('AIFF-C file (9 samples) with COMM chunk declaring 92 bytes (1 byte longer than actual file length), SSND with 9 bytes, missing trailing fill byte', () => {
      for (const parser of Parsers) {
        it(parser.description, async () => {
          const { format } = await parser.parse(path.join(aiffSamplePath, 'Fnonull.aif'), 'audio/aiff');
          checkFormat(format, ULAW, 8000, 1, 16, 9);
        });
      }
    });
  });

  // Issue: https://github.com/Borewit/music-metadata/issues/643
  it('parses the "(c) " tag', async () => {
    const filePath = path.join(aiffSamplePath, 'No Sanctuary Here.aiff');

    const { format, common } = await mm.parseFile(filePath);

    expect(format.container, 'format.container').toBe('AIFF');
    expect(format.audioCodec?.name, 'format.audioCodec.name').toBe('pcm_s16be');

    expect(common.album, 'common.album').toBe('Hdtracks 2020 Hi-Res Sampler');
    expect(common.artist, 'common.artists').toBe('Chris Jones');
    expect(common.artists, 'a display credit is not an artist list').toBeUndefined();
    expect(common.encoderSettings, 'common.encodersettings').toBe('Lavf58.29.100');
    expect(common.year, 'common.year').toBe(2020);
  });

  it('text chunks', async () => {
    const filePath = path.join(aiffSamplePath, 'M1F1-AlawC-AFsp.aif');

    const { format, common } = await mm.parseFile(filePath);

    expect(format.container, 'format.container').toBe('AIFF-C');
    expect(format.audioCodec, 'format.audioCodec').toEqual({ name: 'pcm_alaw', id: 'alaw', description: 'Alaw 2:1' });

    expect(common.comments, 'common.comment').toStrictEqual([
      { text: 'AFspdate: 2003-01-30 03:28:34 UTC' },
      { text: 'user: kabal@CAPELLA' },
      { text: 'program: CopyAudio' }
    ]);
  });

  const chunk = (id: string, data: Buffer) => {
    const header = Buffer.alloc(8);
    header.write(id);
    header.writeUInt32BE(data.length, 4);
    return Buffer.concat([header, data, Buffer.alloc(data.length % 2)]);
  };

  it.each([
    ['UTF-8, as FFmpeg writes', 'Título ☃', ['AIFF text chunks are read as UTF-8, not as ASCII']],
    ['ASCII', 'Title', []]
  ])('reads text in %s', async (_encoding, text, warnings) => {
    const bytes = Buffer.from(text);
    const file = chunk('FORM', Buffer.concat([Buffer.from('AIFF'), chunk('NAME', bytes), chunk('(c) ', bytes)]));

    const { common, quality } = await mm.parseBuffer(file, 'audio/aiff');

    expect(common.title).toBe(text);
    expect(common.copyright).toBe(text);
    expect(quality.warnings.map(({ message }) => message)).toStrictEqual(warnings);
  });

  describe('COMT chunk', () => {
    const commentEntry = (marker: number, text: string, count?: number) => {
      const textBytes = Buffer.from(text);
      const header = Buffer.alloc(8);
      header.writeUInt32BE(0, 0);
      header.writeInt16BE(marker, 4);
      header.writeUInt16BE(count ?? textBytes.length, 6);
      return Buffer.concat([header, textBytes, Buffer.alloc(textBytes.length % 2)]);
    };

    const comt = (numComments: number, entries: Buffer[]) => {
      const count = Buffer.alloc(2);
      count.writeUInt16BE(numComments, 0);
      const payload = Buffer.concat([count, ...entries]);
      return chunk('FORM', Buffer.concat([Buffer.from('AIFF'), chunk('COMT', payload)]));
    };

    describe('reads a comment written by SoX', () => {
      for (const parser of Parsers) {
        it(parser.description, async () => {
          // sox -n -r 8000 -c 1 -b 16 --comment "Comment written by SoX" sox-comment.aiff synth 0.1 sine 440
          const filePath = sampleFile('aiff/sox-comment.aiff');
          const { common, native, quality } = await parser.parse(filePath, 'audio/aiff');

          expect(common.comments).toStrictEqual([{ text: 'Comment written by SoX' }]);
          expect(native.AIFF).toStrictEqual([{ id: 'COMT', value: 'Comment written by SoX' }]);
          expect(quality.warnings).toStrictEqual([]);
        });
      }
    });

    it('reads marker-0 comments with odd-length padding and skips marker comments', async () => {
      const file = comt(3, [commentEntry(0, 'First'), commentEntry(1, 'Marker note'), commentEntry(0, 'Second')]);

      const { common, native, quality } = await mm.parseBuffer(file, 'audio/aiff');

      expect(common.comments).toStrictEqual([{ text: 'First' }, { text: 'Second' }]);
      expect(native.AIFF).toStrictEqual([
        { id: 'COMT', value: 'First' },
        { id: 'COMT', value: 'Second' }
      ]);
      expect(quality.warnings).toStrictEqual([]);
    });

    it('reads a last comment of odd length without its pad byte', async () => {
      const file = comt(2, [commentEntry(0, 'First'), commentEntry(0, 'Third').subarray(0, -1)]);

      const { common, quality } = await mm.parseBuffer(file, 'audio/aiff');

      expect(common.comments).toStrictEqual([{ text: 'First' }, { text: 'Third' }]);
      expect(quality.warnings).toStrictEqual([]);
    });

    it('keeps comments before a truncated entry and records a warning', async () => {
      const file = comt(2, [commentEntry(0, 'First'), commentEntry(0, 'Cut', 20)]);

      const { common, native, quality } = await mm.parseBuffer(file, 'audio/aiff');

      expect(common.comments).toStrictEqual([{ text: 'First' }]);
      expect(native.AIFF).toStrictEqual([{ id: 'COMT', value: 'First' }]);
      expect(quality.warnings.map(({ message }) => message)).toStrictEqual(['Truncated AIFF comments chunk']);
    });

    it('warns on a chunk shorter than 2 bytes without losing following chunks', async () => {
      const comtChunk = chunk('COMT', Buffer.alloc(1));
      const nameChunk = chunk('NAME', Buffer.from('Title'));
      const file = chunk('FORM', Buffer.concat([Buffer.from('AIFF'), comtChunk, nameChunk]));

      const { common, quality } = await mm.parseBuffer(file, 'audio/aiff');

      expect(common.comments).toBeUndefined();
      expect(common.title).toBe('Title');
      expect(quality.warnings.map(({ message }) => message)).toStrictEqual(['Truncated AIFF comments chunk']);
    });

    it('rejects a comment count exceeding maxMetadataEntries', async () => {
      const file = comt(2, [commentEntry(0, 'First'), commentEntry(0, 'Second')]);

      await expect(mm.parseBuffer(file, 'audio/aiff', { maxMetadataEntries: 1 })).rejects.toThrowError({
        asymmetricMatch: (error: Error) =>
          error instanceof AiffContentError &&
          expect.stringContaining('Comment count 2 exceeds entry limit 1').asymmetricMatch(error.message)
      });
    });
  });

  it('does not loop on a chunk length of 0 (CWE-835)', async () => {
    const filePath = path.join(aiffSamplePath, 'CWE-835-01.aiff');

    await expect(mm.parseFile(filePath)).rejects.toThrowError({
      asymmetricMatch: (error: Error) =>
        error instanceof UnexpectedFileContentError &&
        expect.stringMatching(/COMMON CHUNK size should always be at least 22/).asymmetricMatch(error.message)
    });
  });
});

describe('AIFF sound-data bitrate', () => {
  function chunk(id: string, payload: Buffer): Buffer {
    const header = Buffer.alloc(8);
    header.write(id);
    header.writeUInt32BE(payload.length, 4);
    return Buffer.concat([header, payload, Buffer.alloc(payload.length & 1)]);
  }

  function sample({ soundFirst = false, offset = 0, frames = 8, soundBytes = 16 } = {}): Buffer {
    const common = Buffer.alloc(18);
    common.writeUInt16BE(1); // Mono
    common.writeUInt32BE(frames, 2);
    common.writeUInt16BE(16, 6);
    common.set([0x40, 0x0b, 0xfa, 0x00], 8); // 8000 Hz, 80-bit extended
    const sound = Buffer.alloc(8 + offset + soundBytes);
    sound.writeUInt32BE(offset);
    const chunks = [chunk('COMM', common), chunk('SSND', sound)];
    if (soundFirst) {
      chunks.reverse();
    }
    return chunk('FORM', Buffer.concat([Buffer.from('AIFF'), ...chunks, chunk('NAME', Buffer.from('Title'))]));
  }

  it('reports the COMM timing to observers before the following title', async () => {
    let duration: number | undefined;
    await mm.parseBuffer(sample(), 'audio/aiff', {
      observer: ({ tag, metadata }) => {
        if (tag.type === 'common' && tag.id === 'title') {
          duration = metadata.format.duration;
        }
      }
    });
    expect(duration).toBe(0.001);
  });

  it('omits timing fields that overflow at extreme finite rates', async () => {
    const data = sample();
    const rateOffset = data.indexOf('COMM') + 16;
    data.set(Buffer.from('3c018000000000000000', 'hex'), rateOffset); // 2^-1022 Hz
    const slow = await mm.parseBuffer(data, 'audio/aiff');
    expect(slow.format.duration).toBeUndefined();
    expect(slow.format.bitrate).toBeUndefined();

    data.set(Buffer.from('43fe8000000000000000', 'hex'), rateOffset); // 2^1023 Hz
    const fast = await mm.parseBuffer(data, 'audio/aiff');
    expect(fast.format.duration).toBe(8 / 2 ** 1023);
    expect(fast.format.bitrate).toBeUndefined();
  });

  it('rejects text chunks that exceed the decoded-value allocation limit', async () => {
    const file = chunk('FORM', Buffer.concat([Buffer.from('AIFF'), chunk('NAME', Buffer.from([0, 0]))]));
    await expect(mm.parseBuffer(file, { mimeType: 'audio/aiff' }, { maxMetadataEntries: 1 })).rejects.toThrowError({
      asymmetricMatch: (error: Error) =>
        error instanceof AiffContentError &&
        expect.stringContaining('Text value count 3 exceeds entry limit 1').asymmetricMatch(error.message)
    });
  });

  for (const source of ['buffer', 'stream', 'blob']) {
    async function parse(data: Buffer) {
      return source === 'buffer'
        ? mm.parseBuffer(data, 'audio/aiff')
        : source === 'blob'
          ? mm.parseBlob(new Blob([Uint8Array.from(data)], { type: 'audio/aiff' }))
          : mm.parseStream(Readable.from([data], { objectMode: false }), 'audio/aiff');
    }

    for (const [rate, encoded] of [
      [44100.5, '400eac44800000000000'],
      [96001, '400fbb80800000000000']
    ] as const) {
      it(`preserves the extended COMM sample rate of ${rate} Hz (${source})`, async () => {
        const data = sample();
        data.set(Buffer.from(encoded, 'hex'), data.indexOf('COMM') + 16);
        const { format } = await parse(data);
        expect(format.sampleRate).toBe(rate);
        expect(format.duration).toBe(8 / rate);
        expect(format.bitrate).toBe(128 / (8 / rate));
      });
    }

    it(`keeps the frame count without deriving timing from a non-finite rate (${source})`, async () => {
      const data = sample();
      data.set(Buffer.from('7fff8000000000000000', 'hex'), data.indexOf('COMM') + 16);
      const { format } = await parse(data);
      expect(format.numberOfSamples).toBe(8);
      expect(format.sampleRate).toBeUndefined();
      expect(format.duration).toBeUndefined();
      expect(format.bitrate).toBeUndefined();
    });

    for (const soundFirst of [false, true]) {
      for (const offset of [0, 5]) {
        it(`excludes the SSND header and ${offset} alignment bytes, soundFirst=${soundFirst} (${source})`, async () => {
          const { format, common } = await parse(sample({ soundFirst, offset }));
          expect(format.bitrate).toBe(128000);
          expect(format.duration).toBe(0.001);
          expect(format.numberOfSamples).toBe(8);
          expect(common.title, 'the following chunk remains aligned').toBe('Title');
        });
      }
    }

    it(`does not derive a bitrate from zero-duration audio (${source})`, async () => {
      const { format } = await parse(sample({ frames: 0, soundBytes: 0 }));
      expect(format.duration).toBe(0);
      expect(format.bitrate).toBeUndefined();
    });

    it(`rejects an alignment offset beyond the sound-data chunk (${source})`, async () => {
      const data = sample();
      const start = data.indexOf('SSND') + 8;
      data.writeUInt32BE(17, start);
      await expect(parse(data)).rejects.toThrowError({
        asymmetricMatch: (error: Error) =>
          error instanceof AiffContentError && expect.stringContaining('offset exceeds').asymmetricMatch(error.message)
      });
    });

    it(`rejects an SSND chunk too short to contain its header (${source})`, async () => {
      const data = chunk('FORM', Buffer.concat([Buffer.from('AIFF'), chunk('SSND', Buffer.alloc(4))]));
      await expect(parse(data)).rejects.toThrowError({
        asymmetricMatch: (error: Error) =>
          error instanceof AiffContentError &&
          expect.stringContaining('SSND chunk is too small').asymmetricMatch(error.message)
      });
    });
  }
});

describe('AIFC duration', () => {
  const samples = [
    { name: 'openclaw-ima4-mono.aifc', frames: 28224, channels: 1, bytes: 14994 },
    { name: 'openclaw-ima4-stereo.aifc', frames: 28224, channels: 2, bytes: 29988 },
    { name: 'openclaw-ima4-decoded-frames.aifc', frames: 28224, channels: 1, bytes: 14994 },
    { name: 'openclaw-ima4-malformed-packets.aifc', frames: 441, channels: 1, bytes: 14995 },
    {
      name: 'openclaw-alaw.aifc',
      frames: 441,
      channels: 1,
      bytes: 441,
      codec: 'pcm_alaw'
    },
    {
      name: 'openclaw-ulaw.aifc',
      frames: 441,
      channels: 1,
      bytes: 441,
      codec: 'pcm_mulaw'
    },
    { name: 'ima4-sound-first-offset.aifc', frames: 28224, channels: 1, bytes: 14994 }
  ];

  for (const sample of samples) {
    for (const parser of Parsers) {
      it(`${sample.name} (${parser.description})`, async () => {
        const { format } = await parser.parse(path.join(samplePath, 'aiff', sample.name), 'audio/aiff', {
          duration: true
        });
        expect(format.audioCodec?.name).toBe(sample.codec ?? 'adpcm_ima_qt');
        expect(format.numberOfChannels).toBe(sample.channels);
        expect(format.numberOfSamples).toBe(sample.frames);
        expect(format.duration).toBe(sample.frames / 44100);
        expect(format.bitrate).toBe((8 * sample.bytes) / (sample.frames / 44100));
      });
    }
  }

  let data: Buffer;
  beforeAll(async () => {
    data = await readFile(path.join(samplePath, 'aiff', 'openclaw-ima4-mono.aifc'));
  });

  for (const [rate, encoded] of [
    ['positive infinity', '7fff8000000000000000'],
    ['2^1039 Hz', '440e8000000000000000']
  ]) {
    it(`expands confirmed IMA4 packets without reporting timing for ${rate}`, async () => {
      const input = Buffer.from(data);
      input.set(Buffer.from(encoded, 'hex'), input.indexOf('COMM') + 16);
      const { format } = await mm.parseBuffer(input, 'audio/aiff');
      expect(format.numberOfSamples).toBe(28224);
      expect(format.sampleRate).toBeUndefined();
      expect(format.duration).toBeUndefined();
      expect(format.bitrate).toBeUndefined();
    });
  }

  for (const field of ['channels', 'frames', 'sample rate', 'packet count']) {
    it(`does not expand an invalid or uncorroborated ${field}`, async () => {
      const input = Buffer.from(data);
      const common = input.indexOf('COMM') + 8;
      if (field === 'channels') {
        input.writeUInt16BE(0, common);
      }
      if (field === 'frames') {
        input.writeUInt32BE(0, common + 2);
      }
      if (field === 'sample rate') {
        input.fill(0, common + 8, common + 18);
      }
      if (field === 'packet count') {
        input.writeUInt32BE(442, common + 2);
      }
      const { format } = await mm.parseBuffer(input, 'audio/aiff');
      expect(format.numberOfSamples).toBe(field === 'frames' ? 0 : field === 'packet count' ? 442 : 441);
    });
  }

  it('does not expand counts without SSND', async () => {
    const input = Buffer.from(data);
    input.write('JUNK', input.indexOf('SSND'));
    const { format } = await mm.parseBuffer(input, 'audio/aiff');
    expect(format.numberOfSamples).toBe(441);
    expect(format.duration).toBe(0.01);
  });

  it('does not expand a physically truncated unknown-size stream', async () => {
    const sound = data.indexOf('SSND') + 8;
    const { format } = await mm.parseStream(
      Readable.from([data.subarray(0, sound + 8 + 34)], { objectMode: false }),
      'audio/aiff'
    );
    expect(format.numberOfSamples).toBe(441);
    expect(format.duration).toBe(0.01);
  });

  it('preserves caller-owned tokenizer position and lifetime', async () => {
    const input = Buffer.concat([data, Buffer.from('trailing')]);
    const tokenizer = fromBuffer(input, { fileInfo: { mimeType: 'audio/aiff' } });
    try {
      const { format } = await mm.parseFromTokenizer(tokenizer);
      expect(format.numberOfSamples).toBe(28224);
      expect(format.duration).toBe(0.64);
      expect(tokenizer.position).toBe(data.length);
      const tail = Buffer.alloc(8);
      await tokenizer.readBuffer(tail);
      expect(tail.toString()).toBe('trailing');
    } finally {
      await tokenizer.close();
    }
  });
});

// Replicate the duration contract used by OpenClaw's Matrix media integration:
// https://github.com/openclaw/openclaw/blob/6e298fbd79e0d4896b438555434eeccb90de4f2e/extensions/matrix/src/matrix/send/media.test.ts
// Fixtures contain 441 packets/frames at 44,100 Hz, with an odd-sized JUNK
// chunk before COMM. IMA4 packets contain 64 decoded frames per channel.
// OpenClaw currently corrects Apple packet counts in its application adapter;
// assert the expected duration directly here so that workaround is unnecessary.
describe('OpenClaw integration: Matrix media duration', () => {
  for (const { name, durationMs, channels } of [
    { name: 'ima4-mono', durationMs: 640, channels: 1 },
    { name: 'ima4-stereo', durationMs: 640, channels: 2 },
    { name: 'ima4-decoded-frames', durationMs: 640, channels: 1 },
    { name: 'alaw', durationMs: 10, channels: 1 },
    { name: 'ulaw', durationMs: 10, channels: 1 },
    { name: 'ima4-malformed-packets', durationMs: 10, channels: 1 }
  ]) {
    it(`resolves ${name} to ${durationMs} ms`, async () => {
      const fileName = `openclaw-${name}.aifc`;
      const buffer = await readFile(path.join(samplePath, 'aiff', fileName));
      // Keep the public API, hints and options identical to resolveMediaDurationMs.
      const { format, common } = await parseBuffer(
        buffer,
        { mimeType: 'audio/aiff', size: buffer.byteLength, path: fileName },
        { duration: true, skipCovers: true }
      );
      expect(format.container).toBe('AIFF-C');
      expect(format.sampleRate).toBe(44100);
      expect(format.numberOfChannels).toBe(channels);
      expect(common.title).toBe(`OpenClaw duration regression: ${name}`);
      expect(format.duration).toBeTypeOf('number');
      expect(Number.isFinite(format.duration)).toBe(true);
      expect(Math.max(0, Math.round(format.duration! * 1000))).toBe(durationMs);
    });
  }
});
