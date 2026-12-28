import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { type IChapter, MediaFile, parseBuffer, parseFile, updateBuffer } from '../lib/index.js';
import { samplePath } from './helpers/util.js';

const samples = samplePath;
const sample = (name: string) => readFile(path.join(samples, name));
const audio = Buffer.from([255, 251, 144, 196, ...new Uint8Array(413)]);

/** The chapter frames of a tag, read without the parser: element id, flags or times, and what follows */
function chapterFrames(data: Uint8Array) {
  const size = (offset: number) =>
    (data[offset] << 21) | (data[offset + 1] << 14) | (data[offset + 2] << 7) | data[offset + 3];
  const end = 10 + size(6);
  const frames: { id: string; element: string; rest: Buffer }[] = [];
  for (let offset = 10; offset < end && data[offset] !== 0; ) {
    const id = Buffer.from(data.subarray(offset, offset + 4)).toString('latin1');
    const body = Buffer.from(data.subarray(offset + 10, offset + 10 + size(offset + 4)));
    if (id === 'CHAP' || id === 'CTOC') {
      const terminator = body.indexOf(0);
      frames.push({
        id,
        element: body.subarray(0, terminator).toString('latin1'),
        rest: body.subarray(terminator + 1)
      });
    }
    offset += 10 + body.length;
  }
  return frames;
}

const picture = {
  format: 'image/png',
  type: 'Other',
  description: 'Chapter art',
  data: Uint8Array.from(Buffer.from('not a picture'))
};
const chapters: IChapter[] = [
  { id: 'intro', title: 'Introduction — 序章', start: 0, end: 1.5 },
  { id: 'main', title: '', start: 1.5, end: 60.25, url: { url: 'https://example.org/main', description: 'More' } },
  { id: 'outro', title: 'Outro', start: 90, end: 4294967.295, image: picture }
];
/** The chapters as the parser returns them */
const read = (list: IChapter[]) =>
  list.map(({ id, title, start, end, url, image }) => ({ id, title, start, end, url, image }));

describe('ID3v2 chapter writing', () => {
  it.each([
    ['MP3', 'mp3/id3v2.4-untitled-chapters.mp3'],
    ['MP3 without a tag', "mp3/MusicBrainz - Beth Hart - Sinner's Prayer [no-tags].V4.mp3"],
    ['ADTS AAC', 'aac/adts-mpeg4-2.aac'],
    ['WAV', 'wav/pcm16-fact.wav']
  ])('writes chapters to %s and reads them back', async (_name, file) => {
    const input = await sample(file);
    const output = await updateBuffer(input, { chapters });
    const before = await parseBuffer(input, { path: file }, { duration: true });
    const after = await parseBuffer(output, { path: file }, { duration: true });
    expect(after.common.chapters).toEqual(read(chapters));
    expect(after.format.numberOfSamples).toBe(before.format.numberOfSamples);
    // Written again from what was read, the result is the same
    const again = await updateBuffer(output, { chapters: after.common.chapters });
    expect((await parseBuffer(again, { path: file })).common.chapters).toEqual(read(chapters));
  });

  it.each([3, 4] as const)('writes the subtitles and comments of a chapter to ID3v2.%i', async id3Version => {
    const list: IChapter[] = [
      {
        ...chapters[0],
        subtitles: ['Subtitle — 副題'],
        comments: [
          { language: 'eng', descriptor: '', text: 'First' },
          { descriptor: 'note', text: 'Second — 二' }
        ]
      },
      { ...chapters[1], subtitles: [], comments: [{ descriptor: 'empty' }] },
      { ...chapters[2], subtitles: ['One', '', 'Two'] }
    ];
    const expected = [
      list[0],
      { ...list[1], subtitles: undefined, comments: [{ descriptor: 'empty', text: '' }] },
      list[2]
    ];
    const { common } = await parseBuffer(await updateBuffer(audio, { chapters: list }, { id3Version }));
    expect(common.chapters).toEqual(expected);
    // Written again from what was read, the result is the same
    const again = await updateBuffer(audio, { chapters: common.chapters }, { id3Version });
    expect((await parseBuffer(again)).common.chapters).toEqual(expected);
  });

  it.each([3, 4] as const)('writes a title with several values back to ID3v2.%i', async id3Version => {
    const list: IChapter[] = [{ ...chapters[0], title: 'One\0Two' }];
    const { common } = await parseBuffer(await updateBuffer(audio, { chapters: list }, { id3Version }));
    expect(common.chapters).toEqual(list);
  });

  it('writes one ordered top-level table of contents which lists the chapters', async () => {
    const frames = chapterFrames(await updateBuffer(audio, { chapters }));
    expect(frames.map(({ id, element }) => [id, element])).toEqual([
      ['CTOC', 'toc'],
      ['CHAP', 'intro'],
      ['CHAP', 'main'],
      ['CHAP', 'outro']
    ]);
    expect(frames[0].rest).toEqual(Buffer.from('\x03\x03intro\0main\0outro\0', 'latin1'));
    // Start and end in milliseconds, no byte offsets, and no title frame for an empty title
    expect(frames[1].rest.subarray(0, 16)).toEqual(Buffer.from('00000000000005dcffffffffffffffff', 'hex'));
    expect(frames[2].rest.subarray(0, 16)).toEqual(Buffer.from('000005dc0000eb5affffffffffffffff', 'hex'));
    expect(frames[2].rest.subarray(16, 20).toString()).toBe('WXXX');
    expect(frames[3].rest.subarray(0, 16)).toEqual(Buffer.from('00015f90ffffffffffffffffffffffff', 'hex'));
  });

  it('keeps the order in which the chapters are given', async () => {
    const unordered = [chapters[2], chapters[0], chapters[1]];
    const { common } = await parseBuffer(await updateBuffer(audio, { chapters: unordered }));
    expect(common.chapters?.map(chapter => chapter.id)).toEqual(['outro', 'intro', 'main']);
  });

  it('keeps chapter ids apart which differ in the bytes of a byte order mark', async () => {
    const list: IChapter[] = [
      { id: 'a', title: 'First', start: 0, end: 1 },
      { id: '\u00ff\u00fea', title: 'Second', start: 1, end: 2 }
    ];
    const { common } = await parseBuffer(await updateBuffer(audio, { chapters: list }));
    expect(common.chapters).toEqual(read(list));
  });

  it('gives a chapter without an id one which is not in use', async () => {
    const list: IChapter[] = [
      // Without an end, and with a link which has no description
      { title: 'First', start: 0, url: { url: 'https://example.org/first' } as IChapter['url'] },
      { id: 'chp1', title: 'Second', start: 1, end: 2 },
      { title: 'Third', start: 2, end: 3 },
      { id: 'toc', title: 'Fourth', start: 3, end: 4 }
    ];
    const output = await updateBuffer(audio, { chapters: list });
    expect(chapterFrames(output).map(frame => frame.element)).toEqual(['toc1', 'chp0', 'chp1', 'chp2', 'toc']);
    const { common } = await parseBuffer(output);
    expect(common.chapters?.map(chapter => chapter.title)).toEqual(['First', 'Second', 'Third', 'Fourth']);
    expect(common.chapters?.[0]).toMatchObject({ end: 1, url: { url: 'https://example.org/first', description: '' } });
  });

  it('converts a time scale, and ends a chapter without an end at the next chapter', async () => {
    const list: IChapter[] = [
      { title: 'One', start: 0, timeScale: 44100 },
      { title: 'Two', start: 66150, timeScale: 44100 },
      { title: 'Three', start: 9000, end: 10001, timeScale: 3000 }
    ];
    const { common } = await parseBuffer(await updateBuffer(audio, { chapters: list }));
    expect(common.chapters?.map(({ start, end }) => [start, end])).toEqual([
      [0, 1.5],
      [1.5, 3],
      [3, 3.334]
    ]);
  });

  it.each<[IChapter[] | null]>([[null], [[]]])(
    'removes the chapters and their table of contents with %j',
    async value => {
      const input = await sample('mp3/id3v2.4-untitled-chapters.mp3');
      expect(chapterFrames(input).length).toBeGreaterThan(0);
      const output = await updateBuffer(input, { chapters: value });
      expect(chapterFrames(output)).toEqual([]);
      const [before, after] = await Promise.all([input, output].map(data => parseBuffer(data)));
      expect(after.common.chapters).toBeUndefined();
      expect(after.common.title).toBe(before.common.title);
    }
  );

  it('replaces every chapter frame of the tag, and leaves them as they are without a chapter patch', async () => {
    const input = await sample('mp3/id3v2.4-untitled-chapters.mp3');
    const kept = await updateBuffer(input, { title: 'Other title' });
    expect(chapterFrames(kept)).toEqual(chapterFrames(input));
    const output = await updateBuffer(input, { chapters: chapters.slice(0, 1) });
    expect(chapterFrames(output).map(({ id, element }) => [id, element])).toEqual([
      ['CTOC', 'toc'],
      ['CHAP', 'intro']
    ]);
  });

  it('keeps the loaded ends when MediaFile saves a changed chapter', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'id3v2-chapters-'));
    try {
      const target = path.join(directory, 'audio.mp3');
      const chapters = [
        { title: 'One', start: 0, end: 1.5 },
        { title: 'Two', start: 2, end: 3 }
      ];
      await writeFile(target, await updateBuffer(audio, { chapters }));
      const file = await MediaFile.open(target);
      file.metadata.common.chapters![0].title = 'Changed';
      await file.save();
      const { common } = await parseFile(target);
      expect(common.chapters).toMatchObject([{ ...chapters[0], title: 'Changed' }, chapters[1]]);
    } finally {
      await rm(directory, { recursive: true });
    }
  });

  it('writes the chapters again after MediaFile replaced the tag without them', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'id3-chapters-'));
    try {
      const target = path.join(directory, 'audio.mp3');
      await writeFile(target, await sample('mp3/chapters.mp3'));
      const file = await MediaFile.open(target);
      const before = structuredClone(file.metadata.common.chapters);
      expect(before?.length).toBeGreaterThan(0);
      delete file.metadata.common.chapters;
      await file.save({ replaceId3: true });
      expect((await parseFile(target)).common.chapters).toBeUndefined();

      // The chapters which were loaded differ from what the file holds now
      file.metadata.common.chapters = before;
      await file.save();
      expect((await parseFile(target)).common.chapters).toEqual(before);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each(['mp3/chapters.mp3', 'mp3/id3v2.3-untitled-chapters.mp3'])(
    'keeps the chapters of %s when MediaFile replaces its ID3v2.3 tag',
    async name => {
      const directory = await mkdtemp(path.join(tmpdir(), 'id3-chapters-'));
      try {
        const target = path.join(directory, 'audio.mp3');
        await writeFile(target, await sample(name));
        const file = await MediaFile.open(target);
        const before = structuredClone(file.metadata.common.chapters);
        expect(before?.length).toBeGreaterThan(0);
        file.metadata.common.title = 'New title';
        await file.save({ replaceId3: true });
        const saved = await parseFile(target);
        expect(Object.keys(saved.native)).not.toContain('ID3v2.3');
        expect(saved.common.title).toBe('New title');
        expect(saved.common.chapters).toEqual(before);
        // Saved again without a change of the chapters, their frames are not written again
        const frames = chapterFrames(await readFile(target));
        file.metadata.common.title = 'Next title';
        await file.save();
        expect(chapterFrames(await readFile(target))).toEqual(frames);
        // And an edit of a chapter is saved
        file.metadata.common.chapters![0].title = 'Edited chapter';
        await file.save();
        expect((await parseFile(target)).common.chapters).toEqual(file.metadata.common.chapters);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  );

  it('discards the chapters of a replaced tag when the patch gives none', async () => {
    const output = await updateBuffer(await sample('mp3/chapters.mp3'), { title: 'New title' }, { replaceId3: true });
    expect((await parseBuffer(output)).common.chapters).toBeUndefined();
  });

  const one = { title: 'Chapter', start: 0, end: 1 };
  it.each<[string, unknown, string]>([
    ['more than 255 chapters', Array.from({ length: 256 }, (_, start) => ({ ...one, start, end: start + 1 })), '255'],
    ['a value which is not a list', {}, '255'],
    ['a chapter which is not an object', [null], 'Invalid ID3 chapter'],
    ['a last chapter without an end', [{ title: 'Chapter', start: 0 }], 'requires an end'],
    ['an end before the start', [{ ...one, start: 2 }], 'cannot end before it starts'],
    ['a negative start', [{ ...one, start: -1 }], 'between 0 and 4294967295 milliseconds'],
    ['a start which is not a number', [{ ...one, start: '0' }], 'between 0 and 4294967295 milliseconds'],
    ['an end beyond 32 bits of milliseconds', [{ ...one, end: 4294967.296 }], 'between 0 and 4294967295'],
    ['a time scale of zero', [{ ...one, timeScale: 0 }], 'Invalid chapter time scale'],
    ['a title which is not a string', [{ ...one, title: 1 }], 'title must be a string'],
    ['subtitles which are not a list', [{ ...one, subtitles: 'a' }], 'subtitles must be an array'],
    ['a subtitle which is not a string', [{ ...one, subtitles: [1] }], 'must be a string'],
    ['a comment which is not an object', [{ ...one, comments: [1] }], 'Each comment must be'],
    [
      'the same id twice',
      [
        { ...one, id: 'a' },
        { ...one, id: 'a' }
      ],
      'must be unique'
    ],
    ['an id which is not a string', [{ ...one, id: 1 }], 'must be unique strings'],
    ['an empty id', [{ ...one, id: '' }], 'Latin-1 text'],
    ['an id outside Latin-1', [{ ...one, id: '序' }], 'Latin-1 text'],
    ['an id with a NUL character', [{ ...one, id: 'a\0b' }], 'Latin-1 text']
  ])('rejects %s and leaves the input as it is', async (_name, value, message) => {
    const input = Buffer.from(audio);
    await expect(updateBuffer(input, { chapters: value as IChapter[] })).rejects.toThrow(message);
    expect(input).toEqual(audio);
  });
});
