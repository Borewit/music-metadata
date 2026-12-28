import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type IChapter,
  InvalidPatchError,
  type IOptions,
  MediaFile,
  parseBuffer,
  UnsupportedFeatureError,
  updateBuffer
} from '../lib/index.js';
import { readSample } from './helpers/util.js';

const samples = ['flac/Lavf.flac', 'ogg/chapters.opus'];

/** Parse a sample after writing native comments to it, without the chapters it has */
async function parseWith(native: Record<string, string>, sample = samples[0], options?: IOptions) {
  const cleared = await updateBuffer(await readSample(sample), { chapters: null });
  return parseBuffer(await updateBuffer(cleared, { native }), undefined, options);
}

describe('read chapters from Vorbis comments', () => {
  it('reads the chapters FFmpeg writes to Opus', async () => {
    const { common, format, native } = await parseBuffer(await readSample('ogg/chapters.opus'), undefined, {
      duration: true
    });
    expect(common.chapters).toEqual([
      { title: 'Opening', start: 0, end: 1.25 },
      { title: 'Hoofdstuk één', start: 1.25, end: format.duration }
    ]);
    expect(format.chapters).toBe(common.chapters);
    expect(native.vorbis).toContainEqual({ id: 'CHAPTER001NAME', value: 'Hoofdstuk één' });
  });

  it.each(samples)('reads the comments in any order and case in %s', async sample => {
    const { common } = await parseWith(
      {
        CHAPTER002NAME: 'Two',
        CHAPTER002: '01:02:03.5',
        chapter001: '00:00:00',
        chapter001url: 'https://example.org/1'
      },
      sample
    );
    expect(common.chapters).toMatchObject([
      { title: '', start: 0, end: 3723.5, url: { url: 'https://example.org/1' } },
      { title: 'Two', start: 3723.5 }
    ]);
    // The duration is before the start of the last chapter
    expect(common.chapters?.[1].end).toBeUndefined();
  });

  it('skips a chapter without a valid start time', async () => {
    const { common, quality } = await parseWith({
      CHAPTER001: 'Prologue',
      CHAPTER002NAME: 'No time',
      CHAPTER003: '00:00:01.000',
      CHAPTERS: '3'
    });
    expect(common.chapters).toMatchObject([{ title: '', start: 1 }]);
    expect(quality.warnings.map(warning => warning.message)).toEqual([
      'Vorbis chapter 1 has no valid start time',
      'Vorbis chapter 2 has no valid start time'
    ]);
  });

  it('keeps the first chapters within maxChapterCount', async () => {
    const { common, quality } = await parseWith(
      { CHAPTER002: '00:00:02.000', CHAPTER001: '00:00:01.000' },
      samples[0],
      { maxChapterCount: 1 }
    );
    expect(common.chapters).toEqual([{ title: '', start: 1, end: 2 }]);
    expect(quality.warnings).toContainEqual({ message: 'Chapter count exceeds the 1 chapter limit' });
  });
});

describe('write chapters to Vorbis comments', () => {
  const chapterTags = (native: { id: string; value: unknown }[]) =>
    native.filter(tag => /^CHAPTER/i.test(tag.id)).map(tag => `${tag.id}=${tag.value}`);

  it.each(samples)('replaces and removes the chapters of %s', async sample => {
    const input = await readSample(sample);
    const written = await updateBuffer(input, {
      chapters: [
        { title: 'One', start: 0, end: 90_061_001, timeScale: 1000 },
        { title: '', start: 90_061.001, url: { url: 'https://example.org', description: '' } }
      ]
    });
    const { native, common } = await parseBuffer(written);
    expect(chapterTags(native.vorbis)).toEqual([
      'CHAPTER001=00:00:00.000',
      'CHAPTER001NAME=One',
      'CHAPTER002=25:01:01.001',
      'CHAPTER002NAME=',
      'CHAPTER002URL=https://example.org'
    ]);
    expect(common.chapters).toMatchObject([
      { title: 'One', start: 0, end: 90_061.001 },
      { title: '', start: 90_061.001, url: { url: 'https://example.org', description: '' } }
    ]);

    for (const chapters of [null, []]) {
      const cleared = await parseBuffer(await updateBuffer(written, { chapters }));
      expect(chapterTags(cleared.native.vorbis)).toEqual([]);
      expect(cleared.common.chapters).toBeUndefined();
    }
  });

  it('writes the parsed common tags back, and keeps the chapters on another edit', async () => {
    const input = await readSample('ogg/chapters.opus');
    const before = await parseBuffer(input);
    const { common } = await parseBuffer(await updateBuffer(input, before.common));
    expect(common.chapters).toEqual(before.common.chapters);

    const edited = await parseBuffer(await updateBuffer(input, { title: 'New title' }));
    expect(chapterTags(edited.native.vorbis)).toEqual(chapterTags(before.native.vorbis));
  });

  it('keeps unchanged chapter comments on MediaFile.save()', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mm-vorbis-chapters-'));
    try {
      const path = join(directory, 'chapters.opus');
      await writeFile(path, await readSample('ogg/chapters.opus'));
      const file = await MediaFile.open(path);
      file.metadata.common.title = 'New title';
      await file.save();
      const { common, native } = await parseBuffer(await readFile(path));
      expect(common.title).toBe('New title');
      expect(chapterTags(native.vorbis)[0]).toBe('CHAPTER000=00:00:00.000');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('accepts a last chapter which ends after 100 hours, as its end is not stored', async () => {
    const input = await readSample(samples[0]);
    const { common } = await parseBuffer(
      await updateBuffer(input, { chapters: [{ title: 'Long', start: 0, end: 400_000 }] })
    );
    expect(common.chapters).toMatchObject([{ title: 'Long', start: 0 }]);
  });

  it('writes up to 1000 chapters', async () => {
    const chapters = Array.from({ length: 1000 }, (_, index) => ({ title: `${index}`, start: index }));
    const input = await readSample(samples[0]);
    const { common } = await parseBuffer(await updateBuffer(input, { chapters }));
    expect(common.chapters).toHaveLength(1000);
    expect(common.chapters?.[999]).toMatchObject({ title: '999', start: 999 });
    await expect(updateBuffer(input, { chapters: [...chapters, { title: '', start: 1000 }] })).rejects.toThrow(
      InvalidPatchError
    );
  });

  it.each<[string, unknown, typeof InvalidPatchError | typeof UnsupportedFeatureError]>([
    ['no list', {}, InvalidPatchError],
    ['no chapter', [null], InvalidPatchError],
    ['a negative start', [{ title: '', start: -1 }], InvalidPatchError],
    ['a start of 100 hours', [{ title: '', start: 360_000 }], InvalidPatchError],
    ['a start which rounds to zero', [{ title: '', start: -0.0001 }], InvalidPatchError],
    ['an invalid time scale', [{ title: '', start: 0, timeScale: 0 }], InvalidPatchError],
    ['an infinite time scale', [{ title: '', start: 2, timeScale: Number.POSITIVE_INFINITY }], InvalidPatchError],
    ['no title', [{ start: 0 }], InvalidPatchError],
    ['an end before the start', [{ title: '', start: 2, end: 1 }], InvalidPatchError],
    [
      'starts out of order',
      [
        { title: '', start: 2 },
        { title: '', start: 1 }
      ],
      InvalidPatchError
    ],
    [
      'a gap',
      [
        { title: '', start: 0, end: 1 },
        { title: '', start: 2 }
      ],
      UnsupportedFeatureError
    ],
    [
      'a picture',
      [{ title: '', start: 0, image: { format: 'image/png', data: new Uint8Array(1) } }],
      UnsupportedFeatureError
    ],
    ['a URL description', [{ title: '', start: 0, url: { url: 'a', description: 'b' } }], UnsupportedFeatureError],
    ['a subtitle', [{ title: '', start: 0, subtitles: ['a'] }], UnsupportedFeatureError],
    ['comments', [{ title: '', start: 0, comments: [{ text: 'a' }] }], UnsupportedFeatureError]
  ])('rejects %s', async (_, chapters, error) => {
    const input = await readSample(samples[0]);
    await expect(updateBuffer(input, { chapters: chapters as IChapter[] })).rejects.toBeInstanceOf(error);
  });
});
