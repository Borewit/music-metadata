import { fromBuffer } from 'strtok3';
import { allParsers } from '../lib/AllParsers.js';
import { MetadataCollector } from '../lib/common/MetadataCollector.js';
import { parseBuffer } from '../lib/index.js';
import { crc } from '../lib/ogg/OggCrc.js';
import { OggParser } from '../lib/ogg/OggParser.js';
import { ParserFactory } from '../lib/ParserFactory.js';
import type { IOptions } from '../lib/type.js';
import { laceValues, oggPage, parseOggSequential as parseSequential } from './helpers/ogg.js';

const sampleRate = 44100;
const audioPageSize = 4096;

const page = (serial: number, sequence: number, flags: number, granule: number, packets: Uint8Array[]) =>
  oggPage(serial, sequence, flags, granule, Buffer.concat(packets), laceValues(packets));

function identification(bitrate: number): Buffer {
  const data = Buffer.alloc(30);
  data[0] = 1;
  data.write('vorbis', 1);
  data[11] = 2; // Channels
  data.writeUInt32LE(sampleRate, 12);
  data.writeInt32LE(bitrate, 20); // Nominal bitrate
  data[29] = 1; // Framing flag
  return data;
}

function comments(title: string): Buffer {
  const comment = Buffer.from(`TITLE=${title}`);
  const data = Buffer.alloc(7 + 4 + 4 + 4 + comment.length + 1);
  data[0] = 3;
  data.write('vorbis', 1);
  data.writeUInt32LE(1, 11); // Vendor length is zero; one comment
  data.writeUInt32LE(comment.length, 15);
  data.set(comment, 19);
  data[data.length - 1] = 1; // Framing flag
  return data;
}

function setup(): Buffer {
  const data = Buffer.alloc(64);
  data[0] = 5;
  data.write('vorbis', 1);
  return data;
}

/** Audio packets start with an even byte */
function audio(length = audioPageSize): Buffer {
  return Buffer.alloc(length);
}

function vorbisPages(serial = 1, finalSequence = 49, bitrate = 128000): Buffer[] {
  const pages = [
    page(serial, 0, 2, 0, [identification(bitrate)]),
    page(serial, 1, 0, 0, [comments('Tail lookup'), setup()])
  ];
  for (let sequence = 2; sequence <= finalSequence; ++sequence) {
    pages.push(page(serial, sequence, sequence === finalSequence ? 4 : 0, (sequence - 1) * sampleRate, [audio()]));
  }
  return pages;
}

async function parseWithReadCount(data: Uint8Array, options: IOptions = {}) {
  const tokenizer = fromBuffer(data);
  const peek = vi.spyOn(tokenizer, 'peekBuffer');
  const metadata = new MetadataCollector(options);
  await new OggParser(metadata, tokenizer, { ...options, duration: true }).parse();
  return {
    metadata,
    position: tokenizer.position,
    // BufferTokenizer implements readBuffer using peekBuffer, so count just the latter.
    readCount: peek.mock.calls.length,
    largestRead: Math.max(...peek.mock.calls.map(([buffer]) => buffer.length)),
    lastReadPosition: peek.mock.lastCall?.[1]?.position ?? 0
  };
}

describe('Vorbis duration tail lookup', () => {
  const data = Buffer.concat(vorbisPages());

  it.each([0, -1])('ignores a nominal bitrate of %i but still measures the audio pages', async bitrate => {
    const pages = vorbisPages(1, 49, bitrate);
    const input = Buffer.concat(pages);
    const { format } = await parseBuffer(input, 'audio/ogg');
    expect(format.bitrate).toBeUndefined();
    expect(format.trackInfo[0].bitrate).toBeUndefined();
    const measured = await parseBuffer(input, 'audio/ogg', { duration: true });
    expect(measured.format.bitrate).toBe(((input.length - pages[0].length - pages[1].length) * 8) / 48);
  });

  it('does not inherit the nominal bitrate of another logical stream', async () => {
    const first = vorbisPages(1, 2);
    const second = vorbisPages(2, 2, -1);
    const input = Buffer.concat([first[0], second[0], ...first.slice(1), ...second.slice(1)]);
    const { format } = await parseBuffer(input, 'audio/ogg');
    expect(format.trackInfo[0].bitrate).toBe(128000);
    expect(format.trackInfo[1].bitrate).toBeUndefined();
    expect(format.bitrate).toBeUndefined();
  });

  it('takes the duration from the final page without reading the pages in between one by one', async () => {
    const expected = await parseSequential(data, true);
    const { metadata, readCount, position, lastReadPosition } = await parseWithReadCount(data);
    expect(metadata.format.duration).toBe(48);
    expect(metadata.format.numberOfSamples).toBe(48 * sampleRate);
    expect(readCount, 'do not read remaining pages individually').toBeLessThan(20);
    expect(position, 'stop after the first audio page').toBeLessThan(data.length);
    expect(lastReadPosition, 'do not look for another link after the final page').toBeGreaterThan(data.length / 2);
    expect(metadata.quality.warnings).toHaveLength(0);

    const actual = await parseBuffer(data, 'audio/ogg', { duration: true });
    expect(actual.format).toStrictEqual(expected.format);
    expect(actual.common).toStrictEqual(expected.common);
    expect(actual.common.title).toBe('Tail lookup');
  });

  it('does not count a setup header of several pages for the bitrate', async () => {
    const [identificationPage, , ...audioPages] = vorbisPages();
    const header = Buffer.concat([setup(), Buffer.alloc(255 * 255 * 2 - 64)]);
    // The laces of 255 leave the packet open until the last page
    const part = (sequence: number, flags: number, granule: number, data: Buffer, last = false) => {
      const result = page(1, sequence, flags, granule, [data]);
      if (last) {
        return result;
      }
      const open = Buffer.concat([result.subarray(0, 27 + 255), result.subarray(27 + 256)]);
      open[26] = 255;
      open.writeUInt32LE(0, 22);
      open.writeUInt32LE(crc(open), 22);
      return open;
    };
    const split = Buffer.concat([
      identificationPage,
      page(1, 1, 0, 0, [comments('Split setup')]),
      ...[0, 1].map(index => part(2 + index, index, -1, header.subarray(index * 255 * 255, (index + 1) * 255 * 255))),
      part(4, 1, 0, Buffer.alloc(100), true),
      ...audioPages.map((audioPage, index) => {
        audioPage.writeUInt32LE(5 + index, 18);
        audioPage.writeUInt32LE(0, 22);
        audioPage.writeUInt32LE(crc(audioPage), 22);
        return audioPage;
      })
    ]);
    const { metadata, position } = await parseWithReadCount(split);
    expect(position, 'the final page is looked up').toBeLessThan(split.length);
    expect(metadata.format.duration).toBe(48);
    const audioBytes = audioPages.reduce((sum, { length }) => sum + length, 0);
    expect(metadata.format.bitrate).toBe((audioBytes * 8) / 48);
    expect((await parseSequential(split)).format.bitrate).toBe(metadata.format.bitrate);
  });

  it('gives the same result for a sequential stream', async () => {
    const { format, quality } = await parseSequential(data);
    expect(format.duration).toBe(48);
    expect(format.numberOfSamples).toBe(48 * sampleRate);
    expect(quality.warnings).toHaveLength(0);
  });

  it('does not look up the tail when the duration is not requested', async () => {
    const tokenizer = fromBuffer(data);
    const peek = vi.spyOn(tokenizer, 'peekBuffer');
    const metadata = new MetadataCollector({});
    await new OggParser(metadata, tokenizer, {}).parse();
    expect(peek.mock.calls.some(([, options]) => (options?.position ?? 0) > data.length / 2)).toBe(false);
  });

  for (const fault of [
    'missing-eos',
    'unknown-granule',
    'version',
    'reserved-flags',
    'bos',
    'old-sequence',
    'truncated-payload',
    'trailing-junk'
  ]) {
    it(`falls back to sequential parsing for a ${fault} tail`, async () => {
      const pages = vorbisPages();
      const last = pages[pages.length - 1];
      if (fault === 'missing-eos') {
        last[5] = 0;
      } else if (fault === 'unknown-granule') {
        last.writeBigUInt64LE(0xffffffffffffffffn, 6);
      } else if (fault === 'version') {
        last[4] = 1;
      } else if (fault === 'reserved-flags') {
        last[5] = 12;
      } else if (fault === 'bos') {
        last[5] = 6;
      } else if (fault === 'old-sequence') {
        last.writeUInt32LE(1, 18);
      } else if (fault === 'truncated-payload') {
        pages[pages.length - 1] = last.subarray(0, last.length - 10);
      } else {
        pages.push(Buffer.from('trailing data'));
      }
      last.fill(0, 22, 26);
      last.writeUInt32LE(crc(last), 22);
      const input = Buffer.concat(pages);
      const expected = await parseSequential(input);
      const actual = await new ParserFactory(allParsers).parse(fromBuffer(input), { duration: true });
      expect(actual.format.duration).toBe(expected.format.duration);
      expect(actual.format.numberOfSamples).toBe(expected.format.numberOfSamples);
      expect(actual.format.trackInfo).toStrictEqual(expected.format.trackInfo);
      expect(actual.quality.warnings).toStrictEqual(expected.quality.warnings);
    });
  }

  it('does not take the duration from the EOS of another logical stream at EOF', async () => {
    const input = Buffer.concat([...vorbisPages(), page(2, 99, 4, 99 * sampleRate, [audio(40)])]);
    const expected = await parseSequential(input);
    const actual = await parseBuffer(input, 'audio/ogg', { duration: true });
    expect(actual.format.trackInfo).toStrictEqual(expected.format.trackInfo);
    expect(actual.format.duration).toBe(48);
  });

  it('takes the duration from the final page once every other logical stream has ended', async () => {
    const [identificationPage, ...rest] = vorbisPages();
    const skeleton = Buffer.alloc(64);
    skeleton.write('fishead\0');
    const input = Buffer.concat([
      identificationPage,
      page(2, 0, 2, 0, [skeleton]),
      page(2, 1, 4, 0, [Buffer.alloc(0)]),
      ...rest
    ]);
    const expected = await parseSequential(input, true);
    const { metadata, readCount } = await parseWithReadCount(input);
    expect(metadata.format.duration).toBe(48);
    expect(readCount, 'do not read remaining pages individually').toBeLessThan(20);

    const actual = await parseBuffer(input, 'audio/ogg', { duration: true });
    expect(actual.format).toStrictEqual(expected.format);
    expect(actual.quality.warnings).toStrictEqual(expected.quality.warnings);
  });

  it('reads the pages one by one while another logical stream continues', async () => {
    const [identificationPage, ...rest] = vorbisPages();
    const skeleton = Buffer.alloc(64);
    skeleton.write('fishead\0');
    const input = Buffer.concat([identificationPage, page(2, 0, 2, 0, [skeleton]), ...rest]);
    const { metadata, readCount } = await parseWithReadCount(input);
    expect(metadata.format.duration).toBe(48);
    expect(readCount, 'the open stream may own any later page').toBeGreaterThan(40);
  });

  it('takes the duration from the final page, without looking for an earlier same-serial EOS', async () => {
    const pages = vorbisPages();
    pages[10] = page(1, 10, 4, 9 * sampleRate, [audio()]);
    const input = Buffer.concat(pages);
    const actual = await parseBuffer(input, 'audio/ogg', { duration: true });
    expect(actual.format.duration).toBe(48);
  });

  it('attempts an invalid tail only once before scanning sequentially', async () => {
    const pages = vorbisPages();
    pages[pages.length - 1].writeUInt32LE(1, 18); // A sequence number before the current page
    const tokenizer = fromBuffer(Buffer.concat(pages));
    const peek = vi.spyOn(tokenizer, 'peekBuffer');
    const metadata = new MetadataCollector({});
    await new OggParser(metadata, tokenizer, { duration: true }).parse();
    expect(peek.mock.calls.filter(([buffer]) => buffer.length > 10000)).toHaveLength(1);
    expect(metadata.format.duration).toBe(48);
  });

  it('scans sequentially when the tail does not fit the allocation limit', async () => {
    const { metadata, largestRead, position } = await parseWithReadCount(data, { maxMemoryAllocation: 8192 });
    expect(metadata.format.duration).toBe(48);
    expect(position).toBe(data.length);
    expect(largestRead).toBeLessThanOrEqual(8192);
  });
});
