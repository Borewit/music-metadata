import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import * as Token from 'token-types';
import {
  type IChapter,
  type ICommonTagsResult,
  InvalidFileError,
  InvalidPatchError,
  MediaFile,
  parseBuffer,
  parseFile,
  parseStream,
  UnsupportedFeatureError,
  updateBuffer,
  updateFile,
  type WriteOptions
} from '../lib/index.js';
import { updateBuffer as updateBrowserBuffer } from '../lib/write/browser.js';
import { openSource } from '../lib/write/core/source.js';
import { FileTagSnapshot } from '../lib/write/file.js';
import { buildMp4Update } from '../lib/write/mp4/mp4.js';
import { quickTimeTrack } from '../lib/write/mp4/quicktime.js';
import * as mp4Boxes from './helpers/mp4-boxes.js';
import { readSample } from './helpers/util.js';

describe('MP4 chapter writing', () => {
  const { alter, atom, body, boxes, descendants, find, rewrite } = mp4Boxes;
  const fixture = (name = 'chapters-leading') => readSample(`mp4/${name}.m4b`);
  const media = (data: Uint8Array) =>
    boxes(data)
      .filter(box => box.type === 'mdat')
      .map(box => Buffer.from(body(data, box)));
  const tracks = (data: Uint8Array) => find(data, 'trak');
  const trackId = (data: Uint8Array, track: mp4Boxes.Box) => {
    const header = boxes(data, track.start + track.header, track.end).find(box => box.type === 'tkhd')!;
    const bytes = body(data, header);
    return Token.UINT32_BE.get(bytes, bytes[0] === 1 ? 20 : 12);
  };
  const chapters = async (data: Uint8Array) =>
    (await parseBuffer(data, 'audio/mp4', { includeChapters: true })).format.chapters?.map(
      ({ title, start, timeScale }) => ({ title, start, timeScale })
    );
  const options: WriteOptions = { mp4ChapterFormat: 'quicktime' };
  const replacement: readonly IChapter[] = Object.freeze([
    Object.freeze({ title: '序章 🎵', start: 0, end: 3000, timeScale: 1000 }),
    Object.freeze({ title: '', start: 3 }),
    Object.freeze({ title: 'Finale', start: 70_000_000, end: 90_000_000, timeScale: 10_000_000 })
  ]);
  const expected = [
    { title: '序章 🎵', start: 0, timeScale: 1000 },
    { title: '', start: 3000, timeScale: 1000 },
    { title: 'Finale', start: 7000, timeScale: 1000 }
  ];

  describe('QuickTime chapter writing', () => {
    it.each(['nero', 'quicktime'] as const)(
      'writes common metadata, including lyrics and chapters, using %s chapters',
      async mp4ChapterFormat => {
        const input = await fixture('chapters-nero');
        const common: ICommonTagsResult = {
          title: 'Common metadata',
          lyrics: [{ text: 'First line\nSecond line', contentType: 1, timeStampFormat: 2, syncText: [] }],
          chapters: [
            { title: 'Opening', start: 0 },
            { title: 'Next', start: 3 }
          ]
        };
        const copy = structuredClone(common);
        const out = await updateBuffer(input, common, { mp4ChapterFormat });
        const metadata = await parseBuffer(out, 'audio/mp4', { includeChapters: true });
        expect(metadata.common.title).toBe(common.title);
        expect(metadata.common.lyrics?.[0].text).toBe(common.lyrics?.[0].text);
        expect(
          metadata.common.chapters?.map(({ title, start, timeScale }) => ({ title, start: start / (timeScale ?? 1) }))
        ).toEqual(common.chapters);
        expect(metadata.common.chapters).toBe(metadata.format.chapters);
        expect(find(out, 'chpl')).toHaveLength(mp4ChapterFormat === 'nero' ? 1 : 0);
        expect(find(out, 'chap')).toHaveLength(mp4ChapterFormat === 'quicktime' ? 1 : 0);
        expect(common).toEqual(copy);
      }
    );

    it.each(['nero', 'quicktime'] as const)(
      'saves edited common.chapters through MediaFile in %s format',
      async mp4ChapterFormat => {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mm-common-chapters-'));
        try {
          const file = path.join(dir, 'book.m4b');
          await fs.writeFile(file, await fixture('chapters-nero'));
          const mediaFile = await MediaFile.open(file, { includeChapters: true });
          expect(mediaFile.metadata.common.chapters).toHaveLength(3);
          mediaFile.metadata.common.chapters = [
            { title: 'Edited', start: 0 },
            { title: 'Next', start: 3 }
          ];
          await mediaFile.save({ mp4ChapterFormat });
          const saved = await parseFile(file, { includeChapters: true });
          expect(saved.common.chapters?.map(chapter => chapter.title)).toEqual(['Edited', 'Next']);
          const out = await fs.readFile(file);
          expect(find(out, 'chpl')).toHaveLength(mp4ChapterFormat === 'nero' ? 1 : 0);
          expect(find(out, 'chap')).toHaveLength(mp4ChapterFormat === 'quicktime' ? 1 : 0);
          mediaFile.metadata.common.chapters = [];
          await mediaFile.save({ mp4ChapterFormat });
          expect((await parseFile(file, { includeChapters: true })).common.chapters).toBeUndefined();
        } finally {
          await fs.rm(dir, { recursive: true, force: true });
        }
      }
    );

    it('rewrites loaded QuickTime chapters as a Nero list without holding their loaded ends against it', async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mm-common-chapters-'));
      try {
        const file = path.join(dir, 'book.m4b');
        await fs.writeFile(file, await fixture('chapters-leading'));
        const mediaFile = await MediaFile.open(file, { includeChapters: true });
        const chapters = mediaFile.metadata.common.chapters!;
        const before = structuredClone(chapters);
        // The fixture's final chapter ends before the movie: a boundary which a Nero list does not store
        chapters[0].title = 'Renamed';
        await mediaFile.save();
        const out = await fs.readFile(file);
        expect(find(out, 'chpl')).toHaveLength(1);
        expect(find(out, 'chap')).toHaveLength(0);
        const written = (await parseFile(file, { includeChapters: true })).common.chapters!;
        expect(written.map(({ title, start, timeScale }) => ({ title, start: start / (timeScale ?? 1) }))).toEqual(
          before.map(({ title, start, timeScale }, i) => ({
            title: i === 0 ? 'Renamed' : title,
            start: start / (timeScale ?? 1)
          }))
        );
        // The model keeps its loaded ends, and an unchanged model is not written again
        expect(chapters.at(-1)!.end).toBe(before.at(-1)!.end);
        expect((await mediaFile.save()).bytesWritten).toBe(0);
        // A second edit still passes with the loaded ends
        chapters[1].title = 'Renamed too';
        await mediaFile.save();
        expect((await parseFile(file, { includeChapters: true })).common.chapters?.[1].title).toBe('Renamed too');
        // Deleting a chapter moves the others: their loaded ends are recognized by time, not by position
        const removed = chapters.shift()!;
        await mediaFile.save();
        expect(
          (await parseFile(file, { includeChapters: true })).common.chapters?.map(chapter => chapter.title)
        ).toEqual(chapters.map(chapter => chapter.title));
        expect(chapters.map(chapter => chapter.title)).not.toContain(removed.title);
        // An end the caller supplies must follow the Nero rule
        chapters.at(-1)!.end = chapters.at(-1)!.end! - 1;
        await expect(mediaFile.save()).rejects.toThrow('Nero chapter ends must match the next start or movie duration');
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    });

    it.each(['nero', 'quicktime'] as const)(
      'ends the loaded chapters at the next start when they are moved and saved as %s',
      async mp4ChapterFormat => {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mm-common-chapters-'));
        try {
          const file = path.join(dir, 'book.m4b');
          await fs.writeFile(file, await fixture('chapters-nero'));
          const mediaFile = await MediaFile.open(file, { includeChapters: true });
          const chapters = mediaFile.metadata.common.chapters!;
          expect(chapters.length).toBeGreaterThan(2);
          // The end of the first chapter remains as it was loaded
          chapters.splice(1, 1);
          await mediaFile.save({ mp4ChapterFormat });
          const written = (await parseFile(file, { includeChapters: true })).common.chapters!;
          expect(written.map(({ title }) => title)).toEqual(chapters.map(({ title }) => title));
          expect(written[0].end! / written[0].timeScale!).toBeCloseTo(written[1].start / written[1].timeScale!);
        } finally {
          await fs.rm(dir, { recursive: true, force: true });
        }
      }
    );

    it.each(['nero', 'quicktime'] as const)(
      'extends the chapter before a deleted last one when saved as %s',
      async mp4ChapterFormat => {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mm-common-chapters-'));
        try {
          const file = path.join(dir, 'book.m4b');
          await fs.writeFile(file, await fixture('chapters-nero'));
          const mediaFile = await MediaFile.open(file, { includeChapters: true });
          const chapters = mediaFile.metadata.common.chapters!;
          const { end, timeScale } = chapters.pop()!;
          await mediaFile.save({ mp4ChapterFormat });
          const written = (await parseFile(file, { includeChapters: true })).common.chapters!;
          expect(written.map(({ title }) => title)).toEqual(chapters.map(({ title }) => title));
          const last = written[written.length - 1];
          expect(last.end! / last.timeScale!).toBeCloseTo(end! / timeScale!);
        } finally {
          await fs.rm(dir, { recursive: true, force: true });
        }
      }
    );

    it('rejects to convert chapters of which the warning that these were cut, is omitted', async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mm-common-chapters-'));
      try {
        const file = path.join(dir, 'book.m4b');
        const nero = await fixture('chapters-nero');
        // An atom which raises a warning before the chapters are read
        const stray = Buffer.alloc(16);
        stray.writeUInt32BE(stray.length, 0);
        stray.write('stsd', 4);
        const ftyp = nero.readUInt32BE(0);
        const input = Buffer.concat([nero.subarray(0, ftyp), stray, nero.subarray(ftyp)]);
        await fs.writeFile(file, input);
        const mediaFile = await MediaFile.open(file, { includeChapters: true, maxChapterCount: 1, maxWarnings: 1 });
        expect(mediaFile.metadata.quality.warnings.map(({ message }) => message)).toEqual([
          'Ignoring track-specific atom stsd outside a track',
          'Warning limit of 1 exceeded, further warnings are omitted'
        ]);
        await expect(mediaFile.save({ mp4ChapterFormat: 'quicktime' })).rejects.toThrow('higher maxChapterCount');
        expect(await fs.readFile(file)).toEqual(input);
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    });

    it('rejects to convert chapters which were cut at maxChapterCount', async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mm-common-chapters-'));
      try {
        const file = path.join(dir, 'book.m4b');
        const input = await fixture('chapters-nero');
        await fs.writeFile(file, input);
        const mediaFile = await MediaFile.open(file, { includeChapters: true, maxChapterCount: 1 });
        await expect(mediaFile.save({ mp4ChapterFormat: 'quicktime' })).rejects.toThrow('higher maxChapterCount');
        mediaFile.metadata.common.chapters![0].title = 'Renamed';
        await expect(mediaFile.save({ mp4ChapterFormat: 'quicktime' })).rejects.toThrow('higher maxChapterCount');
        expect(await fs.readFile(file)).toEqual(input);
        delete mediaFile.metadata.common.chapters![0].end;
        await expect(mediaFile.save({ mp4ChapterFormat: 'quicktime' })).rejects.toThrow('higher maxChapterCount');
        expect(await fs.readFile(file)).toEqual(input);
        // Another list replaces all chapters
        const partial = mediaFile.metadata.common.chapters!;
        mediaFile.metadata.common.chapters = [{ title: 'Replacement', start: 0 }];
        const replacement = mediaFile.save({ mp4ChapterFormat: 'quicktime' });
        // A save of the partial list which is queued behind it is still rejected
        mediaFile.metadata.common.chapters = partial;
        const queued = mediaFile.save({ mp4ChapterFormat: 'quicktime' });
        mediaFile.metadata.common.chapters = [{ title: 'Replacement', start: 0 }];
        await replacement;
        await expect(queued).rejects.toThrow('higher maxChapterCount');
        // Which chapters were loaded does not change how another value is rejected
        mediaFile.metadata.common.chapters = {} as IChapter[];
        await expect(mediaFile.save({ mp4ChapterFormat: 'quicktime' })).rejects.toBeInstanceOf(InvalidPatchError);
        mediaFile.metadata.common.chapters = [{ title: 'Replacement', start: 0 }];
        const { common } = await parseFile(file, { includeChapters: true });
        expect(common.chapters?.map(({ title }) => title)).toEqual(['Replacement']);
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    });

    it('leaves out the loaded end of a last chapter only when it equals its start', () => {
      const chapters = [
        { title: 'A', start: 0, end: 1 },
        { title: 'B', start: 1, end: 1 }
      ];
      const ends = (last: number) => {
        const loaded = [chapters[0], { ...chapters[1], end: last }];
        return new FileTagSnapshot({ chapters: loaded }).withoutLoadedEnds(loaded, true)?.map(({ end }) => end);
      };
      expect(ends(1)).toEqual([undefined, undefined]);
      expect(ends(2)).toEqual([undefined, 2]);
    });

    it('accepts a QuickTime chapter end which is rounded to the tick next to the start of the next one', async () => {
      const input = await fixture('chapters-nero');
      const { timeScale } = (
        await parseBuffer(await updateBuffer(input, { chapters: [{ title: 'A', start: 0 }] }, options), undefined, {
          includeChapters: true
        })
      ).common.chapters![0];
      const write = (ticks: number) =>
        updateBuffer(
          input,
          {
            chapters: [
              { title: 'A', start: 0, end: timeScale! + ticks, timeScale },
              { title: 'B', start: 1 }
            ]
          },
          options
        );
      const expected = await write(0);
      expect(await write(1)).toEqual(expected);
      expect(await write(-1)).toEqual(expected);
      await expect(write(2)).rejects.toThrow('QuickTime chapter ends must match');
      await expect(write(-2)).rejects.toThrow('QuickTime chapter ends must match');
    });

    it('preserves unchanged QuickTime chapters on lyrics-only saves and honors an explicit format selection', async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mm-common-chapters-'));
      try {
        const file = path.join(dir, 'book.m4b');
        await fs.writeFile(file, await fixture('chapters-leading'));
        const mediaFile = await MediaFile.open(file, { includeChapters: true });
        const before = structuredClone(mediaFile.metadata.common.chapters);
        mediaFile.metadata.common.lyrics = [{ text: 'Words', contentType: 1, timeStampFormat: 2, syncText: [] }];
        await mediaFile.save();
        const out = await fs.readFile(file);
        expect(find(out, 'chap')).toHaveLength(1);
        expect(media(out)).toHaveLength(1);
        const { common } = await parseFile(file, { includeChapters: true });
        expect(common.chapters).toEqual(before);
        expect(common.lyrics?.[0].text).toBe('Words');
        expect((await mediaFile.save()).bytesWritten).toBe(0);
        // The fixture's final chapter ends before the movie; Nero cannot preserve that boundary.
        await expect(mediaFile.save({ mp4ChapterFormat: 'nero' })).rejects.toThrow(
          'Nero chapter ends must match the next start or movie duration'
        );
        expect(await fs.readFile(file)).toEqual(out);
        expect(mediaFile.metadata.common.chapters).toEqual(before);
        expect((await mediaFile.save()).bytesWritten).toBe(0);

        // Explicitly allow the final chapter to extend to the movie end when changing formats.
        delete mediaFile.metadata.common.chapters!.at(-1)!.end;
        await mediaFile.save({ mp4ChapterFormat: 'nero' });
        const nero = await fs.readFile(file);
        expect(find(nero, 'chpl')).toHaveLength(1);
        expect(find(nero, 'chap')).toHaveLength(0);
        const converted = (await parseFile(file, { includeChapters: true })).common.chapters!;
        expect(converted.map(({ title, start, timeScale }) => ({ title, start: start / (timeScale ?? 1) }))).toEqual(
          before!.map(({ title, start, timeScale }) => ({ title, start: start / (timeScale ?? 1) }))
        );
        expect(converted.at(-1)!.end! / (converted.at(-1)!.timeScale ?? 1)).toBeGreaterThan(
          before!.at(-1)!.end! / (before!.at(-1)!.timeScale ?? 1)
        );
        // A change within the loaded chapter list is not mistaken for an unchanged snapshot.
        mediaFile.metadata.common.chapters![0].title = 'Changed in place';
        await mediaFile.save({ mp4ChapterFormat: 'quicktime' });
        expect((await parseFile(file, { includeChapters: true })).common.chapters?.[0].title).toBe('Changed in place');
        expect((await mediaFile.save()).bytesWritten).toBe(0);
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    });

    it.each(['nero', 'quicktime'] as const)(
      'captures submitted %s chapters while preserving edits made during a save',
      async mp4ChapterFormat => {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mm-common-chapters-'));
        try {
          const file = path.join(dir, 'book.m4b');
          await fs.writeFile(file, await fixture('chapters-nero'));
          const mediaFile = await MediaFile.open(file, { includeChapters: true });
          mediaFile.metadata.common.chapters![0].title = 'Submitted';
          const pending = mediaFile.save({ mp4ChapterFormat });
          mediaFile.metadata.common.chapters![0].title = 'Later';
          await pending;
          const intermediate = await fs.readFile(file);
          expect(find(intermediate, 'chap')).toHaveLength(mp4ChapterFormat === 'quicktime' ? 1 : 0);
          expect(find(intermediate, 'chpl')).toHaveLength(mp4ChapterFormat === 'nero' ? 1 : 0);
          expect((await parseFile(file, { includeChapters: true })).common.chapters?.[0].title).toBe('Submitted');
          expect(mediaFile.metadata.common.chapters?.[0].title).toBe('Later');
          await mediaFile.save();
          expect((await parseFile(file, { includeChapters: true })).common.chapters?.[0].title).toBe('Later');
          expect((await mediaFile.save()).bytesWritten).toBe(0);
        } finally {
          await fs.rm(dir, { recursive: true, force: true });
        }
      }
    );
    it('reads and edits an independently muxed, QuickTime-only playable fixture', async () => {
      const input = await fixture('quicktime-chapters');
      expect(find(input, 'chpl')).toHaveLength(0);
      expect(
        (await chapters(input))?.map(({ title, start, timeScale }) => ({ title, seconds: start / timeScale! }))
      ).toEqual([
        { title: 'Opening', seconds: 0 },
        { title: 'Middle', seconds: 3 },
        { title: 'Finale', seconds: 7 }
      ]);
      const out = await updateBuffer(
        input,
        {
          chapters: [
            { title: 'Delayed', start: 1.25 },
            { title: 'Last', start: 7, end: 9 }
          ]
        },
        options
      );
      expect(await chapters(out)).toEqual([
        { title: 'Delayed', start: 27563, timeScale: 22050 },
        { title: 'Last', start: 154350, timeScale: 22050 }
      ]);
      expect(media(out).at(-1)).toEqual(media(input)[0]);
    });
    it('removes a Nero list directly under the movie, which the reader also selects', async () => {
      const nero = await fixture('chapters-nero');
      const list = find(nero, 'chpl')[0];
      const input = alter(nero, (box, payload) =>
        box.type === 'chpl'
          ? null
          : box.type === 'moov'
            ? Buffer.concat([payload, nero.subarray(list.start, list.end)])
            : payload
      );
      expect(
        boxes(input, ...(([movie]) => [movie.start + movie.header, movie.end] as const)(find(input, 'moov'))).map(
          box => box.type
        )
      ).toContain('chpl');
      expect(await chapters(input)).toEqual(await chapters(nero));
      // Without a title the reader prefers a Nero list, if one is left
      const out = await updateBuffer(input, { chapters: [{ title: '', start: 0 }] }, options);
      expect(find(out, 'chpl')).toHaveLength(0);
      const written = await chapters(out);
      expect(written).toHaveLength(1);
      expect(written).toMatchObject([{ title: '', start: 0 }]);
    });
    it('updates the movie header only, not another atom of that name', async () => {
      const nero = await fixture('chapters-nero');
      // A copy of the movie header: the reader takes any atom of this name as one
      const [header] = find(nero, 'mvhd');
      const opaque = Buffer.from(nero.subarray(header.start, header.end));
      const input = alter(nero, (box, payload) =>
        box.type === 'udta' && find(payload, 'chpl').length > 0 ? Buffer.concat([payload, opaque]) : payload
      );
      // Delayed chapters: the edit list of the chapter track is in units of the movie time scale
      const out = await updateBuffer(
        input,
        {
          chapters: [
            { title: 'A', start: 2 },
            { title: 'B', start: 4 },
            { title: 'C', start: 7, end: 9 }
          ]
        },
        options
      );
      expect((await parseBuffer(out, 'audio/mp4', { includeChapters: true })).format.chapters).toMatchObject([
        { title: 'A', start: 2000, end: 4000, timeScale: 1000 },
        { title: 'B', start: 4000, end: 7000, timeScale: 1000 },
        { title: 'C', start: 7000, end: 9000, timeScale: 1000 }
      ]);
      const headers = find(out, 'mvhd');
      expect(headers).toHaveLength(2);
      expect(Buffer.from(out.subarray(headers[1].start, headers[1].end))).toEqual(opaque);
    });
    it('gives equal chapter times the same tick, whatever their time scale', async () => {
      const input = await fixture('quicktime-chapters');
      // 1.25 seconds is tick 27562.5 of the movie timescale 22050, which rounds half up
      const expected = [
        { title: 'Delayed', start: 27563, timeScale: 22050 },
        { title: 'Last', start: 154350, timeScale: 22050 }
      ];
      for (const [start, timeScale] of [
        [1.25, 1],
        [5, 4],
        // 22050 / 132 is not exact as a floating point number
        [165, 132]
      ]) {
        const out = await updateBuffer(
          input,
          {
            chapters: [
              { title: 'Delayed', start, timeScale },
              { title: 'Last', start: 7 * timeScale, end: 9 * timeScale, timeScale }
            ]
          },
          options
        );
        expect(await chapters(out)).toEqual(expected);
      }
    });
    it.each([
      'chapters-leading',
      'chapters-nero',
      ...['leading', 'trailing'].flatMap(position =>
        ['normal', 'extended'].flatMap(header =>
          ['single', 'split'].map(layout => `seekable-chapters/${position}-${header}-${layout}`)
        )
      )
    ])('replaces %s chapters, leaving every original media payload unchanged', async name => {
      const input = await fixture(name);
      const copy = Buffer.from(input);
      const out = await updateBuffer(input, { chapters: replacement, title: 'Edited' }, options);
      expect(input).toEqual(copy);
      expect(await chapters(out)).toEqual(expected);
      expect((await parseBuffer(out)).common.title).toBe('Edited');
      expect(find(out, 'chpl')).toHaveLength(0);
      expect(tracks(out)).toHaveLength(2);
      expect(find(out, 'chap')).toHaveLength(1);
      const oldMedia = media(input);
      expect(media(out).filter(payload => oldMedia.some(old => old.equals(payload)))).toEqual(oldMedia);
      const oldMovie = boxes(input).find(box => box.type === 'moov')!;
      const offsets = (data: Uint8Array) => {
        const audio = tracks(data)[0];
        const table = descendants(data, audio.start + audio.header, audio.end).find(box =>
          ['stco', 'co64'].includes(box.type)
        )!;
        const payload = body(data, table);
        const count = Token.UINT32_BE.get(payload, 4);
        return Array.from({ length: count }, (_, i) =>
          table.type === 'stco'
            ? Token.UINT32_BE.get(payload, 8 + i * 4)
            : Number(Token.UINT64_BE.get(payload, 8 + i * 8))
        );
      };
      expect(offsets(out)).toEqual(
        offsets(input).map(offset => offset + (offset >= oldMovie.end ? out.length - input.length : 0))
      );
      expect(offsets(out).map(offset => Buffer.from(out.subarray(offset, offset + 16)))).toEqual(
        offsets(input).map(offset => Buffer.from(input.subarray(offset, offset + 16)))
      );
      const chapterTrack = tracks(out)[1];
      const description = descendants(out, chapterTrack.start + chapterTrack.header, chapterTrack.end).find(
        box => box.type === 'stsd'
      )!;
      const entry = body(out, description).subarray(8);
      expect(Buffer.from(entry.subarray(4, 8)).toString()).toBe('text');
      expect(Token.UINT64_BE.get(entry, 38)).toBe(0n);
      expect(Token.UINT16_BE.get(entry, 46)).toBe(3);
      expect(Buffer.from(entry.subarray(60, 60 + entry[59])).toString()).toBe('Geneva');
      const id = trackId(out, chapterTrack);
      expect(Token.UINT32_BE.get(body(out, find(out, 'chap')[0]), 0)).toBe(id);
      const header = body(out, find(out, 'tkhd')[1]);
      expect(header[3] & 1).toBe(0);
      const nextId = body(out, find(out, 'mvhd')[0]);
      expect(Token.UINT32_BE.get(nextId, nextId[0] === 1 ? 108 : 96)).toBeGreaterThan(id);
      const table = descendants(out, chapterTrack.start + chapterTrack.header, chapterTrack.end).find(
        box => box.type === 'co64'
      )!;
      const offset = Number(Token.UINT64_BE.get(body(out, table), 8));
      const sizes = body(out, find(out, 'stsz')[1]);
      let sampleOffset = offset;
      for (let i = 0; i < replacement.length; i++) {
        const text = Buffer.from(replacement[i].title);
        expect(Token.UINT16_BE.get(out, sampleOffset)).toBe(text.length);
        expect(Buffer.from(out.subarray(sampleOffset + 2, sampleOffset + 2 + text.length))).toEqual(text);
        expect(Buffer.from(out.subarray(sampleOffset + 2 + text.length, sampleOffset + 14 + text.length))).toEqual(
          Buffer.from([0, 0, 0, 12, 101, 110, 99, 100, 0, 0, 1, 0])
        );
        sampleOffset += Token.UINT32_BE.get(sizes, 12 + i * 4);
      }
      expect(Buffer.from(body(out, find(out, 'stts')[1]))).toEqual(
        Buffer.from([
          0, 0, 0, 0, 0, 0, 0, 3, 0, 0, 0, 1, 0, 0, 11, 184, 0, 0, 0, 1, 0, 0, 15, 160, 0, 0, 0, 1, 0, 0, 7, 208
        ])
      );
    });

    it('preserves chapters when the option is supplied without a chapter patch', async () => {
      const input = await fixture();
      const out = await updateBuffer(input, { title: 'Other', chapters: undefined }, options);
      // The whole chapters, ends included: `chapters()` leaves the ends out
      const read = async (data: Uint8Array) =>
        (await parseBuffer(data, 'audio/mp4', { includeChapters: true })).format.chapters;
      expect(await read(out)).toEqual(await read(input));
      expect((await read(out))?.at(-1)?.end).toBeDefined();
      expect(media(out)).toEqual(media(input));
      expect(find(out, 'chap')).toHaveLength(1);
    });

    it.each([{ value: null }, { value: [] }] as const)(
      'removes generated tracks with $value and can switch back to Nero',
      async ({ value }) => {
        const input = await updateBuffer(await fixture(), { chapters: replacement }, options);
        const out = await updateBuffer(input, { chapters: value }, options);
        expect(await chapters(out)).toBeUndefined();
        expect(tracks(out)).toHaveLength(1);
        expect(find(out, 'chap')).toHaveLength(0);
        expect(media(out)).toEqual(media(input));
        const nero = await updateBuffer(input, { chapters: [{ title: 'Nero', start: 0 }] });
        expect(find(nero, 'chpl')).toHaveLength(1);
        expect(find(nero, 'chap')).toHaveLength(0);
      }
    );

    it('replaces an existing generated track without accumulating tracks or references', async () => {
      const first = await updateBuffer(await fixture(), { chapters: replacement }, options);
      const out = await updateBuffer(first, { chapters: [{ title: 'Only', start: 0 }] }, options);
      expect(await chapters(out)).toEqual([{ title: 'Only', start: 0, timeScale: 1000 }]);
      expect(tracks(out)).toHaveLength(2);
      expect(find(out, 'chap')).toHaveLength(1);
      expect(trackId(out, tracks(out)[1])).toBe(trackId(first, tracks(first)[1]));
      expect(media(out)).toHaveLength(media(first).length + 1); // Logical deletion, not media compaction.
    });

    it('represents a delayed first start and a shortened final end without dummy chapters', async () => {
      const out = await updateBuffer(
        await fixture(),
        {
          chapters: [
            { title: 'Delayed', start: 1.2504 },
            { title: 'Last', start: 7, end: 9 }
          ]
        },
        options
      );
      expect(await chapters(out)).toEqual([
        { title: 'Delayed', start: 1250, timeScale: 1000 },
        { title: 'Last', start: 7000, timeScale: 1000 }
      ]);
      const edit = body(out, find(out, 'elst').at(-1)!);
      expect(edit.length).toBe(32);
      expect(Token.UINT32_BE.get(edit, 8)).toBe(1250);
      expect(Token.INT32_BE.get(edit, 12)).toBe(-1);
      expect(Token.UINT32_BE.get(edit, 20)).toBe(7750);
    });

    it.each(['bytes', 'blob'])('supports browser %s inputs with independent output ownership', async kind => {
      const input = await fixture();
      const storage = Buffer.concat([Buffer.alloc(13), input, Buffer.alloc(17)]);
      const copy = Buffer.from(storage);
      const view = storage.subarray(13, 13 + input.length);
      const out = await updateBrowserBuffer(
        kind === 'bytes' ? view : new Blob([view]),
        { chapters: replacement },
        options
      );
      expect(await chapters(out)).toEqual(expected);
      expect(storage).toEqual(copy);
      out[0] ^= 1;
      expect(storage).toEqual(copy);
    });

    it.each([true, false])('supports file save/reopen, dry-run and backup (atomic=%s)', async atomic => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mm-qt-'));
      try {
        const file = path.join(dir, 'book.m4b');
        const input = await fixture();
        await fs.writeFile(file, input);
        const dry = await updateFile(
          file,
          { chapters: replacement },
          { ...options, atomic, dryRun: true, backup: true }
        );
        expect(await fs.readFile(file)).toEqual(input);
        expect(await fs.readdir(dir)).toEqual(['book.m4b']);
        await expect(
          updateFile(file, { chapters: [{ title: 'Bad', start: -1 }] }, { ...options, atomic, backup: true })
        ).rejects.toBeInstanceOf(InvalidPatchError);
        expect(await fs.readdir(dir)).toEqual(['book.m4b']);
        const written = await updateFile(file, { chapters: replacement }, { ...options, atomic, backup: true });
        expect(written.bytesWritten).toBe(dry.bytesWritten);
        expect(written.atomic).toBe(atomic);
        expect(await fs.readFile(`${file}.bak`)).toEqual(input);
        expect(
          (await parseFile(file, { includeChapters: true })).format.chapters?.map(({ title, start, timeScale }) => ({
            title,
            start,
            timeScale
          }))
        ).toEqual(expected);
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    });

    it('plans without reading media or mutating borrowed inputs', async () => {
      const input = await fixture();
      const before = Buffer.from(input);
      const backing = await openSource(input);
      const top = boxes(input);
      const movie = top.find(box => box.type === 'moov')!;
      const assertMetadataRead = (offset: number, length: number) => {
        const headerRead = top.some(
          box => offset === box.start && length > 0 && length <= Math.min(16, input.length - offset)
        );
        expect(headerRead || (offset >= movie.start && offset + length <= movie.end)).toBe(true);
      };
      const peek = backing.tokenizer.peekBuffer.bind(backing.tokenizer);
      backing.tokenizer.peekBuffer = (buffer, options) => {
        assertMetadataRead(options?.position ?? backing.tokenizer.position, options?.length ?? buffer.length);
        return peek(buffer, options);
      };
      try {
        const source = {
          ...backing,
          size: input.length,
          tokenizer: backing.tokenizer,
          close: async () => {
            throw new Error('Borrowed source closed');
          },
          read: async (offset: number, length: number) => {
            assertMetadataRead(offset, length);
            return input.subarray(offset, offset + length);
          }
        };
        const plan = await buildMp4Update(source, { chapters: replacement }, options);
        expect(input).toEqual(before);
        const out = Buffer.concat(
          plan.chunks.map(chunk =>
            chunk instanceof Uint8Array ? chunk : input.subarray(chunk.offset, chunk.offset + chunk.length)
          )
        );
        expect(await chapters(out)).toEqual(expected);
      } finally {
        await backing.close();
      }
    });

    it('writes more chapters and longer titles than a Nero list holds', async () => {
      const input = await fixture('chapters-nero');
      const entries = Array.from({ length: 1_100 }, (_, i) => ({ title: `${i} ${'界'.repeat(86)}`, start: i / 200 }));
      const out = await updateBuffer(input, { chapters: entries }, options);
      const metadata = await parseBuffer(out, 'audio/mp4', { includeChapters: true, maxChapterCount: 2_000 });
      expect(
        metadata.format.chapters?.map(({ title, start, timeScale }) => ({ title, start: start / timeScale! }))
      ).toEqual(entries);
      const longest = 'a'.repeat(0xffff);
      const written = await chapters(await updateBuffer(input, { chapters: [{ title: longest, start: 0 }] }, options));
      expect(written?.map(chapter => chapter.title)).toEqual([longest]);
      await expect(updateBuffer(input, { chapters: [{ title: `${longest}a`, start: 0 }] }, options)).rejects.toThrow(
        'MP4 chapter titles support at most 65535 UTF-8 bytes'
      );
      await expect(updateBuffer(input, { chapters: new Array(1) }, options)).rejects.toBeInstanceOf(InvalidPatchError);
    });

    it('builds a QuickTime chapter track of 200,000 chapters', () => {
      const title = new Uint8Array(0);
      const track = quickTimeTrack(
        Array.from({ length: 200_000 }, (_, i) => ({ start: i, end: i + 1, title })),
        2,
        1000
      );
      // A sample holds the 16-bit title length and the encd atom
      expect(track.media).toHaveLength(8 + 200_000 * 14);
      expect(find(track.buildTrack(0), 'stsz')).toHaveLength(1);
    });

    it('keeps the 255-chapter / 255-byte limits of a Nero list', async () => {
      const input = await fixture('chapters-nero');
      const entries = Array.from({ length: 256 }, (_, i) => ({ title: '', start: i / 100 }));
      await expect(updateBuffer(input, { chapters: entries }, { mp4ChapterFormat: 'nero' })).rejects.toThrow(
        'MP4 chapter lists support an array of at most 255 chapters'
      );
      await expect(
        updateBuffer(input, { chapters: [{ title: '界'.repeat(86), start: 0 }] }, { mp4ChapterFormat: 'nero' })
      ).rejects.toThrow('MP4 chapter titles support at most 255 UTF-8 bytes');
    });

    it.each(
      [
        [
          { title: '', start: 0 },
          { title: '', start: 0.0004 }
        ],
        [
          { title: '', start: 0, end: 2 },
          { title: '', start: 3 }
        ],
        [
          { title: '', start: 0, end: 4 },
          { title: '', start: 3 }
        ],
        [{ title: '', start: 0, end: 0 }],
        [{ title: '', start: 0, end: 20 }],
        [{ title: '', start: 0, url: { url: 'https://example.org', description: '' } }]
      ].map(entries => ({ entries }))
    )('rejects collapsed starts and unrepresentable fields: $entries', async ({ entries }) => {
      await expect(updateBuffer(await fixture(), { chapters: entries }, options)).rejects.toBeInstanceOf(
        entries.length === 2 && entries[1].start < 0.001 ? InvalidPatchError : UnsupportedFeatureError
      );
    });

    it('references the chapter track from every enabled audio/video track and preserves other references', async () => {
      const input = await readSample('mp4/mp4-audio-video.mp4');
      // A nonzero start: any sample rate gives sample offset zero for a chapter at zero
      const out = await updateBuffer(input, { chapters: [{ title: 'AV', start: 0.02 }] }, options);
      expect(tracks(out)).toHaveLength(tracks(input).length + 1);
      const originalIds = new Set(tracks(input).map(track => trackId(input, track)));
      const generated = tracks(out).filter(track => !originalIds.has(trackId(out, track)));
      expect(generated).toHaveLength(1);
      const chapterId = trackId(out, generated[0]);
      const owners = tracks(out).filter(track => {
        const children = descendants(out, track.start + track.header, track.end);
        const header = body(out, children.find(box => box.type === 'tkhd')!);
        const handler = body(out, children.find(box => box.type === 'hdlr')!);
        return (
          (Token.UINT24_BE.get(header, 1) & 1) !== 0 &&
          ['soun', 'audi', 'vide'].includes(Buffer.from(handler.subarray(8, 12)).toString('latin1'))
        );
      });
      expect(owners).toHaveLength(2);
      for (const owner of owners) {
        const references = boxes(out, owner.start + owner.header, owner.end).filter(box => box.type === 'tref');
        expect(references).toHaveLength(1);
        const chapterReferences = boxes(out, references[0].start + references[0].header, references[0].end).filter(
          box => box.type === 'chap'
        );
        expect(chapterReferences).toHaveLength(1);
        const reference = body(out, chapterReferences[0]);
        expect(reference).toHaveLength(4);
        expect(Token.UINT32_BE.get(reference, 0)).toBe(chapterId);
      }
      const videoOnly = Buffer.from(out);
      const audioOwner = owners.find(owner => {
        const handler = descendants(out, owner.start + owner.header, owner.end).find(box => box.type === 'hdlr')!;
        return ['soun', 'audi'].includes(Buffer.from(body(out, handler).subarray(8, 12)).toString('latin1'));
      })!;
      const audioReference = descendants(out, audioOwner.start + audioOwner.header, audioOwner.end).find(
        box => box.type === 'chap'
      )!;
      videoOnly.write('free', audioReference.start + 4);
      const { format } = await parseBuffer(videoOnly, 'video/mp4', { includeChapters: true });
      // The offset follows from the rate of the audio track, which no longer refers to the chapter track
      expect(format.sampleRate).toBe(8000);
      expect(format.chapters).toMatchObject([{ title: 'AV', sampleOffset: 160 }]);

      const independent = alter(await fixture(), (box, payload) =>
        box.type === 'tref' ? Buffer.concat([payload, atom('hint', Buffer.from([0, 0, 0, 99]))]) : payload
      );
      const edited = await updateBuffer(independent, { chapters: replacement }, options);
      expect(Buffer.from(body(edited, find(edited, 'hint')[0]))).toEqual(Buffer.from([0, 0, 0, 99]));
      expect(find(edited, 'chap')).toHaveLength(1);
      const shared = alter(await fixture(), (box, payload) =>
        box.type === 'tref' ? Buffer.concat([payload, atom('hint', Buffer.from([0, 0, 0, 2]))]) : payload
      );
      await expect(updateBuffer(shared, { chapters: replacement }, options)).rejects.toBeInstanceOf(
        UnsupportedFeatureError
      );
    });

    it('rejects missing owners and duplicate IDs rather than corrupting references', async () => {
      const disabled = alter(await fixture('chapters-nero'), (box, payload) => {
        const out = Buffer.from(payload);
        if (box.type === 'tkhd') {
          out[3] &= ~1;
        }
        return out;
      });
      await expect(updateBuffer(disabled, { chapters: replacement }, options)).rejects.toBeInstanceOf(
        UnsupportedFeatureError
      );
      const duplicate = alter(await fixture(), (box, payload) => {
        const out = Buffer.from(payload);
        if (box.type === 'tkhd') {
          out.writeUInt32BE(1, 12);
        }
        return out;
      });
      await expect(updateBuffer(duplicate, { chapters: replacement }, options)).rejects.toBeInstanceOf(
        InvalidFileError
      );
    });

    it('validates the format option and rejects it for other containers', async () => {
      await expect(updateBuffer(await fixture(), {}, { mp4ChapterFormat: 'other' as 'nero' })).rejects.toBeInstanceOf(
        InvalidPatchError
      );
      const flac = await readSample('flac/flac.flac');
      await expect(updateBuffer(flac, {}, options)).rejects.toBeInstanceOf(UnsupportedFeatureError);
    });

    it.each(['media', 'movie'])('handles a size-to-end %s atom without swallowing generated data', async shape => {
      const input = await fixture(shape === 'media' ? 'chapters-leading' : 'seekable-chapters/trailing-normal-single');
      const last = boxes(input).at(-1)!;
      expect(last.type).toBe(shape === 'media' ? 'mdat' : 'moov');
      input.writeUInt32BE(0, last.start);
      const out = await updateBuffer(input, { chapters: replacement }, options);
      expect(await chapters(out)).toEqual(expected);
      expect(media(out)).toHaveLength(media(input).length + 1);
      expect(media(out).filter(payload => media(input).some(old => old.equals(payload)))).toEqual(media(input));
    });

    it('avoids IDs reserved by unrelated references and rejects exhausted track IDs', async () => {
      const input = alter(await fixture('chapters-nero'), (box, payload) =>
        box.type === 'trak' ? Buffer.concat([payload, atom('tref', atom('hint', Buffer.from([0, 0, 0, 2])))]) : payload
      );
      const out = await updateBuffer(input, { chapters: replacement }, options);
      expect(trackId(out, tracks(out).at(-1)!)).toBe(3);
      const exhausted = alter(await fixture('chapters-nero'), (box, payload) => {
        const out = Buffer.from(payload);
        if (box.type === 'tkhd') {
          out.writeUInt32BE(0xfffffffe, 12);
        }
        return out;
      });
      await expect(updateBuffer(exhausted, { chapters: replacement }, options)).rejects.toThrow(
        'No available QuickTime chapter track ID'
      );
    });

    it('uses version-1 track/media/edit headers for large timestamps, but bounds sample durations', async () => {
      const input = alter(await fixture('chapters-nero'), (box, payload) => {
        if (box.type !== 'mvhd') {
          return payload;
        }
        const wide = Buffer.alloc(112);
        wide[0] = 1;
        wide.writeUInt32BE(1, 20);
        wide.writeBigUInt64BE(0x100000010n, 24);
        wide.set(payload.subarray(20), 32);
        return wide;
      });
      const out = await updateBuffer(
        input,
        {
          chapters: [
            { title: 'Late', start: 0xfffffffe },
            { title: 'Last', start: 0x100000001, end: 0x100000003 }
          ]
        },
        options
      );
      expect(await chapters(out)).toEqual([
        { title: 'Late', start: 0xfffffffe, timeScale: 1 },
        { title: 'Last', start: 0x100000001, timeScale: 1 }
      ]);
      const header = body(out, find(out, 'tkhd').at(-1)!);
      expect(header[0]).toBe(1);
      expect(Token.UINT64_BE.get(header, 28)).toBe(0x100000003n);
      expect(body(out, find(out, 'mdhd').at(-1)!)[0]).toBe(1);
      expect(body(out, find(out, 'elst').at(-1)!)[0]).toBe(1);
      await expect(updateBuffer(input, { chapters: [{ title: 'Too long', start: 0 }] }, options)).rejects.toThrow(
        'sample timing range'
      );
    });

    it.each(['leading', 'trailing'])(
      'plans a sparse >4 GiB %s layout with co64 offsets and no media allocation',
      async layout => {
        const input = await fixture('chapters-nero');
        const backing = await openSource(input);
        try {
          const ftyp = boxes(input).find(box => box.type === 'ftyp')!;
          const fileType = input.subarray(ftyp.start, ftyp.end);
          const originalMovie = boxes(input).find(box => box.type === 'moov')!;
          const oldOffset = 0xfffffff0;
          const movie = rewrite(input.subarray(originalMovie.start, originalMovie.end), (box, payload) => {
            if (box.type !== 'stco') {
              return payload;
            }
            const updated = Buffer.from(payload);
            for (let p = 8; p < updated.length; p += 4) {
              updated.writeUInt32BE(oldOffset, p);
            }
            return updated;
          });
          const movieStart = layout === 'leading' ? fileType.length : 0x100000100;
          const mediaStart = layout === 'leading' ? movieStart + movie.length : fileType.length;
          const size = layout === 'leading' ? 0x100000100 : movieStart + movie.length;
          const mediaHeader = Buffer.alloc(16);
          mediaHeader.writeUInt32BE(1);
          mediaHeader.write('mdat', 4);
          mediaHeader.writeBigUInt64BE(BigInt((layout === 'leading' ? size : movieStart) - mediaStart), 8);
          const source = {
            size,
            tokenizer: backing.tokenizer,
            close: async () => {
              throw new Error('Borrowed source closed');
            },
            read: async (offset: number, length: number) => {
              if (offset === 0) {
                return fileType.subarray(0, length);
              }
              if (offset === movieStart) {
                return movie.subarray(0, length);
              }
              if (offset === mediaStart && length <= 16) {
                return mediaHeader.subarray(0, length);
              }
              throw new Error('Unexpected sparse media read');
            }
          };
          const plan = await buildMp4Update(source, { chapters: [{ title: 'Sparse', start: 0 }] }, options);
          const [updated, chapterData] = plan.chunks.filter(chunk => chunk instanceof Uint8Array);
          const chapterIndex = plan.chunks.indexOf(chapterData);
          const chapterStart = plan.chunks.slice(0, chapterIndex).reduce((offset, chunk) => offset + chunk.length, 0);
          const [chapterMedia] = boxes(chapterData);
          expect(chapterMedia.type).toBe('mdat');
          expect(find(updated, 'co64')).toHaveLength(layout === 'leading' ? 2 : 1);
          const chapterTable = find(updated, 'co64').at(-1)!;
          expect(Token.UINT64_BE.get(body(updated, chapterTable), 8)).toBe(BigInt(chapterStart + chapterMedia.header));

          const relocated = layout === 'leading';
          const oldAudio = body(movie, find(movie, 'stco')[0]);
          const audio = body(updated, find(updated, relocated ? 'co64' : 'stco')[0]);
          const count = Token.UINT32_BE.get(oldAudio, 4);
          expect(Token.UINT32_BE.get(audio, 4)).toBe(count);
          const delta = relocated ? updated.length - movie.length + chapterData.length : 0;
          const actual = Array.from({ length: count }, (_, i) =>
            relocated ? Number(Token.UINT64_BE.get(audio, 8 + i * 8)) : Token.UINT32_BE.get(audio, 8 + i * 4)
          );
          expect(actual).toEqual(
            Array.from({ length: count }, (_, i) => Token.UINT32_BE.get(oldAudio, 8 + i * 4) + delta)
          );
        } finally {
          await backing.close();
        }
      }
    );
  });

  describe('QuickTime chapter review regressions', () => {
    const parse = (data: Uint8Array, stream: boolean) =>
      stream
        ? parseStream(Readable.from([data], { objectMode: false }), 'audio/mp4', { includeChapters: true })
        : parseBuffer(data, 'audio/mp4', { includeChapters: true });

    it.each([false, true])(
      'derives sample offsets from delayed chapter starts, not relocated title bytes (stream=%s)',
      async stream => {
        const entries = [
          { title: 'First', start: 1.25, end: 3 },
          { title: 'Second', start: 3, end: 5 }
        ];
        const data = await updateBuffer(await fixture('chapters-nero'), { chapters: entries }, options);
        const metadata = await parse(data, stream);
        expect(metadata.common.chapters?.map(chapter => chapter.sampleOffset)).toEqual(
          entries.map(chapter => Math.round(chapter.start * metadata.format.sampleRate!))
        );
      }
    );
  });
});
