import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fromBuffer } from 'strtok3';
import * as mm from '../lib/index.js';
import { crc } from '../lib/ogg/OggCrc.js';
import { samplePath } from './helpers/util.js';

const sample = (name: string) => readFile(path.join(samplePath, 'ogg', name));

/**
 * Give the file another stream serial number, as the links of a chained file have
 */
function withSerial(data: Buffer, serial: number): Buffer {
  const result = Buffer.from(data);
  for (let offset = 0; offset < result.length; ) {
    const segments = result[offset + 26];
    const end =
      offset +
      27 +
      segments +
      result.subarray(offset + 27, offset + 27 + segments).reduce((sum, lace) => sum + lace, 0);
    result.writeUInt32LE(serial, offset + 14);
    result.writeUInt32LE(0, offset + 22);
    result.writeUInt32LE(crc(result.subarray(offset, end)), offset + 22);
    offset = end;
  }
  return result;
}

function pageOffsets(data: Buffer): number[] {
  const offsets: number[] = [];
  for (let offset = 0; offset < data.length; ) {
    offsets.push(offset);
    const laces = data.subarray(offset + 27, offset + 27 + data[offset + 26]);
    offset += 27 + laces.length + laces.reduce((sum, lace) => sum + lace, 0);
  }
  return offsets;
}

const parse = (data: Uint8Array, options?: mm.IOptions) => mm.parseBuffer(data, 'audio/ogg', options);

describe('Chained Ogg files', () => {
  describe.each([
    ['Vorbis', 'nirvana-2sec.vorbis.ogg'],
    ['Opus', 'nirvana-2sec.opus.ogg'],
    ['Speex', 'audio.speex.ogg']
  ])('%s', (_codec, name) => {
    it('adds up the durations', async () => {
      const data = await sample(name);
      const { format: single, common: tags } = await parse(data, { duration: true });
      const chained = Buffer.concat([data, withSerial(data, 1), withSerial(data, 2)]);
      const { common, format, quality } = await parse(chained, { duration: true });
      expect(format.duration!).closeTo(single.duration! * 3, 1e-9);
      expect(format.numberOfSamples).toBe(single.numberOfSamples! * 3);
      expect(format.codec).toBe(single.codec);
      expect(quality.warnings).toStrictEqual([]);
      expect(format.trackInfo).toHaveLength(1);
      expect(format.trackInfo[0].duration).toBe(format.duration);
      expect(format.containerDuration).toBe(format.duration);
      expect(common, 'tags of the first link, once').toStrictEqual(tags);

      const stream = await mm.parseStream(Readable.from([chained], { objectMode: false }), 'audio/ogg', {
        duration: true
      });
      expect(stream.format.duration).toBe(format.duration);
      expect(stream.format.bitrate).toBe(format.bitrate);
    });
  });

  it('gives the same bitrate as a single file', async () => {
    for (const name of ['nirvana-2sec.vorbis.ogg', 'nirvana-2sec.opus.ogg']) {
      const data = await sample(name);
      const single = await parse(data, { duration: true });
      const chained = await parse(Buffer.concat([data, withSerial(data, 1)]), { duration: true });
      expect(chained.format.bitrate!, name).closeTo(single.format.bitrate!, 0.001);
      expect(chained.format.trackInfo[0].bitrate!, name).closeTo(single.format.trackInfo[0].bitrate!, 0.001);
    }
  });

  it('ends the last chapter with the first link', async () => {
    const data = await sample('chapters.opus');
    const { common, format } = await parse(data, { duration: true, includeChapters: true });
    expect(common.chapters).not.toHaveLength(0);
    const chained = await parse(Buffer.concat([data, withSerial(data, 1)]), { duration: true, includeChapters: true });
    expect(chained.common.chapters).toStrictEqual(common.chapters);
    expect(chained.format.duration!).closeTo(format.duration! * 2, 1e-9);
  });

  it('keeps the first link when a page of another has an unknown serial number', async () => {
    const data = await sample('generated-vorbis.ogg');
    const invalid = withSerial(data, 1);
    const second = 27 + invalid[26] + invalid.subarray(27, 27 + invalid[26]).reduce((sum, lace) => sum + lace, 0);
    invalid.writeUInt32LE(99, second + 14);
    const { format, quality } = await parse(Buffer.concat([data, invalid]), { duration: true });
    expect(format.duration).toBe((await parse(data)).format.duration);
    expect(quality.warnings).not.toHaveLength(0);
  });

  it('warns that only the first link is read without the duration option', async () => {
    const data = await sample('generated-vorbis.ogg');
    const { format, quality } = await parse(Buffer.concat([data, withSerial(data, 1)]));
    expect(format.duration).toBe((await parse(data)).format.duration);
    expect(quality.warnings).toStrictEqual([
      { message: 'Chained Ogg file: without the duration option, only the first part is read' }
    ]);
  });

  it('warns when a link cannot be read', async () => {
    const data = await sample('generated-vorbis.ogg');
    const invalid = withSerial(data, 1);
    invalid.write('unknown', 28);
    const { format, quality } = await parse(Buffer.concat([data, invalid]), { duration: true });
    expect(format.duration).toBe((await parse(data)).format.duration);
    expect(quality.warnings.map(({ message }) => message)).toContain(
      'Chained Ogg file: the duration is incomplete, as a part could not be read'
    );
  });

  it('warns that only the first link is read when it holds more than one audio stream', async () => {
    const data = await sample('short.ogv');
    const { format } = await parse(data, { duration: true });
    const chained = await parse(Buffer.concat([data, withSerial(await sample('generated-vorbis.ogg'), 1)]), {
      duration: true
    });
    expect(chained.format.duration).toBe(format.duration);
    expect(chained.quality.warnings).toContainEqual({ message: 'Chained Ogg file: only the first part is read' });
  });

  it('gives no number of samples when the links differ in codec', async () => {
    const vorbis = await sample('nirvana-2sec.vorbis.ogg');
    const opus = await sample('nirvana-2sec.opus.ogg');
    const durations = await Promise.all(
      [vorbis, opus].map(async data => (await parse(data, { duration: true })).format.duration!)
    );
    const { format } = await parse(Buffer.concat([vorbis, withSerial(opus, 1)]), { duration: true });
    expect(format.numberOfSamples).toBeUndefined();
    expect(format.duration!).closeTo(durations[0] + durations[1], 1e-9);
  });

  it.each([
    ['at the start of', 0],
    ['within', 1]
  ])('rejects when reading fails %s the next link', async (_place, offset) => {
    const data = await sample('generated-vorbis.ogg');
    const tokenizer = fromBuffer(Buffer.concat([data, withSerial(data, 1)]), { fileInfo: { mimeType: 'audio/ogg' } });
    const failure = new Error('Read failed');
    for (const method of ['readBuffer', 'peekBuffer'] as const) {
      const read = tokenizer[method].bind(tokenizer);
      tokenizer[method] = async (...args) => {
        if (tokenizer.position >= data.length + offset) {
          throw failure;
        }
        return read(...args);
      };
    }
    await expect(mm.parseFromTokenizer(tokenizer, { duration: true })).rejects.toBe(failure);
  });

  it('applies the limits of the caller to the tags of a following link, and does not report them', async () => {
    const data = await sample('generated-vorbis.ogg');
    const lyrics = Array.from({ length: 6 }, (_, line) => `[00:0${line}.00]Line ${line}`).join('\n');
    const link = withSerial(Buffer.from(await mm.updateBuffer(data, { native: { LYRICS: lyrics } })), 1);
    const chained = Buffer.concat([data, link]);
    const reported: string[] = [];
    const observer: NonNullable<mm.IOptions['observer']> = ({ tag }) => reported.push(tag.id);
    const { common, format } = await parse(chained, { duration: true, observer });
    expect(common.lyrics).toBeUndefined();
    expect(reported).not.toContain('lyrics');
    expect(format.duration!).closeTo((await parse(data)).format.duration! * 2, 1e-9);

    const limited = await parse(chained, { duration: true, maxMetadataEntries: 4 });
    expect(limited.quality.warnings.map(({ message }) => message)).toContain(
      'Chained Ogg file: the duration is incomplete, as a part could not be read'
    );
  });

  it('keeps the first link when the codec header of a following link is damaged', async () => {
    const data = await sample('audio.flac.ogg');
    const { format: single } = await parse(data, { duration: true });
    const damaged = withSerial(data, 1);
    damaged[damaged.indexOf('fLaC')] = 0xff;
    const { format, quality } = await parse(Buffer.concat([data, damaged]), { duration: true });
    expect(format.duration).toBe(single.duration);
    expect(quality.warnings.map(({ message }) => message)).toContain(
      'Chained Ogg file: the duration is incomplete, as a part could not be read'
    );
  });

  it('does not subtract an Opus link without audio', async () => {
    const data = await sample('nirvana-2sec.opus.ogg');
    const { format: single } = await parse(data, { duration: true });
    const audio = pageOffsets(data).find(offset => data.readBigInt64LE(offset + 6) > 0n)!;
    const headers = Buffer.from(data.subarray(0, audio));
    headers[pageOffsets(headers).at(-1)! + 5] |= 4; // Last page
    const empty = withSerial(headers, 1);
    expect((await parse(empty, { duration: true })).format.duration).toBe(0);
    for (const links of [
      [empty, data],
      [data, empty]
    ]) {
      const { format } = await parse(Buffer.concat(links), { duration: true });
      expect(format.duration).toBe(single.duration);
      expect(format.numberOfSamples).toBe(single.numberOfSamples);
    }
  });

  it('does not subtract an Opus link which is cut off before its audio', async () => {
    const data = await sample('nirvana-2sec.opus.ogg');
    const { format: single } = await parse(data, { duration: true });
    const headers = withSerial(data, 1).subarray(0, 150);
    const { format } = await parse(Buffer.concat([data, headers]), { duration: true });
    expect(format.duration).toBe(single.duration);
    expect(format.numberOfSamples).toBe(single.numberOfSamples);
  });

  it('adds up the samples of Opus links which differ in input sample rate', async () => {
    const data = await sample('nirvana-2sec.opus.ogg');
    const { format: single } = await parse(data, { duration: true });
    const other = Buffer.from(data);
    other.writeUInt32LE(single.sampleRate === 44100 ? 48000 : 44100, other.indexOf('OpusHead') + 12);
    const { format } = await parse(Buffer.concat([data, withSerial(other, 1)]), { duration: true });
    expect(format.duration).toBe(single.duration! * 2);
    expect(format.numberOfSamples).toBe(single.numberOfSamples! * 2);
    expect(format.trackInfo[0].audio!.numberOfSamples).toBe(format.numberOfSamples);
  });

  it('ignores other content after the last page', async () => {
    const data = await sample('generated-vorbis.ogg');
    const { quality } = await parse(Buffer.concat([data, Buffer.alloc(100)]), { duration: true });
    expect(quality.warnings).toStrictEqual([]);
  });
});

describe('Bitrate of Ogg Vorbis', () => {
  it('is the average with the duration option, and nominal without', async () => {
    const data = await sample('nirvana-2sec.vorbis.ogg');
    const nominal = await parse(data);
    expect(nominal.format.bitrate).toBe(64000);
    const { format } = await parse(data, { duration: true });
    // ffprobe: 14499 bytes of audio packets. The pages add up to 2% of framing.
    const packets = (14499 * 8) / format.duration!;
    expect(format.bitrate!).toBeGreaterThan(packets);
    expect(format.bitrate!).toBeLessThan(packets * 1.02);
    expect(format.trackInfo[0].bitrate).toBe(format.bitrate);
  });
});
