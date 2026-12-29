import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fromBuffer } from 'strtok3';
import * as mm from '../lib/index.js';
import { samplePath } from './helpers/util.js';

/** Parse with `skipCovers`, and count the bytes which are read */
async function parse(data: Uint8Array) {
  const tokenizer = fromBuffer(data);
  // `readBuffer` reads through `peekBuffer`
  const peek = vi.spyOn(tokenizer, 'peekBuffer');
  const { native, common, quality } = await mm.parseFromTokenizer(tokenizer, { skipCovers: true });
  const lengths = await Promise.all(peek.mock.results.map(({ value }) => value));
  const bytesRead = lengths.reduce((sum, length) => sum + length, 0);
  return { result: { native, common, quality }, bytesRead };
}

/** Parse as a stream, of which the covers are always read */
async function parseStream(data: Uint8Array) {
  const { native, common, quality } = await mm.parseWebStream(
    new Blob([data as Uint8Array<ArrayBuffer>]).stream(),
    { size: data.length },
    { skipCovers: true }
  );
  return { native, common, quality };
}

function frame(id: string, body: Uint8Array, size: 'plain' | 'synchsafe'): Uint8Array {
  const { length } = body;
  const sizeBytes =
    size === 'plain'
      ? [length >>> 24, length >>> 16, length >>> 8, length]
      : [length >>> 21, length >>> 14, length >>> 7, length].map(byte => byte & 0x7f);
  return Buffer.concat([Buffer.from(id), Uint8Array.from(sizeBytes), new Uint8Array(2), body]);
}

function tag(major: number, frames: Uint8Array[], flags = 0): Uint8Array {
  const body = Buffer.concat(frames);
  const { length } = body;
  const size = [length >>> 21, length >>> 14, length >>> 7, length].map(byte => byte & 0x7f);
  return Buffer.concat([Buffer.from('ID3'), Uint8Array.from([major, 0, flags, ...size]), body]);
}

const title = Buffer.from('\0Title');
const artist = Buffer.from('\0Artist');
const cover = Buffer.concat([Buffer.from('\0image/jpeg\0\x03\0'), new Uint8Array(200_000).fill(0x41)]);

describe('Skip the covers of an ID3v2 tag', () => {
  it.each([
    ['ID3v2.2', 'mp3/id3v2.2.mp3'],
    ['ID3v2.3', "mp3/MusicBrainz - Beth Hart - Sinner's Prayer [id3v2.3].V2.mp3"],
    ['ID3v2.4', "mp3/MusicBrainz - Beth Hart - Sinner's Prayer [id3v2.4].V2.mp3"],
    ['ID3v2.3 in WAV', "wav/MusicBrainz - Beth Hart - Sinner's Prayer [id3v2.3].wav"],
    ['ID3v2.4 in AIFF', "aiff/MusicBrainz - Beth Hart - Sinner's Prayer [id3v2.4].aiff"]
  ])('does not read a large cover: %s', async (_, file) => {
    const data = await readFile(path.join(samplePath, file));
    const { result, bytesRead } = await parse(data);
    expect(bytesRead).toBeLessThan(50_000);
    expect(result).toEqual(await parseStream(data));
  });

  it.each([
    ['ID3v2.3', 3, 'plain'],
    ['ID3v2.4', 4, 'synchsafe'],
    ['ID3v2.4 with plain frame sizes', 4, 'plain']
  ] as const)('reads the frames around a cover: %s', async (_, major, size) => {
    const data = tag(major, [
      frame('TIT2', title, size),
      frame('APIC', cover, size),
      frame('TPE1', artist, size),
      new Uint8Array(100)
    ]);
    const { result } = await parse(data);
    expect(result.common.title).toBe('Title');
    expect(result.common.artist).toBe('Artist');
    expect(result).toEqual(await parseStream(data));
  });

  it.each([
    ['garbage after the frames', 3, [Buffer.from('?? garbage ??')], 0],
    ['a frame beyond the end of the tag', 3, [frame('TPE1', artist, 'plain').subarray(0, 14)], 0],
    ['non-zero padding', 4, [new Uint8Array(20), Uint8Array.of(1)], 0],
    ['an unsynchronised tag', 3, [frame('TPE1', artist, 'plain')], 0x80]
  ])('gives the same result for %s', async (_, major, rest, flags) => {
    const size = major === 4 ? 'synchsafe' : 'plain';
    const data = tag(major, [frame('TIT2', title, size), frame('APIC', cover, size), ...rest], flags);
    const { result, bytesRead } = await parse(data);
    expect(bytesRead).toBeGreaterThan(cover.length);
    expect(result).toEqual(await parseStream(data));
  });

  it('stops looking for covers at the maximum number of frames', async () => {
    const tokenizer = fromBuffer(tag(3, new Array(10_000).fill(frame('PRIV', new Uint8Array(0), 'plain'))));
    const peek = vi.spyOn(tokenizer, 'peekBuffer');
    await expect(mm.parseFromTokenizer(tokenizer, { skipCovers: true, maxMetadataEntries: 1 })).rejects.toThrow(
      'Frame count exceeds entry limit'
    );
    expect(peek.mock.calls.length).toBeLessThan(10);
  });
});
