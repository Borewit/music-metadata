import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fromBuffer, fromFile, fromStream } from 'strtok3';
import { Id3v2ContentError, Id3v2LimitError } from '../lib/id3v2/FrameParser.js';
import type { IFormat, INativeTagDict } from '../lib/index.js';
import * as mm from '../lib/index.js';
import { parseBuffer, parseStream } from '../lib/index.js';
import { BroadcastAudioExtensionChunk } from '../lib/wav/BwfChunk.js';
import { Parsers } from './helpers/metadata-parsers.js';
import { samplePath } from './helpers/util.js';
import { riffChunk as chunk } from './helpers/wav.js';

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
    expect(native.exif).toBeUndefined();
    expect(quality.warnings).toStrictEqual([{ message: 'RIFF INFO tag INAM size exceeds remaining LIST data' }]);
  });

  describe('64-bit sizes', () => {
    const rf64 = path.join(wavSamples, 'rf64.wav');
    // Offsets in the sample
    const ds64 = { riffSize: 20, dataSize: 28, sampleCount: 36 };
    const dataStart = 114;

    function check({ format, quality }: mm.IAudioMetadata) {
      expect(format.container).toBe('WAVE');
      expect(format.audioCodec?.name).toBe('pcm_s16le');
      expect(format.lossless).toBe(true);
      expect(format.hasAudio).toBe(true);
      expect(format.sampleRate).toBe(8000);
      expect(format.numberOfSamples).toBe(8000);
      expect(format.duration).toBe(1);
      expect(format.bitrate).toBe(128000);
      expect(quality.warnings).toStrictEqual([]);
    }

    it.each(Parsers)('reads RF64 with $description', async ({ parse }) => {
      check(await parse(rf64, 'audio/wav'));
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
      expect(common.title).toBe('Name');
      expect(quality.warnings).toStrictEqual([]);
    });

    it('reads tags which follow an empty data chunk', async () => {
      const tag = Buffer.from('LIST\x10\0\0\0INFOINAM\x04\0\0\0Name', 'latin1');
      const file = Buffer.concat([fs.readFileSync(rf64).subarray(0, dataStart), tag]);
      file.writeBigUInt64LE(BigInt(file.length - 8), ds64.riffSize);
      file.writeBigUInt64LE(0n, ds64.dataSize);
      const { common, format } = await mm.parseBuffer(file);
      expect(common.title).toBe('Name');
      expect(format.duration).toBeUndefined();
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
      expect(common.title).toBe('Name');
      expect(format.duration).toBe(1);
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
      expect(format.duration).toBe(1);
      expect(quality.warnings).toContainEqual({ message: 'Data chunk size exceeds file size' });
    });

    it('takes the size of the data from ds64 when the size of the file is not set', async () => {
      const file = fs.readFileSync(rf64);
      const tag = Buffer.from('LIST\x10\0\0\0INFOINAM\x04\0\0\0Name', 'latin1');
      file.writeBigUInt64LE(0n, ds64.riffSize);
      const stream = Readable.from([Buffer.concat([file, tag])], { objectMode: false });
      const { common, format } = await mm.parseStream(stream, 'audio/wav');
      expect(format.duration).toBe(1);
      expect(common.title).toBe('Name');
    });

    it('skips a ds64 chunk of any size in a RIFF file', async () => {
      const file = fs.readFileSync(path.join(wavSamples, 'pcm16-fact.wav'));
      const { format } = await mm.parseBuffer(file);
      const chunk = Buffer.from('ds64\x10\0\0\0'.padEnd(24, '\0'), 'latin1');
      const data = Buffer.concat([file.subarray(0, 12), chunk, file.subarray(12)]);
      data.writeUInt32LE(data.length - 8, 4);
      const parsed = await mm.parseBuffer(data);
      expect(parsed.format.duration).toBe(format.duration);
      expect(parsed.quality.warnings).toStrictEqual([]);
    });

    it('ignores a ds64 chunk in a RIFF file', async () => {
      const file = fs.readFileSync(rf64);
      file.write('RIFF');
      file.writeUInt32LE(file.length - 8, 4);
      // Twice the size, which would be used if it were read
      file.writeBigUInt64LE(BigInt(2 * (file.length - dataStart)), ds64.dataSize);
      const { format, quality } = await mm.parseBuffer(file);
      expect(format.duration).toBe(1);
      expect(quality.warnings).toContainEqual({ message: 'Data chunk size exceeds file size' });
    });

    it('reads a size beyond 32 bits', async () => {
      const file = fs.readFileSync(rf64).subarray(0, dataStart);
      const dataSize = 16000 * 400_000;
      file.writeBigUInt64LE(BigInt(dataSize + dataStart - 8), ds64.riffSize);
      file.writeBigUInt64LE(BigInt(dataSize), ds64.dataSize);
      const { format } = await mm.parseStream(Readable.from([file], { objectMode: false }), 'audio/wav');
      expect(format.numberOfSamples).toBe(3_200_000_000);
      expect(format.duration).toBe(400_000);
    });

    it('reads a file without the sizes, as written to a stream', async () => {
      const file = fs.readFileSync(rf64);
      file.fill(0, ds64.riffSize, ds64.sampleCount + 8);
      const { format } = await mm.parseBuffer(file);
      expect(format.duration).toBe(1);
    });

    it('takes the number of samples of compressed audio from ds64', async () => {
      const { format } = await mm.parseFile(path.join(wavSamples, 'rf64-adpcm.wav'));
      expect(format.audioCodec?.name).toBe('adpcm_ms');
      expect(format.numberOfSamples).toBe(800);
      expect(format.duration).toBe(0.1);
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
    expect(exif.IART, 'exif.IART').toStrictEqual(['Beth Hart & Joe Bonamassa']);
    expect(exif.ICRD, 'exif.ICRD').toStrictEqual(['2011']);
    expect(exif.INAM, 'exif.INAM').toStrictEqual(["Sinner's Prayer"]);
    expect(exif.IPRD, 'exif.IPRD').toStrictEqual(["Don't Explain"]);
    expect(exif.ITRK, 'exif.ITRK').toStrictEqual(['1/10']);
  }

  /**
   * Looks like RIFF/WAV not fully supported yet in MusicBrainz Picard: https://tickets.metabrainz.org/browse/PICARD-653?jql=text%20~%20%22RIFF%22.
   * This file has been fixed with Mp3Tag to have a valid ID3v2.3 tag
   */
  it('parses LIST-INFO (EXIF)', async () => {
    const filename = "wav/MusicBrainz - Beth Hart - Sinner's Prayer [id3v2.3].wav";
    const filePath = path.join(samplePath, filename);

    function checkFormat(format: IFormat) {
      expect(format.container, 'format.container').toStrictEqual('WAVE');
      expect(format.audioCodec?.name, 'format.audioCodec.name').toStrictEqual('pcm_s16le');
      expect(format.lossless).toBe(true);
      expect(format.tagTypes, "format.tagTypes = ['exif', 'ID3v2.3']").to.have.members(['exif', 'ID3v2.3']);
      expect(format.sampleRate, 'format.sampleRate = 44.1 kHz').toBe(44100);
      expect(format.bitsPerSample, 'format.bitsPerSample = 16 bits').toBe(16);
      expect(format.bitrate, 'format.bitrate = 1411200 bits/s').toBe(1411200);
      expect(format.numberOfChannels, 'format.numberOfChannels = 2 channels').toBe(2);
      expect(format.numberOfSamples, 'format.numberOfSamples = 93624').toBe(93624);
      expect(format.duration, 'format.duration = ~2.123 seconds (checked with Adobe Audition)').toBe(
        2.1229931972789116
      );
      expect(format.hasAudio, 'format.hasAudio').toBe(true);
      expect(format.hasVideo, 'format.hasVideo').toBe(false);
    }

    // Parse wma/asf file
    const metadata = await mm.parseFile(filePath);
    // Check wma format
    checkFormat(metadata.format);
    // Check native tags
    checkExifTags(mm.orderTags(metadata.native.exif));
  });

  // Issue https://github.com/Borewit/music-metadata/issues/75
  it('handles complex nested chunk structures', async () => {
    const filePath = path.join(samplePath, 'wav/issue_75.wav');

    const metadata = await mm.parseFile(filePath);
    expect(metadata.format.container, 'format.container').toStrictEqual('WAVE');
    expect(metadata.format.audioCodec?.name, 'format.audioCodec.name').toStrictEqual('pcm_s16le');
    expect(metadata.common.recordingDate, 'common.recordingDate').toBe('2017-01-16');
    expect(metadata.common.date, 'common.date').toBeUndefined();
  });

  it('maps RIFF tags to common', async () => {
    // Metadata edited with Adobe Audition CC 2018.1
    const filePath = path.join(samplePath, 'wav/riff_adobe_audition.wav');

    const metadata = await mm.parseFile(filePath);
    const format = metadata.format;
    expect(format.lossless).toBe(true);
    expect(format.container, 'format.container').toStrictEqual('WAVE');
    expect(format.audioCodec?.name, 'format.audioCodec.name').toStrictEqual('pcm_s24le');
    expect(format.bitsPerSample).toStrictEqual(24);
    expect(format.sampleRate).toStrictEqual(48000);
    expect(format.bitrate, 'format.bitrate = 2304000 bits/s').toBe(2304000);
    expect(format.numberOfSamples).toStrictEqual(13171);
    expect(format.duration, '~2.274 (checked with Adobe Audition)').toStrictEqual(0.27439583333333334);
    expect(format.tagTypes).toStrictEqual(['exif']);

    const exif = mm.orderTags(metadata.native.exif);
    expect(exif.IART, 'exif.IART: Original Artist').toStrictEqual(['Wolfgang Amadeus Mozart']);
    expect(exif.ICMS, 'exif.ICMS: Commissioned').toStrictEqual(['Louis Walker']);
    expect(exif.ICMT, 'exif.ICMT: Comments').toStrictEqual(['Comments here!']);
    expect(exif.ICOP).toStrictEqual(['Copyright 2018']);
    expect(exif.ICRD).toStrictEqual(['2018-04-26T13:26:19-05:00']);
    expect(exif.IENG, 'exif.IENG: Engineer').toStrictEqual(['Engineer']);
    expect(exif.IARL, 'exif.IARL: Archival Location').toStrictEqual(['https://github.com/borewit/music-metadata']);
    expect(exif.IGNR, 'exif.IGNR: Genre').toStrictEqual(['Blues']);
    expect(exif.IKEY, 'exif.IKEY: Keywords').toStrictEqual(['neat; cool; riff; tags']);
    expect(exif.IMED, 'exif.IMED: Original Medium').toStrictEqual(['CD']);
    expect(exif.INAM, 'exif.INAM: Display Title').toStrictEqual(['The Magic Flute']);
    expect(exif.IPRD, 'exif.IPRD: Product').toStrictEqual(['La clemenzo di Tito']);
    expect(exif.ISBJ, 'exif.ISBJ: Subject').toStrictEqual(['An opera in two acts']);
    expect(exif.ISFT).toStrictEqual(['Adobe Audition CC 2018.1 (Macintosh)']);
    expect(exif.ISRC, 'exif.ISRC Source Supplier').toStrictEqual(['Foo Bar']);
    expect(exif.ITCH, 'exif.ITCH: Technician').toStrictEqual(['Technician']);

    const common = metadata.common;
    expect(common.artist).toBe('Wolfgang Amadeus Mozart');
    expect(common.artists, 'a display credit is not an artist list').toBeUndefined();
    expect(common.title).toStrictEqual('The Magic Flute');
    expect(common.album).toStrictEqual('La clemenzo di Tito');
    expect(common.date).toStrictEqual('2018-04-26T13:26:19-05:00');
    expect(common.year).toStrictEqual(2018);
    expect(common.encodedBy).toStrictEqual('Adobe Audition CC 2018.1 (Macintosh)');
    expect(common.comments).toStrictEqual([{ text: 'Comments here!' }]);
    expect(common.genres).toStrictEqual(['Blues']);
    expect(common.engineers).toStrictEqual(['Engineer']);
    expect(common.technicians).toStrictEqual(['Technician']);
    expect(common.media).toStrictEqual('CD');
  });

  it('handles an odd chunk & padding', async () => {
    const filePath = path.join(samplePath, 'wav/issue-161.wav');

    const metadata = await mm.parseFile(filePath, { duration: true });
    const format = metadata.format;
    expect(format.container, 'format.container').toBe('WAVE');
    expect(format.audioCodec?.name, 'format.audioCodec.name').toBe('pcm_s24le');
    expect(format.lossless).toBe(true);
    expect(format.sampleRate).toBe(48000);
    expect(format.bitsPerSample).toBe(24);
    expect(format.bitrate, 'format.bitrate = 2304000 bits/s').toBe(2304000);
    expect(format.numberOfSamples).toBe(363448);
    expect(metadata.format.duration!, "file's duration").toBe(format.numberOfSamples! / format.sampleRate!);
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
        it(`${name} (${parser.description})`, async () => {
          const { common, native, format } = await parser.parse(
            path.join(wavSamples, `info-copyright-${name}.wav`),
            'audio/wav'
          );
          expect(common.copyright).toBe(copyright);
          expect(common.title).toBe('After copyright');
          expect(format.numberOfSamples).toBe(800);
          expect(format.duration).toBe(0.1);
          const exif = mm.orderTags(native.exif);
          expect(exif.ICOP).toStrictEqual(name === 'repeated' ? ['First copyright', infoCopyright] : [infoCopyright]);
          expect(exif.ISRC, 'RIFF source is preserved even when it resembles a recording code').toStrictEqual([
            'USXYZ2600002'
          ]);
          if (name === 'id3-first' || name === 'info-first') {
            const id3 = mm.orderTags(native['ID3v2.3']);
            expect(id3.TCOP).toStrictEqual(['© 2026 ID3']);
            expect(id3.TSRC).toStrictEqual(['USABC2600001']);
            expect(common.isrcs).toStrictEqual(['USABC2600001']);
          } else {
            expect(common.isrcs, 'RIFF source/supplier is not a recording identifier').toBeUndefined();
          }
        });
      }
    }
    for (const [name, copyright] of [
      ['wav/riff_adobe_audition.wav', 'Copyright 2018'],
      ['wav/issue-161.wav', '2018']
    ]) {
      for (const parser of Parsers) {
        it(`maps existing ${name} (${parser.description})`, async () => {
          const { common, native } = await parser.parse(path.join(samplePath, name), 'audio/wav');
          expect(common.copyright).toBe(copyright);
          expect(mm.orderTags(native.exif).ICOP).toStrictEqual([copyright]);
          expect(common.isrcs).toBeUndefined();
        });
      }
    }
    for (const parser of Parsers) {
      it(`reads a Windows-1251 copyright (${parser.description})`, async () => {
        const { common, native, quality, format } = await parser.parse(
          path.join(wavSamples, 'info-copyright-unsupported.wav'),
          'audio/wav'
        );
        expect(common.copyright).toBe('© 2026 INFO');
        expect(common.title).toBe('After copyright');
        expect(mm.orderTags(native.exif).ISRC).toStrictEqual(['USXYZ2600002']);
        expect(format.numberOfSamples).toBe(800);
        expect(quality.warnings).toStrictEqual([]);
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
        expect(common.copyright).toBe('© 2026 音楽');
        expect(closed).toBe(false);
        expect(tokenizer.position).toBeGreaterThan(0);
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
        expect.fail('Expected deferred INFO allocation error');
      } catch (error) {
        expect((error as Error).message).toContain('Pending RIFF INFO tag count exceeds entry limit');
      }
      await mm.parseBuffer(
        Buffer.concat([header, body]),
        { mimeType: 'audio/wav' },
        { maxMemoryAllocation: 512, maxMetadataEntries: 2 }
      );
    });

    describe('UTF-8 text without a CSET chunk', () => {
      /** The sample with its title, "Mötley" in ISO 8859-1 and a padding byte, replaced by the same length in UTF-8 */
      function withUtf8Title(file: string, title = 'Mötley\0'): Buffer {
        const data = fs.readFileSync(path.join(wavSamples, file));
        const tag = data.indexOf('INAM');
        data.writeUInt32LE(8, tag + 4);
        data.write(title, tag + 8, 8, 'utf8');
        return data;
      }

      it('is read as UTF-8, as FFmpeg writes it', async () => {
        const { common, quality } = await mm.parseBuffer(withUtf8Title('cest_latin1-default.wav'), 'audio/wav');
        expect(common.title).toBe('Mötley');
        expect(common.artist, 'the artist, in ISO 8859-1').toBe('Björk');
        expect(quality.warnings).toStrictEqual([
          { message: 'RIFF INFO tags without a CSET chunk are read as UTF-8, not as ISO 8859-1' }
        ]);
      });

      it('is read as UTF-8 for text outside ISO 8859-1', async () => {
        const { common } = await mm.parseBuffer(withUtf8Title('cest_latin1-default.wav', '東京\0\0'), 'audio/wav');
        expect(common.title).toBe('東京');
      });

      it('is read as ISO 8859-1 when a CSET chunk says so', async () => {
        const { common, quality } = await mm.parseBuffer(withUtf8Title('cest_latin1-zero.wav'), 'audio/wav');
        expect(common.title).toBe('MÃ¶tley');
        expect(quality.warnings).toStrictEqual([]);
      });
    });

    for (const sample of samples) {
      describe(sample.file, () => {
        for (const parser of Parsers) {
          it(parser.description, async () => {
            const metadata = await parser.parse(path.join(wavSamples, sample.file), 'audio/wav');
            expect(metadata.common.title).toBe(sample.title);
            expect(metadata.common.artist).toBe('Björk');
            const native = mm.orderTags(metadata.native.exif);
            expect(native.INAM).toStrictEqual([sample.title]);
            expect(native.IART).toStrictEqual(['Björk']);
            expect(metadata.format.sampleRate).toBe(8000);
            expect(metadata.format.numberOfSamples).toBe(800);
            expect(metadata.format.duration).toBe(0.1);
            expect(metadata.quality.warnings.some(warning => warning.message.includes('CSET'))).toBe(false);
          });
        }
      });
    }

    describe('single-byte Windows code pages', () => {
      /** The Windows-1251 sample, with another code page and title */
      async function withCodePage(codePage: number, title: number[]): Promise<Uint8Array> {
        const file = await fs.promises.readFile(path.join(wavSamples, 'cest_unsupported1251.wav'));
        file.writeUInt16LE(codePage, file.indexOf('CSET') + 8);
        file.set([...title, ...new Array<number>(6 - title.length).fill(0)], file.indexOf('INAM') + 8);
        return file;
      }

      it('reads the Windows-1251 sample', async () => {
        const { common, quality } = await mm.parseFile(path.join(wavSamples, 'cest_unsupported1251.wav'));
        expect(common.title).toBe('Музыка');
        expect(common.artist).toBe('Артист');
        expect(quality.warnings).toStrictEqual([]);
      });

      it.each([
        [874, 0xa1, 'ก'],
        [1250, 0xe8, 'č'],
        [1251, 0xc6, 'Ж'],
        [1253, 0xe1, 'α'],
        [1254, 0xfd, 'ı'],
        [1255, 0xe0, 'א'],
        [1256, 0xc7, 'ا'],
        [1257, 0xe0, 'ą'],
        [1258, 0xf0, 'đ']
      ])('decodes code page %i', async (codePage, byte, character) => {
        const { common, quality } = await mm.parseBuffer(await withCodePage(codePage, [0x41, byte]), 'audio/wav');
        expect(common.title).toBe(`A${character}`);
        expect(quality.warnings).toStrictEqual([]);
      });

      it('warns and omits INFO values for an unsupported code page', async () => {
        // Shift JIS
        const metadata = await mm.parseBuffer(await withCodePage(932, [0x41]), 'audio/wav');
        expect(metadata.common.title).toBeUndefined();
        expect(metadata.native.exif).toBeUndefined();
        expect(metadata.quality.warnings).toStrictEqual([
          { message: 'Unsupported RIFF CSET code page: 932; LIST/INFO tags will be omitted' }
        ]);
        expect(metadata.format.numberOfSamples).toBe(800);
        expect(metadata.format.duration).toBe(0.1);
      });
    });

    it('rejects a CSET chunk declaring fewer than 8 bytes', async () => {
      try {
        await mm.parseFile(path.join(wavSamples, 'cest_truncated-cset.wav'));
        expect.fail('Expected an invalid CSET error');
      } catch (error) {
        expect(error).toBeInstanceOf(mm.UnexpectedFileContentError);
        expect((error as Error).message).toMatch(/CSET chunk must contain at least 8 bytes/);
      }
    });

    it('tolerates a truncated CSET payload', async () => {
      const riff = Buffer.concat([
        Buffer.from('RIFF', 'ascii'),
        Buffer.from([20, 0, 0, 0]), // Declared RIFF size includes the complete CSET payload.
        Buffer.from('WAVECSET', 'ascii'),
        Buffer.from([8, 0, 0, 0, 0xe4, 0x04])
      ]);
      // Only two of the eight declared CSET bytes are present. The parser tolerates EOF.
      const metadata = await mm.parseBuffer(riff, { mimeType: 'audio/wav' });
      expect(metadata.format.container).toBe('WAVE');
      expect(metadata.native.exif).toBeUndefined();
    });
  });

  describe('non-PCM', () => {
    it('parses Microsoft 4-bit ADPCM encoded', async () => {
      const filePath = path.join(samplePath, 'wav/issue-92.wav');

      const metadata = await mm.parseFile(filePath, { duration: true });
      const format = metadata.format;
      expect(format.container, 'format.container').toBe('WAVE');
      expect(format.audioCodec?.name, 'format.audioCodec.name').toBe('adpcm_ms');
      expect(format.lossless).toBe(false);
      expect(format.sampleRate).toBe(22050);
      expect(format.bitrate, 'format.bitrate = 89240 bits/s').toBe(89240);
      expect(format.bitsPerSample).toBe(4);
      expect(format.numberOfSamples).toBe(4660260);
      expect(metadata.format.duration!, "file's duration is 3'31\"").toBe(format.numberOfSamples! / format.sampleRate!);
    });

    it.each([
      ['0x0161', 'wmav2', false],
      ['0x0163', 'wmalossless', true],
      ['0x7fff', undefined, false]
    ])('reads format tag %s', async (formatTag, codec, lossless) => {
      const buffer = fs.readFileSync(path.join(wavSamples, 'alaw.wav'));
      buffer.writeUInt16LE(Number(formatTag), buffer.indexOf('fmt ') + 8);
      const { format } = await mm.parseBuffer(buffer, 'audio/wav');
      expect(format.audioCodec?.name, 'format.audioCodec.name').toBe(codec);
      expect(format.audioCodec?.id, 'format.audioCodec.id').toBe(formatTag);
      expect(format.trackInfo[0].codec?.id, 'track.codec.id').toBe(formatTag);
      expect(format.lossless).toBe(lossless);
    });

    it('parses A-law encoded (wFormatTag=0x0006)', async () => {
      const filePath = path.join(wavSamples, 'alaw.wav');
      const { format } = await mm.parseFile(filePath);
      expect(format.container, 'format.container').toBe('WAVE');
      expect(format.audioCodec?.name, 'format.audioCodec.name').toBe('pcm_alaw');
      expect(format.lossless).toBe(false);
      expect(format.sampleRate).toBe(44100);
      expect(format.numberOfChannels).toBe(2);
      expect(format.bitsPerSample).toBe(8);
      expect(format.bitrate, 'format.bitrate = 705600 bits/s').toBe(705600);
    });

    it('parses μ-law encoded (wFormatTag=0x0007)', async () => {
      const filePath = path.join(wavSamples, 'mulaw.wav');
      const { format } = await mm.parseFile(filePath);
      expect(format.container, 'format.container').toBe('WAVE');
      expect(format.audioCodec?.name, 'format.audioCodec.name').toBe('pcm_mulaw');
      expect(format.lossless).toBe(false);
      expect(format.sampleRate).toBe(44100);
      expect(format.numberOfChannels).toBe(2);
      expect(format.bitsPerSample).toBe(8);
      expect(format.bitrate, 'format.bitrate = 705600 bits/s').toBe(705600);
    });

    it('parses IMA/DVI ADPCM encoded (wFormatTag=0x0011)', async () => {
      const filePath = path.join(wavSamples, 'dvi_adpcm.wav');
      const { format } = await mm.parseFile(filePath);
      expect(format.container, 'format.container').toBe('WAVE');
      expect(format.audioCodec?.name, 'format.audioCodec.name').toBe('adpcm_ima_wav');
      expect(format.lossless).toBe(false);
      expect(format.sampleRate).toBe(44100);
      expect(format.numberOfChannels).toBe(2);
      expect(format.bitsPerSample).toBe(4);
      expect(format.bitrate, 'format.bitrate = 128000 bits/s').toBe(128000);
    });

    it('parses GSM 06.10 encoded (wFormatTag=0x0031)', async () => {
      const filePath = path.join(wavSamples, 'gsm610.wav');
      const { format } = await mm.parseFile(filePath);
      expect(format.container, 'format.container').toBe('WAVE');
      expect(format.audioCodec?.name, 'format.audioCodec.name').toBe('gsm_ms');
      expect(format.lossless).toBe(false);
      expect(format.sampleRate).toBe(8000);
      expect(format.numberOfChannels).toBe(1);
      expect(format.bitrate, 'format.bitrate = 13000 bits/s').toBe(13000);
    });

    /**
     * FFmpeg's libmp3lame in WAV container leaves nAvgBytesPerSec=0;
     * the parser falls back to dataSize × 8 / duration
     */
    it('parses MPEG Layer 3 encoded (wFormatTag=0x0055)', async () => {
      const filePath = path.join(wavSamples, 'mpeglayer3.wav');
      const { format } = await mm.parseFile(filePath);
      expect(format.container, 'format.container').toBe('WAVE');
      expect(format.audioCodec?.name, 'format.audioCodec.name').toBe('mp3');
      expect(format.lossless).toBe(false);
      expect(format.sampleRate).toBe(44100);
      expect(format.numberOfChannels).toBe(2);
      expect(format.bitrate ?? 0, 'format.bitrate ≈ 128000 bits/s').closeTo(128000, 10000);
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

    it('resolves 24-bit PCM from the SubFormat GUID', async () => {
      const { format } = await mm.parseFile(path.join(wavSamples, 'pcm24-extensible.wav'));
      expect(format.container, 'format.container').toBe('WAVE');
      expect(format.audioCodec?.name, 'format.audioCodec.name').toBe('pcm_s24le');
      expect(format.lossless).toBe(true);
      expect(format.bitsPerSample).toBe(24);
      expect(format.sampleRate).toBe(8000);
      expect(format.numberOfChannels).toBe(1);
      expect(format.numberOfSamples).toBe(800);
      expect(format.duration).toBe(0.1);
    });

    it('uses wValidBitsPerSample for extensible PCM bit depth', async () => {
      const { format } = await mm.parseFile(path.join(wavSamples, 'pcm20-in24-extensible.wav'));
      expect(format.audioCodec?.name, 'format.audioCodec.name').toBe('pcm_s24le');
      expect(format.lossless).toBe(true);
      expect(format.bitsPerSample).toBe(20);
    });

    it('keeps the container bit depth when wValidBitsPerSample is zero', async () => {
      const { format } = await mm.parseBuffer(createExtensibleWave(22, true, 0, 24), { mimeType: 'audio/wav' });
      expect(format.bitsPerSample).toBe(24);
    });

    it('keeps the container bit depth when wValidBitsPerSample exceeds it', async () => {
      const { format } = await mm.parseBuffer(createExtensibleWave(22, true, 32, 24), { mimeType: 'audio/wav' });
      expect(format.bitsPerSample).toBe(24);
    });

    it('resolves IEEE float from the SubFormat GUID', async () => {
      const { format } = await mm.parseFile(path.join(wavSamples, 'f32-extensible.wav'));
      expect(format.audioCodec?.name, 'format.audioCodec.name').toBe('pcm_f32le');
      expect(format.lossless).toBe(true);
      expect(format.bitsPerSample).toBe(32);
      expect(format.numberOfSamples).toBe(800);
      expect(format.duration).toBe(0.1);
    });

    it('resolves a lossy SubFormat GUID', async () => {
      const { format } = await mm.parseFile(path.join(wavSamples, 'alaw-extensible.wav'));
      expect(format.audioCodec?.name, 'format.audioCodec.name').toBe('pcm_alaw');
      expect(format.lossless).toBe(false);
    });

    it('falls back when cbSize is too small for a SubFormat GUID', async () => {
      const { format } = await mm.parseBuffer(createExtensibleWave(0, true), { mimeType: 'audio/wav' });
      expect(format.audioCodec?.name, 'format.audioCodec.name').toBeUndefined();
      expect(format.audioCodec?.id, 'format.audioCodec.id').toBe('0xfffe');
      expect(format.lossless).toBe(false);
    });

    it('falls back for a non-standard SubFormat GUID', async () => {
      const { format } = await mm.parseBuffer(createExtensibleWave(22, false), { mimeType: 'audio/wav' });
      expect(format.audioCodec?.name, 'format.audioCodec.name').toBeUndefined();
      expect(format.audioCodec?.id, 'format.audioCodec.id').toBe('0xfffe');
      expect(format.lossless).toBe(false);
    });
  });

  describe('fact chunk', () => {
    it('does not mark uncompressed IEEE float lossy', async () => {
      const { format } = await mm.parseFile(path.join(wavSamples, 'f32-fact.wav'));
      expect(format.audioCodec?.name, 'format.audioCodec.name').toBe('pcm_f32le');
      expect(format.lossless).toBe(true);
      expect(format.numberOfSamples, 'numberOfSamples from fact chunk').toBe(800);
      expect(format.duration).toBe(0.1);
    });

    it('does not mark PCM lossy', async () => {
      const { format } = await mm.parseFile(path.join(wavSamples, 'pcm16-fact.wav'));
      expect(format.audioCodec?.name, 'format.audioCodec.name').toBe('pcm_s16le');
      expect(format.lossless).toBe(true);
      expect(format.numberOfSamples, 'numberOfSamples from fact chunk').toBe(800);
    });
  });

  describe('FLAC in WAVE', () => {
    it('reports FLAC as lossless', async () => {
      const { format } = await mm.parseFile(path.join(wavSamples, 'flac-in-wav.wav'));
      expect(format.container, 'format.container').toBe('WAVE');
      expect(format.audioCodec?.name, 'format.audioCodec.name').toBe('flac');
      expect(format.lossless).toBe(true);
      expect(format.bitsPerSample).toBe(16);
      expect(format.numberOfSamples, 'numberOfSamples from fact chunk').toBe(800);
    });
  });

  it('does not claim losslessness without a fmt chunk', async () => {
    const data = Buffer.alloc(6);
    const riff = Buffer.alloc(12 + 8 + data.length);
    riff.write('RIFF', 0);
    riff.writeUInt32LE(riff.length - 8, 4);
    riff.write('WAVE', 8);
    riff.write('data', 12);
    riff.writeUInt32LE(data.length, 16);
    data.copy(riff, 20);

    const { format } = await mm.parseBuffer(riff, { mimeType: 'audio/wav' });
    expect(format.container).toBe('WAVE');
    expect(format.lossless).toBeUndefined();
  });

  // https://github.com/Borewit/music-metadata/issues/707
  it('handles a missing chunk-size', async () => {
    const filePath = path.join(wavSamples, 'ffmpeg-missing-chunksize.wav');

    const { format } = await mm.parseFile(filePath);

    expect(format.container, 'format.container').toBe('WAVE');
    expect(format.audioCodec?.name, 'format.audioCodec.name').toBe('pcm_s16le');
    expect(format.duration, 'format.duration').toBe(27648 / 44100);
    expect(format.sampleRate, 'format.sampleRate').toBe(44100);
    expect(format.bitrate, 'format.bitrate = 1411200 bits/s').toBe(1411200);
  });

  it('handles an odd list-type ID in a LIST chunk', async () => {
    const filePath = path.join(wavSamples, 'odd-list-type.wav');

    const { format } = await mm.parseFile(filePath);

    expect(format.container, 'format.container').toBe('WAVE');
    expect(format.audioCodec?.name, 'format.audioCodec.name').toBe('pcm_s24le');
    expect(format.sampleRate, 'format.sampleRate').toBe(44100);
    expect(format.bitrate, 'format.bitrate = 2116800 bits/s').toBe(2116800);
    expect(format.duration!, 'format.duration').closeTo(3 / 44100, 1 / 20000);
  });

  // https://github.com/Borewit/music-metadata/issues/819
  it('gives the duration despite a wrong chunk size', async () => {
    const filePath = path.join(wavSamples, 'issue-819.wav');

    const { format } = await mm.parseFile(filePath);

    expect(format.container).toBe('WAVE');
    expect(format.audioCodec?.name).toBe('pcm_s16le');
    expect(format.bitrate, 'format.bitrate = 256000 bits/s').toBe(256000);
    // assert.strictEqual(format.numberOfSamples, 2158080, 'format.numberOfSamples');
    expect(format.duration!, 'format.duration').closeTo(2478 / 16000, 5 / 1000);
  });

  // https://github.com/Borewit/music-metadata/issues/1163
  it('supports a chunk size larger than the BWF extension', async () => {
    // const filePath = path.join(wavSamples, 'unreadable-tags.wav');
    const filePath = path.join(wavSamples, 'issue-1163.bwf');
    const { format, common, native } = await mm.parseFile(filePath);

    expect(format.container, 'format.container').toBe('WAVE');
    expect(format.audioCodec?.name, 'format.audioCodec.name').toBe('pcm_s24le');

    expect(common.artist, 'common.artists').toBe('Some Composer');
    expect(common.title, 'common.title').toBe('Title Redacted');
    expect(common.trackNumber, 'common.track').toStrictEqual(1);

    const exif = mm.orderTags(native.exif);
    expect(exif['bext.originator'], 'BWF: exif.bext.originator').toStrictEqual(['Pro Tools']);
  });

  // https://github.com/Borewit/music-metadata/pull/1572
  it("maps 'IPRT' RIFF Tag to common", async () => {
    const filePath = path.join(wavSamples, 'riff-iprt-tag.wav');
    const { common } = await mm.parseFile(filePath);

    expect(common.trackNumber, 'common.trackNumber').toBe(1);
    expect(common.trackTotal, 'common.trackTotal').toBe(2);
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
          expect(format.numberOfSamples).toBe(4);
          expect(quality.warnings).toHaveLength(0);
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
          expect(format.numberOfSamples).toBe(4);
          expect(common.title).toBeUndefined();
          expect(tokenizer.position).toBe(data.length);
        } finally {
          await tokenizer.close();
        }
      });

      it(`preserves duration recovery and warnings for an oversized audio chunk (${source})`, async () => {
        const tokenizer = await tokenize(wave(chunk('data', Buffer.alloc(8), 16)));
        try {
          const { format, quality } = await mm.parseFromTokenizer(tokenizer);
          expect(quality.warnings).toEqual(expect.arrayContaining([{ message: 'Data chunk size exceeds file size' }]));
          if (source !== 'stream') {
            expect(format.numberOfSamples).toBe(4);
            expect(format.duration).toBe(4 / 8000);
            expect(quality.warnings).toEqual(
              expect.arrayContaining([{ message: 'data chunk length exceeding file length' }])
            );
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
          expect(format.numberOfSamples).toBe(4);
          expect(common.title).toBe('After');
          expect(quality.warnings).toEqual(
            expect.arrayContaining([
              { message: 'Ignore chunk: RIFF/\0\0\0\0' },
              { message: 'Ignore 254 more empty chunks: RIFF/\0\0\0\0' }
            ])
          );
          expect(reads, 'reads').toBeLessThan(40);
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
        expect(metadata.format.numberOfSamples).toBe(4);
        expect(metadata.format.sampleRate).toBe(8000);
        return { ...metadata, warnings: metadata.quality.warnings.map(({ message }) => message) };
      }

      for (const source of ['buffer', 'stream']) {
        it(`keeps the INFO tags before one which exceeds its list, and the next chunk (${source})`, async () => {
          const list = info(
            chunk('INAM', Buffer.from('Title\0')),
            chunk('ICMT', Buffer.from('Comment\0'), 0x7fffffff).subarray(0, 16)
          );
          const { common, warnings } = await parse(wave(audio, chunk('LIST', list), artist), source);
          expect(common.title).toBe('Title');
          expect(common.artist).toBe('Artist');
          expect(common.comments).toBeUndefined();
          expect(warnings).toStrictEqual(['RIFF INFO tag ICMT size exceeds remaining LIST data']);
        });

        it(`reads a last INFO tag of an odd size without its padding byte (${source})`, async () => {
          const list = info(chunk('INAM', Buffer.from('Song\0')).subarray(0, 13));
          const { common, warnings } = await parse(wave(audio, chunk('LIST', list), artist), source);
          expect(common.title).toBe('Song');
          expect(common.artist).toBe('Artist');
          expect(warnings).toHaveLength(0);
        });

        it(`skips the bytes after the last INFO tag (${source})`, async () => {
          const list = info(chunk('INAM', Buffer.from('Title\0')), Buffer.alloc(4));
          const { common, warnings } = await parse(wave(audio, chunk('LIST', list), artist), source);
          expect(common.title).toBe('Title');
          expect(common.artist).toBe('Artist');
          expect(warnings).toStrictEqual(['Ignore 4 bytes after the last RIFF INFO tag']);
        });

        it(`skips a list without a type (${source})`, async () => {
          const { common, warnings } = await parse(wave(audio, chunk('LIST', Buffer.alloc(2)), artist), source);
          expect(common.artist).toBe('Artist');
          expect(warnings).toStrictEqual(['LIST chunk is too short to hold a list type']);
        });

        it(`reads an ID3 chunk with its size in the wrong byte order (${source})`, async () => {
          const tag = chunk('ID3 ', id3);
          tag.writeUInt32BE(id3.length, 4);
          const { common, warnings } = await parse(wave(audio, artist, tag), source);
          expect(common.title).toBe('Title');
          expect(common.artist).toBe('Artist');
          expect(warnings).toContain(
            `Chunk ID3  size ${tag.readUInt32LE(4)} exceeds the ${id3.length + (id3.length & 1)} bytes available`
          );
        });

        it(`reads the chunk after a malformed ID3 tag (${source})`, async () => {
          const malformed = Buffer.from(id3);
          malformed.write('BAD');
          const { common, warnings } = await parse(wave(audio, chunk('id3 ', malformed), artist), source);
          expect(common.title).toBeUndefined();
          expect(common.artist).toBe('Artist');
          expect(warnings).toHaveLength(1);
          expect(warnings[0]).toMatch(/^Ignore malformed chunk: RIFF\/id3 : expected ID3-header/);
        });

        it(`does not read a padding byte beyond the RIFF chunk (${source})`, async () => {
          const list = chunk('LIST', info(Buffer.alloc(1))).subarray(0, 13);
          list.writeUInt32LE(400, 4);
          const riff = wave(audio, artist, list);
          // An odd size, without padding
          const size = riff.readUInt32LE(4);
          expect(size & 1).toBe(1);
          const tokenizer = await tokenize(Buffer.concat([riff.subarray(0, 8 + size), Buffer.from('next')]), source);
          try {
            const { common } = await mm.parseFromTokenizer(tokenizer);
            expect(common.artist).toBe('Artist');
            expect(tokenizer.position).toBe(8 + size);
          } finally {
            await tokenizer.close();
          }
        });

        it(`reads the chunk after an ID3 chunk which is too short for a tag (${source})`, async () => {
          const { common, warnings } = await parse(wave(audio, chunk('id3 ', Buffer.from('ID3')), artist), source);
          expect(common.artist).toBe('Artist');
          expect(warnings).toStrictEqual(['Ignore malformed chunk: RIFF/id3 : too short to hold an ID3v2 header']);
        });

        it(`reads the chunk after an ID3 tag with a field which cannot be decoded (${source})`, async () => {
          // A play counter beyond the safe integer range
          const tag = id3Tag(id3Frame('PCNT', Buffer.alloc(7, 0xff)));
          const { common, warnings } = await parse(wave(audio, chunk('id3 ', tag), artist), source);
          expect(common.artist).toBe('Artist');
          expect(warnings).toHaveLength(1);
          expect(warnings[0]).toMatch(/^Ignore malformed chunk: RIFF\/id3 : /);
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
            expect(warnings).toHaveLength(0);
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
              expect(common.artist).toBe('Artist');
              expect(native.exif.map(tag => tag.id)).toStrictEqual(['IART']);
              expect(quality.warnings).toStrictEqual([{ message: 'Data chunk size exceeds file size' }]);
              expect(tokenizer.position).toBe(riff.length);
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
        expect(common.title).toBe('Title');
        expect(common.artist).toBe('Artist');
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
        expect(common.title).toBe('After');
        expect(quality.warnings).toEqual(
          expect.arrayContaining([{ message: 'Ignore 254 more empty chunks: RIFF/\0\0\0\0' }])
        );
      });

      it('respects a smaller limit of a caller-provided tokenizer', async () => {
        const tokenizer = await fromStream(Readable.from([data], { objectMode: false }), {
          fileInfo: { mimeType: 'audio/wav' },
          maxBufferSize: 100
        });
        try {
          const { common, quality } = await mm.parseFromTokenizer(tokenizer);
          expect(common.title).toBe('After');
          expect(quality.warnings).toEqual(
            expect.arrayContaining([{ message: 'Ignore 254 more empty chunks: RIFF/\0\0\0\0' }])
          );
        } finally {
          await tokenizer.close();
        }
      });
    });
  });
});

function wave(bext: Buffer): Buffer {
  return chunk(
    'RIFF',
    Buffer.concat([
      Buffer.from('WAVE'),
      chunk('bext', bext),
      chunk('LIST', Buffer.concat([Buffer.from('INFO'), chunk('INAM', Buffer.from('Following title\0'))]))
    ])
  );
}

const fields = [
  'loudnessValue',
  'loudnessRange',
  'maxTruePeakLevel',
  'maxMomentaryLoudness',
  'maxShortTermLoudness'
] as const;

function header(version = 2, values = [-2300, 700, -100, -1800, -2000], length = 602): Buffer {
  const data = Buffer.alloc(length);
  data.writeUInt16LE(version, 346);
  if (length >= 422) {
    for (const [index, value] of values.entries()) {
      data.writeInt16LE(value, 412 + index * 2);
    }
  }
  return data;
}

describe('BWF loudness', () => {
  for (const streamed of [false, true]) {
    it(`decodes all five signed values and preserves the next chunk (stream=${streamed})`, async () => {
      const data = wave(header());
      const metadata = streamed
        ? await parseStream(Readable.from([data], { objectMode: false }), 'audio/wav')
        : await parseBuffer(data, 'audio/wav');
      const tags = Object.fromEntries(metadata.native.exif.map(tag => [tag.id, tag.value]));
      expect(fields.map(field => tags[`bext.${field}`])).toStrictEqual([-2300, 700, -100, -1800, -2000]);
      expect(metadata.common.title).toBe('Following title');
      expect(metadata.common.replayGainTrackGain).toBeUndefined();
    });
  }

  for (const version of [0, 1]) {
    it(`does not interpret reserved version ${version} bytes as loudness`, () => {
      const data = header(version);
      const result = new BroadcastAudioExtensionChunk(data.length).get(data, 0);
      for (const field of fields) {
        expect(result).not.toHaveProperty(field);
      }
    });
    it(`accepts a short historical version ${version} base header`, async () => {
      const metadata = await parseBuffer(wave(header(version, [], 348)), 'audio/wav');
      expect(metadata.common.title).toBe('Following title');
    });
  }

  for (const value of [32767, -32768, -10000, 10000]) {
    it(`omits out-of-range or unused loudness value ${value}`, () => {
      const data = header(2, new Array(5).fill(value));
      const result = new BroadcastAudioExtensionChunk(data.length).get(data, 0);
      for (const field of fields) {
        expect(result).not.toHaveProperty(field);
      }
    });
  }

  it('checks range independently and keeps valid boundary values', () => {
    const data = header(2, [-9999, -1, 9999, 0, -1]);
    const result = new BroadcastAudioExtensionChunk(data.length).get(data, 0);
    expect(result.loudnessValue).toBe(-9999);
    expect(result).not.toHaveProperty('loudnessRange');
    expect(result.maxTruePeakLevel).toBe(9999);
    expect(result.maxMomentaryLoudness).toBe(0);
    expect(result.maxShortTermLoudness).toBe(-1);
  });

  it('respects nonzero input and view offsets', () => {
    const data = Buffer.concat([Buffer.alloc(7), header(), Buffer.alloc(10)]).subarray(3);
    const result = new BroadcastAudioExtensionChunk(602).get(data, 4);
    expect(result.loudnessRange).toBe(700);
    expect(result.maxShortTermLoudness).toBe(-2000);
  });

  for (const streamed of [false, true]) {
    const parse = (data: Buffer) =>
      streamed
        ? parseStream(Readable.from([data], { objectMode: false }), 'audio/wav')
        : parseBuffer(data, 'audio/wav');

    for (const length of [0, 1, 347]) {
      it(`skips a ${length}-byte chunk and reads the next chunk (stream=${streamed})`, async () => {
        const { common, native, quality } = await parse(wave(Buffer.alloc(length, 'A')));
        expect(common.title).toBe('Following title');
        expect(native.exif.map(tag => tag.id)).toStrictEqual(['INAM']);
        expect(quality.warnings).toStrictEqual([
          { message: 'Ignore malformed chunk: RIFF/bext: too short to hold the base fields' }
        ]);
      });
    }

    for (const length of [348, 411, 412, 421]) {
      it(`reads the other fields of a ${length}-byte v2 chunk without loudness (stream=${streamed})`, async () => {
        const data = header(2, [], length);
        data.write('Originator', 256, 'ascii');
        const { common, native, quality } = await parse(wave(data));
        const tags = Object.fromEntries(native.exif.map(tag => [tag.id, tag.value]));
        expect(common.title).toBe('Following title');
        expect(tags['bext.originator']).toBe('Originator');
        expect('bext.umid' in tags).toBe(length >= 412);
        for (const field of fields) {
          expect(tags).not.toHaveProperty([`bext.${field}`]);
        }
        expect(quality.warnings).toStrictEqual([{ message: 'BWF v2 extension is missing loudness fields' }]);
      });
    }
  }
});

describe('BWF text fields', () => {
  it.each([
    ['UTF-8, as FFmpeg writes', 'Entrevista en Málaga', ['BWF text fields are read as UTF-8, not as ASCII']],
    ['ASCII', 'Interview', []]
  ])('reads text in %s', async (_encoding, text, warnings) => {
    const bext = header();
    bext.write(text, 0);
    bext.write(text, 256);
    bext.write(text, 288);
    const { native, quality } = await parseBuffer(wave(bext), 'audio/wav');
    const tags = mm.orderTags(native.exif);
    expect(tags['bext.description']).toStrictEqual([text]);
    expect(tags['bext.originator']).toStrictEqual([text]);
    expect(tags['bext.originatorReference']).toStrictEqual([text]);
    expect(quality.warnings.map(({ message }) => message)).toStrictEqual(warnings);
  });
});

describe('BWF origination date', () => {
  it.each([
    ['2017-01-16', '2017-01-16'],
    ['2017:01:16', '2017-01-16'],
    ['2017/01/16', '2017-01-16'],
    ['0000-00-00', undefined],
    ['2017-13-16', undefined],
    ['16-01-2017', undefined],
    ['', undefined]
  ])('reads %j as recording date %j', async (stored, expected) => {
    const bext = header();
    bext.write(stored, 320, 'ascii');
    const { common, native } = await parseBuffer(wave(bext), 'audio/wav');
    expect(common.recordingDate).toBe(expected);
    expect(common.date).toBeUndefined();
    expect(native.exif).toContainEqual({ id: 'bext.originationDate', value: stored });
  });
});
