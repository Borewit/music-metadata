import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import { MediaFile, parseFile, updateBuffer, type WriteOptions } from '../lib/index.js';
import { UINT32SYNCSAFE } from '../lib/tokens/id3v2.js';

const audio = Buffer.concat(Array.from({ length: 4 }, () => Buffer.from([255, 251, 144, 196, ...new Uint8Array(413)])));

function frame(id: string, body: Buffer, compressed = false): Buffer {
  const length = Buffer.alloc(4);
  UINT32SYNCSAFE.put(length, 0, body.length);
  const data = compressed ? Buffer.concat([length, deflateSync(body)]) : body;
  const header = Buffer.alloc(10);
  header.write(id, 'latin1');
  UINT32SYNCSAFE.put(header, 4, data.length);
  header[9] = compressed ? 0x09 : 0;
  return Buffer.concat([header, data]);
}

function tag(...frames: Buffer[]): Buffer {
  const body = Buffer.concat(frames);
  const header = Buffer.from([73, 68, 51, 4, 0, 0, 0, 0, 0, 0]);
  UINT32SYNCSAFE.put(header, 6, body.length);
  return Buffer.concat([header, body]);
}

const text = (id: string, value: string, compressed = false) =>
  frame(id, Buffer.from(`\0${value}`, 'latin1'), compressed);

/** Decompresses to more than the limit which is set, after which no other frame is decompressed */
const large = frame('PRIV', Buffer.concat([Buffer.from('owner\0'), Buffer.alloc(200_000)]), true);
const low = { maxMemoryAllocation: 65_536 };

const singleTag = Buffer.concat([tag(text('TIT2', 'Title'), large, text('TALB', 'Album', true)), audio]);
const successiveTags = Buffer.concat([
  tag(text('TIT2', 'Title'), text('TALB', 'Earlier album')),
  tag(large, text('TALB', 'Album', true)),
  audio
]);

describe('MediaFile.save() of a file with frames which were skipped for the allocation limit', () => {
  let folder: string;
  let file: string;

  beforeEach(async () => {
    folder = await mkdtemp(path.join(tmpdir(), 'mm-skipped-frames-'));
    file = path.join(folder, 'track.mp3');
  });
  afterEach(() => rm(folder, { recursive: true, force: true }));

  describe.each([
    ['a single tag', singleTag, undefined, { replaceId3: true }],
    ['successive tags', successiveTags, 'Earlier album', {}]
  ] as const)('%s', (_name, input, albumRead, writeOptions) => {
    it.each([1000, 1])('rejects, with at most %i warnings', async maxWarnings => {
      await writeFile(file, input);
      const mediaFile = await MediaFile.open(file, { ...low, maxWarnings });
      expect(mediaFile.metadata.common.album).toBe(albumRead);
      mediaFile.metadata.common.title = 'New title';
      await expect(mediaFile.save(writeOptions)).rejects.toThrow('higher maxMemoryAllocation');
      // Also when it is tried again
      await expect(mediaFile.save(writeOptions)).rejects.toThrow('higher maxMemoryAllocation');
      expect(await readFile(file)).toEqual(input);
    });

    it('keeps the album with a sufficient limit', async () => {
      await writeFile(file, input);
      const mediaFile = await MediaFile.open(file);
      mediaFile.metadata.common.title = 'New title';
      await mediaFile.save(writeOptions);
      const { common } = await parseFile(file);
      expect(common.title).toBe('New title');
      expect(common.album).toBe('Album');
    });
  });

  describe('successive tags which decompress to more than 64 MiB', () => {
    const priv = (owner: string, value: string, size = 0) =>
      frame('PRIV', Buffer.concat([Buffer.from(`${owner}\0${value}`), Buffer.alloc(size)]), true);
    const input = Buffer.concat([
      tag(text('TIT2', 'Title'), priv('app', 'old')),
      tag(priv('large', '', 65 * 1024 * 1024), priv('app', 'new')),
      audio
    ]);
    const options = { maxMemoryAllocation: 128 * 1024 * 1024 };

    it('are merged with the limit the file was opened with', async () => {
      await writeFile(file, input);
      const mediaFile = await MediaFile.open(file, options);
      mediaFile.metadata.common.title = 'New title';
      await mediaFile.save();
      const { common, native } = await parseFile(file, options);
      expect(common.title).toBe('New title');
      const values = native['ID3v2.4']
        .filter(({ id }) => id === 'PRIV')
        .map(({ value }) => value as { owner_identifier: string; data: Uint8Array })
        .filter(({ owner_identifier }) => owner_identifier === 'app')
        .map(({ data }) => Buffer.from(data).toString());
      expect(values).toEqual(['new']);
    });

    it('cannot get another limit through the options of an update', async () => {
      const patch = { title: 'New title' };
      const writeOptions = { inflateLimit: options.maxMemoryAllocation } as WriteOptions;
      expect(await updateBuffer(input, patch, writeOptions)).toEqual(await updateBuffer(input, patch));
    });
  });

  it('opens a file with options which are given through accessors', async () => {
    await writeFile(file, singleTag);
    class Aborted {
      get signal() {
        return AbortSignal.abort();
      }
    }
    await expect(MediaFile.open(file, new Aborted())).rejects.toThrow(expect.objectContaining({ name: 'AbortError' }));
    class LowLimit {
      get maxMemoryAllocation() {
        return 100;
      }
    }
    // The tag exceeds the limit
    await expect(MediaFile.open(file, new LowLimit())).rejects.toThrow('allocation limit');
  });

  it('saves when a frame was skipped because it is damaged', async () => {
    const damaged = frame('PRIV', Buffer.from('owner\0data'), true);
    damaged.fill(0xff, 14);
    await writeFile(file, Buffer.concat([tag(text('TIT2', 'Title'), damaged), audio]));
    const mediaFile = await MediaFile.open(file);
    expect(mediaFile.metadata.quality.warnings).toHaveLength(1);
    mediaFile.metadata.common.title = 'New title';
    await mediaFile.save();
    expect((await parseFile(file)).common.title).toBe('New title');
  });
});
