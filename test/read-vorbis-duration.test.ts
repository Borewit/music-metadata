import { Readable } from 'node:stream';
import { fromBuffer } from 'strtok3';
import { assert, describe, it, vi } from 'vitest';
import { MetadataCollector } from '../lib/common/MetadataCollector.js';
import { parseBuffer, parseStream } from '../lib/index.js';
import { crc } from '../lib/ogg/OggCrc.js';
import { OggParser } from '../lib/ogg/OggParser.js';
import { PageHeader } from '../lib/ogg/OggToken.js';
import { ParserFactory } from '../lib/ParserFactory.js';
import type { IOptions } from '../lib/type.js';

const sampleRate = 44100;
const audioPageSize = 4096;

function page(serial: number, sequence: number, flags: number, granule: number, packets: Uint8Array[]): Buffer {
  const laces: number[] = [];
  for (const packet of packets) {
    for (let remaining = packet.length; remaining >= 0; remaining -= 255) {
      laces.push(Math.min(255, remaining));
    }
  }
  const data = Buffer.concat(packets);
  const result = Buffer.alloc(PageHeader.len + laces.length + data.length);
  result.write('OggS');
  result[5] = flags;
  result.writeBigUInt64LE(granule < 0 ? 0xffffffffffffffffn : BigInt(granule), 6);
  result.writeUInt32LE(serial, 14);
  result.writeUInt32LE(sequence, 18);
  result[26] = laces.length;
  result.set(laces, PageHeader.len);
  result.set(data, PageHeader.len + laces.length);
  result.writeUInt32LE(crc(result), 22);
  return result;
}

function identification(): Buffer {
  const data = Buffer.alloc(30);
  data[0] = 1;
  data.write('vorbis', 1);
  data[11] = 2; // Channels
  data.writeUInt32LE(sampleRate, 12);
  data.writeInt32LE(128000, 20); // Nominal bitrate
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

function vorbisPages(serial = 1, finalSequence = 49): Buffer[] {
  const pages = [page(serial, 0, 2, 0, [identification()]), page(serial, 1, 0, 0, [comments('Tail lookup'), setup()])];
  for (let sequence = 2; sequence <= finalSequence; ++sequence) {
    pages.push(page(serial, sequence, sequence === finalSequence ? 4 : 0, (sequence - 1) * sampleRate, [audio()]));
  }
  return pages;
}

async function parseSequential(data: Uint8Array, knownSize = false) {
  return parseStream(
    Readable.from([data], { objectMode: false }),
    { mimeType: 'audio/ogg', ...(knownSize ? { size: data.length } : {}) },
    { duration: true }
  );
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

  it('takes the duration from the final page without reading the pages in between one by one', async () => {
    const expected = await parseSequential(data, true);
    const { metadata, readCount, position, lastReadPosition } = await parseWithReadCount(data);
    assert.strictEqual(metadata.format.duration, 48);
    assert.strictEqual(metadata.format.numberOfSamples, 48 * sampleRate);
    assert.isBelow(readCount, 20, 'do not read remaining pages individually');
    assert.isBelow(position, data.length, 'stop after the first audio page');
    assert.isAbove(lastReadPosition, data.length / 2, 'do not look for another link after the final page');
    assert.isEmpty(metadata.quality.warnings);

    const actual = await parseBuffer(data, 'audio/ogg', { duration: true });
    assert.deepEqual(actual.format, expected.format);
    assert.deepEqual(actual.common, expected.common);
    assert.strictEqual(actual.common.title, 'Tail lookup');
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
    assert.isBelow(position, split.length, 'the final page is looked up');
    assert.strictEqual(metadata.format.duration, 48);
    const audioBytes = audioPages.reduce((sum, { length }) => sum + length, 0);
    assert.strictEqual(metadata.format.bitrate, (audioBytes * 8) / 48);
    assert.strictEqual((await parseSequential(split)).format.bitrate, metadata.format.bitrate);
  });

  it('gives the same result for a sequential stream', async () => {
    const { format, quality } = await parseSequential(data);
    assert.strictEqual(format.duration, 48);
    assert.strictEqual(format.numberOfSamples, 48 * sampleRate);
    assert.isEmpty(quality.warnings);
  });

  it('does not look up the tail when the duration is not requested', async () => {
    const tokenizer = fromBuffer(data);
    const peek = vi.spyOn(tokenizer, 'peekBuffer');
    const metadata = new MetadataCollector({});
    await new OggParser(metadata, tokenizer, {}).parse();
    assert.isFalse(peek.mock.calls.some(([, options]) => (options?.position ?? 0) > data.length / 2));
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
      const actual = await new ParserFactory().parse(fromBuffer(input), { duration: true });
      assert.strictEqual(actual.format.duration, expected.format.duration);
      assert.strictEqual(actual.format.numberOfSamples, expected.format.numberOfSamples);
      assert.deepEqual(actual.format.trackInfo, expected.format.trackInfo);
      assert.deepEqual(actual.quality.warnings, expected.quality.warnings);
    });
  }

  it('does not take the duration from the EOS of another logical stream at EOF', async () => {
    const input = Buffer.concat([...vorbisPages(), page(2, 99, 4, 99 * sampleRate, [audio(40)])]);
    const expected = await parseSequential(input);
    const actual = await parseBuffer(input, 'audio/ogg', { duration: true });
    assert.deepEqual(actual.format.trackInfo, expected.format.trackInfo);
    assert.strictEqual(actual.format.duration, 48);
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
    assert.strictEqual(metadata.format.duration, 48);
    assert.isBelow(readCount, 20, 'do not read remaining pages individually');

    const actual = await parseBuffer(input, 'audio/ogg', { duration: true });
    assert.deepEqual(actual.format, expected.format);
    assert.deepEqual(actual.quality.warnings, expected.quality.warnings);
  });

  it('reads the pages one by one while another logical stream continues', async () => {
    const [identificationPage, ...rest] = vorbisPages();
    const skeleton = Buffer.alloc(64);
    skeleton.write('fishead\0');
    const input = Buffer.concat([identificationPage, page(2, 0, 2, 0, [skeleton]), ...rest]);
    const { metadata, readCount } = await parseWithReadCount(input);
    assert.strictEqual(metadata.format.duration, 48);
    assert.isAbove(readCount, 40, 'the open stream may own any later page');
  });

  it('takes the duration from the final page, without looking for an earlier same-serial EOS', async () => {
    const pages = vorbisPages();
    pages[10] = page(1, 10, 4, 9 * sampleRate, [audio()]);
    const input = Buffer.concat(pages);
    const actual = await parseBuffer(input, 'audio/ogg', { duration: true });
    assert.strictEqual(actual.format.duration, 48);
  });

  it('attempts an invalid tail only once before scanning sequentially', async () => {
    const pages = vorbisPages();
    pages[pages.length - 1].writeUInt32LE(1, 18); // A sequence number before the current page
    const tokenizer = fromBuffer(Buffer.concat(pages));
    const peek = vi.spyOn(tokenizer, 'peekBuffer');
    const metadata = new MetadataCollector({});
    await new OggParser(metadata, tokenizer, { duration: true }).parse();
    assert.lengthOf(
      peek.mock.calls.filter(([buffer]) => buffer.length > 10000),
      1
    );
    assert.strictEqual(metadata.format.duration, 48);
  });

  it('scans sequentially when the tail does not fit the allocation limit', async () => {
    const { metadata, largestRead, position } = await parseWithReadCount(data, { maxMemoryAllocation: 8192 });
    assert.strictEqual(metadata.format.duration, 48);
    assert.strictEqual(position, data.length);
    assert.isAtMost(largestRead, 8192);
  });
});
