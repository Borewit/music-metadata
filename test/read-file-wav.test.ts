import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fromBuffer, fromFile, fromStream } from 'strtok3';
import { assert, expect } from 'vitest';
import { Id3v2ContentError, Id3v2LimitError } from '../lib/id3v2/FrameParser.js';
import type { IFormat, INativeTagDict } from '../lib/index.js';
import * as mm from '../lib/index.js';
import { Parsers } from './helpers/metadata-parsers.js';
import { samplePath } from './helpers/util.js';

const wavSamples = path.join(samplePath, 'wav');

describe('Parse RIFF/WAVE audio format', () => {
  it('rejects an allocating chunk that exceeds its RIFF container', async () => {
    const file = Buffer.alloc(20);
    file.write('RIFF');
    file.writeUInt32LE(12, 4);
    file.write('WAVEfmt ', 8);
    file.writeUInt32LE(0xffffffff, 16);
    await expect(mm.parseBuffer(file, 'audio/wav')).rejects.toThrowError({
      asymmetricMatch: (error: Error) =>
        error instanceof mm.UnexpectedFileContentError &&
        expect
          .stringContaining('Chunk fmt  size 4294967295 exceeds remaining RIFF data 0')
          .asymmetricMatch(error.message)
    });
  });

  it('warns about an INFO value exceeding its LIST container, without reading it', async () => {
    const file = Buffer.alloc(32);
    file.write('RIFF');
    file.writeUInt32LE(24, 4);
    file.write('WAVELIST', 8);
    file.writeUInt32LE(12, 16);
    file.write('INFOINAM', 20);
    file.writeUInt32LE(0xffffffff, 28);
    const { native, quality } = await mm.parseBuffer(file, 'audio/wav');
    assert.isUndefined(native.exif);
    assert.deepEqual(quality.warnings, [{ message: 'RIFF INFO tag INAM size exceeds remaining LIST data' }]);
  });

  describe('64-bit sizes', () => {
    const rf64 = path.join(wavSamples, 'rf64.wav');
    // Offsets in the sample
    const ds64 = { riffSize: 20, dataSize: 28, sampleCount: 36 };
    const dataStart = 114;

    function check({ format, quality }: mm.IAudioMetadata) {
      assert.strictEqual(format.container, 'WAVE');
      assert.strictEqual(format.codec, 'PCM');
      assert.strictEqual(format.lossless, true);
      assert.strictEqual(format.hasAudio, true);
      assert.strictEqual(format.sampleRate, 8000);
      assert.strictEqual(format.numberOfSamples, 8000);
      assert.strictEqual(format.duration, 1);
      assert.strictEqual(format.bitrate, 128000);
      assert.deepEqual(quality.warnings, []);
    }

    it.each(Parsers)('reads RF64 with $description', async ({ parse }) => {
      check(await parse(() => assert.fail('must not be skipped'), rf64, 'audio/wav'));
    });

    it.each(['RF64', 'BW64'])('detects %s by its content', async id => {
      const file = fs.readFileSync(rf64);
      file.write(id);
      check(await mm.parseBuffer(file));
    });

    it('reads tags which follow the data', async () => {
      const file = fs.readFileSync(rf64);
      const tag = Buffer.from('LIST\x10\0\0\0INFOINAM\x04\0\0\0Name', 'latin1');
      file.writeBigUInt64LE(BigInt(file.length + tag.length - 8), ds64.riffSize);
      // Beyond the RIFF size
      const { common, quality } = await mm.parseBuffer(Buffer.concat([file, tag, Buffer.from('junkjunk')]));
      assert.strictEqual(common.title, 'Name');
      assert.deepEqual(quality.warnings, []);
    });

    it('reads tags which follow an empty data chunk', async () => {
      const tag = Buffer.from('LIST\x10\0\0\0INFOINAM\x04\0\0\0Name', 'latin1');
      const file = Buffer.concat([fs.readFileSync(rf64).subarray(0, dataStart), tag]);
      file.writeBigUInt64LE(BigInt(file.length - 8), ds64.riffSize);
      file.writeBigUInt64LE(0n, ds64.dataSize);
      const { common, format } = await mm.parseBuffer(file);
      assert.strictEqual(common.title, 'Name');
      assert.isUndefined(format.duration);
    });

    it('takes the size of other chunks from the table', async () => {
      const file = fs.readFileSync(rf64);
      const table = Buffer.from('\x01\0\0\0axml\x06\0\0\0\0\0\0\0', 'latin1');
      const chunks = Buffer.from('axml\xff\xff\xff\xff<xml/>LIST\x10\0\0\0INFOINAM\x04\0\0\0Name', 'latin1');
      // The sample has an empty table, of 4 bytes at offset 44
      const data = Buffer.concat([file.subarray(0, 44), table, chunks, file.subarray(48)]);
      data.writeUInt32LE(24 + table.length, 16);
      data.writeBigUInt64LE(BigInt(data.length - 8), ds64.riffSize);
      const { common, format } = await mm.parseBuffer(data);
      assert.strictEqual(common.title, 'Name');
      assert.strictEqual(format.duration, 1);
    });

    it('reads a ds64 chunk without a table', async () => {
      const file = fs.readFileSync(rf64);
      const data = Buffer.concat([file.subarray(0, 44), file.subarray(48)]);
      data.writeUInt32LE(24, 16);
      data.writeBigUInt64LE(BigInt(data.length - 8), ds64.riffSize);
      check(await mm.parseBuffer(data));
    });

    it('warns about a chunk whose size is not in the table', async () => {
      const file = Buffer.concat([fs.readFileSync(rf64), Buffer.from('axml\xff\xff\xff\xff<xml/>', 'latin1')]);
      file.writeBigUInt64LE(BigInt(file.length - 8), ds64.riffSize);
      const { format, quality } = await mm.parseBuffer(file);
      assert.strictEqual(format.duration, 1);
      assert.deepInclude(quality.warnings, { message: 'Data chunk size exceeds file size' });
    });

    it('takes the size of the data from ds64 when the size of the file is not set', async () => {
      const file = fs.readFileSync(rf64);
      const tag = Buffer.from('LIST\x10\0\0\0INFOINAM\x04\0\0\0Name', 'latin1');
      file.writeBigUInt64LE(0n, ds64.riffSize);
      const stream = Readable.from([Buffer.concat([file, tag])], { objectMode: false });
      const { common, format } = await mm.parseStream(stream, 'audio/wav');
      assert.strictEqual(format.duration, 1);
      assert.strictEqual(common.title, 'Name');
    });

    it('skips a ds64 chunk of any size in a RIFF file', async () => {
      const file = fs.readFileSync(path.join(wavSamples, 'pcm16-fact.wav'));
      const { format } = await mm.parseBuffer(file);
      const chunk = Buffer.from('ds64\x10\0\0\0'.padEnd(24, '\0'), 'latin1');
      const data = Buffer.concat([file.subarray(0, 12), chunk, file.subarray(12)]);
      data.writeUInt32LE(data.length - 8, 4);
      const parsed = await mm.parseBuffer(data);
      assert.strictEqual(parsed.format.duration, format.duration);
      assert.deepEqual(parsed.quality.warnings, []);
    });

    it('ignores a ds64 chunk in a RIFF file', async () => {
      const file = fs.readFileSync(rf64);
      file.write('RIFF');
      file.writeUInt32LE(file.length - 8, 4);
      // Twice the size, which would be used if it were read
      file.writeBigUInt64LE(BigInt(2 * (file.length - dataStart)), ds64.dataSize);
      const { format, quality } = await mm.parseBuffer(file);
      assert.strictEqual(format.duration, 1);
      assert.deepInclude(quality.warnings, { message: 'Data chunk size exceeds file size' });
    });

    it('reads a size beyond 32 bits', async () => {
      const file = fs.readFileSync(rf64).subarray(0, dataStart);
      const dataSize = 16000 * 400_000;
      file.writeBigUInt64LE(BigInt(dataSize + dataStart - 8), ds64.riffSize);
      file.writeBigUInt64LE(BigInt(dataSize), ds64.dataSize);
      const { format } = await mm.parseStream(Readable.from([file], { objectMode: false }), 'audio/wav');
      assert.strictEqual(format.numberOfSamples, 3_200_000_000);
      assert.strictEqual(format.duration, 400_000);
    });

    it('reads a file without the sizes, as written to a stream', async () => {
      const file = fs.readFileSync(rf64);
      file.fill(0, ds64.riffSize, ds64.sampleCount + 8);
      const { format } = await mm.parseBuffer(file);
      assert.strictEqual(format.duration, 1);
    });

    it('takes the number of samples of compressed audio from ds64', async () => {
      const { format } = await mm.parseFile(path.join(wavSamples, 'rf64-adpcm.wav'));
      assert.strictEqual(format.codec, 'ADPCM');
      assert.strictEqual(format.numberOfSamples, 800);
      assert.strictEqual(format.duration, 0.1);
    });

    it('rejects a ds64 chunk which is too short', async () => {
      const file = fs.readFileSync(rf64);
      file.writeUInt32LE(16, 16);
      await expect(mm.parseBuffer(file)).rejects.toThrow('Invalid ds64 chunk size.');
    });

    it('rejects a ds64 chunk which exceeds the file', async () => {
      const file = fs.readFileSync(rf64);
      // With a size of the file of 32 bits
      file.writeUInt32LE(file.length - 8, 4);
      file.writeUInt32LE(file.length, 16);
      await expect(mm.parseBuffer(file)).rejects.toThrow(/Chunk ds64 size \d+ exceeds remaining RIFF data/);
    });

    it('refuses to write RF64', async () => {
      await expect(mm.updateBuffer(fs.readFileSync(rf64), { title: 'Title' })).rejects.toThrow(
        'Only RIFF/WAVE containers are supported'
      );
    });
  });

  function checkExifTags(exif: INativeTagDict) {
    assert.deepEqual(exif.IART, ['Beth Hart & Joe Bonamassa'], 'exif.IART');
    assert.deepEqual(exif.ICRD, ['2011'], 'exif.ICRD');
    assert.deepEqual(exif.INAM, ["Sinner's Prayer"], 'exif.INAM');
    assert.deepEqual(exif.IPRD, ["Don't Explain"], 'exif.IPRD');
    assert.deepEqual(exif.ITRK, ['1/10'], 'exif.ITRK');
  }

  /**
   * Looks like RIFF/WAV not fully supported yet in MusicBrainz Picard: https://tickets.metabrainz.org/browse/PICARD-653?jql=text%20~%20%22RIFF%22.
   * This file has been fixed with Mp3Tag to have a valid ID3v2.3 tag
   */
  it('should parse LIST-INFO (EXIF)', async () => {
    const filename = "wav/MusicBrainz - Beth Hart - Sinner's Prayer [id3v2.3].wav";
    const filePath = path.join(samplePath, filename);

    function checkFormat(format: IFormat) {
      assert.deepEqual(format.container, 'WAVE', 'format.container');
      assert.deepEqual(format.codec, 'PCM', 'format.codec');
      assert.strictEqual(format.lossless, true);
      assert.sameMembers(format.tagTypes, ['exif', 'ID3v2.3'], "format.tagTypes = ['exif', 'ID3v2.3']");
      assert.strictEqual(format.sampleRate, 44100, 'format.sampleRate = 44.1 kHz');
      assert.strictEqual(format.bitsPerSample, 16, 'format.bitsPerSample = 16 bits');
      assert.strictEqual(format.bitrate, 1411200, 'format.bitrate = 1411200 bits/s');
      assert.strictEqual(format.numberOfChannels, 2, 'format.numberOfChannels = 2 channels');
      assert.strictEqual(format.numberOfSamples, 93624, 'format.numberOfSamples = 93624');
      assert.strictEqual(
        format.duration,
        2.1229931972789116,
        'format.duration = ~2.123 seconds (checked with Adobe Audition)'
      );
      assert.isTrue(format.hasAudio, 'format.hasAudio');
      assert.isFalse(format.hasVideo, 'format.hasAudio');
    }

    // Parse wma/asf file
    const metadata = await mm.parseFile(filePath);
    // Check wma format
    checkFormat(metadata.format);
    // Check native tags
    checkExifTags(mm.orderTags(metadata.native.exif));
  });

  // Issue https://github.com/Borewit/music-metadata/issues/75
  it('should be able to handle complex nested chunk structures', async () => {
    const filePath = path.join(samplePath, 'wav/issue_75.wav');

    const metadata = await mm.parseFile(filePath);
    assert.deepEqual(metadata.format.container, 'WAVE', 'format.container');
    assert.deepEqual(metadata.format.codec, 'PCM', 'format.codec');
    assert.strictEqual(metadata.common.recordingDate, '2017-01-16', 'common.recordingDate');
    assert.isUndefined(metadata.common.date, 'common.date');
  });

  it.each<[string | null, string | undefined, string]>([
    ['2016-12-31', '2016-12-31', '2016-12-31'],
    // The chunk holds full dates only
    ['2016', '2016', ''],
    [null, undefined, '']
  ])('should write recording date %j to a broadcast WAV', async (recordingDate, expected, origination) => {
    const input = await fs.promises.readFile(path.join(samplePath, 'wav/issue_75.wav'));
    const written = await mm.parseBuffer(await mm.updateBuffer(input, { recordingDate }));
    assert.strictEqual(written.common.recordingDate, expected);
    const exif = mm.orderTags(written.native.exif);
    assert.deepEqual(exif['bext.originationDate'], [origination]);
    assert.deepEqual(exif['bext.originationTime'], ['18:13:42']);
    assert.deepEqual(
      exif['bext.originator'],
      mm.orderTags((await mm.parseBuffer(input)).native.exif)['bext.originator']
    );
  });

  it.each([
    'wav/issue_75.wav',
    'flac/Lavf.flac',
    'ogg/chapters.opus',
    'mp4/aac-faststart.m4a',
    'aac/adts-mpeg4-2.aac',
    'ape/monkeysaudio-date.ape',
    'asf/13 Thirty Dirty Birds.wma'
  ])('should copy the recording date of a broadcast WAV to %s', async target => {
    const { common } = await mm.parseFile(path.join(samplePath, 'wav/issue_75.wav'));
    const output = await mm.updateBuffer(await fs.promises.readFile(path.join(samplePath, target)), common);
    const copy = await mm.parseBuffer(output);
    assert.strictEqual(copy.common.recordingDate, '2017-01-16');

    // Other fields do not change it, and it can be removed
    const edited = await mm.parseBuffer(await mm.updateBuffer(output, { date: '2020-02-03' }));
    assert.strictEqual(edited.common.recordingDate, '2017-01-16');
    assert.strictEqual(edited.common.date, '2020-02-03');
    const removed = await mm.parseBuffer(await mm.updateBuffer(output, { recordingDate: null }));
    assert.isUndefined(removed.common.recordingDate);
  });

  it('should map RIFF tags to common', async () => {
    // Metadata edited with Adobe Audition CC 2018.1
    const filePath = path.join(samplePath, 'wav/riff_adobe_audition.wav');

    const metadata = await mm.parseFile(filePath);
    const format = metadata.format;
    assert.strictEqual(format.lossless, true);
    assert.deepEqual(format.container, 'WAVE', 'format.container');
    assert.deepEqual(format.codec, 'PCM', 'format.codec');
    assert.deepEqual(format.bitsPerSample, 24);
    assert.deepEqual(format.sampleRate, 48000);
    assert.strictEqual(format.bitrate, 2304000, 'format.bitrate = 2304000 bits/s');
    assert.deepEqual(format.numberOfSamples, 13171);
    assert.deepEqual(format.duration, 0.27439583333333334, '~2.274 (checked with Adobe Audition)');
    assert.deepEqual(format.tagTypes, ['exif']);

    const exif = mm.orderTags(metadata.native.exif);
    assert.deepEqual(exif.IART, ['Wolfgang Amadeus Mozart'], 'exif.IART: Original Artist');
    assert.deepEqual(exif.ICMS, ['Louis Walker'], 'exif.ICMS: Commissioned');
    assert.deepEqual(exif.ICMT, ['Comments here!'], 'exif.ICMT: Comments');
    assert.deepEqual(exif.ICOP, ['Copyright 2018']);
    assert.deepEqual(exif.ICRD, ['2018-04-26T13:26:19-05:00']);
    assert.deepEqual(exif.IENG, ['Engineer'], 'exif.IENG: Engineer');
    assert.deepEqual(exif.IARL, ['https://github.com/borewit/music-metadata'], 'exif.IARL: Archival Location');
    assert.deepEqual(exif.IGNR, ['Blues'], 'exif.IGNR: Genre');
    assert.deepEqual(exif.IKEY, ['neat; cool; riff; tags'], 'exif.IKEY: Keywords');
    assert.deepEqual(exif.IMED, ['CD'], 'exif.IMED: Original Medium');
    assert.deepEqual(exif.INAM, ['The Magic Flute'], 'exif.INAM: Display Title');
    assert.deepEqual(exif.IPRD, ['La clemenzo di Tito'], 'exif.IPRD: Product');
    assert.deepEqual(exif.ISBJ, ['An opera in two acts'], 'exif.ISBJ: Subject');
    assert.deepEqual(exif.ISFT, ['Adobe Audition CC 2018.1 (Macintosh)']);
    assert.deepEqual(exif.ISRC, ['Foo Bar'], 'exif.ISRC Source Supplier');
    assert.deepEqual(exif.ITCH, ['Technician'], 'exif.ITCH: Technician');

    const common = metadata.common;
    assert.strictEqual(common.artist, 'Wolfgang Amadeus Mozart');
    assert.isUndefined(common.artists, 'a display credit is not an artist list');
    assert.deepEqual(common.title, 'The Magic Flute');
    assert.deepEqual(common.album, 'La clemenzo di Tito');
    assert.deepEqual(common.date, '2018-04-26T13:26:19-05:00');
    assert.deepEqual(common.year, 2018);
    assert.deepEqual(common.encodedBy, 'Adobe Audition CC 2018.1 (Macintosh)');
    assert.deepEqual(common.comments, [{ text: 'Comments here!' }]);
    assert.deepEqual(common.genres, ['Blues']);
    assert.deepEqual(common.engineers, ['Engineer']);
    assert.deepEqual(common.technicians, ['Technician']);
    assert.deepEqual(common.media, 'CD');
  });

  it('should handle be able to handle odd chunk & padding', async () => {
    const filePath = path.join(samplePath, 'wav/issue-161.wav');

    const metadata = await mm.parseFile(filePath, { duration: true });
    const format = metadata.format;
    assert.strictEqual(format.container, 'WAVE', 'format.container');
    assert.strictEqual(format.codec, 'PCM', 'format.codec');
    assert.strictEqual(format.lossless, true);
    assert.strictEqual(format.sampleRate, 48000);
    assert.strictEqual(format.bitsPerSample, 24);
    assert.strictEqual(format.bitrate, 2304000, 'format.bitrate = 2304000 bits/s');
    assert.strictEqual(format.numberOfSamples, 363448);
    assert.strictEqual(metadata.format.duration!, format.numberOfSamples! / format.sampleRate!, "file's duration");
  });

  describe('RIFF INFO copyright and source semantics', () => {
    const cases = [
      ['latin1', '© 2026 Mötley', '© 2026 Mötley'],
      ['windows1252', '© 2026 “Mötley” – 10 €', '© 2026 “Mötley” – 10 €'],
      ['utf8-after-info', '© 2026 音楽', '© 2026 音楽'],
      ['no-terminator', '© 2026X', '© 2026X'],
      ['id3-first', '© 2026 ID3', '© 2026 INFO'],
      ['info-first', '© 2026 ID3', '© 2026 INFO €'],
      ['repeated', '© 2026 Mötley', '© 2026 Mötley']
    ];
    for (const [name, copyright, infoCopyright] of cases) {
      for (const parser of Parsers) {
        it(`${name} (${parser.description})`, async context => {
          const { common, native, format } = await parser.parse(
            () => context.skip(),
            path.join(wavSamples, `info-copyright-${name}.wav`),
            'audio/wav'
          );
          assert.strictEqual(common.copyright, copyright);
          assert.strictEqual(common.title, 'After copyright');
          assert.strictEqual(format.numberOfSamples, 800);
          assert.strictEqual(format.duration, 0.1);
          const exif = mm.orderTags(native.exif);
          assert.deepEqual(exif.ICOP, name === 'repeated' ? ['First copyright', infoCopyright] : [infoCopyright]);
          assert.deepEqual(
            exif.ISRC,
            ['USXYZ2600002'],
            'RIFF source is preserved even when it resembles a recording code'
          );
          if (name === 'id3-first' || name === 'info-first') {
            const id3 = mm.orderTags(native['ID3v2.3']);
            assert.deepEqual(id3.TCOP, ['© 2026 ID3']);
            assert.deepEqual(id3.TSRC, ['USABC2600001']);
            assert.deepEqual(common.isrcs, ['USABC2600001']);
          } else {
            assert.isUndefined(common.isrcs, 'RIFF source/supplier is not a recording identifier');
          }
        });
      }
    }
    for (const [name, copyright] of [
      ['wav/riff_adobe_audition.wav', 'Copyright 2018'],
      ['wav/issue-161.wav', '2018']
    ]) {
      for (const parser of Parsers) {
        it(`maps existing ${name} (${parser.description})`, async context => {
          const { common, native } = await parser.parse(() => context.skip(), path.join(samplePath, name), 'audio/wav');
          assert.strictEqual(common.copyright, copyright);
          assert.deepEqual(mm.orderTags(native.exif).ICOP, [copyright]);
          assert.isUndefined(common.isrcs);
        });
      }
    }
    for (const parser of Parsers) {
      it(`omits unsupported-code-page copyright (${parser.description})`, async context => {
        const { common, native, quality, format } = await parser.parse(
          () => context.skip(),
          path.join(wavSamples, 'info-copyright-unsupported.wav'),
          'audio/wav'
        );
        assert.isUndefined(common.copyright);
        assert.isUndefined(common.isrcs);
        assert.isUndefined(native.exif);
        assert.strictEqual(format.numberOfSamples, 800);
        assert.includeDeepMembers(quality.warnings, [
          { message: 'Unsupported RIFF CSET code page: 1251; LIST/INFO tags will be omitted' }
        ]);
      });
    }
    it('preserves the lifetime of a caller-owned tokenizer', async () => {
      const tokenizer = await fromFile(path.join(wavSamples, 'info-copyright-utf8-after-info.wav'));
      const close = tokenizer.close.bind(tokenizer);
      let closed = false;
      tokenizer.close = async () => {
        closed = true;
        await close();
      };
      try {
        const { common } = await mm.parseFromTokenizer(tokenizer);
        assert.strictEqual(common.copyright, '© 2026 音楽');
        assert.isFalse(closed);
        assert.isAbove(tokenizer.position, 0);
      } finally {
        await close();
      }
    });
  });

  describe('LIST/INFO character encoding', () => {
    const samples = [
      { file: 'cest_latin1-default.wav', title: 'Mötley' },
      { file: 'cest_latin1-zero.wav', title: 'Mötley' },
      { file: 'cest_latin1-explicit.wav', title: 'Mötley' },
      { file: 'cest_windows1252.wav', title: '“Mötley” – 10 €' },
      { file: 'cest_windows1252-after-info.wav', title: '“Mötley” – 10 €' },
      { file: 'cest_utf8-after-info.wav', title: '音楽 – Mötley' }
    ];

    it('limits deferred INFO entries independently of buffered bytes', async () => {
      const chunk = (id: string, payload: Buffer): Buffer => {
        const header = Buffer.alloc(8);
        header.write(id, 'ascii');
        header.writeUInt32LE(payload.length, 4);
        return Buffer.concat([header, payload, payload.length % 2 === 0 ? Buffer.alloc(0) : Buffer.alloc(1)]);
      };
      const info = chunk(
        'LIST',
        Buffer.concat([Buffer.from('INFO'), chunk('INAM', Buffer.alloc(300)), chunk('IART', Buffer.alloc(300))])
      );
      const body = Buffer.concat([Buffer.from('WAVE'), info]);
      const header = Buffer.alloc(8);
      header.write('RIFF');
      header.writeUInt32LE(body.length, 4);

      try {
        await mm.parseBuffer(Buffer.concat([header, body]), { mimeType: 'audio/wav' }, { maxMetadataEntries: 1 });
        assert.fail('Expected deferred INFO allocation error');
      } catch (error) {
        assert.include((error as Error).message, 'Pending RIFF INFO tag count exceeds entry limit');
      }
      await mm.parseBuffer(
        Buffer.concat([header, body]),
        { mimeType: 'audio/wav' },
        { maxMemoryAllocation: 512, maxMetadataEntries: 2 }
      );
    });

    for (const sample of samples) {
      describe(sample.file, () => {
        for (const parser of Parsers) {
          it(parser.description, async context => {
            const metadata = await parser.parse(() => context.skip(), path.join(wavSamples, sample.file), 'audio/wav');
            assert.strictEqual(metadata.common.title, sample.title);
            assert.strictEqual(metadata.common.artist, 'Björk');
            const native = mm.orderTags(metadata.native.exif);
            assert.deepEqual(native.INAM, [sample.title]);
            assert.deepEqual(native.IART, ['Björk']);
            assert.strictEqual(metadata.format.sampleRate, 8000);
            assert.strictEqual(metadata.format.numberOfSamples, 800);
            assert.strictEqual(metadata.format.duration, 0.1);
            assert.isFalse(metadata.quality.warnings.some(warning => warning.message.includes('CSET')));
          });
        }
      });
    }

    it('should warn and omit INFO values for an unsupported code page', async () => {
      const metadata = await mm.parseFile(path.join(wavSamples, 'cest_unsupported1251.wav'));
      assert.isUndefined(metadata.common.title);
      assert.isUndefined(metadata.native.exif);
      assert.includeDeepMembers(metadata.quality.warnings, [
        { message: 'Unsupported RIFF CSET code page: 1251; LIST/INFO tags will be omitted' }
      ]);
      assert.strictEqual(metadata.format.numberOfSamples, 800);
      assert.strictEqual(metadata.format.duration, 0.1);
    });

    it('should reject a CSET chunk declaring fewer than 8 bytes', async () => {
      try {
        await mm.parseFile(path.join(wavSamples, 'cest_truncated-cset.wav'));
        assert.fail('Expected an invalid CSET error');
      } catch (error) {
        assert.instanceOf(error, mm.UnexpectedFileContentError);
        assert.match((error as Error).message, /CSET chunk must contain at least 8 bytes/);
      }
    });

    it('should tolerate a truncated CSET payload', async () => {
      const riff = Buffer.concat([
        Buffer.from('RIFF', 'ascii'),
        Buffer.from([20, 0, 0, 0]), // Declared RIFF size includes the complete CSET payload.
        Buffer.from('WAVECSET', 'ascii'),
        Buffer.from([8, 0, 0, 0, 0xe4, 0x04])
      ]);
      // Only two of the eight declared CSET bytes are present. The parser tolerates EOF.
      const metadata = await mm.parseBuffer(riff, { mimeType: 'audio/wav' });
      assert.strictEqual(metadata.format.container, 'WAVE');
      assert.isUndefined(metadata.native.exif);
    });
  });

  describe('non-PCM', () => {
    it('should parse Microsoft 4-bit ADPCM encoded', () => {
      const filePath = path.join(samplePath, 'wav/issue-92.wav');

      return mm.parseFile(filePath, { duration: true }).then(metadata => {
        const format = metadata.format;
        assert.strictEqual(format.container, 'WAVE', 'format.container');
        assert.strictEqual(format.codec, 'ADPCM', 'format.codec');
        assert.strictEqual(format.lossless, false);
        assert.strictEqual(format.sampleRate, 22050);
        assert.strictEqual(format.bitrate, 89240, 'format.bitrate = 89240 bits/s');
        assert.strictEqual(format.bitsPerSample, 4);
        assert.strictEqual(format.numberOfSamples, 4660260);
        assert.strictEqual(
          metadata.format.duration!,
          format.numberOfSamples! / format.sampleRate!,
          "file's duration is 3'31\""
        );
      });
    });

    it('should parse A-law encoded (wFormatTag=0x0006)', async () => {
      const filePath = path.join(wavSamples, 'alaw.wav');
      const { format } = await mm.parseFile(filePath);
      assert.strictEqual(format.container, 'WAVE', 'format.container');
      assert.strictEqual(format.codec, 'ALAW', 'format.codec');
      assert.strictEqual(format.lossless, false);
      assert.strictEqual(format.sampleRate, 44100);
      assert.strictEqual(format.numberOfChannels, 2);
      assert.strictEqual(format.bitsPerSample, 8);
      assert.strictEqual(format.bitrate, 705600, 'format.bitrate = 705600 bits/s');
    });

    it('should parse μ-law encoded (wFormatTag=0x0007)', async () => {
      const filePath = path.join(wavSamples, 'mulaw.wav');
      const { format } = await mm.parseFile(filePath);
      assert.strictEqual(format.container, 'WAVE', 'format.container');
      assert.strictEqual(format.codec, 'MULAW', 'format.codec');
      assert.strictEqual(format.lossless, false);
      assert.strictEqual(format.sampleRate, 44100);
      assert.strictEqual(format.numberOfChannels, 2);
      assert.strictEqual(format.bitsPerSample, 8);
      assert.strictEqual(format.bitrate, 705600, 'format.bitrate = 705600 bits/s');
    });

    it('should parse IMA/DVI ADPCM encoded (wFormatTag=0x0011)', async () => {
      const filePath = path.join(wavSamples, 'dvi_adpcm.wav');
      const { format } = await mm.parseFile(filePath);
      assert.strictEqual(format.container, 'WAVE', 'format.container');
      assert.strictEqual(format.codec, 'DVI_ADPCM', 'format.codec');
      assert.strictEqual(format.lossless, false);
      assert.strictEqual(format.sampleRate, 44100);
      assert.strictEqual(format.numberOfChannels, 2);
      assert.strictEqual(format.bitsPerSample, 4);
      assert.strictEqual(format.bitrate, 128000, 'format.bitrate = 128000 bits/s');
    });

    it('should parse GSM 06.10 encoded (wFormatTag=0x0031)', async () => {
      const filePath = path.join(wavSamples, 'gsm610.wav');
      const { format } = await mm.parseFile(filePath);
      assert.strictEqual(format.container, 'WAVE', 'format.container');
      assert.strictEqual(format.codec, 'GSM610', 'format.codec');
      assert.strictEqual(format.lossless, false);
      assert.strictEqual(format.sampleRate, 8000);
      assert.strictEqual(format.numberOfChannels, 1);
      assert.strictEqual(format.bitrate, 13000, 'format.bitrate = 13000 bits/s');
    });

    /**
     * FFmpeg's libmp3lame in WAV container leaves nAvgBytesPerSec=0;
     * the parser falls back to dataSize × 8 / duration
     */
    it('should parse MPEG Layer 3 encoded (wFormatTag=0x0055)', async () => {
      const filePath = path.join(wavSamples, 'mpeglayer3.wav');
      const { format } = await mm.parseFile(filePath);
      assert.strictEqual(format.container, 'WAVE', 'format.container');
      assert.strictEqual(format.codec, 'MPEGLAYER3', 'format.codec');
      assert.strictEqual(format.lossless, false);
      assert.strictEqual(format.sampleRate, 44100);
      assert.strictEqual(format.numberOfChannels, 2);
      assert.approximately(format.bitrate ?? 0, 128000, 10000, 'format.bitrate ≈ 128000 bits/s');
    });
  });

  describe('WAVE_FORMAT_EXTENSIBLE', () => {
    function createExtensibleWave(
      cbSize: number,
      standardSubFormat: boolean,
      validBitsPerSample = 24,
      bitsPerSample = 24
    ): Buffer {
      const fmt = Buffer.alloc(40);
      fmt.writeUInt16LE(0xfffe, 0); // wFormatTag
      fmt.writeUInt16LE(1, 2); // nChannels
      fmt.writeUInt32LE(8000, 4); // nSamplesPerSec
      fmt.writeUInt32LE(24000, 8); // nAvgBytesPerSec
      fmt.writeUInt16LE(3, 12); // nBlockAlign
      fmt.writeUInt16LE(bitsPerSample, 14); // wBitsPerSample
      fmt.writeUInt16LE(cbSize, 16);
      fmt.writeUInt16LE(validBitsPerSample, 18);
      fmt.writeUInt32LE(0, 20); // dwChannelMask
      fmt.writeUInt16LE(1, 24); // SubFormat: PCM
      Buffer.from([
        0x00,
        0x00, // Data1 high word
        0x00,
        0x00, // Data2
        0x10,
        0x00, // Data3
        0x80,
        0x00,
        0x00,
        0xaa,
        0x00,
        0x38,
        0x9b,
        standardSubFormat ? 0x71 : 0x72
      ]).copy(fmt, 26);

      const riff = Buffer.alloc(12 + 8 + fmt.length);
      riff.write('RIFF', 0);
      riff.writeUInt32LE(riff.length - 8, 4);
      riff.write('WAVE', 8);
      riff.write('fmt ', 12);
      riff.writeUInt32LE(fmt.length, 16);
      fmt.copy(riff, 20);
      return riff;
    }

    it('should resolve 24-bit PCM from the SubFormat GUID', async () => {
      const { format } = await mm.parseFile(path.join(wavSamples, 'pcm24-extensible.wav'));
      assert.strictEqual(format.container, 'WAVE', 'format.container');
      assert.strictEqual(format.codec, 'PCM', 'format.codec');
      assert.strictEqual(format.lossless, true);
      assert.strictEqual(format.bitsPerSample, 24);
      assert.strictEqual(format.sampleRate, 8000);
      assert.strictEqual(format.numberOfChannels, 1);
      assert.strictEqual(format.numberOfSamples, 800);
      assert.strictEqual(format.duration, 0.1);
    });

    it('should use wValidBitsPerSample for extensible PCM bit depth', async () => {
      const { format } = await mm.parseFile(path.join(wavSamples, 'pcm20-in24-extensible.wav'));
      assert.strictEqual(format.codec, 'PCM', 'format.codec');
      assert.strictEqual(format.lossless, true);
      assert.strictEqual(format.bitsPerSample, 20);
    });

    it('should keep the container bit depth when wValidBitsPerSample is zero', async () => {
      const { format } = await mm.parseBuffer(createExtensibleWave(22, true, 0, 24), { mimeType: 'audio/wav' });
      assert.strictEqual(format.bitsPerSample, 24);
    });

    it('should keep the container bit depth when wValidBitsPerSample exceeds it', async () => {
      const { format } = await mm.parseBuffer(createExtensibleWave(22, true, 32, 24), { mimeType: 'audio/wav' });
      assert.strictEqual(format.bitsPerSample, 24);
    });

    it('should resolve IEEE float from the SubFormat GUID', async () => {
      const { format } = await mm.parseFile(path.join(wavSamples, 'f32-extensible.wav'));
      assert.strictEqual(format.codec, 'IEEE_FLOAT', 'format.codec');
      assert.strictEqual(format.lossless, true);
      assert.strictEqual(format.bitsPerSample, 32);
      assert.strictEqual(format.numberOfSamples, 800);
      assert.strictEqual(format.duration, 0.1);
    });

    it('should resolve a lossy SubFormat GUID', async () => {
      const { format } = await mm.parseFile(path.join(wavSamples, 'alaw-extensible.wav'));
      assert.strictEqual(format.codec, 'ALAW', 'format.codec');
      assert.strictEqual(format.lossless, false);
    });

    it('should fall back when cbSize is too small for a SubFormat GUID', async () => {
      const { format } = await mm.parseBuffer(createExtensibleWave(0, true), { mimeType: 'audio/wav' });
      assert.strictEqual(format.codec, 'non-PCM (65534)', 'format.codec');
      assert.strictEqual(format.lossless, false);
    });

    it('should fall back for a non-standard SubFormat GUID', async () => {
      const { format } = await mm.parseBuffer(createExtensibleWave(22, false), { mimeType: 'audio/wav' });
      assert.strictEqual(format.codec, 'non-PCM (65534)', 'format.codec');
      assert.strictEqual(format.lossless, false);
    });
  });

  describe('fact chunk', () => {
    it('should not mark uncompressed IEEE float lossy', async () => {
      const { format } = await mm.parseFile(path.join(wavSamples, 'f32-fact.wav'));
      assert.strictEqual(format.codec, 'IEEE_FLOAT', 'format.codec');
      assert.strictEqual(format.lossless, true);
      assert.strictEqual(format.numberOfSamples, 800, 'numberOfSamples from fact chunk');
      assert.strictEqual(format.duration, 0.1);
    });

    it('should not mark PCM lossy', async () => {
      const { format } = await mm.parseFile(path.join(wavSamples, 'pcm16-fact.wav'));
      assert.strictEqual(format.codec, 'PCM', 'format.codec');
      assert.strictEqual(format.lossless, true);
      assert.strictEqual(format.numberOfSamples, 800, 'numberOfSamples from fact chunk');
    });
  });

  describe('FLAC in WAVE', () => {
    it('should report FLAC as lossless', async () => {
      const { format } = await mm.parseFile(path.join(wavSamples, 'flac-in-wav.wav'));
      assert.strictEqual(format.container, 'WAVE', 'format.container');
      assert.strictEqual(format.codec, 'FLAC', 'format.codec');
      assert.strictEqual(format.lossless, true);
      assert.strictEqual(format.bitsPerSample, 16);
      assert.strictEqual(format.numberOfSamples, 800, 'numberOfSamples from fact chunk');
    });
  });

  it('should not claim losslessness without a fmt chunk', async () => {
    const data = Buffer.alloc(6);
    const riff = Buffer.alloc(12 + 8 + data.length);
    riff.write('RIFF', 0);
    riff.writeUInt32LE(riff.length - 8, 4);
    riff.write('WAVE', 8);
    riff.write('data', 12);
    riff.writeUInt32LE(data.length, 16);
    data.copy(riff, 20);

    const { format } = await mm.parseBuffer(riff, { mimeType: 'audio/wav' });
    assert.strictEqual(format.container, 'WAVE');
    assert.isUndefined(format.lossless);
  });

  // https://github.com/Borewit/music-metadata/issues/707
  it('should handle missing chunk-size', async () => {
    const filePath = path.join(wavSamples, 'ffmpeg-missing-chunksize.wav');

    const { format } = await mm.parseFile(filePath);

    assert.strictEqual(format.container, 'WAVE', 'format.container');
    assert.strictEqual(format.codec, 'PCM', 'format.codec');
    assert.strictEqual(format.duration, 27648 / 44100, 'format.duration');
    assert.strictEqual(format.sampleRate, 44100, 'format.sampleRate');
    assert.strictEqual(format.bitrate, 1411200, 'format.bitrate = 1411200 bits/s');
  });

  it('should handle odd list-type ID in LIST chunk', async () => {
    const filePath = path.join(wavSamples, 'odd-list-type.wav');

    const { format } = await mm.parseFile(filePath);

    assert.strictEqual(format.container, 'WAVE', 'format.container');
    assert.strictEqual(format.codec, 'PCM', 'format.codec');
    assert.strictEqual(format.sampleRate, 44100, 'format.sampleRate');
    assert.strictEqual(format.bitrate, 2116800, 'format.bitrate = 2116800 bits/s');
    assert.approximately(format.duration!, 3 / 44100, 1 / 20000, 'format.duration');
  });

  // https://github.com/Borewit/music-metadata/issues/819
  it('Duration despite wrong chunk size', async () => {
    const filePath = path.join(wavSamples, 'issue-819.wav');

    const { format } = await mm.parseFile(filePath);

    assert.strictEqual(format.container, 'WAVE');
    assert.strictEqual(format.codec, 'PCM');
    assert.strictEqual(format.bitrate, 256000, 'format.bitrate = 256000 bits/s');
    // assert.strictEqual(format.numberOfSamples, 2158080, 'format.numberOfSamples');
    assert.approximately(format.duration!, 2478 / 16000, 5 / 1000, 'format.duration');
  });

  // https://github.com/Borewit/music-metadata/issues/1163
  it('Support chunk size larger then BWF extension', async () => {
    // const filePath = path.join(wavSamples, 'unreadable-tags.wav');
    const filePath = path.join(wavSamples, 'issue-1163.bwf');
    const { format, common, native } = await mm.parseFile(filePath);

    assert.strictEqual(format.container, 'WAVE', 'format.container');
    assert.strictEqual(format.codec, 'PCM', 'format.codec');

    assert.strictEqual(common.artist, 'Some Composer', 'common.artists');
    assert.strictEqual(common.title, 'Title Redacted', 'common.title');
    assert.deepStrictEqual(common.trackNumber, 1, 'common.track');

    const exif = mm.orderTags(native.exif);
    assert.deepStrictEqual(exif['bext.originator'], ['Pro Tools'], 'BWF: exif.bext.originator');
  });

  // https://github.com/Borewit/music-metadata/pull/1572
  it("Should map 'IPRT' RIFF Tag to common", async () => {
    const filePath = path.join(wavSamples, 'riff-iprt-tag.wav');
    const { common } = await mm.parseFile(filePath);

    assert.strictEqual(common.trackNumber, 1, 'common.trackNumber');
    assert.strictEqual(common.trackTotal, 2, 'common.trackTotal');
  });

  describe('Chunk boundaries and padding', () => {
    function chunk(id: string, payload: Buffer, size = payload.length): Buffer {
      const header = Buffer.alloc(8);
      header.write(id);
      header.writeUInt32LE(size, 4);
      return Buffer.concat([header, payload, Buffer.alloc(size & 1)]);
    }

    function wave(...chunks: Buffer[]): Buffer {
      const format = Buffer.alloc(16);
      format.writeUInt16LE(1, 0); // PCM
      format.writeUInt16LE(1, 2); // Mono
      format.writeUInt32LE(8000, 4);
      format.writeUInt32LE(16000, 8);
      format.writeUInt16LE(2, 12);
      format.writeUInt16LE(16, 14);
      return chunk('RIFF', Buffer.concat([Buffer.from('WAVE'), chunk('fmt ', format), ...chunks]));
    }

    for (const source of ['buffer', 'stream', 'advertised stream']) {
      async function tokenize(data: Buffer) {
        return source === 'buffer'
          ? fromBuffer(data, { fileInfo: { mimeType: 'audio/wav' } })
          : fromStream(Readable.from([data], { objectMode: false }), {
              fileInfo: { mimeType: 'audio/wav', size: source === 'advertised stream' ? data.length : undefined }
            });
      }

      it(`does not report a size warning for a valid final data chunk (${source})`, async () => {
        const tokenizer = await tokenize(wave(chunk('data', Buffer.alloc(8))));
        try {
          const { format, quality } = await mm.parseFromTokenizer(tokenizer);
          assert.strictEqual(format.numberOfSamples, 4);
          assert.isEmpty(quality.warnings);
        } finally {
          await tokenizer.close();
        }
      });

      it(`accounts for odd padding without reading tags after the RIFF boundary (${source})`, async () => {
        const data = wave(
          ...Array.from({ length: 8 }, () => chunk('JUNK', Buffer.from([0]))),
          chunk('data', Buffer.alloc(8))
        );
        const outside = chunk('LIST', Buffer.concat([Buffer.from('INFO'), chunk('INAM', Buffer.from('Outside\0'))]));
        const tokenizer = await tokenize(Buffer.concat([data, outside]));
        try {
          const { common, format } = await mm.parseFromTokenizer(tokenizer);
          assert.strictEqual(format.numberOfSamples, 4);
          assert.isUndefined(common.title);
          assert.strictEqual(tokenizer.position, data.length);
        } finally {
          await tokenizer.close();
        }
      });

      it(`preserves duration recovery and warnings for an oversized audio chunk (${source})`, async () => {
        const tokenizer = await tokenize(wave(chunk('data', Buffer.alloc(8), 16)));
        try {
          const { format, quality } = await mm.parseFromTokenizer(tokenizer);
          assert.includeDeepMembers(quality.warnings, [{ message: 'Data chunk size exceeds file size' }]);
          if (source !== 'stream') {
            assert.strictEqual(format.numberOfSamples, 4);
            assert.strictEqual(format.duration, 4 / 8000);
            assert.includeDeepMembers(quality.warnings, [{ message: 'data chunk length exceeding file length' }]);
          }
        } finally {
          await tokenizer.close();
        }
      });

      it(`skips zero padding at once and parses the chunk after it (${source})`, async () => {
        // Zero padding reads as a run of empty chunks with a zero ID
        const padding = Buffer.alloc(8 * 255);
        const info = chunk('LIST', Buffer.concat([Buffer.from('INFO'), chunk('INAM', Buffer.from('After\0'))]));
        const tokenizer = await tokenize(wave(chunk('data', Buffer.alloc(8)), padding, info));
        let reads = 0;
        for (const method of ['readBuffer', 'peekBuffer'] as const) {
          const read = tokenizer[method].bind(tokenizer);
          tokenizer[method] = async (buffer, options) => {
            ++reads;
            return read(buffer, options);
          };
        }
        try {
          const { common, format, quality } = await mm.parseFromTokenizer(tokenizer);
          assert.strictEqual(format.numberOfSamples, 4);
          assert.strictEqual(common.title, 'After');
          assert.includeDeepMembers(quality.warnings, [
            { message: 'Ignore chunk: RIFF/\0\0\0\0' },
            { message: 'Ignore 254 more empty chunks: RIFF/\0\0\0\0' }
          ]);
          assert.isBelow(reads, 40, 'reads');
        } finally {
          await tokenizer.close();
        }
      });
    }

    describe('damaged metadata chunks', () => {
      const audio = chunk('data', Buffer.alloc(8));
      const info = (...fields: Buffer[]) => Buffer.concat([Buffer.from('INFO'), ...fields]);
      const artist = chunk('LIST', info(chunk('IART', Buffer.from('Artist\0'))));
      const id3Frame = (id: string, body: Buffer) =>
        Buffer.concat([Buffer.from(id), Buffer.from([0, 0, 0, body.length, 0, 0]), body]);
      const textFrame = (id: string, text: string) => id3Frame(id, Buffer.from(`\0${text}`));
      const chapterFrame = (...frames: Buffer[]) =>
        id3Frame('CHAP', Buffer.concat([Buffer.from('c\0'), Buffer.alloc(16), ...frames]));
      const id3Tag = (...frames: Buffer[]) => {
        const body = Buffer.concat(frames);
        return Buffer.concat([Buffer.from('ID3'), Buffer.from([3, 0, 0, 0, 0, 0, body.length]), body]);
      };
      const id3 = id3Tag(textFrame('TIT2', 'Title'));

      function tokenize(data: Buffer, source: string) {
        const options = { fileInfo: { mimeType: 'audio/wav' } };
        return source === 'buffer'
          ? fromBuffer(data, options)
          : fromStream(Readable.from([data], { objectMode: false }), options);
      }

      async function parse(data: Buffer, source: string) {
        const metadata = await (source === 'buffer'
          ? mm.parseBuffer(data, 'audio/wav')
          : mm.parseStream(Readable.from([data], { objectMode: false }), 'audio/wav'));
        assert.strictEqual(metadata.format.numberOfSamples, 4);
        assert.strictEqual(metadata.format.sampleRate, 8000);
        return { ...metadata, warnings: metadata.quality.warnings.map(({ message }) => message) };
      }

      for (const source of ['buffer', 'stream']) {
        it(`keeps the INFO tags before one which exceeds its list, and the next chunk (${source})`, async () => {
          const list = info(
            chunk('INAM', Buffer.from('Title\0')),
            chunk('ICMT', Buffer.from('Comment\0'), 0x7fffffff).subarray(0, 16)
          );
          const { common, warnings } = await parse(wave(audio, chunk('LIST', list), artist), source);
          assert.strictEqual(common.title, 'Title');
          assert.strictEqual(common.artist, 'Artist');
          assert.isUndefined(common.comments);
          assert.deepEqual(warnings, ['RIFF INFO tag ICMT size exceeds remaining LIST data']);
        });

        it(`reads a last INFO tag of an odd size without its padding byte (${source})`, async () => {
          const list = info(chunk('INAM', Buffer.from('Song\0')).subarray(0, 13));
          const { common, warnings } = await parse(wave(audio, chunk('LIST', list), artist), source);
          assert.strictEqual(common.title, 'Song');
          assert.strictEqual(common.artist, 'Artist');
          assert.isEmpty(warnings);
        });

        it(`skips the bytes after the last INFO tag (${source})`, async () => {
          const list = info(chunk('INAM', Buffer.from('Title\0')), Buffer.alloc(4));
          const { common, warnings } = await parse(wave(audio, chunk('LIST', list), artist), source);
          assert.strictEqual(common.title, 'Title');
          assert.strictEqual(common.artist, 'Artist');
          assert.deepEqual(warnings, ['Ignore 4 bytes after the last RIFF INFO tag']);
        });

        it(`skips a list without a type (${source})`, async () => {
          const { common, warnings } = await parse(wave(audio, chunk('LIST', Buffer.alloc(2)), artist), source);
          assert.strictEqual(common.artist, 'Artist');
          assert.deepEqual(warnings, ['LIST chunk is too short to hold a list type']);
        });

        it(`reads an ID3 chunk with its size in the wrong byte order (${source})`, async () => {
          const tag = chunk('ID3 ', id3);
          tag.writeUInt32BE(id3.length, 4);
          const { common, warnings } = await parse(wave(audio, artist, tag), source);
          assert.strictEqual(common.title, 'Title');
          assert.strictEqual(common.artist, 'Artist');
          assert.include(
            warnings,
            `Chunk ID3  size ${tag.readUInt32LE(4)} exceeds the ${id3.length + (id3.length & 1)} bytes available`
          );
        });

        it(`reads the chunk after a malformed ID3 tag (${source})`, async () => {
          const malformed = Buffer.from(id3);
          malformed.write('BAD');
          const { common, warnings } = await parse(wave(audio, chunk('id3 ', malformed), artist), source);
          assert.isUndefined(common.title);
          assert.strictEqual(common.artist, 'Artist');
          assert.lengthOf(warnings, 1);
          assert.match(warnings[0], /^Ignore malformed chunk: RIFF\/id3 : expected ID3-header/);
        });

        it(`does not read a padding byte beyond the RIFF chunk (${source})`, async () => {
          const list = chunk('LIST', info(Buffer.alloc(1))).subarray(0, 13);
          list.writeUInt32LE(400, 4);
          const riff = wave(audio, artist, list);
          // An odd size, without padding
          const size = riff.readUInt32LE(4);
          assert.strictEqual(size & 1, 1);
          const tokenizer = await tokenize(Buffer.concat([riff.subarray(0, 8 + size), Buffer.from('next')]), source);
          try {
            const { common } = await mm.parseFromTokenizer(tokenizer);
            assert.strictEqual(common.artist, 'Artist');
            assert.strictEqual(tokenizer.position, 8 + size);
          } finally {
            await tokenizer.close();
          }
        });

        it(`reads the chunk after an ID3 chunk which is too short for a tag (${source})`, async () => {
          const { common, warnings } = await parse(wave(audio, chunk('id3 ', Buffer.from('ID3')), artist), source);
          assert.strictEqual(common.artist, 'Artist');
          assert.deepEqual(warnings, ['Ignore malformed chunk: RIFF/id3 : too short to hold an ID3v2 header']);
        });

        it(`reads the chunk after an ID3 tag with a field which cannot be decoded (${source})`, async () => {
          // A play counter beyond the safe integer range
          const tag = id3Tag(id3Frame('PCNT', Buffer.alloc(7, 0xff)));
          const { common, warnings } = await parse(wave(audio, chunk('id3 ', tag), artist), source);
          assert.strictEqual(common.artist, 'Artist');
          assert.lengthOf(warnings, 1);
          assert.match(warnings[0], /^Ignore malformed chunk: RIFF\/id3 : /);
        });

        for (const [limit, frames] of [
          ['Frame count', [textFrame('TIT2', 'Title'), textFrame('TPE1', 'Artist')]],
          ['TPE1 value count', [textFrame('TPE1', 'Artist A/Artist B')]],
          ['TCON value count', [textFrame('TCON', '(1)(2)')]],
          ['Embedded frame value count', [chapterFrame(textFrame('TIT2', 'A'), textFrame('TIT3', 'B'))]]
        ] as [string, Buffer[]][]) {
          it(`rejects an ID3 tag which exceeds maxMetadataEntries: ${limit} (${source})`, async () => {
            const file = wave(audio, chunk('id3 ', id3Tag(...frames)), artist);
            // Within the default limit
            const { warnings } = await parse(file, source);
            assert.isEmpty(warnings);
            const tokenizer = await tokenize(file, source);
            try {
              await expect(mm.parseFromTokenizer(tokenizer, { maxMetadataEntries: 1 })).rejects.toThrowError({
                asymmetricMatch: (error: Error) =>
                  error instanceof Id3v2LimitError &&
                  error instanceof Id3v2ContentError &&
                  error instanceof mm.UnexpectedFileContentError &&
                  error.message.startsWith(limit)
              });
            } finally {
              await tokenizer.close();
            }
          });
        }

        for (const id of ['CSET', 'bext']) {
          it(`skips a ${id} chunk which exceeds the RIFF chunk, without reading beyond it (${source})`, async () => {
            const damaged = chunk(id, Buffer.alloc(8));
            damaged.writeUInt32LE(400, 4);
            const riff = wave(audio, artist, damaged);
            const tokenizer = await tokenize(Buffer.concat([riff, Buffer.alloc(400, 'A')]), source);
            try {
              const { common, native, quality } = await mm.parseFromTokenizer(tokenizer);
              assert.strictEqual(common.artist, 'Artist');
              assert.deepEqual(
                native.exif.map(tag => tag.id),
                ['IART']
              );
              assert.deepEqual(quality.warnings, [{ message: 'Data chunk size exceeds file size' }]);
              assert.strictEqual(tokenizer.position, riff.length);
            } finally {
              await tokenizer.close();
            }
          });
        }
      }

      it('limits a chunk to the size of the file when the size of the RIFF chunk is wrong as well', async () => {
        const tag = chunk('ID3 ', id3);
        tag.writeUInt32BE(id3.length, 4);
        const file = wave(audio, artist, tag);
        file.writeUInt32LE(0xfffffff0, 4);
        const { common } = await parse(file, 'buffer');
        assert.strictEqual(common.title, 'Title');
        assert.strictEqual(common.artist, 'Artist');
      });
    });

    describe('zero padding with a buffer limit below the padding size', () => {
      const padding = Buffer.alloc(8 * 255);
      const info = chunk('LIST', Buffer.concat([Buffer.from('INFO'), chunk('INAM', Buffer.from('After\0'))]));
      const data = wave(chunk('data', Buffer.alloc(8)), padding, info);

      it('respects the maxMemoryAllocation option', async () => {
        const { common, quality } = await mm.parseStream(Readable.from([data], { objectMode: false }), 'audio/wav', {
          maxMemoryAllocation: 1024
        });
        assert.strictEqual(common.title, 'After');
        assert.includeDeepMembers(quality.warnings, [{ message: 'Ignore 254 more empty chunks: RIFF/\0\0\0\0' }]);
      });

      it('respects a smaller limit of a caller-provided tokenizer', async () => {
        const tokenizer = await fromStream(Readable.from([data], { objectMode: false }), {
          fileInfo: { mimeType: 'audio/wav' },
          maxBufferSize: 100
        });
        try {
          const { common, quality } = await mm.parseFromTokenizer(tokenizer);
          assert.strictEqual(common.title, 'After');
          assert.includeDeepMembers(quality.warnings, [{ message: 'Ignore 254 more empty chunks: RIFF/\0\0\0\0' }]);
        } finally {
          await tokenizer.close();
        }
      });
    });
  });
});
