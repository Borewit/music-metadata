import path from 'node:path';
import { Readable } from 'node:stream';
import { fromBuffer, fromStream } from 'strtok3';
import { APEv2Parser, ApeContentError } from '../lib/apev2/APEv2Parser.js';
import { TagFooter } from '../lib/apev2/APEv2Token.js';
import { MetadataCollector } from '../lib/common/MetadataCollector.js';
import { parseBuffer } from '../lib/core.js';
import * as mm from '../lib/index.js';
import { Parsers } from './helpers/metadata-parsers.js';
import { readSample, samplePath } from './helpers/util.js';

describe('APEv2 tags', () => {
  describe('ReplayGain source priority', () => {
    const nativeIds = [
      'REPLAYGAIN_TRACK_GAIN',
      'REPLAYGAIN_ALBUM_GAIN',
      'REPLAYGAIN_TRACK_PEAK',
      'REPLAYGAIN_ALBUM_PEAK'
    ] as const;
    const commonIds = [
      'replayGainTrackGain',
      'replayGainAlbumGain',
      'replayGainTrackPeak',
      'replayGainAlbumPeak'
    ] as const;
    for (const [index, id] of commonIds.entries()) {
      const nativeId = nativeIds[index];
      for (const invalidFirst of [false, true]) {
        it(`ignores invalid ${id} without claiming priority (invalid first=${invalidFirst})`, async () => {
          const events: unknown[] = [];
          const collector = new MetadataCollector({
            observer: event => {
              if (event.tag.type === 'common') {
                events.push(event.tag);
              }
            }
          });
          // Invalid APE values must not claim priority over valid ID3 values.
          const invalidType = 'APEv2';
          const invalidId = invalidType === 'APEv2' ? nativeId : `TXXX:${nativeId}`;
          const invalid = () => collector.addTag(invalidType, invalidId, 'not-a-number');
          const valid = () => collector.addTag('ID3v2.3', `TXXX:${nativeId}`, '0 dB');
          await (invalidFirst ? invalid() : valid());
          await (invalidFirst ? valid() : invalid());
          expect(collector.common[id]).toStrictEqual({ dB: 0, ratio: 1 });
          expect(events).toStrictEqual([{ type: 'common', id, value: { dB: 0, ratio: 1 } }]);
          expect(collector.native[invalidType]).toStrictEqual([{ id: invalidId, value: 'not-a-number' }]);
          expect(collector.quality.warnings).toStrictEqual([
            { message: `Invalid ReplayGain value for ${invalidType}.${id}` }
          ]);
        });
      }
    }
  });

  describe('Parse APEv2 Date tag', () => {
    // Derived from monkeysaudio.ape, replacing all tags and artwork with Date=2021-06-15.
    // No Year tag is present, so it cannot mask a missing Date mapping.
    for (const parser of Parsers) {
      it(parser.description, async () => {
        const { format, common, native, quality } = await parser.parse(
          path.join(samplePath, 'ape/monkeysaudio-date.ape'),
          'audio/ape'
        );

        expect(format.container).toBe("Monkey's Audio");
        expect(format.tagTypes).toStrictEqual(['APEv2']);
        expect(native.APEv2).toStrictEqual([{ id: 'Date', value: '2021-06-15' }]);
        expect(common.date).toBe('2021-06-15');
        expect(common.year).toBe(2021);
        expect(quality.warnings).toHaveLength(0);
      });
    }
  });

  describe('Parse APEv2 header', () => {
    it('handles an APEv2 tag with an item count which is too high (issue #331)', async () => {
      const filePath = path.join(samplePath, 'mp3', 'issue-331.apev2.mp3');

      const metadata = await mm.parseFile(filePath, {
        duration: false
      });
      const { format, common, quality } = metadata;
      expect(format.container, 'format.container').toBe('MPEG');
      expect(format.audioCodec?.name, 'format.audioCodec.name').toBe('mp3');
      expect(format.audioCodec?.bitrateMode, 'format.audioCodec').toBe('CBR');
      expect(format.tool, 'format.audioCodec').toBe('LAME 3.99r');
      expect(format.duration!, 'format.duration').closeTo(348.421, 1 / 500);
      expect(format.sampleRate, 'format.sampleRate').toStrictEqual(44100);
      expect(format.tagTypes, 'format.tagTypes').toStrictEqual(['ID3v2.4', 'APEv2', 'ID3v1']);
      expect(format.bitrate, 'format.bitrate').toBe(320000);
      expect(format.hasAudio, 'format.hasAudio').toBe(true);
      expect(format.hasVideo, 'format.hasVideo').toBe(false);

      expect(common.artist, 'common.artist').toBe('Criminal Vibes');
      expect(common.title, 'common.title').toBe('Push The Feeling On (Groove Phenomenon Remix)');

      expect(
        quality.warnings.filter(warning => {
          return warning.message === 'APEv2 Tag-header: 1 items remaining, but no more tag data to read.';
        }).length,
        'quality.warnings'
      ).toBe(1);
    });
  });

  function tagHeader(size: number, fields = 1): Buffer {
    const header = Buffer.alloc(32);
    header.write('APETAGEX');
    header.writeUInt32LE(2000, 8);
    header.writeUInt32LE(size, 12);
    header.writeUInt32LE(fields, 16);
    return header;
  }

  function item(size: number, type = 1, key = 'Cover Art (Front)\0', value = Buffer.alloc(0)): Buffer {
    const header = Buffer.alloc(8);
    header.writeUInt32LE(size);
    header.writeUInt32LE(type << 1, 4);
    return Buffer.concat([header, Buffer.from(key), value]);
  }

  describe('APEv2 item lengths (GHSA-53v6-4h7p-p4gj)', () => {
    const forgedSize = 0x08000000;

    it('rejects the 134-byte APE cover-art PoC with default options', async () => {
      const descriptor = Buffer.alloc(52);
      descriptor.write('MAC ');
      descriptor.writeUInt32LE(4000, 4);
      descriptor.writeUInt32LE(52, 8);
      descriptor.writeUInt32LE(24, 12);
      const audioHeader = Buffer.alloc(24);
      audioHeader.writeUInt32LE(1, 4);
      audioHeader.writeUInt32LE(1, 8);
      audioHeader.writeUInt32LE(1, 12);
      audioHeader.writeUInt16LE(16, 16);
      audioHeader.writeUInt16LE(1, 18);
      audioHeader.writeUInt32LE(44100, 20);
      const payload = item(forgedSize);
      const sample = Buffer.concat([descriptor, audioHeader, tagHeader(32 + payload.length + forgedSize), payload]);
      expect(sample).toHaveLength(134);
      await expect(parseBuffer(sample, { mimeType: 'audio/ape' })).rejects.toThrowError({
        asymmetricMatch: (error: Error) =>
          error instanceof ApeContentError &&
          expect.stringContaining(`Invalid tag item size: ${forgedSize}`).asymmetricMatch(error.message)
      });
    });

    for (const type of [0, 1, 2, 3]) {
      for (const skipCovers of [false, true]) {
        it(`rejects type ${type} beyond the file before reading its value (skipCovers=${skipCovers})`, async () => {
          const payload = item(forgedSize, type);
          const tokenizer = fromBuffer(payload);
          const parser = new APEv2Parser(new MetadataCollector({}), tokenizer, { skipCovers });
          await expect(
            parser.parseTags(TagFooter.get(tagHeader(32 + payload.length + forgedSize), 0))
          ).rejects.toThrowError({
            asymmetricMatch: (error: Error) =>
              error instanceof ApeContentError &&
              expect.stringContaining('Invalid tag item size').asymmetricMatch(error.message)
          });
          expect(tokenizer.position).toBe(payload.length);
        });
      }
    }

    it('rejects an item exceeding the tag even when the file has enough bytes', async () => {
      const tokenizer = fromBuffer(item(16, 1, 'Art\0', Buffer.alloc(16)));
      const parser = new APEv2Parser(new MetadataCollector({}), tokenizer, {});
      await expect(parser.parseTags(TagFooter.get(tagHeader(32 + 8 + 16), 0))).rejects.toThrowError({
        asymmetricMatch: (error: Error) =>
          error instanceof ApeContentError &&
          expect.stringContaining('Invalid tag item size').asymmetricMatch(error.message)
      });
      expect(tokenizer.position).toBe(8);
    });

    it('rejects a key without a terminator inside the tag boundary', async () => {
      const payload = item(0, 0, 'Title');
      const tokenizer = fromBuffer(Buffer.concat([payload, Buffer.from([0])]));
      const parser = new APEv2Parser(new MetadataCollector({}), tokenizer, {});
      await expect(parser.parseTags(TagFooter.get(tagHeader(32 + payload.length), 0))).rejects.toThrowError({
        asymmetricMatch: (error: Error) =>
          error instanceof ApeContentError &&
          expect.stringContaining('Unterminated tag item key').asymmetricMatch(error.message)
      });
      expect(tokenizer.position).toBe(8);
    });

    it('rejects text values that exceed the decoded-value allocation limit', async () => {
      const payload = item(2, 0, 'Title\0', Buffer.from([0, 0]));
      const tokenizer = fromBuffer(payload);
      const options = { maxMetadataEntries: 1 };
      const parser = new APEv2Parser(new MetadataCollector(options), tokenizer, options);
      await expect(parser.parseTags(TagFooter.get(tagHeader(32 + payload.length), 0))).rejects.toThrowError({
        asymmetricMatch: (error: Error) =>
          error instanceof ApeContentError &&
          expect.stringContaining('Text value count 3 exceeds entry limit 1').asymmetricMatch(error.message)
      });
    });

    it('rejects excessive item counts before reading any item', async () => {
      const payload = Buffer.concat([item(0, 0, 'First\0'), item(0, 0, 'Second\0')]);
      const tokenizer = fromBuffer(payload);
      const options = { maxMetadataEntries: 1 };
      const parser = new APEv2Parser(new MetadataCollector(options), tokenizer, options);
      await expect(parser.parseTags(TagFooter.get(tagHeader(32 + payload.length, 2), 0))).rejects.toThrowError({
        asymmetricMatch: (error: Error) =>
          error instanceof ApeContentError &&
          expect.stringContaining('Tag item count 2 exceeds entry limit 1').asymmetricMatch(error.message)
      });
      expect(tokenizer.position).toBe(0);
    });

    for (const size of [undefined, forgedSize * 2]) {
      for (const type of [0, 1]) {
        it(`bounds reads of a truncated type ${type} stream (advertised size=${size})`, async () => {
          const payload = item(forgedSize, type);
          const tokenizer = await fromStream(Readable.from([payload], { objectMode: false }), { fileInfo: { size } });
          const readBuffer = tokenizer.readBuffer.bind(tokenizer);
          tokenizer.readBuffer = async (buffer, options) => {
            expect(buffer.length, 'must not allocate the declared value size').toBeLessThanOrEqual(64 * 1024);
            return readBuffer(buffer, options);
          };
          try {
            const parser = new APEv2Parser(new MetadataCollector({}), tokenizer, {});
            await expect(
              parser.parseTags(TagFooter.get(tagHeader(32 + payload.length + forgedSize), 0))
            ).rejects.toThrowError({
              asymmetricMatch: (error: Error) =>
                error instanceof ApeContentError &&
                expect.stringContaining('allocation limit').asymmetricMatch(error.message)
            });
          } finally {
            await tokenizer.close();
          }
        });

        it(`preserves a multi-chunk type ${type} value and the next item (advertised size=${size})`, async () => {
          const value = Buffer.alloc(65539, 0x61);
          value.set([0xe2, 0x82, 0xac], 65535);
          if (type === 1) {
            value[0] = 0; // Empty picture description.
          }
          const payload = Buffer.concat([item(value.length, type, 'Title\0', value), item(0, 0, 'Artist\0')]);
          const tokenizer = await fromStream(Readable.from([payload], { objectMode: false }), { fileInfo: { size } });
          const metadata = new MetadataCollector({});
          try {
            await new APEv2Parser(metadata, tokenizer, {}).parseTags(
              TagFooter.get(tagHeader(32 + payload.length, 2), 0)
            );
            const tags = metadata.toCommonMetadata().native.APEv2;
            expect(tags[0]).toStrictEqual({
              id: 'Title',
              value:
                type === 0
                  ? value.toString('utf8')
                  : {
                      description: '',
                      data: new Uint8Array(value.subarray(1))
                    }
            });
            expect(tags[1]).toStrictEqual({ id: 'Artist', value: '' });
            expect(tokenizer.position).toBe(payload.length);
          } finally {
            await tokenizer.close();
          }
        });
      }
    }
  });

  describe('files ending in an ID3v1 tag', () => {
    const id3v1 = Buffer.alloc(128);
    id3v1.write('TAG');
    id3v1.write('ID3v1 title', 3);

    /** Split a sample into its audio and the items and footer of its APEv2 tag, dropping the APEv2 header */
    async function splitSample(name: string): Promise<{ audio: Buffer; footerOnlyTag: Buffer }> {
      const file = await readSample(name);
      const { size } = TagFooter.get(file, file.length - TagFooter.len);
      return {
        audio: file.subarray(0, file.length - size - TagFooter.len),
        footerOnlyTag: file.subarray(file.length - size)
      };
    }

    function parse(data: Buffer, mimeType: string, source: 'buffer' | 'stream', options?: mm.IOptions) {
      return source === 'buffer'
        ? mm.parseBuffer(data, { mimeType }, options)
        : mm.parseStream(Readable.from([data], { objectMode: false }), { mimeType, size: data.length }, options);
    }

    for (const [name, mimeType, container] of [
      ['ape/monkeysaudio.ape', 'audio/ape', "Monkey's Audio"],
      ['wavpack/unknown-count-zero.wv', 'audio/wavpack', 'WavPack'],
      ['mpc/apev2.sv7.mpc', 'audio/musepack', 'Musepack, SV7'],
      ['mpc/bach-goldberg-variatians-05.sv8.mpc', 'audio/musepack', 'Musepack, SV8']
    ] as const) {
      for (const source of ['buffer', 'stream'] as const) {
        it(`parses ${name} without an APEv2 tag (${source})`, async () => {
          const { audio } = await splitSample(name);
          const { format, native } = await parse(Buffer.concat([audio, id3v1]), mimeType, source);
          expect(format.container).toBe(container);
          expect(native.APEv2).toBeUndefined();
          expect(native.ID3v1).toContainEqual({ id: 'title', value: 'ID3v1 title' });
        });

        it(`skipPostHeaders skips ID3v1 after APEv2 in ${name} (${source})`, async () => {
          const input = await readSample(name);
          const { native } = await parse(Buffer.concat([input, id3v1]), mimeType, source, { skipPostHeaders: true });
          expect(native.APEv2.length).toBeGreaterThan(0);
          expect(native.ID3v1).toBeUndefined();
        });

        it(`skipPostHeaders keeps ID3v1 as the only tag in ${name} (${source})`, async () => {
          const { audio } = await splitSample(name);
          const { native } = await parse(Buffer.concat([audio, id3v1]), mimeType, source, { skipPostHeaders: true });
          expect(native.APEv2).toBeUndefined();
          expect(native.ID3v1).toContainEqual({ id: 'title', value: 'ID3v1 title' });
        });

        it(`reads an APEv2 tag without header in ${name} (${source})`, async () => {
          const { audio, footerOnlyTag } = await splitSample(name);
          const data = Buffer.concat([audio, footerOnlyTag, id3v1]);
          const { format, native } = await parse(data, mimeType, source);
          expect(format.container).toBe(container);
          expect(native.APEv2).toStrictEqual((await mm.parseFile(path.join(samplePath, name))).native.APEv2);
          expect(native.ID3v1).toContainEqual({ id: 'title', value: 'ID3v1 title' });
        });

        it(`reads an APEv2 tag which doesn't start right after the audio of ${name} (${source})`, async () => {
          const { audio, footerOnlyTag } = await splitSample(name);
          const expected = (await mm.parseFile(path.join(samplePath, name))).native.APEv2;
          for (const gap of [id3v1, Buffer.alloc(4)]) {
            const { native } = await parse(Buffer.concat([audio, gap, footerOnlyTag]), mimeType, source);
            expect(native.APEv2).toStrictEqual(expected);
          }
        });
      }
    }

    it('keeps the APEv2 title when an ID3v1 title follows it', async () => {
      const input = await readSample('wavpack/unknown-count-zero.wv');
      for (const source of ['buffer', 'stream'] as const) {
        const { native, common } = await parse(Buffer.concat([input, id3v1]), 'audio/wavpack', source);
        expect(native.ID3v1).toContainEqual({ id: 'title', value: 'ID3v1 title' });
        expect(common.title).toBe('Duration assessment');
      }
    });

    it('reads the ID3v1 tag of a Musepack file', async () => {
      const { audio } = await splitSample('mpc/apev2.sv7.mpc');
      for (const source of ['buffer', 'stream'] as const) {
        const { common } = await parse(Buffer.concat([audio, id3v1]), 'audio/musepack', source);
        expect(common.title, source).toBe('ID3v1 title');
      }
    });
  });
});
