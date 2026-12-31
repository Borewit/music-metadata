import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import * as strtok from 'strtok3';
import { MetadataCollector } from '../lib/common/MetadataCollector.js';
import { type ILyricsTag, LyricsContentType, TimestampFormat } from '../lib/core.js';
import type { IGeneralEncapsulatedObject } from '../lib/id3v2/FrameParser.js';
import { ID3v2Parser } from '../lib/id3v2/ID3v2Parser.js';
import type { IPicture } from '../lib/index.js';
import * as mm from '../lib/index.js';
import { samplePath } from './helpers/util.js';

describe('Extract metadata from ID3v2.3 header', () => {
  describe('recording dates', () => {
    const samples = [
      ["mp3/MusicBrainz - Beth Hart - Sinner's Prayer [id3v2.3].V2.mp3", '2011-09-27'],
      ["mp3/MusicBrainz - Beth Hart - Sinner's Prayer [id3v2.4].V2.mp3", '2011-09-27'],
      ['mp3/id3v2.3-recording-time.mp3', '2011-09-27T23:59'],
      ['mp3/id3v2.3-recording-explicit.mp3', '2020-06']
    ];
    for (const api of ['file', 'buffer', 'stream', 'web stream', 'blob', 'tokenizer']) {
      for (const [name, date] of samples) {
        it(`preserves ${date} from ${name} (${api})`, async () => {
          const filePath = path.join(samplePath, name);
          const data = await readFile(filePath);
          const blob = new Blob([data], { type: 'audio/mpeg' });
          const tokenizer = strtok.fromBuffer(data);
          let closed = false;
          tokenizer.close = async () => {
            closed = true;
          };
          const metadata = await (api === 'file'
            ? mm.parseFile(filePath)
            : api === 'buffer'
              ? mm.parseBuffer(data, 'audio/mpeg')
              : api === 'stream'
                ? mm.parseStream(Readable.from([data], { objectMode: false }), 'audio/mpeg')
                : api === 'web stream'
                  ? mm.parseWebStream(blob.stream(), 'audio/mpeg')
                  : api === 'blob'
                    ? mm.parseBlob(blob)
                    : mm.parseFromTokenizer(tokenizer));
          expect(metadata.common.date).toBe(date);
          expect(metadata.common.year).toBe(Number(date.slice(0, 4)));
          if (name.includes('recording-')) {
            expect(metadata.native['ID3v2.3'].length).toBe(name.includes('explicit') ? 4 : 3);
            expect(metadata.nativeTyped['ID3v2.3'].TYER).toStrictEqual(['2011']);
          }
          if (api === 'tokenizer') {
            expect(closed, 'caller retains tokenizer ownership').toBe(false);
            expect(tokenizer.position).toBeGreaterThanOrEqual(10);
          }
        });
      }
    }

    const cases: [string, [string, string][], string | undefined][] = [
      ['year only', [['TYER', '2011']], '2011'],
      [
        'empty trailing Discogs date',
        [
          ['TXXX', 'DISCOGS_RELEASED\0' + '2011-09-27'],
          ['TXXX', 'DISCOGS_RELEASED\0'],
          ['TYER', '2011']
        ],
        '2011-09-27'
      ],
      [
        'empty explicit',
        [
          ['TDRC', ''],
          ['TYER', '2011']
        ],
        '2011'
      ],
      [
        'undecodable explicit with year',
        [
          ['TDRC', 'invalid'],
          ['TYER', '2011']
        ],
        '2011'
      ],
      [
        'undecodable explicit with alias',
        [
          ['TDRC', 'invalid'],
          ['TDRV', '2020-06']
        ],
        '2020-06'
      ],
      [
        'Discogs date',
        [
          ['TXXX', 'DISCOGS_RELEASED\0' + '2011-09-27'],
          ['TYER', '2011']
        ],
        '2011-09-27'
      ],
      [
        'date before year',
        [
          ['TDAT', '2709'],
          ['TYER', '2011']
        ],
        '2011-09-27'
      ],
      [
        'time without date',
        [
          ['TYER', '2011'],
          ['TIME', '1234']
        ],
        '2011'
      ],
      [
        'missing year',
        [
          ['TDAT', '2709'],
          ['TIME', '1234']
        ],
        undefined
      ],
      [
        'short year',
        [
          ['TYER', '201'],
          ['TDAT', '2709']
        ],
        undefined
      ],
      [
        'nonnumeric year',
        [
          ['TYER', '201x'],
          ['TDAT', '2709']
        ],
        undefined
      ],
      [
        'leap day',
        [
          ['TYER', '2024'],
          ['TDAT', '2902'],
          ['TIME', '0000']
        ],
        '2024-02-29T00:00'
      ],
      [
        'leap century',
        [
          ['TYER', '2000'],
          ['TDAT', '2902']
        ],
        '2000-02-29'
      ],
      [
        'nonleap century',
        [
          ['TYER', '1900'],
          ['TDAT', '2902']
        ],
        '1900'
      ],
      [
        'nonleap year',
        [
          ['TYER', '2011'],
          ['TDAT', '2902']
        ],
        '2011'
      ],
      ...['3104', '0001', '3201', '0100', '0113', '27x9', '279'].map(
        value =>
          [
            `invalid date ${value}`,
            [
              ['TYER', '2011'],
              ['TDAT', value]
            ],
            '2011'
          ] as [string, [string, string][], string]
      ),
      ...['2400', '1260', '1x00', '123'].map(
        value =>
          [
            `invalid time ${value}`,
            [
              ['TYER', '2011'],
              ['TDAT', '2709'],
              ['TIME', value]
            ],
            '2011-09-27'
          ] as [string, [string, string][], string]
      ),
      [
        'explicit last',
        [
          ['TYER', '2011'],
          ['TDAT', '2709'],
          ['TDRC', '2020']
        ],
        '2020'
      ],
      [
        'existing TDRV alias',
        [
          ['TDRV', '2020-06'],
          ['TYER', '2011']
        ],
        '2020-06'
      ]
    ];
    for (const [name, frames, date] of cases) {
      it(`retains available precision and native tags: ${name}`, async () => {
        const source = await readFile(path.join(samplePath, 'mp3/id3v2.3-recording-time.mp3'));
        const sourceSize = source.subarray(6, 10).reduce((size, byte) => (size << 7) | byte, 0);
        const body = Buffer.concat(
          frames.map(([id, value]) => {
            const text =
              name.startsWith('undecodable') && id === 'TDRC'
                ? Buffer.from([2, 0]) // Odd-length UTF-16BE retains a warning and no decoded values.
                : Buffer.from(`\0${value}`);
            const header = Buffer.alloc(10);
            header.write(id);
            header.writeUInt32BE(text.length, 4);
            return Buffer.concat([header, text]);
          })
        );
        const header = Buffer.from([73, 68, 51, 3, 0, 0, 0, 0, body.length >> 7, body.length & 127]);
        const data = Buffer.concat([header, body, source.subarray(10 + sourceSize)]);
        const { common, native, quality } = await mm.parseBuffer(data, 'audio/mpeg');
        expect(common.date).toBe(date);
        if (name.startsWith('undecodable')) {
          expect(quality.warnings[0].message).toMatch(/TDRC header has invalid string value/);
        }
        expect(native['ID3v2.3']).toStrictEqual(
          frames
            .filter(([id]) => !name.startsWith('undecodable') || id !== 'TDRC')
            .map(([id, value]) =>
              id === 'TXXX' ? { id: `TXXX:${value.split('\0')[0]}`, value: value.split('\0')[1] } : { id, value }
            )
        );
      });
    }
  });

  it('rejects a declared tag size larger than the remaining file before allocation', async () => {
    const header = Uint8Array.from([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x7f, 0x7f, 0x7f, 0x7f]);

    await expect(mm.parseBuffer(header, { mimeType: 'audio/mpeg' })).rejects.toThrowError({
      asymmetricMatch: (error: Error) =>
        error instanceof mm.UnexpectedFileContentError &&
        expect.stringContaining('ID3v2 tag size 268435455 exceeds remaining file size 0').asymmetricMatch(error.message)
    });
  });

  it('parses a raw ID3v2.3 header', async () => {
    const filePath = path.join(samplePath, "mp3/MusicBrainz - Beth Hart - Sinner's Prayer.id3v23");

    const metadata = new MetadataCollector({});

    const tokenizer = await strtok.fromFile(filePath);
    try {
      return await new ID3v2Parser(metadata, tokenizer, {}).parse().then(() => {
        expect(33).toBe(metadata.native['ID3v2.3'].length);

        const id3v23 = metadata.nativeTyped['ID3v2.3'];
        expect(id3v23.UFID, 'check if ID3v2.3-UFID is set').toBeDefined();
      });
    } finally {
      await tokenizer.close();
    }
  });

  it('parse a ID3v2.3', async () => {
    const filePath = path.join(samplePath, 'mp3/id3v2.3.mp3');

    function checkFormat(format) {
      expect(format.tagTypes, 'format.type').toStrictEqual(['ID3v2.3', 'ID3v1']);
      expect(format.duration, 'format.duration').toBe(0.7836734693877551); // FooBar says 0.732 seconds (32.727 samples)
      expect(format.sampleRate, 'format.sampleRate = 44.1 kHz').toBe(44100);
      expect(format.bitrate, 'format.bitrate = 128 kbit/sec').toBe(128000);
      expect(format.numberOfChannels, 'format.numberOfChannels 2 (stereo)').toBe(2);
      expect(format.container, 'format.container').toBe('MPEG');
      expect(format.codec, 'format.codec').toBe('MPEG 1 Layer 3');
      expect(format.tool, 'format.tool').toBe('LAME 3.98r');
      expect(format.codecProfile, 'format.codecProfile').toBe('CBR');
    }

    function checkCommon(common) {
      expect(common.title, 'common.title').toBe('Home');
      expect(common.artists, 'common.artists').toStrictEqual(['Explosions In The Sky', 'Another', 'And Another']);
      expect(common.albumArtist, 'common.albumartist').toBe('Soundtrack');
      expect(common.album, 'common.album').toBe('Friday Night Lights [Original Movie Soundtrack]');
      expect(common.year, 'common.year').toBe(2004);
      expect(common.trackNumber, 'common.track.no').toBe(5);
      expect(common.trackTotal, 'common.track.of').toBe(undefined);
      expect(common.discNumber, 'common.disk.no').toBe(1);
      expect(common.discTotal, 'common.disk.of').toBe(1);
      expect(common.genres[0], 'common.genre').toBe('Soundtrack');
      expect(common.picture[0].format, 'common.picture format').toBe('image/jpeg');
      expect(common.picture[0].data.length, 'common.picture length').toBe(80938);
    }

    function checkID3v1(id3v11: mm.ITypedNativeTagDict<mm.IID3v1NativeTagMap>) {
      expect(id3v11.title, 'id3v11.title').toStrictEqual(['Home']);
      expect(id3v11.album, 'id3v11.album').toStrictEqual(['Friday Night Lights [Original']);
      expect(id3v11.artist, 'id3v11.artist').toStrictEqual(['Explosions In The Sky/Another/']);
      expect(id3v11.genre, 'id3v11.genre').toStrictEqual(['Soundtrack']);
      expect(id3v11.track, 'id3v11.track').toStrictEqual([5]);
      expect(id3v11.year, 'id3v11.year').toStrictEqual(['2004']);
    }

    function checkID3v23(id3v23: mm.ITypedNativeTagDict<mm.IID3v23NativeTagMap>) {
      expect(id3v23.TALB, 'native: TALB').toStrictEqual(['Friday Night Lights [Original Movie Soundtrack]']);
      expect(id3v23.TPE1, 'native: TPE1').toStrictEqual(['Explosions In The Sky', 'Another', 'And Another']);
      expect(id3v23.TPE2, 'native: TPE2').toStrictEqual(['Soundtrack']);
      expect(id3v23.TCOM, 'native: TCOM').toStrictEqual(['Explosions in the Sky']);
      expect(id3v23.TPOS, 'native: TPOS').toStrictEqual(['1/1']);
      expect(id3v23.TCON, 'native: TCON').toStrictEqual(['Soundtrack']);
      expect(id3v23.TIT2, 'native: TIT2').toStrictEqual(['Home']);
      expect(id3v23.TRCK, 'native: TRCK').toStrictEqual(['5']);
      expect(id3v23.TYER, 'native: TYER').toStrictEqual(['2004']);
      expect(id3v23['TXXX:PERFORMER'], 'native: TXXX:PERFORMER').toStrictEqual(['Explosions In The Sky']);
      expect(id3v23['TXXX:PERFORMER'], 'native: TXXX:PERFORMER').toStrictEqual(['Explosions In The Sky']);

      const apic = id3v23.APIC[0] as IPicture;
      expect(apic.format, 'raw APIC format').toBe('image/jpeg');
      expect(apic.type, 'raw APIC tagTypes').toBe('Cover (front)');
      expect(apic.description, 'raw APIC description').toBe('');
      expect(apic.data.length, 'raw APIC length').toBe(80938);
    }

    const metadata = await mm.parseFile(filePath, { includePostHeaders: true, duration: true });
    checkFormat(metadata.format);
    checkCommon(metadata.common);
    checkID3v1(metadata.nativeTyped.ID3v1);
    checkID3v23(metadata.nativeTyped['ID3v2.3']);
  });

  describe('corrupt header / tags', () => {
    it("decodes corrupt ID3v2.3 header: 'Strawberry'", async () => {
      /**
       * Kept 25 frames from original MP3; concatenated copied last 128 bytes to restore ID3v1.0 header
       */
      const filePath = path.join(samplePath, 'mp3/04-Strawberry.mp3');

      function checkFormat(format: mm.IFormat) {
        expect(format.duration, 'format.duration').toBe(247.84979591836733);
        expect(format.tagTypes, 'format.tagTypes').toStrictEqual(['ID3v2.3']);
        expect(format.container, 'format.container').toBe('MPEG');
        expect(format.codec, 'format.codec').toBe('MPEG 1 Layer 3');
        expect(format.lossless, 'format.lossless').toBe(false);
        expect(format.sampleRate, 'format.sampleRate = 44.1 kHz').toBe(44100);
        expect(format.bitrate, 'format.bitrate = 128 bit/sec').toBe(128000);
        expect(format.numberOfChannels, 'format.numberOfChannels 2 (stereo)').toBe(2);
      }

      function checkCommon(common: mm.ICommonTagsResult) {
        expect(common.title, 'common.title').toBe('Strawberry');
        expect(common.artist, 'common.artist').toBe('Union Youth');
        expect(common.album, 'common.album').toBe('The Royal Gene');
        expect(common.albumArtist, 'common.albumartist').toBe(undefined);
        expect(common.year, 'common.year').toBe(2002);
        expect(common.trackNumber, 'common.track = 4/?').toStrictEqual(4);
        expect(common.trackTotal, 'common.track.of = null').toBeUndefined();
        expect(common.genres, 'common.genre').toStrictEqual(['Alternative']);
        expect(common.comments, 'common.comment').toBeUndefined();
      }

      const result = await mm.parseFile(filePath);
      checkFormat(result.format);
      checkCommon(result.common);
    });

    it('decodes PeakValue without data', async () => {
      const filePath = path.join(samplePath, 'mp3/issue_56.mp3');

      const metadata = await mm.parseFile(filePath, { includePostHeaders: true, duration: true });
      expect(metadata.format.tagTypes, 'format.tagTypes').toStrictEqual(['ID3v2.3', 'APEv2', 'ID3v1']); // ToDo: has hale APEv2 tag header
    });

    /**
     * In ID3v2.3 the frame format flag byte uses `%ijk00000`; bits 0-4 are reserved.
     * They must not be interpreted as the ID3v2.4 `unsynchronisation` (bit 1) and
     * `data_length_indicator` (bit 0) flags, otherwise the frame payload gets corrupted.
     * Issue: https://github.com/Borewit/music-metadata/issues/2647
     */
    it('ignores reserved frame-format-flag bits in ID3v2.3 frames', async () => {
      const jpegMagic = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]); // start of a JPEG file

      // Build an ID3v2.3 APIC frame body: <enc><mime\0><type><desc\0><image-data>
      const mime = new TextEncoder().encode('image/jpeg');
      const frameBody = new Uint8Array([
        0x00, // text encoding: ISO-8859-1
        ...mime,
        0x00, // MIME type, null-terminated
        0x03, // picture type: Cover (front)
        0x00, // empty description, null-terminated
        ...jpegMagic // (truncated) image data
      ]);

      // ID3v2.3 frame header: 4-char ID, UINT32_BE size, 2 flag bytes.
      // The second flag byte has its reserved bit 0 set (0x01). Under the ID3v2.4
      // layout this is `data_length_indicator`, which would strip the first 4 bytes.
      const frameHeader = new Uint8Array([
        0x41,
        0x50,
        0x49,
        0x43, // 'APIC'
        (frameBody.length >>> 24) & 0xff,
        (frameBody.length >>> 16) & 0xff,
        (frameBody.length >>> 8) & 0xff,
        frameBody.length & 0xff, // size (UINT32_BE)
        0x00, // status flags
        0x01 // format flags: reserved bit 0 set
      ]);

      const tagBodyLength = frameHeader.length + frameBody.length;
      // ID3v2 header: "ID3", major=3, revision=0, flags=0, syncsafe size (4 x 7-bit).
      const id3Header = new Uint8Array([
        0x49,
        0x44,
        0x33, // 'ID3'
        0x03,
        0x00, // version 2.3.0
        0x00, // header flags
        (tagBodyLength >>> 21) & 0x7f,
        (tagBodyLength >>> 14) & 0x7f,
        (tagBodyLength >>> 7) & 0x7f,
        tagBodyLength & 0x7f // syncsafe size
      ]);

      const buffer = new Uint8Array([...id3Header, ...frameHeader, ...frameBody]);

      const { common } = await mm.parseBuffer(buffer, { mimeType: 'audio/mpeg' });

      expect(common.picture, 'common.picture should be present').toBeDefined();
      expect(common.picture[0].format, 'common.picture[0].format').toBe('image/jpeg');
      expect(common.picture[0].data, 'common.picture[0].data (uncorrupted)').toStrictEqual(jpegMagic);
    });
  });

  /**
   * id3v2.4 defines that multiple T* values are separated by 0x00
   * id3v2.3 defines that multiple T* values are separated by /
   * Related issue: https://github.com/Borewit/music-metadata/issues/52
   * Specification: http://id3.org/id3v2.3.0#line-290
   */
  it('slash delimited fields', async () => {
    const filePath = path.join(samplePath, "mp3/Their - They're - Therapy - 1sec.mp3");

    const metadata = await mm.parseFile(filePath);
    expect(metadata.native['ID3v2.3'], 'Expect ID3v2.3 tag').toBeDefined();
    const id3v23 = metadata.nativeTyped['ID3v2.3'];
    // It should not split the id3v23.TIT2 tag (containing '/')
    expect(id3v23.TIT2, 'id3v23.TIT2').toStrictEqual(["Their / They're / Therapy"]);
    // The artist name is actually "Their / They're / There"
    // Specification: http://id3.org/id3v2.3.0#line-455
    expect(id3v23.TPE1, 'id3v23.TPE1').toStrictEqual(['Their', "They're", 'There']);
  });

  describe('id3v23Separator option', () => {
    /** ID3v2.3 tag with a TPE1 frame and a TXXX ARTISTS frame, both in ISO-8859-1 */
    function id3v23Tag(artist: string, artists: string): Uint8Array {
      const frame = (id: string, body: Buffer) => {
        const header = Buffer.alloc(10);
        header.write(id, 0, 'latin1');
        header.writeUInt32BE(body.length, 4);
        return Buffer.concat([header, body]);
      };
      const frames = Buffer.concat([
        frame('TPE1', Buffer.from(`\0${artist}`, 'latin1')),
        frame('TXXX', Buffer.from(`\0ARTISTS\0${artists}`, 'latin1'))
      ]);
      const header = Buffer.from([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 0]);
      header[9] = frames.length & 0x7f;
      header[8] = (frames.length >> 7) & 0x7f;
      return new Uint8Array(Buffer.concat([header, frames]));
    }

    it("keeps each value whole with ''", async () => {
      const filePath = path.join(samplePath, "mp3/Their - They're - Therapy - 1sec.mp3");
      const metadata = await mm.parseFile(filePath, { id3v23Separator: '' });
      expect(metadata.nativeTyped['ID3v2.3'].TPE1, 'id3v23.TPE1').toStrictEqual(["Their / They're / There"]);
      expect(metadata.common.artist, 'common.artist').toBe("Their / They're / There");
      const { common } = await mm.parseBuffer(id3v23Tag('AC/DC', 'AC/DC'), 'audio/mpeg', { id3v23Separator: '' });
      expect(common.artist, 'common.artist').toBe('AC/DC');
      expect(common.artists, 'common.artists').toStrictEqual(['AC/DC']);
    });

    it('splits on the separator configured in the tagger', async () => {
      const data = id3v23Tag('A; B/C', 'A; B/C');
      const { common } = await mm.parseBuffer(data, 'audio/mpeg', { id3v23Separator: '; ' });
      expect(common.artists, 'common.artists').toStrictEqual(['A', 'B/C']);
      expect(common.getArtist(), 'common.getArtist()').toBe('A, B/C');
      const byDefault = await mm.parseBuffer(data, 'audio/mpeg');
      expect(byDefault.common.artists, 'split on / by default').toStrictEqual(['A; B', 'C']);
    });
  });

  /**
   * Contrary to e.g. TCOM/TPE1, ID3v2.3 does not define '/' as a value separator
   * for the genres frame (TCON), so a genres like "Duo Cello/Piano" must stay intact.
   * Related issue: https://github.com/Borewit/music-metadata/issues/2724
   */
  it('preserves slashes in the ID3v2.3 genre (TCON)', async () => {
    const filePath = path.join(samplePath, 'mp3', 'issue-2724-id3v2.3.mp3');
    const { common } = await mm.parseFile(filePath);

    expect(common.genres, 'common.genre must not be split on "/"').toStrictEqual(['Duo Cello/Piano']);
  });

  it('retains nonstandard slash-separated IPLS credits', async () => {
    const filePath = path.join(samplePath, 'mp3', 'issue-2724-id3v2.3-ipls-slash.mp3');
    const { native } = await mm.parseFile(filePath);

    expect(mm.orderTags(native['ID3v2.3']).IPLS).toStrictEqual([
      {
        producer: ['Roy Weisman'],
        engineer: ['James McCullagh', 'Jared Kvitka']
      }
    ]);
  });

  it('null delimited fields (non-standard)', async () => {
    const filePath = path.join(samplePath, 'mp3', 'null-separator.id3v2.3.mp3');

    const { format, common, native, quality } = await mm.parseFile(filePath);

    expect(format.container, 'format.container').toBe('MPEG');
    expect(format.codec, 'format.codec').toBe('MPEG 1 Layer 3');
    expect(format.tagTypes, 'format.tagTypes').toStrictEqual(['ID3v2.3']);

    const id3v23 = mm.orderTags(native['ID3v2.3']);
    expect(id3v23.TPE1, 'null separated id3v23.TPE1').toStrictEqual(['2 Unlimited2', 'Ray', 'Anita']);

    expect(common.artists, 'common.artists').toStrictEqual(['2 Unlimited2', 'Ray', 'Anita']);
    expect(common.comments, 'common.comment').toBeDefined();
    expect(common.comments, 'common.comment').toStrictEqual([
      {
        descriptor: '',
        language: 'eng',
        text: '[DJSet]'
      },
      {
        descriptor: '',
        language: 'eng',
        text: '[All]'
      }
    ]);
    expect(common.genres, 'common.genre').toStrictEqual(['Dance', 'Classics']);

    ['TPE1', 'TCOM', 'TCON'].forEach(tag => {
      expect(quality.warnings, `expect warning: null separator ID3v2.3 ${tag}`).toEqual(
        expect.arrayContaining([{ message: `ID3v2.3 ${tag} uses non standard null-separator.` }])
      );
    });
  });

  describe('4.2.1 Text information frames', () => {
    // http://id3.org/id3v2.3.0#line-299
    it('TCON: Content type (genres)', async () => {
      const filePath = path.join(samplePath, 'mp3', 'tcon.mp3');
      const { format, common } = await mm.parseFile(filePath);
      expect(format.container, 'format.container').toBe('MPEG');
      expect(format.codec, 'format.codec').toBe('MPEG 2 Layer 3');
      expect(common.genres, 'common.genre').toStrictEqual(['Electronic', 'Pop-Folk']);
    });
  });

  describe('Decode frames', () => {
    // http://id3.org/id3v2.3.0#URL_link_frames_-_details
    it('4.3.1 WCOM: Commercial information', async () => {
      const metadata = await mm.parseFile(path.join(samplePath, 'mp3/id3v2-lyrics.mp3'));
      const id3v23 = metadata.nativeTyped['ID3v2.3'];
      /* eslint-disable max-len */
      expect(id3v23.WCOM[0]).toStrictEqual(
        'http://www.amazon.com/Rotation-Cute-What-We-Aim/dp/B0018QCXAU%3FSubscriptionId%3D0R6CGKPJ3EKNPQBPYJR2%26tag%3Dsoftpointer-20%26linkCode%3Dxm2%26camp%3D2025%26creative%3D165953%26creativeASIN%3DB0018QCXAU'
      );
    });

    describe('4.3.2 WXXX: User defined URL link frame', () => {
      // http://id3.org/id3v2.3.0#User_defined_URL_link_frame
      it("decodes the WXXX frame of 'bug-unkown encoding.mp3'", async () => {
        const metadata = await mm.parseFile(path.join(samplePath, 'mp3/bug-unkown encoding.mp3'));
        const id3v23 = metadata.nativeTyped['ID3v2.3'];
        expect(id3v23.WXXX[0]).toStrictEqual({
          description: 'Tempa at bleep',
          url: 'http://www.bleep.com/tempa'
        });
      });

      it("decodes the WXXX frame of 'issue-453.mp3'", async () => {
        const filePath = path.join(samplePath, 'mp3', 'issue-453.mp3');

        const metadata = await mm.parseFile(filePath, { includePostHeaders: true });
        expect(metadata.format.tagTypes).toStrictEqual(['ID3v2.3', 'ID3v1']);

        const id3 = metadata.nativeTyped['ID3v2.3'];
        expect(id3.WXXX[0]).toStrictEqual({
          description: 'あ',
          url: 'https://www.example.com'
        });
      });
    });

    // http://id3.org/id3v2.3.0#Music_CD_identifier
    it('4.5 MCDI: Music CD identifier', async () => {
      const metadata = await mm.parseFile(path.join(samplePath, 'mp3/04-Strawberry.mp3'));
      const id3v23 = metadata.nativeTyped['ID3v2.3'];
      expect(id3v23.MCDI[0], 'TOC bytes').toBeInstanceOf(Uint8Array);
      expect(id3v23.MCDI[0].length, 'TOC').toBe(804);
    });

    // https://id3.org/id3v2.3.0#Unsychronised_lyrics.2Ftext_transcription
    it('4.9 USLT: Unsychronised lyrics/text transcription', async () => {
      const expectedLyricsText =
        'Lord, have mercy, Lord, have mercy on me\nLord, have mercy, Lord, have mercy on me\n' +
        "Well, if I've done somebody wrong\nLord, have mercy if you please\n\n" +
        'I used to have plenty of money\nThe finest clothes in town\n' +
        'Bad luck and trouble overtook me\nAnd God, look at me now\n\n' +
        "Please have mercy, Lord, have mercy on me\nAnd if I've done somebody wrong\nLord, have mercy if you please\n\n" +
        "Keep on working, my child\nOh, in the morning, oh\nLord, have mercy\n\nIf I've been a bad girl, baby\nYeah, I'll change my ways\n" +
        "Don't want bad luck and trouble\nOn me all my days\n\n" +
        "Please have mercy, Lord, have mercy on me\nAnd if I've done somebody wrong\nLord, have mercy if you please\n" +
        'Have mercy on me';

      const { native, common } = await mm.parseFile(
        path.join(samplePath, "mp3/MusicBrainz - Beth Hart - Sinner's Prayer [id3v2.3].V2.mp3")
      );

      const id3v23 = mm.orderTags(native['ID3v2.3']);
      expect(id3v23.USLT, 'Should contain ID3v2.3 USLT tag').toBeDefined();
      expect(id3v23.USLT.length, 'id3v23.USLT.length').toBe(1);
      const uslt = id3v23.USLT[0] as ILyricsTag;
      expect(uslt.descriptor, 'id3v23.USLT.description').toBe("Sinner's Prayer");
      expect(uslt.language, 'id3v23.USLT.language').toBe('eng');
      expect(uslt.text, 'id3v23.USLT.text').toBeDefined();
      expect(uslt.text, 'id3v23.USLT.text').toBe(expectedLyricsText);

      // Check mapping to common IDv2.3 tag
      expect(common.lyrics, 'Should map tag id3v23.USLT to common.lyrics').toBeDefined();
      const lyrics = common.lyrics[0];
      expect(lyrics.descriptor, 'common.lyrics.descriptor').toBe("Sinner's Prayer");
      expect(lyrics.language, 'common.lyrics.language').toBe('eng');
      expect(lyrics.text, 'common.lyrics.text').toBeDefined();
      expect(lyrics.text, 'common.lyrics.text').toBe(expectedLyricsText);
    });

    // Issue: https://github.com/Borewit/music-metadata/issues/2134
    it('4.10. Synchronised lyrics/text', async () => {
      const filePath = path.join(samplePath, 'mp3', 'menu-sash.mp3');

      const { format, native } = await mm.parseFile(filePath);

      expect(format.container).toBe('MPEG');
      expect(format.codec).toBe('MPEG 1 Layer 3');
      expect(native['ID3v2.3'], 'Presence of ID3v2.3 tag header').toBeDefined();
      const id3v23 = mm.orderTags(native['ID3v2.3']);
      const syltTags = id3v23.SYLT as ILyricsTag[];
      expect(syltTags.length, 'Number of SYLT tags').toBe(3);

      [syltTags[0], syltTags[1]].forEach(sylt => {
        expect(sylt.descriptor, 'id3v23.sylt.descriptor').toBe('captions');
        expect(sylt.timeStampFormat, 'id3v23.sylt.timeStampFormat in milliseconds').toBe(TimestampFormat.milliseconds);
        expect(sylt.language, 'id3v23.sylt.language').toBe('eng');
        expect(sylt.contentType, 'id3v23.sylt.contentType').toBe(LyricsContentType.text);
        expect(sylt.syncText, 'id3v23.sylt.syncText').toStrictEqual([
          {
            text: 'Check out your sash!',
            timestamp: 9
          }
        ]);
      });

      expect(syltTags[2].descriptor, 'id3v23.sylt.descriptor').toBe('lipsync');
      expect(syltTags[2].timeStampFormat, 'id3v23.sylt.timeStampFormat in milliseconds').toBe(
        TimestampFormat.milliseconds
      );
      expect(syltTags[2].language, 'id3v23.sylt.language').toBe('eng');
      expect(syltTags[2].contentType, 'id3v23.sylt.contentType').toBe(LyricsContentType.other);
      expect(syltTags[2].syncText, 'id3v23.sylt.syncText').toStrictEqual([
        {
          text: 'X',
          timestamp: 0
        },
        {
          text: 'F',
          timestamp: 110
        },
        {
          text: 'C',
          timestamp: 280
        },
        {
          text: 'F',
          timestamp: 350
        },
        {
          text: 'B',
          timestamp: 560
        },
        {
          text: 'C',
          timestamp: 630
        },
        {
          text: 'B',
          timestamp: 980
        },
        {
          text: 'X',
          timestamp: 1120
        }
      ]);
    });

    describe('4.16 GEOB', async () => {
      // http://id3.org/id3v2.3.0#General_encapsulated_object
      // Issue: https://github.com/Borewit/music-metadata/issues/406
      it('decodes Serato DJ metadata', async () => {
        const filePath = path.join(samplePath, 'mp3', 'issue-406-geob.mp3');

        const { format, common, native } = await mm.parseFile(filePath);

        await mm.parseFile(filePath);

        expect(format.container, 'format.container').toBe('MPEG');
        expect(format.tagTypes, 'format.tagTypes').toStrictEqual(['ID3v2.3']);
        expect(common.title, 'common.title').toBe('test');

        expect(native['ID3v2.3'], 'Presence of ID3v2.3 tag header').toBeDefined();
        const id3v2 = mm.orderTags(native['ID3v2.3']);

        expect(Array.isArray(id3v2.GEOB), 'id3v2.GEOB').toBe(true);
        expect(id3v2.GEOB.length, 'id3v2.GEOB.length').toBe(7);
        id3v2.GEOB.forEach(geobObj => {
          const geob = geobObj as IGeneralEncapsulatedObject;

          expect(geob.type, 'ID3v2.GEOB.type').toBe('application/octet-stream');
          expect(geob.filename, 'ID3v2.GEOB.filename').toBe('');
          expect(geob.description, 'ID3v2.GEOB.description').toBeTypeOf('string');

          // For decoding Serato tags, see : https://github.com/Holzhaus/serato-tags
          switch (geob.description) {
            case 'Serato Overview':
              expect(geob.data.subarray(0, 2), 'Serato Overview').toStrictEqual(new Uint8Array([0x01, 0x05]));
              break;

            case 'Serato Analysis':
              expect(geob.data[0], 'Serato Analysis, major version').toStrictEqual(2);
              expect(geob.data[1], 'Serato Analysis, minor version').toStrictEqual(1);
              break;

            case 'Serato Autotags':
            case 'Serato Markers2':
              expect(geob.data.subarray(0, 2), geob.description).toStrictEqual(new Uint8Array([0x01, 0x01]));
              break;

            case 'Serato Markers_':
              expect(geob.data.subarray(0, 2), 'Serato Markers_').toStrictEqual(new Uint8Array([0x02, 0x05]));
              break;

            case 'Serato BeatGrid':
              expect(geob.data.subarray(0, 2), geob.description).toStrictEqual(new Uint8Array([0x01, 0x00]));
              break;

            case 'Serato Offsets_':
              expect(geob.data.subarray(0, 2), geob.description).toStrictEqual(new Uint8Array([0x01, 0x02]));
              break;

            default:
              expect.fail(`Unexpected GEOB.description ${geob.description}`);
          }
        });
      });
    });

    it('4.18 POPM', async () => {
      // Rating (stars) assigned with Winamp 5.666 Media Library.
      const testCaseFiles = [
        { file: 'testcase-0star.mp3', stars: undefined },
        { file: 'testcase-1star.mp3', stars: 1 },
        { file: 'testcase-2star.mp3', stars: 2 },
        { file: 'testcase-3star.mp3', stars: 3 },
        { file: 'testcase-4star.mp3', stars: 4 },
        { file: 'testcase-5star.mp3', stars: 5 }
      ];

      for (const testCaseFile of testCaseFiles) {
        const filePath = path.join(samplePath, 'mp3', 'rating', testCaseFile.file);
        const { common } = await mm.parseFile(filePath);
        if (common.rating === undefined) {
          expect(common.rating, `Expect no rating property to be present in: ${testCaseFile.file}`).toBeUndefined();
        } else {
          expect(common.rating, `Expect rating property to be present in: ${testCaseFile.file}`).toBeDefined();
          expect(
            Math.round(common.rating[0].rating * 4 + 1),
            `ID3v2.3 rating conversion in: ${testCaseFile.file}`
          ).toBe(testCaseFile.stars);
          expect(mm.ratingToStars(common.rating[0].rating), `ID3v2.3 rating conversion in: ${testCaseFile.file}`).toBe(
            testCaseFile.stars
          );
        }
      }
    });

    describe('TXXX', async () => {
      it('handles an empty TXXX', async () => {
        const { format, quality, common } = await mm.parseFile(path.join(samplePath, 'mp3', 'issue-471.mp3'));

        expect(format.container, 'format.container').toBe('MPEG');
        expect(format.codec, 'format.codec').toBe('MPEG 1 Layer 3');
        expect(format.duration, 'format.duration').closeTo(309.629387755102, 1 / 200);
        expect(format.sampleRate, 'format.sampleRate').toBe(44100);
        expect(format.bitrate, 'format.bitrate').toBe(128000);

        expect(quality.warnings, "quality.warnings includes: 'id3v2.3 header has empty tag type=TXXX'").toEqual(
          expect.arrayContaining([{ message: 'id3v2.3 header has empty tag type=TXXX' }])
        );

        expect(common.title, 'common.title').toBe('Between Worlds');
        expect(common.artist, 'common.artist').toBe('Roger Subirana');
        expect(common.album, 'common.album').toBe('XII');
      });
    });

    describe('PRIV', async () => {
      it('handles an empty PRIV tag', async () => {
        const filePath = path.join(samplePath, 'mp3', 'issue-691.mp3');
        const { format, quality } = await mm.parseFile(filePath);

        expect(format.container, 'format.container').toBe('MPEG');
        expect(format.codec, 'format.codec').toBe('MPEG 1 Layer 3');

        expect(quality.warnings, 'only the empty PRIV frame should produce a warning, not padding').toStrictEqual([
          { message: 'id3v2.3 header has empty tag type=PRIV' }
        ]);
      });
    });

    it('handles ID3v2.2 tag IDs in an ID3v2.3 header', async () => {
      const filePath = path.join(samplePath, 'mp3', 'issue-795.mp3');

      const { native, quality, common } = await mm.parseFile(filePath);
      expect(native['ID3v2.3'], "native['ID3v2.3']").toBeDefined();
      const ids = native['ID3v2.3'].map(tag => {
        return tag.id;
      });
      expect(ids, 'Decode id3v2.3 TAG names').toStrictEqual(['TPE1', 'TPE2', 'TALB', 'TENC', 'TIT2']);

      expect(quality.warnings, 'Warning invalid ID: TP1\u0000, TP2\u0000, TAL\u0000 & TEN\u0000').toEqual(
        expect.arrayContaining([
          { message: 'Invalid ID3v2.3 frame-header-ID: TP1\u0000' },
          { message: 'Invalid ID3v2.3 frame-header-ID: TP2\u0000' },
          { message: 'Invalid ID3v2.3 frame-header-ID: TAL\u0000' },
          { message: 'Invalid ID3v2.3 frame-header-ID: TEN\u0000' }
        ])
      );

      expect(common).toStrictEqual({
        title: 'FDP (Clean Edit)',
        artist: 'Tacocat',
        albumArtist: 'Tacocat',
        album: 'Lost Time',
        encodedBy: 'iTunes 12.1.2.27'
      });
    });

    it.each([
      { major: 3, id: 'TBP\0', expected: 'TBPM' },
      { major: 3, id: 'XYZ\0', expected: undefined },
      { major: 3, id: 'PIC\0', expected: undefined },
      { major: 4, id: 'TBP\0', expected: 'TBP\0' }
    ])('reads frame $id of an ID3v2.$major tag as $expected', async ({ major, id, expected }) => {
      const body = Buffer.from('\x00120', 'latin1');
      const header = Buffer.from([0x49, 0x44, 0x33, major, 0, 0, 0, 0, 0, 10 + body.length]);
      const tag = Buffer.concat([header, Buffer.from(id, 'latin1'), Buffer.from([0, 0, 0, body.length, 0, 0]), body]);
      const { native, quality } = await mm.parseBuffer(tag, 'audio/mpeg');
      expect(native[`ID3v2.${major}`]?.map(frame => frame.id)).toStrictEqual(expected && [expected]);
      expect(quality.warnings).toContainEqual({ message: `Invalid ID3v2.${major} frame-header-ID: ${id}` });
    });

    it('GRP1', async () => {
      const filePath = path.join(samplePath, 'mp3', 'herbal-tea-GRP1.mp3');

      const { native, common } = await mm.parseFile(filePath);
      expect(native['ID3v2.4'], 'Expect ID3v2.4 tag header to be present').toBeDefined();
      const grp1Tags = native['ID3v2.4'].filter(tag => tag.id === 'GRP1');
      expect(grp1Tags.length, 'Expect ID3v2.4 GRP1 tag be present').toBe(1);
      expect(grp1Tags[0].value, 'Expect ID3v2.4 GRP1 value').toBe('GRP1-Test');

      expect(common.grouping, 'Mapping ID3v2.4 GRP1 => common.grouping').toStrictEqual('GRP1-Test');
    });
  });

  describe('Unique file identifiers (UFID)', () => {
    it('decodes the ID3v2.3 MusicBrainz identifier', async () => {
      const filename = 'mp3/29 - Dominator.mp3';
      const filePath = path.join(samplePath, filename);

      const metadata = await mm.parseFile(filePath);
      const nativeTags = metadata.nativeTyped['ID3v2.3'];

      expect(nativeTags.UFID.length).toBe(1);

      expect(nativeTags.UFID[0], 'UFID').toStrictEqual({
        owner_identifier: 'http://musicbrainz.org',
        identifier: new Uint8Array([
          0x33, 0x66, 0x32, 0x33, 0x66, 0x32, 0x63, 0x66, 0x2d, 0x32, 0x61, 0x34, 0x36, 0x2d, 0x34, 0x38, 0x65, 0x63,
          0x2d, 0x38, 0x36, 0x33, 0x65, 0x2d, 0x36, 0x65, 0x63, 0x34, 0x33, 0x31, 0x62, 0x35, 0x66, 0x65, 0x63, 0x61
        ])
      });
    });
  });
});
