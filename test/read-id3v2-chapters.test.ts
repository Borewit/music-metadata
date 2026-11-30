import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fromBuffer } from 'strtok3';
import { assert, expect } from 'vitest';
import { MetadataCollector } from '../lib/common/MetadataCollector.js';
import { type Chapter, Id3v2ContentError } from '../lib/id3v2/FrameParser.js';
import { ID3v2Parser } from '../lib/id3v2/ID3v2Parser.js';
import { parseBuffer, parseStream } from '../lib/index.js';
import type { IOptions } from '../lib/type.js';
import { Parsers } from './helpers/metadata-parsers.js';
import { samplePath } from './helpers/util.js';

describe('ID3v2 chapter boundaries', () => {
  function syncSafe(length: number): Buffer {
    return Buffer.from([(length >>> 21) & 0x7f, (length >>> 14) & 0x7f, (length >>> 7) & 0x7f, length & 0x7f]);
  }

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
          assert.isAbove(metadata.format.duration, 1);
          assert.isBelow(metadata.format.duration, 3);
          assert.deepEqual(
            metadata.format.chapters.map(({ start, end }) => ({ start, end })),
            [
              { start: 0, end: 0.2 },
              { start: 0.25, end: 0.7 },
              { start: 0.5, end: 3 }
            ]
          );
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
            it(`retains untitled chapters with ${parser.description}, maxChapterCount=${maxChapterCount}`, async context => {
              // v2.3 has out-of-order CHAP frames without CTOC; v2.4 has an ordered CTOC.
              const { format, common, native, quality } = await parser.parse(
                () => context.skip(),
                path.join(samplePath, 'mp3', `id3v2.${major}-untitled-chapters.mp3`),
                'audio/mpeg',
                { includeChapters: true, maxChapterCount }
              );
              assert.deepEqual(
                common.chapters?.map(({ id, title, start, end }) => ({ id, title, start, end })),
                order.slice(0, maxChapterCount).map(id => expected[id])
              );
              assert.strictEqual(common.chapters, format.chapters);
              assert.equal(common.title, 'Untitled chapter sample');
              assert.equal(format.codec, 'MPEG 1 Layer 3');
              assert.isAbove(format.duration ?? 0, 1);
              const chapters = native[`ID3v2.${major}`]
                .filter(tag => tag.id === 'CHAP')
                .map(tag => tag.value as Chapter);
              assert.lengthOf(chapters, 4);
              assert.isFalse(chapters.find(chapter => chapter.label === 'bare')?.frames.has('TIT2'));
              assert.equal(chapters.find(chapter => chapter.label === 'empty')?.frames.get('TIT2'), '');
              const url = { description: 'Chapter link', url: 'https://example.org/chapter' };
              assert.deepEqual(chapters.find(chapter => chapter.label === 'url')?.frames.get('WXXX'), url);
              if (maxChapterCount === 4) {
                assert.deepEqual(format.chapters?.find(chapter => chapter.id === 'url')?.url, url);
              }
              assert.deepEqual(
                quality.warnings,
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
        assert.strictEqual(metadata.common.title, 'Title');
        assert.deepEqual(metadata.quality.warnings, [{ message: `id3v2.${major} header has empty tag type=TIT2` }]);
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
        assert.deepEqual(
          metadata.format.chapters?.map(chapter => chapter.id),
          ['second']
        );
        assert.strictEqual(metadata.common.title, 'Album title');
        assert.lengthOf(
          metadata.native[`ID3v2.${major}`].filter(tag => tag.id === 'CHAP'),
          2
        );
        assert.deepEqual(metadata.quality.warnings, [{ message: 'Chapter count exceeds the 1 chapter limit' }]);
      });

      for (const limit of [2, 3]) {
        it(`applies maxChapterCount=${limit} after sorting chapters without a CTOC`, async () => {
          const metadata = await parseWithOptions(
            { maxChapterCount: limit },
            chapterFrame('third', 2000),
            chapterFrame('first', 0),
            chapterFrame('second', 1000)
          );
          assert.deepEqual(
            metadata.format.chapters?.map(chapter => chapter.id),
            ['first', 'second', 'third'].slice(0, limit)
          );
          assert.lengthOf(metadata.quality.warnings, limit < 3 ? 1 : 0);
        });
      }

      for (const maxChapterCount of [undefined, 1100]) {
        it(`handles an ID3 chapter list above the default limit with maxChapterCount=${maxChapterCount}`, async () => {
          const frames = Array.from({ length: 1002 }, (_, index) => chapterFrame(`chapter-${index}`, index * 1000));
          const metadata = await parseWithOptions({ maxChapterCount }, ...frames);
          assert.lengthOf(metadata.format.chapters, maxChapterCount === undefined ? 1000 : 1002);
          assert.lengthOf(metadata.quality.warnings, maxChapterCount === undefined ? 1 : 0);
        });
      }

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
        assert.strictEqual(metadata.common.title, 'Album title');
        assert.deepEqual(
          metadata.format.chapters?.map(({ id, title, start, end }) => ({ id, title, start, end })),
          [
            { id: 'second', title: 'second', start: 1, end: 2 },
            { id: 'first', title: 'first', start: 0, end: 1 }
          ]
        );
      });
    });
  }
});
