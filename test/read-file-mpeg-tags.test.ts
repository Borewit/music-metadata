import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fromFile } from 'strtok3';
import type { IPopularimeter } from '../lib/id3v2/FrameParser.js';
import { ID3v24TagMapper } from '../lib/id3v2/ID3v24TagMapper.js';
import * as mm from '../lib/index.js';
import { Parsers } from './helpers/metadata-parsers.js';
import { samplePath } from './helpers/util.js';

describe('Tags of MPEG audio', () => {
  const issueDir = path.join(samplePath);

  /**
   * Related to issue #39
   */
  describe('Multiple ID3 tags: ID3v2.3, ID3v2.4 & ID3v1', () => {
    function checkFormat(format: mm.IFormat, expectedDuration: number) {
      expect(format.tagTypes, 'format.tagTypes').toStrictEqual(['ID3v2.3', 'ID3v2.4', 'ID3v1']);
      expect(format.duration, 'format.duration').toBe(expectedDuration);
      expect(format.container, 'format.container').toStrictEqual('MPEG');
      expect(format.codec, 'format.codec').toStrictEqual('MPEG 1 Layer 3');
      expect(format.lossless, 'format.lossless').toBe(false);
      expect(format.sampleRate, 'format.sampleRate = 44.1 kHz').toBe(44100);
      expect(format.bitrate, 'format.bitrate = 160 kbit/sec').toBe(320000);
      expect(format.numberOfChannels, 'format.numberOfChannels 2 (stereo)').toBe(2);
    }

    it('parses multiple tag headers: ID3v2.3, ID3v2.4 & ID3v1', async () => {
      const metadata = await mm.parseFile(path.join(issueDir, 'mp3/id3-multi-02.mp3'), { includePostHeaders: true });
      checkFormat(metadata.format, 230.29551020408164);
    });

    /**
     * Test on multiple headers: ID3v1, ID3v2.3, ID3v2.4 & ID3v2.4 ( 2x ID3v2.4 !! )
     */
    it('decodes mp3_01 with 2x ID3v2.4 header', async () => {
      // ToDo: currently second ID3v2.4 is overwritten. Either make both headers accessible or generate warning
      const metadata = await mm.parseFile(path.join(issueDir, 'mp3/id3-multi-01.mp3'), { includePostHeaders: true });
      checkFormat(metadata.format, 0.1306122448979592);
    });
  });

  /**
   * Test decoding popularimeter
   */
  describe('POPM decoding', () => {
    it('check mapping function', () => {
      expect(
        ID3v24TagMapper.toRating({ email: 'user1@bla.com', rating: 0 } as IPopularimeter),
        'unknown rating'
      ).toStrictEqual({
        source: 'user1@bla.com',
        rating: undefined
      });
      expect(
        ID3v24TagMapper.toRating({ email: 'user1@bla.com', rating: 1 } as IPopularimeter),
        'lowest rating'
      ).toStrictEqual({
        source: 'user1@bla.com',
        rating: 0 / 255
      });
      expect(
        ID3v24TagMapper.toRating({ email: 'user1@bla.com', rating: 255 } as IPopularimeter),
        'highest rating'
      ).toStrictEqual({
        source: 'user1@bla.com',
        rating: 1
      });
    });

    it("from 'Yeahs-It's Blitz!.mp3'", async () => {
      const metadata = await mm.parseFile(path.join(issueDir, "mp3/02-Yeahs-It's Blitz! 2.mp3"), {
        duration: false
      });
      const idv23 = metadata.nativeTyped['ID3v2.3'];
      expect(idv23.POPM[0], 'ID3v2.3 POPM').toStrictEqual({ email: 'no@email', rating: 128, counter: 0 });
      expect(metadata.common.rating![0].rating!, 'Common rating').closeTo(0.5, 1 / (2 * 254));
    });

    it("from 'id3v2-lyrics.mp3'", async () => {
      const metadata = await mm.parseFile(path.join(issueDir, 'mp3/id3v2-lyrics.mp3'), { duration: false });
      const idv23 = metadata.nativeTyped['ID3v2.3'];
      // Native rating value
      expect(idv23.POPM[0], 'ID3v2.3 POPM').toStrictEqual({ email: 'MusicBee', rating: 255, counter: 0 });
      // Common rating value
      expect(metadata.common.rating![0].rating!, 'Common rating').closeTo(1, 0);
    });

    it('decode POPM without a counter field', async () => {
      const filePath = path.join(issueDir, 'mp3/issue-100.mp3');

      const metadata = await mm.parseFile(filePath, { duration: true });
      const idv23 = metadata.nativeTyped['ID3v2.3'];
      expect(idv23.POPM[0], 'ID3v2.3 POPM').toStrictEqual({
        counter: undefined,
        email: 'Windows Media Player 9 Series',
        rating: 255
      });
    });
  });
});

describe('Tags of MP3 files', () => {
  const mp3SamplePath = path.join(samplePath, 'mp3');

  describe('APEv2 ReplayGain fallback', () => {
    const ids = [
      'replaygain_track_gain',
      'replaygain_album_gain',
      'replaygain_track_peak',
      'replaygain_album_peak'
    ] as const;
    const commonIds = [
      'replayGainTrackGain',
      'replayGainAlbumGain',
      'replayGainTrackPeak',
      'replayGainAlbumPeak'
    ] as const;
    const id3Values = ['-6.00 dB', '-3.00 dB', '0.75', '0.5'];
    const validApeValues = ['-3.00 dB', '0 dB', '0', '1.25'];
    const invalidApeValues = ['', 'not-a-number', 'Infinity', '-1'];
    const ratios = (values: number[]) =>
      values.map((value, index) =>
        index < 2 ? { dB: value, ratio: 10 ** (value / 10) } : { dB: 10 * Math.log10(value), ratio: value }
      );
    const id3Ratios = ratios([-6, -3, 0.75, 0.5]);
    const apeRatios = ratios([-3, 0, 0, 1.25]);

    for (const kind of ['invalid', 'invalid-only', 'valid'] as const) {
      // Trailing APE tags remain unavailable to sequential streams, even with a known size.
      const readers = [
        ...Parsers,
        {
          description: 'parseStream (Node.js, known size)',
          parse: async (filePath: string) => {
            const data = await readFile(filePath);
            const stream = Readable.from([data], { objectMode: false });
            try {
              return await mm.parseStream(stream, { mimeType: 'audio/mpeg', size: data.length }, { duration: true });
            } finally {
              stream.destroy();
            }
          }
        }
      ];
      for (const parser of readers) {
        it(`${kind} gain/peak values (${parser.description})`, async () => {
          const metadata = await parser.parse(path.join(mp3SamplePath, `replaygain-ape-${kind}.mp3`), 'audio/mpeg', {
            includePostHeaders: true,
            duration: true
          });
          const readsApe = 'randomRead' in parser && parser.randomRead === true;
          expect(metadata.common.title).toBe('ReplayGain fallback tone');
          expect(metadata.format.codec).toBe('MPEG 1 Layer 3');
          expect(metadata.format.sampleRate).toBe(44100);
          expect(metadata.format.numberOfChannels).toBe(2);
          expect(metadata.format.numberOfSamples).toBe(14976);
          for (const [index, id] of ids.entries()) {
            const expected =
              kind === 'invalid-only' ? undefined : kind === 'valid' && readsApe ? apeRatios[index] : id3Ratios[index];
            expect(metadata.common[commonIds[index]], id).toStrictEqual(expected);
            const id3 = metadata.native['ID3v2.4'].find(tag => tag.id === `TXXX:${id.toUpperCase()}`);
            if (kind === 'invalid-only') {
              expect(id3).toBeUndefined();
            } else {
              expect(id3?.value).toBe(id3Values[index]);
            }
          }
          if (readsApe) {
            expect(metadata.native.APEv2).toStrictEqual(
              ids.map((id, index) => ({
                id: id.toUpperCase(),
                value: (kind === 'valid' ? validApeValues : invalidApeValues)[index]
              }))
            );
          } else {
            expect(metadata.native.APEv2).toBeUndefined();
          }
          expect(metadata.quality.warnings).toStrictEqual(
            readsApe && kind !== 'valid'
              ? ids.map((_id, index) => ({ message: `Invalid ReplayGain value for APEv2.${commonIds[index]}` }))
              : []
          );
        });
      }
    }
  });

  // https://github.com/Borewit/music-metadata/issues/381
  it('handles an empty ID3v2 tag', async () => {
    const filePath = path.join(mp3SamplePath, 'issue-381.mp3');

    const { format } = await mm.parseFile(filePath, { includePostHeaders: true });

    expect(format.container, 'format.container').toStrictEqual('MPEG');
    expect(format.tagTypes, 'format.tagTypes').toStrictEqual(['ID3v2.3', 'ID3v1']);
  });

  // https://github.com/Borewit/music-metadata/issues/398
  it('handles an empty picture tag', async () => {
    const filePath = path.join(mp3SamplePath, 'empty-picture-tag.mp3');

    const { format, common, quality } = await mm.parseFile(filePath);
    expect(format.container, 'format.container').toBe('MPEG');
    expect(format.codec, 'format.codec').toBe('MPEG 1 Layer 3');
    expect(common.title, 'common.title').toBe('Frankie And Johnny');
    expect(common.artist, 'common.artist').toBe('Sam Cooke');
    expect(common.album, 'common.album,').toBe('Greatest Hits');
    expect(common.trackNumber, 'common.track,').toStrictEqual(21);
    expect(common.year, 'common.year,').toStrictEqual(1998);
    expect(common.picture, 'common.picturh').toBeUndefined();
    expect(quality.warnings, 'quality.warnings includes Empty picture tag found').toEqual(
      expect.arrayContaining([{ message: 'Empty picture tag found' }])
    );
  });

  // https://github.com/Borewit/music-metadata/issues/979
  it('handles an odd number of octets for a 16 bit unicode string', async () => {
    const filePath = path.join(mp3SamplePath, 'issue-979.mp3'); // TLEN as invalid encode 16 bit unicode string

    const { format, common, quality } = await mm.parseFile(filePath, { duration: true });
    expect(format.container, 'format.container').toBe('MPEG');
    expect(format.codec, 'format.codec').toBe('MPEG 1 Layer 3');

    expect(common.title, 'common.title').toBe('Minnie & Me');
    expect(common.artist, 'common.artist').toBe('Alexander Hacke');
    expect(common.album, 'common.album').toBe('Sanctuary');
    expect(common.year, 'common.year').toBe(2005);

    expect(quality.warnings, 'Warning on invalid TLEN field').toEqual(
      expect.arrayContaining([
        {
          message:
            'id3v2.3 type=TLEN header has invalid string value: Expected even number of octets for 16-bit unicode string'
        }
      ])
    );
  });

  describe('MP3 with APEv2 footer header', () => {
    it('retains APEv2 tags when tokenizer options are omitted', async () => {
      const tokenizer = await fromFile(path.join(mp3SamplePath, 'APEv2+Lyrics3v2.mp3'));
      try {
        const metadata = await mm.parseFromTokenizer(tokenizer, { includePostHeaders: true });
        expect(metadata.format.tagTypes).toContain('APEv2');
        expect(mm.orderTags(metadata.native.APEv2).REPLAYGAIN_TRACK_GAIN).toStrictEqual(['+0.540000 dB']);
        expect(metadata.common.replayGainTrackGain!.dB).closeTo(0.54, 0.000001);
      } finally {
        await tokenizer.close();
      }
    });

    it('parses an APEv2 header', async () => {
      const filePath = path.join(samplePath, 'mp3/issue_56.mp3');

      const metadata = await mm.parseFile(filePath, { includePostHeaders: true });
      expect(metadata.format.container).toBe('MPEG');
      expect(metadata.format.tagTypes).toStrictEqual(['ID3v2.3', 'APEv2', 'ID3v1']);
    });

    it('parses an APEv1 header', async () => {
      const filePath = path.join(mp3SamplePath, 'issue-362.apev1.mp3');

      const { format, common } = await mm.parseFile(filePath, { includePostHeaders: true, duration: true });

      expect(format.container, 'format.container').toStrictEqual('MPEG');

      expect(format.tagTypes, 'format.tagTypes').toStrictEqual(['ID3v2.3', 'APEv2', 'ID3v1']);

      expect(common.title, 'common.artist').toBe("Do They Know It's Christmas?");
      expect(common.artist, 'common.artist').toBe('Band Aid');
      expect(common.artist, 'common.artists').toBe('Band Aid');
      expect(common.artists, 'a display credit is not an artist list').toBeUndefined();
      expect(common.album, 'common.album').toBe("Now That's What I Call Xmas");
      expect(common.year, 'common.year').toBe(2006);
      expect(common.comments, 'common.comment').toStrictEqual([
        { text: 'TunNORM' },
        { text: ' 0000080E 00000AA9 00002328 000034F4 0002BF65 0002BF4E 000060AC 0000668F 0002BF4E 00033467' }
      ]);
      expect(common.genres, 'common.genre').toStrictEqual(['General Holiday']);
      expect(common.trackNumber, 'common.track.no').toStrictEqual(2);
    });

    it('parses an APEv2 header followed by a Lyrics3v2 header', async () => {
      const filePath = path.join(mp3SamplePath, 'APEv2+Lyrics3v2.mp3');

      const metadata = await mm.parseFile(filePath, { includePostHeaders: true });
      expect(metadata.format.container).toBe('MPEG');
      expect(metadata.format.tagTypes).toStrictEqual(['ID3v2.3', 'APEv2', 'ID3v1']);

      const ape = mm.orderTags(metadata.native.APEv2);
      expect(ape.MP3GAIN_MINMAX).toStrictEqual(['131,189']);
      expect(ape.REPLAYGAIN_TRACK_GAIN).toStrictEqual(['+0.540000 dB']);
      expect(ape.REPLAYGAIN_TRACK_PEAK).toStrictEqual(['0.497886']);
      expect(ape.MP3GAIN_UNDO).toStrictEqual(['+004,+004,N']);
    });
  });

  it('parses ID3v2 chapters', async () => {
    const filePath = path.join(mp3SamplePath, 'chapters.mp3');

    const { format, common } = await mm.parseFile(filePath, { includeChapters: true });

    expect(format.container).toBe('MPEG');
    expect(format.codec).toBe('MPEG 2 Layer 3');
    expect(common.artist, 'common.artist').toBe('Borewit');

    expect(format.chapters, 'format.chapters').toBeDefined();
    expect(format.chapters.length, 'format.chapters.length').toBe(3);
    expect(format.chapters[0].title, 'format.chapters[0].title').toBe('Introduction');
    expect(format.chapters[0].url, 'format.chapters[0].url').toStrictEqual({
      url: 'https://github.com/Borewit/music-metadata',
      description: ''
    });
    expect(format.chapters[0].image, 'format.chapters[0].image,').toBeDefined();
    expect(format.chapters[0].image.data.length, 'format.chapters[0].image.data.length').toBe(689);
    expect(format.chapters[0].start, 'format.chapters[0].start').toBe(0);
    expect(format.chapters[0].end, 'format.chapters[0].end').toBe(1.0);
    expect(format.chapters[0].sampleOffset, 'format.chapters[0].sampleOffset').toBeUndefined();
  });
});
