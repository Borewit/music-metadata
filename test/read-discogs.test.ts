import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fromBuffer } from 'strtok3';
import { ID3v24TagMapper } from '../lib/id3v2/ID3v24TagMapper.js';
import * as mm from '../lib/index.js';
import { VorbisTagMapper } from '../lib/ogg/vorbis/VorbisTagMapper.js';
import { Parsers } from './helpers/metadata-parsers.js';
import { samplePath } from './helpers/util.js';

describe('Discogs mappings', () => {
  const discogs_tags = [
    'DISCOGS_ARTIST_ID',
    'DISCOGS_ARTISTS',
    'DISCOGS_ARTIST_NAME',
    'DISCOGS_ALBUM_ARTISTS',
    'DISCOGS_CATALOG',
    'DISCOGS_COUNTRY',
    'DISCOGS_DATE',
    'DISCOGS_LABEL',
    'DISCOGS_LABEL_ID',
    'DISCOGS_MASTER_RELEASE_ID',
    'DISCOGS_RATING',
    'DISCOGS_RELEASED',
    'DISCOGS_RELEASE_ID',
    'DISCOGS_VOTES'
  ];

  describe('album artist lists remain distinct from primary display credits', () => {
    const formats = [
      ['mp3/discogs-album-artists-v23-', '.mp3', 'audio/mpeg', 'ID3v2.3'],
      ['mp3/discogs-album-artists-v24-', '.mp3', 'audio/mpeg', 'ID3v2.4'],
      ['flac/discogs-album-artists-', '.flac', 'audio/flac', 'vorbis']
    ];
    for (const [prefix, extension, mimeType, tagType] of formats) {
      for (const layout of ['primary-first', 'primary-last', 'alias-only']) {
        const filePath = path.join(samplePath, `${prefix}${layout}${extension}`);
        for (const parser of Parsers) {
          it(`${tagType} ${layout} (${parser.description})`, async () => {
            const { common, native, format } = await parser.parse(filePath, mimeType);
            expect(common.albumArtist).toBe(layout === 'alias-only' ? 'Last, First & Second' : 'Primary Album Credit');
            expect(common.albumArtists).toStrictEqual(['Last, First', 'Second']);
            expect(common.artist).toBe('Track Artist');
            expect(common.artist).toBe('Track Artist');
            expect(common.artists, 'a display credit is not an artist list').toBeUndefined();
            expect(format.duration ?? 0).toBeGreaterThan(0);
            expect(format.hasAudio).toBe(true);
            const tags = mm.orderTags(native[tagType]);
            const id = tagType === 'vorbis' ? 'DISCOGS_ALBUM_ARTISTS' : 'TXXX:DISCOGS_ALBUM_ARTISTS';
            expect(tags[id], 'native values remain unchanged').toStrictEqual(['Last, First', 'Second', 'Last, First']);
            const primaryId = tagType === 'vorbis' ? 'ALBUMARTIST' : 'TPE2';
            expect(tags[primaryId]).toStrictEqual(layout === 'alias-only' ? undefined : ['Primary Album Credit']);
          });
        }
      }
      it(`preserves caller-owned tokenizer lifetime (${tagType})`, async () => {
        const data = await readFile(path.join(samplePath, `${prefix}primary-first${extension}`));
        const tokenizer = fromBuffer(data);
        let closed = false;
        const close = tokenizer.close.bind(tokenizer);
        tokenizer.close = async () => {
          closed = true;
          await close();
        };
        try {
          const { common } = await mm.parseFromTokenizer(tokenizer);
          expect(common.albumArtists).toStrictEqual(['Last, First', 'Second']);
          expect(closed).toBe(false);
          expect(tokenizer.position).toBeGreaterThan(0);
        } finally {
          await close();
        }
      });
    }
    for (const [name, mimeType] of [
      ["mp3/Discogs - Beth Hart - Sinner's Prayer [id3v2.3].mp3", 'audio/mpeg'],
      ["flac/Discogs - Beth Hart - Sinner's Prayer [APEv2].flac", 'audio/flac']
    ]) {
      for (const parser of Parsers) {
        it(`does not mix combined and individual names in ${name} (${parser.description})`, async () => {
          const { common } = await parser.parse(path.join(samplePath, name), mimeType);
          expect(common.albumArtist).toBe('Beth Hart, Joe Bonamassa');
          expect(common.albumArtists).toStrictEqual(['Beth Hart', 'Joe Bonamassa']);
          expect(common.artists).toStrictEqual(['Beth Hart', 'Joe Bonamassa']);
        });
      }
    }
  });

  describe('Mapping definitions', () => {
    it('maps ID3v2.3/ID3v2.4 tags', () => {
      const mapper = new ID3v24TagMapper();

      // Each Discogs tag should be mapped
      for (const tag of discogs_tags) {
        const tagName = `TXXX:${tag}`;
        expect(mapper.tagMap[tagName], `Discogs/ID3v2.4 tag: ${tagName}`).toBeDefined();
      }
    });

    it('maps Vorbis/FLAC tags', () => {
      const mapper = new VorbisTagMapper();

      // Each Discogs tag should be mapped
      for (const tag of discogs_tags) {
        expect(mapper.tagMap[tag], `Discog/Vorbis tag: ${tag}`).toBeDefined();
      }
    });
  });

  describe("Track mapping: Beth Hart - Sinner's Prayer", () => {
    function checkTags(metadata: mm.IAudioMetadata, tagType: string, getTagName: (tag: string) => string) {
      const native = mm.orderTags(metadata.native[tagType]);
      const common = metadata.common;

      let tagName: string;

      // Expect basic common tags
      expect(common.album, 'common.album').toStrictEqual("Don't Explain");
      expect(common.artist, 'common.artist').toStrictEqual('Beth Hart, Joe Bonamassa');

      // Check discogs, DISCOGS_RELEASE_ID
      tagName = getTagName('DISCOGS_RELEASE_ID');
      expect(native[tagName], `${tagType}/${tagName}`).toStrictEqual(['4204665']);
      expect(common.discogsReleaseId, `${+tagType}/${tagName} => common.discogs_release_id`).toBe(4204665);

      // Check Discogs-tag: DISCOGS_ARTIST_ID
      tagName = getTagName('DISCOGS_ARTIST_ID');
      expect(native[tagName], `${tagType}/${tagName}`).toStrictEqual(['389157', '900313']);
      expect(common.discogsArtistId, `${tagType}/${tagName} => common.discogs_artist_id`).toStrictEqual([
        389157, 900313
      ]);

      // Check Discogs-tag: DISCOGS_ALBUM_ARTISTS
      tagName = getTagName('DISCOGS_ALBUM_ARTISTS');
      expect(native[tagName], `${tagType}/${tagName}`).toStrictEqual(['Beth Hart', 'Joe Bonamassa']);
      expect(common.albumArtists, `${tagType}/${tagName} => common.albumartists`).toStrictEqual([
        'Beth Hart',
        'Joe Bonamassa'
      ]);

      // Check Discogs-tag: DISCOGS_VOTES
      tagName = getTagName('DISCOGS_VOTES');
      expect(native[tagName], `${tagType}/${tagName}`).toStrictEqual(['9']);
      expect(common.discogsVotes, `${tagType}/${tagName} => common.discogs_votes`).toStrictEqual(9);

      // Check Discogs-tag: STYLE
      tagName = getTagName('STYLE');
      expect(native[tagName], `${tagType}/${tagName}`).toStrictEqual(['Blues Rock']);

      switch (tagType) {
        case 'id3v23':
          expect(common.genres, `${tagType}/${tagName} => common.genre`).toStrictEqual(['Rock;Blues', 'Blues Rock']);
          expect(native.TCON, `${tagType}/TCON`).toStrictEqual(['Rock;Blues']); // ToDo: why different in Vorbis
          break;

        case 'vorbis':
          expect(common.genres, `${tagType}/${tagName} => common.genre`).toStrictEqual(['Rock', 'Blues', 'Blues Rock']);
          expect(native.GENRE, `${tagType}/GENRE`).toStrictEqual(['Rock', 'Blues']);
          expect(native.STYLE, `${tagType}/STYLE`).toStrictEqual(['Blues Rock']);
          break;
      }
    }

    it('ID3v2.3/ID3v2.4', async () => {
      const filename = "mp3/Discogs - Beth Hart - Sinner's Prayer [id3v2.3].mp3";
      const filePath = path.join(samplePath, filename);

      // Run with default options
      const metadata = await mm.parseFile(filePath, { includePostHeaders: true });
      const { common, format } = metadata;

      expect(metadata.common, 'should include common tags').toBeTruthy();
      expect(metadata.format.tagTypes).toStrictEqual(['ID3v2.3', 'ID3v1']);

      const id3v23 = mm.orderTags(metadata.native['ID3v2.3']);

      // t.deepEqual(format.numberOfSamples, 93624, "format.numberOfSamples");
      expect(format.sampleRate, 'format.sampleRate').toStrictEqual(44100);
      expect(format.duration, 'format.duration').toStrictEqual(2.1681632653061222);
      expect(format.bitrate as number, 'format.bitrate').closeTo(156000, 1000);
      expect(format.numberOfChannels, 'format.numberOfChannels').toStrictEqual(2);

      // Expect basic common tags
      expect(common.album, 'common.album').toStrictEqual("Don't Explain");
      expect(common.artist, 'common.artist').toStrictEqual('Beth Hart, Joe Bonamassa');

      // Check discogs, DISCOGS_RELEASE_ID
      expect(id3v23['TXXX:DISCOGS_RELEASE_ID'], 'id3v23/TXXX:DISCOGS_RELEASE_ID').toStrictEqual(['4204665']);
      expect(common.discogsReleaseId, 'id3v23/TXXX:DISCOGS_RELEASE_ID: => common.discogs_release_id').toBe(4204665);

      // Check discogs, CATALOGID mapping
      expect(id3v23['TXXX:CATALOGID'], 'id3v23/TXXX:CATALOGID: PRAR931391').toStrictEqual(['PRAR931391']);
      expect(common.catalogNumber, 'id3v23/TXXX:CATALOGID => common.catalognumber').toStrictEqual(['PRAR931391']);

      // Check discogs, CATALOGID mapping
      expect(id3v23.TCON, 'id3v23/TCON').toStrictEqual(['Rock;Blues']);
      expect(id3v23['TXXX:STYLE'], 'id3v23/TXXX:STYLE').toStrictEqual(['Blues Rock']);
      expect(common.genres, 'id3v23/TXXX:STYLE => common.genre').toStrictEqual(['Rock;Blues', 'Blues Rock']);
    });

    it('Vorbis/FLAC', async () => {
      const filename = "flac/Discogs - Beth Hart - Sinner's Prayer [APEv2].flac";
      const filePath = path.join(samplePath, filename);

      // Run with default options
      const metadata = await mm.parseFile(filePath);

      expect(metadata.common, 'should include common tags').toBeTruthy();
      expect(metadata.format.tagTypes).toStrictEqual(['vorbis']);

      const format = metadata.format;
      expect(format.duration, 'format.duration').toStrictEqual(2.1229931972789116);
      expect(format.sampleRate, 'format.sampleRate').toStrictEqual(44100);
      expect(format.bitsPerSample, 'format.bitsPerSample').toStrictEqual(16);
      expect(format.numberOfChannels, 'format.numberOfChannels').toStrictEqual(2);

      checkTags(metadata, 'vorbis', tag => tag);
    });
  });

  describe("Track mapping: Yasmin Levy - Mi Korasón.flac'", () => {
    function checkTags(metadata: mm.IAudioMetadata, tagType: string, getTagName: (tag: string) => string) {
      const native = mm.orderTags(metadata.native[tagType]);
      const common = metadata.common;

      // Search for Discogs tags (DISCOGS_*)
      const discogs_tags_found: string[] = [];
      for (const tag in native) {
        if (tag.lastIndexOf('DISCOGS_', 0) >= 0) {
          discogs_tags.push(tag);
        }
      }

      // Make sure we parse the correct song
      expect(common.album, 'common.album').toStrictEqual('Sentir');
      expect(common.artist, 'common.artist').toStrictEqual('Yasmin Levy');

      // Each Discogs tag should be mapped
      for (const tag of discogs_tags_found) {
        expect(discogs_tags.indexOf(tag) !== -1, `Discog/Vorbis tag: ${tag}`).toBe(true);
      }

      let tagName: string;

      // Check Discogs-tag: DISCOGS_RELEASE_ID
      tagName = getTagName('DISCOGS_RELEASE_ID');
      expect(native[tagName], `${tagType}/${tagName}`).toStrictEqual(['3520814']);
      expect(common.discogsReleaseId, `${tagType}/${tagName} => common.discogs_release_id`).toStrictEqual(3520814);

      // Check Discogs-tag: DISCOGS_MASTER_RELEASE_ID
      tagName = getTagName('DISCOGS_MASTER_RELEASE_ID');
      expect(native[tagName], `${tagType}/${tagName}`).toStrictEqual(['461710']);
      expect(common.discogsMasterReleaseId, `${tagType}/${tagName} => common.discogs_master_release_id`).toStrictEqual(
        461710
      );

      // Check Discogs-tag: DISCOGS_ARTIST_ID
      tagName = getTagName('DISCOGS_ARTIST_ID');
      expect(native[tagName], `${tagType}/${tagName}`).toStrictEqual(['467650']);
      expect(common.discogsArtistId, `${tagType}/${tagName} => common.discogs_artist_id`).toStrictEqual([467650]);

      // tagName = getTagName("DISCOGS_ALBUM_ARTISTS");
      // t.deepEqual(native[tagName], ["Yasmin Levy"], tagType + "/" + tagName);
      // t.deepEqual(common.artists, ["Yasmin Levy", "Yasmin Levy"], tagType + "/" + tagName + " => common.artists"); // ToDo? remove duplicates
      // Check Discogs-tag: DISCOGS_ARTIST_NAME ToDo: test multiple artists
      tagName = getTagName('DISCOGS_ARTIST_NAME');
      expect(native[tagName], `${tagType}/${tagName}`).toStrictEqual(['Yasmin Levy']);
      expect(common.artists, `${tagType}/${tagName} => common.artists`).toStrictEqual(['Yasmin Levy']); // ToDo? remove duplicates
      // Check Discogs-tag: DISCOGS_DATE
      tagName = getTagName('DISCOGS_DATE');
      expect(native[tagName], `${tagType}/${tagName}`).toStrictEqual(['2009']);
      // ToDo? t.deepEqual(common.originalDate, "2009", "Vorbis/DISCOGS_DATE: => common.originaldate");
      // Check Discogs: DISCOGS_CATALOG
      tagName = getTagName('DISCOGS_CATALOG');
      expect(native[tagName], `${tagType}/${tagName}`).toStrictEqual(['450010']);
      expect(common.catalogNumber, `${tagType}/${tagName} => common.catalognumber`).toStrictEqual(['450010']);
    }

    it('Vorbis/FLAC tags', async () => {
      const filename = 'flac/Discogs - Yasmin Levy - Mi Korasón.flac';

      const metadata = await mm.parseFile(path.join(samplePath, filename));

      expect(metadata.common, 'should include common tags').toBeTruthy();
      expect(metadata.format.tagTypes).toStrictEqual(['vorbis']);

      checkTags(metadata, 'vorbis', tag => tag);
    });
  });
});
