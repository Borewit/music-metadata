import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fromBuffer } from 'strtok3';
import { MetadataCollector } from '../lib/common/MetadataCollector.js';
import { type Chapter, Id3v2ContentError } from '../lib/id3v2/FrameParser.js';
import { ID3v2Parser } from '../lib/id3v2/ID3v2Parser.js';
import { parseBuffer, parseStream } from '../lib/index.js';
import type { IOptions } from '../lib/type.js';
import { syncSafe } from './helpers/id3v2.js';
import { Parsers } from './helpers/metadata-parsers.js';
import { samplePath } from './helpers/util.js';

describe('ID3v2 chapter boundaries', () => {
  for (const major of [3, 4] as const) {
    function frame(id: string, payload: Uint8Array): Buffer {
      const header = Buffer.alloc(10);
      header.write(id, 'ascii');
      if (major === 3) {
        header.writeUInt32BE(payload.length, 4);
      } else {
        header.set(syncSafe(payload.length), 4);
      }
      return Buffer.concat([header, payload]);
    }

    async function parse(...frames: Uint8Array[]): Promise<MetadataCollector> {
      return parseWithOptions({}, ...frames);
    }

    async function parseWithOptions(options: IOptions, ...frames: Uint8Array[]): Promise<MetadataCollector> {
      const payload = Buffer.concat(frames);
      const tag = Buffer.concat([Buffer.from([0x49, 0x44, 0x33, major, 0, 0]), syncSafe(payload.length), payload]);
      const tokenizer = fromBuffer(tag);
      const metadata = new MetadataCollector(options);
      try {
        await new ID3v2Parser(metadata, tokenizer, options).parse();
        return metadata;
      } finally {
        await tokenizer.close();
      }
    }

    function chapterFrame(id: string, start: number, end = start + 1000): Buffer {
      const info = Buffer.alloc(16, 0xff);
      info.writeUInt32BE(start, 0);
      info.writeUInt32BE(end, 4);
      return frame('CHAP', Buffer.concat([Buffer.from(`${id}\0`), info, frame('TIT2', Buffer.from(`\0${id}`))]));
    }

    describe(`ID3v2.${major}`, () => {
      for (const stream of [false, true]) {
        it(`preserves explicit gaps, overlaps and ends beyond playable audio (${stream ? 'stream' : 'buffer'})`, async () => {
          const sample = await fs.readFile(path.join(samplePath, 'mp3', `id3v2.${major}-untitled-chapters.mp3`));
          const tagSize = (sample[6] << 21) | (sample[7] << 14) | (sample[8] << 7) | sample[9];
          const payload = Buffer.concat([
            chapterFrame('gap', 0, 200),
            chapterFrame('overlap', 250, 700),
            chapterFrame('beyond-audio', 500, 3000)
          ]);
          const buffer = Buffer.concat([
            Buffer.from([0x49, 0x44, 0x33, major, 0, 0]),
            syncSafe(payload.length),
            payload,
            sample.subarray(10 + tagSize)
          ]);
          const metadata = stream
            ? await parseStream(Readable.from([buffer], { objectMode: false }), 'audio/mpeg', { includeChapters: true })
            : await parseBuffer(buffer, 'audio/mpeg', { includeChapters: true });
          expect(metadata.format.duration).toBeGreaterThan(1);
          expect(metadata.format.duration).toBeLessThan(3);
          expect(metadata.format.chapters.map(({ start, end }) => ({ start, end }))).toStrictEqual([
            { start: 0, end: 0.2 },
            { start: 0.25, end: 0.7 },
            { start: 0.5, end: 3 }
          ]);
        });
      }

      describe('Untitled chapters', () => {
        const expected = {
          bare: { id: 'bare', title: '', start: 0, end: 0.2 },
          url: { id: 'url', title: '', start: 0.25, end: 0.45 },
          empty: { id: 'empty', title: '', start: 0.5, end: 0.7 },
          named: { id: 'named', title: 'Named chapter', start: 0.75, end: 0.95 }
        };
        const order =
          major === 3 ? (['bare', 'url', 'empty', 'named'] as const) : (['empty', 'bare', 'url', 'named'] as const);
        for (const parser of Parsers) {
          for (const maxChapterCount of [1, 4]) {
            it(`retains untitled chapters with ${parser.description}, maxChapterCount=${maxChapterCount}`, async () => {
              // v2.3 has out-of-order CHAP frames without CTOC; v2.4 has an ordered CTOC.
              const { format, common, native, quality } = await parser.parse(
                path.join(samplePath, 'mp3', `id3v2.${major}-untitled-chapters.mp3`),
                'audio/mpeg',
                { includeChapters: true, maxChapterCount }
              );
              expect(common.chapters?.map(({ id, title, start, end }) => ({ id, title, start, end }))).toStrictEqual(
                order.slice(0, maxChapterCount).map(id => expected[id])
              );
              expect(common.chapters).toBe(format.chapters);
              expect(common.title).toBe('Untitled chapter sample');
              expect(format.audioCodec?.name).toBe('mp3');
              expect(format.duration ?? 0).toBeGreaterThan(1);
              const chapters = native[`ID3v2.${major}`]
                .filter(tag => tag.id === 'CHAP')
                .map(tag => tag.value as Chapter);
              expect(chapters).toHaveLength(4);
              expect(chapters.find(chapter => chapter.label === 'bare')?.frames.has('TIT2')).toBe(false);
              expect(chapters.find(chapter => chapter.label === 'empty')?.frames.get('TIT2')).toBe('');
              const url = { description: 'Chapter link', url: 'https://example.org/chapter' };
              expect(chapters.find(chapter => chapter.label === 'url')?.frames.get('WXXX')).toStrictEqual(url);
              if (maxChapterCount === 4) {
                expect(format.chapters?.find(chapter => chapter.id === 'url')?.url).toStrictEqual(url);
              }
              expect(quality.warnings).toStrictEqual(
                maxChapterCount === 1 ? [{ message: 'Chapter count exceeds the 1 chapter limit' }] : []
              );
            });
          }
        }
      });

      for (const id of ['CHAP', 'CTOC']) {
        it(`rejects an empty ${id} payload`, async () => {
          await expect(parse(frame(id, new Uint8Array()))).rejects.toThrowError({
            asymmetricMatch: (error: Error) =>
              error instanceof Id3v2ContentError &&
              expect.stringContaining(`Truncated ${id} header`).asymmetricMatch(error.message)
          });
        });

        it(`rejects an unterminated ${id} element ID`, async () => {
          await expect(parse(frame(id, Buffer.from('chapter')))).rejects.toThrowError({
            asymmetricMatch: (error: Error) =>
              error instanceof Id3v2ContentError &&
              expect.stringContaining(`Missing ${id} element ID terminator`).asymmetricMatch(error.message)
          });
        });

        const fixedLength = id === 'CHAP' ? 16 : 2;
        for (let length = 0; length < fixedLength; length++) {
          it(`rejects ${id} with only ${length} fixed-field bytes`, async () => {
            const payload = Buffer.concat([Buffer.from('chapter\0'), Buffer.alloc(length)]);
            await expect(parse(frame(id, payload))).rejects.toThrowError({
              asymmetricMatch: (error: Error) =>
                error instanceof Id3v2ContentError &&
                expect.stringContaining(`Truncated ${id} header`).asymmetricMatch(error.message)
            });
          });
        }
      }

      it('still warns and continues after an empty text frame', async () => {
        const metadata = await parse(frame('TIT2', new Uint8Array()), frame('TIT2', Buffer.from('\0Title')));
        expect(metadata.common.title).toBe('Title');
        expect(metadata.quality.warnings).toStrictEqual([{ message: `id3v2.${major} header has empty tag type=TIT2` }]);
      });

      for (const children of ['', 'first\0', 'first\0second']) {
        it(`rejects an incomplete CTOC child list ${JSON.stringify(children)}`, async () => {
          const payload = Buffer.concat([Buffer.from('toc\0'), Buffer.from([3, 2]), Buffer.from(children)]);
          await expect(parse(frame('CTOC', payload))).rejects.toThrowError({
            asymmetricMatch: (error: Error) =>
              error instanceof Id3v2ContentError &&
              expect.stringContaining('Truncated CTOC child element ID').asymmetricMatch(error.message)
          });
        });
      }

      it('limits chapters after applying the CTOC order and retains other metadata', async () => {
        const toc = frame(
          'CTOC',
          Buffer.concat([Buffer.from('toc\0'), Buffer.from([3, 2]), Buffer.from('second\0first\0')])
        );
        const metadata = await parseWithOptions(
          { maxChapterCount: 1 },
          chapterFrame('first', 0),
          chapterFrame('second', 1000),
          toc,
          frame('TIT2', Buffer.from('\0Album title'))
        );
        expect(metadata.format.chapters?.map(chapter => chapter.id)).toStrictEqual(['second']);
        expect(metadata.common.title).toBe('Album title');
        expect(metadata.native[`ID3v2.${major}`].filter(tag => tag.id === 'CHAP')).toHaveLength(2);
        expect(metadata.quality.warnings).toStrictEqual([{ message: 'Chapter count exceeds the 1 chapter limit' }]);
      });

      for (const limit of [2, 3]) {
        it(`applies maxChapterCount=${limit} after sorting chapters without a CTOC`, async () => {
          const metadata = await parseWithOptions(
            { maxChapterCount: limit },
            chapterFrame('third', 2000),
            chapterFrame('first', 0),
            chapterFrame('second', 1000)
          );
          expect(metadata.format.chapters?.map(chapter => chapter.id)).toStrictEqual(
            ['first', 'second', 'third'].slice(0, limit)
          );
          expect(metadata.quality.warnings).toHaveLength(limit < 3 ? 1 : 0);
        });
      }

      for (const maxChapterCount of [undefined, 1100]) {
        it(`handles an ID3 chapter list above the default limit with maxChapterCount=${maxChapterCount}`, async () => {
          const frames = Array.from({ length: 1002 }, (_, index) => chapterFrame(`chapter-${index}`, index * 1000));
          const metadata = await parseWithOptions({ maxChapterCount }, ...frames);
          expect(metadata.format.chapters).toHaveLength(maxChapterCount === undefined ? 1000 : 1002);
          expect(metadata.quality.warnings).toHaveLength(maxChapterCount === undefined ? 1 : 0);
        });
      }

      it('reads the subtitles and all comments of a chapter, apart from those of the file', async () => {
        const comment = (text: string) => frame('COMM', Buffer.from(`\0${text}`, 'latin1'));
        const metadata = await parse(
          frame('TIT3', Buffer.from('\0File subtitle')),
          comment('engfile\0File comment'),
          frame(
            'CHAP',
            Buffer.concat([
              Buffer.from('one\0'),
              Buffer.alloc(16),
              frame('TIT3', Buffer.from('\0One\0Two')),
              comment('eng\0First'),
              comment('XXXnote\0Second')
            ])
          ),
          chapterFrame('two', 1000)
        );
        const { common, native } = metadata.toCommonMetadata();
        const comments = [
          { language: 'eng', descriptor: '', text: 'First' },
          { descriptor: 'note', text: 'Second' }
        ];
        expect(common.chapters?.[0]).toMatchObject({ id: 'one', title: '', subtitles: ['One', 'Two'], comments });
        expect(common.chapters?.[1].subtitles).toBeUndefined();
        expect(common.chapters?.[1].comments).toBeUndefined();
        expect(common.subtitles).toStrictEqual(['File subtitle']);
        expect(common.comments).toStrictEqual([{ language: 'eng', descriptor: 'file', text: 'File comment' }]);
        const [one, two] = native[`ID3v2.${major}`].filter(tag => tag.id === 'CHAP').map(tag => tag.value as Chapter);
        expect(one.comments).toStrictEqual(comments);
        expect(two).not.toHaveProperty('comments');
      });

      const chapterOf = (...frames: Buffer[]) =>
        frame('CHAP', Buffer.concat([Buffer.from('one\0'), Buffer.alloc(16), ...frames]));

      it('leaves out a subtitle which cannot be decoded and an empty comment frame', async () => {
        const { format } = await parse(
          // Half a UTF-16 code unit
          chapterOf(frame('TIT3', Buffer.from([2, 0x41])), frame('COMM', Buffer.alloc(0)))
        );
        expect(format.chapters?.[0].subtitles).toBeUndefined();
        expect(format.chapters?.[0].comments).toBeUndefined();
      });

      it('limits the subtitles of a chapter, and those of all chapters together', async () => {
        const subtitles = (count: number) => chapterOf(frame('TIT3', Buffer.from(`\0${'a\0'.repeat(count)}`)));
        const options = { maxMetadataEntries: 2 };
        const { format } = await parseWithOptions(options, subtitles(2));
        expect(format.chapters?.[0].subtitles).toStrictEqual(['a', 'a']);
        await expect(parseWithOptions(options, subtitles(3))).rejects.toThrow('Chapter subtitle count');
        // The table of contents lists the same chapter twice
        const contents = frame('CTOC', Buffer.from('toc\0\x03\x02one\0one\0'));
        await expect(parse(subtitles(40_000), contents)).resolves.toBeDefined();
        await expect(parse(subtitles(60_000), contents)).rejects.toThrow('Chapter subtitle count');
      });

      it('applies maxMetadataEntries to the comments of a chapter', async () => {
        const comments = ['1', '2', '3'].map(text => frame('COMM', Buffer.from(`\0eng\0${text}`)));
        const options = { maxMetadataEntries: 2 };
        const { format } = await parseWithOptions(options, chapterOf(...comments.slice(1)));
        expect(format.chapters?.[0].comments).toHaveLength(2);
        await expect(parseWithOptions(options, chapterOf(...comments))).rejects.toThrow(Id3v2ContentError);
      });

      it('preserves chapter titles, times and table-of-contents ordering', async () => {
        function chapter(id: string, start: number): Buffer {
          const info = Buffer.alloc(16, 0xff);
          info.writeUInt32BE(start, 0);
          info.writeUInt32BE(start + 1000, 4);
          return frame('CHAP', Buffer.concat([Buffer.from(`${id}\0`), info, frame('TIT2', Buffer.from(`\0${id}`))]));
        }
        const toc = frame(
          'CTOC',
          Buffer.concat([Buffer.from('toc\0'), Buffer.from([3, 2]), Buffer.from('second\0first\0')])
        );
        const metadata = await parse(
          chapter('first', 0),
          chapter('second', 1000),
          toc,
          frame('TIT2', Buffer.from('\0Album title'))
        );
        expect(metadata.common.title).toBe('Album title');
        expect(metadata.format.chapters?.map(({ id, title, start, end }) => ({ id, title, start, end }))).toStrictEqual(
          [
            { id: 'second', title: 'second', start: 1, end: 2 },
            { id: 'first', title: 'first', start: 0, end: 1 }
          ]
        );
      });
    });
  }
});
