import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { assert } from 'vitest';

import { MetadataCollector } from '../lib/common/MetadataCollector.js';
import * as mm from '../lib/index.js';
import type { IMetadataEventTag } from '../lib/type.js';
import { samplePath } from './helpers/util.js';

describe('Observer updates during asynchronous parsing', () => {
  it('should only announce changes to primitive format values', () => {
    const events: IMetadataEventTag[] = [];
    const collector = new MetadataCollector({ observer: event => events.push(event.tag) });

    collector.setFormat('container', 'MP4');
    collector.setFormat('container', 'MP4');
    collector.setFormat('hasAudio', false);
    collector.setFormat('hasAudio', false);
    collector.setFormat('hasAudio', true);
    collector.setFormat('duration', 10);
    collector.setFormat('duration', 10);
    collector.setFormat('duration', undefined);
    collector.setFormat('duration', undefined);

    assert.deepEqual(events, [
      { type: 'format', id: 'container', value: 'MP4' },
      { type: 'format', id: 'hasAudio', value: false },
      { type: 'format', id: 'hasAudio', value: true },
      { type: 'format', id: 'duration', value: 10 },
      { type: 'format', id: 'duration', value: undefined }
    ]);
    assert.strictEqual(collector.format.hasAudio, true);
    assert.strictEqual(collector.format.duration, undefined);
  });

  it('should announce objects and arrays again after in-place changes', () => {
    const events: IMetadataEventTag[] = [];
    const collector = new MetadataCollector({ observer: event => events.push(event.tag) });
    const creationTime = new Date('2026-01-01T00:00:00Z');
    const chapters = [{ title: 'Intro', start: 0 }];

    collector.setFormat('creationTime', creationTime);
    creationTime.setUTCFullYear(2027);
    collector.setFormat('creationTime', creationTime);
    collector.setFormat('chapters', chapters);
    chapters.push({ title: 'Next', start: 10 });
    collector.setFormat('chapters', chapters);

    assert.deepEqual(
      events.map(tag => tag.id),
      ['creationTime', 'creationTime', 'chapters', 'chapters', 'chapters', 'chapters']
    );
    assert.strictEqual(collector.format.creationTime, creationTime);
    assert.strictEqual(collector.format.chapters, chapters);
    assert.strictEqual(collector.common.chapters, chapters);
  });

  it('should notify format observers after storing each value', () => {
    const events: IMetadataEventTag[] = [];
    const collector = new MetadataCollector({
      observer(event) {
        assert.strictEqual(event.metadata, collector);
        assert.strictEqual(Reflect.get(event.metadata.format, event.tag.id), event.tag.value);
        events.push(event.tag);
      }
    });
    const creationTime = new Date('2026-01-01T00:00:00Z');
    const chapters = [{ title: 'Intro', start: 0 }];

    collector.setFormat('container', 'MP4');
    collector.setFormat('duration', 10);
    collector.setFormat('duration', undefined);
    collector.setFormat('hasAudio', false);
    collector.setFormat('creationTime', creationTime);
    collector.setFormat('chapters', chapters);
    collector.setFormat('tagTypes', []);
    collector.setFormat('trackInfo', []);

    assert.deepEqual(events, [
      { type: 'format', id: 'container', value: 'MP4' },
      { type: 'format', id: 'duration', value: 10 },
      { type: 'format', id: 'duration', value: undefined },
      { type: 'format', id: 'hasAudio', value: false },
      { type: 'format', id: 'creationTime', value: creationTime },
      { type: 'common', id: 'chapters', value: chapters },
      { type: 'format', id: 'chapters', value: chapters },
      { type: 'format', id: 'tagTypes', value: [] },
      { type: 'format', id: 'trackInfo', value: [] }
    ]);
  });

  it('should not announce ignored duplicate values in unique lists', async () => {
    const events: IMetadataEventTag[] = [];
    const collector = new MetadataCollector({
      observer(event) {
        events.push(event.tag);
      }
    });

    await collector.addTag('vorbis', 'GENRE', 'Rock');
    await collector.addTag('vorbis', 'GENRE', 'Rock');
    await collector.addTag('vorbis', 'GENRE', 'Pop');

    assert.deepEqual(collector.common.genres, ['Rock', 'Pop']);
    assert.deepEqual(events, [
      { type: 'common', id: 'genres', value: 'Rock' },
      { type: 'common', id: 'genres', value: 'Pop' }
    ]);
  });

  it('should announce repeated values when the list allows duplicates', async () => {
    const events: IMetadataEventTag[] = [];
    const collector = new MetadataCollector({
      observer(event) {
        events.push(event.tag);
      }
    });
    const comments = { text: 'Repeated comment' };

    await collector.addTag('vorbis', 'COMMENT', comments);
    await collector.addTag('vorbis', 'COMMENT', comments);

    assert.deepEqual(collector.common.comments, [comments, comments]);
    assert.deepEqual(events, [
      { type: 'common', id: 'comments', value: comments },
      { type: 'common', id: 'comments', value: comments }
    ]);
  });

  describe('track, disc and movement updates (GH-378)', () => {
    for (const [id, totalId] of [
      ['trackNumber', 'trackTotal'],
      ['discNumber', 'discTotal'],
      ['movementNumber', 'movementTotal']
    ] as const) {
      for (const value of ['3', '3/12']) {
        it(`should announce normalized ${id} ${value}`, async () => {
          const events: IMetadataEventTag[] = [];
          const collector = new MetadataCollector({
            observer(event) {
              assert.deepEqual(event.tag.value, event.metadata.common[event.tag.id]);
              events.push(event.tag);
            }
          });

          await collector.postMap('vorbis', { id, value });

          const total = value === '3' ? undefined : 12;
          const expected: IMetadataEventTag[] = [{ type: 'common', id, value: 3 }];
          if (total !== undefined) {
            expected.push({ type: 'common', id: totalId, value: total });
          }
          assert.deepEqual(events, expected);
          assert.equal(collector.common[totalId], total);
        });
      }

      for (const totalFirst of [true, false]) {
        it(`should announce ${id} with a separate total ${totalFirst ? 'before' : 'after'} the number`, async () => {
          const events: IMetadataEventTag[] = [];
          const collector = new MetadataCollector({
            observer(event) {
              assert.deepEqual(event.tag.value, event.metadata.common[event.tag.id]);
              events.push(event.tag);
            }
          });
          const tags = [
            { id, value: '3/10' },
            { id: totalId, value: '12' }
          ];
          if (totalFirst) {
            tags.reverse();
          }
          for (const tag of tags) {
            await collector.postMap('vorbis', tag);
          }

          const expected: IMetadataEventTag[] = totalFirst
            ? [
                { type: 'common', id: totalId, value: 12 },
                { type: 'common', id, value: 3 }
              ]
            : [
                { type: 'common', id, value: 3 },
                { type: 'common', id: totalId, value: 10 },
                { type: 'common', id: totalId, value: 12 }
              ];
          assert.deepEqual(events, expected);
          assert.equal(collector.common[id], 3);
          assert.equal(collector.common[totalId], 12);
        });
      }

      it(`should preserve earlier ${id} event values when totals change`, async () => {
        const events: IMetadataEventTag[] = [];
        const collector = new MetadataCollector({
          observer(event) {
            assert.deepEqual(event.tag.value, event.metadata.common[event.tag.id]);
            events.push(event.tag);
          }
        });

        await collector.postMap('vorbis', { id: totalId, value: '10' });
        await collector.postMap('vorbis', { id: totalId, value: '12' });
        await collector.postMap('vorbis', { id, value: '3' });
        await collector.postMap('vorbis', { id: totalId, value: '14' });

        assert.deepEqual(events, [
          { type: 'common', id: totalId, value: 10 },
          { type: 'common', id: totalId, value: 12 },
          { type: 'common', id, value: 3 },
          { type: 'common', id: totalId, value: 14 }
        ]);
        assert.equal(collector.common[id], 3);
        assert.equal(collector.common[totalId], 14);
      });
    }
  });

  describe('WAVE metadata before audio', () => {
    async function openSample(filename: string) {
      const bytes = await readFile(path.join(samplePath, 'wav', filename));
      let offset = 12;
      while (bytes.toString('ascii', offset, offset + 4) !== 'data') {
        const size = bytes.readUInt32LE(offset + 4);
        offset += 8 + size + (size & 1);
      }
      const dataStart = offset + 8;
      let headerSent = false;
      let audioRequested = false;
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            if (!headerSent) {
              headerSent = true;
              controller.enqueue(bytes.subarray(0, dataStart));
            } else {
              audioRequested = true;
              controller.enqueue(bytes.subarray(dataStart));
              controller.close();
            }
          }
        },
        { highWaterMark: 0 }
      );
      return { stream, audioRequested: () => audioRequested };
    }

    for (const sample of [
      { file: 'cest_id3-before-data.wav', titles: ['ID3 observer title'], tagTypes: ['ID3v2.3'] },
      { file: 'cest_info-id3-cset-before-data.wav', titles: ['ID3 observer title'], tagTypes: ['exif', 'ID3v2.3'] },
      {
        file: 'cest_cset-info-id3-before-data.wav',
        titles: ['“Mötley” – 10 €', 'ID3 observer title'],
        tagTypes: ['exif', 'ID3v2.3']
      },
      { file: 'cest_info-id3-no-cset.wav', titles: ['ID3 observer title'], tagTypes: ['exif', 'ID3v2.3'] }
    ]) {
      it(sample.file, async () => {
        const source = await openSample(sample.file);
        const titles: unknown[] = [];
        const beforeAudio: boolean[] = [];
        const metadata = await mm.parseWebStream(
          source.stream,
          { mimeType: 'audio/wav' },
          {
            observer(event) {
              if (event.tag.type === 'common' && event.tag.id === 'title') {
                titles.push(event.tag.value);
                beforeAudio.push(!source.audioRequested());
              }
            }
          }
        );
        assert.deepEqual(titles, sample.titles);
        assert.deepEqual(
          beforeAudio,
          sample.titles.map(() => true)
        );
        assert.deepEqual(metadata.format.tagTypes, sample.tagTypes);
        assert.strictEqual(metadata.common.title, 'ID3 observer title');
        if (sample.tagTypes.includes('exif')) {
          const expectedInfoTitle = sample.file === 'cest_info-id3-no-cset.wav' ? 'Mötley' : '“Mötley” – 10 €';
          assert.deepEqual(mm.orderTags(metadata.native.exif).INAM, [expectedInfoTitle]);
        }
      });
    }

    for (const file of ['cest_invalid-id3-before-data.wav', 'cest_info-invalid-id3-no-cset.wav']) {
      it(`should reject malformed ID3 before requesting audio: ${file}`, async () => {
        const source = await openSample(file);
        try {
          await mm.parseWebStream(source.stream, { mimeType: 'audio/wav' });
          assert.fail('Expected an invalid ID3 error');
        } catch (error) {
          assert.instanceOf(error, mm.UnexpectedFileContentError);
          assert.match((error as Error).message, /expected ID3-header/);
        }
        assert.isFalse(source.audioRequested());
      });
    }
  });

  const flacFilePath = path.join(samplePath, 'flac/flac.flac');

  it('decode a FLAC audio file', async () => {
    const eventTags: IMetadataEventTag[] = [];

    await mm.parseFile(flacFilePath, {
      observer: event => {
        eventTags.push(event.tag);
        if (event.tag.id === 'picture') {
          event.tag.value = null;
        }
      }
    });

    assert.deepEqual(eventTags, [
      {
        id: 'container',
        type: 'format',
        value: 'FLAC'
      },
      {
        id: 'codec',
        type: 'format',
        value: 'FLAC'
      },
      {
        id: 'hasAudio',
        type: 'format',
        value: true
      },
      {
        id: 'lossless',
        type: 'format',
        value: true
      },
      {
        id: 'numberOfChannels',
        type: 'format',
        value: 2
      },
      {
        id: 'bitsPerSample',
        type: 'format',
        value: 16
      },
      {
        id: 'sampleRate',
        type: 'format',
        value: 44100
      },
      {
        id: 'duration',
        type: 'format',
        value: 271.7733333333333
      },
      {
        id: 'tool',
        type: 'format',
        value: 'reference libFLAC 1.2.1 20070917'
      },
      {
        id: 'album',
        type: 'common',
        value: 'Congratulations'
      },
      {
        id: 'artist',
        type: 'common',
        value: 'MGMT'
      },
      {
        id: 'comments',
        type: 'common',
        value: { text: 'EAC-Secure Mode=should ignore equal sign' }
      },
      {
        id: 'genres',
        type: 'common',
        value: 'Alt. Rock'
      },
      {
        id: 'title',
        type: 'common',
        value: 'Brian Eno'
      },
      {
        id: 'date',
        type: 'common',
        value: '2010'
      },
      {
        id: 'year',
        type: 'common',
        value: 2010
      },
      {
        id: 'trackNumber',
        type: 'common',
        value: 7
      },
      {
        id: 'picture',
        type: 'common',
        value: null
      },
      {
        id: 'bitrate',
        type: 'format',
        value: 3529.912181720061
      },
      {
        id: 'hasVideo',
        type: 'format',
        value: false
      },
      {
        id: 'containerDuration',
        type: 'format',
        value: 271.7733333333333
      },
      {
        id: 'overallBitrate',
        type: 'format',
        value: 8844.458617475348
      }
    ]);
  });
});
