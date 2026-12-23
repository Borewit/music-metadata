import * as crypto from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { TagType } from '../lib/common/GenericTagTypes.js';
import { MetadataCollector } from '../lib/common/MetadataCollector.js';
import * as mm from '../lib/index.js';
import { type ICommonTagsResult, type IFormat, parseBuffer, parseFile, updateBuffer } from '../lib/index.js';
import { composerIds, fields, originalArtistIds } from './helpers/picard.js';
import { samplePath } from './helpers/util.js';

/* eslint-disable dot-notation, @typescript-eslint/dot-notation */

/**
 * Check if different header formats map to the same common output.
 * Picard storage mappings: https://picard-docs.musicbrainz.org/en/v2.13/appendices/tag_mapping.html
 * The expected common fields below are music-metadata's interpretation of those mappings.
 */
describe("Parsing of metadata saved by 'Picard' in audio files", () => {
  // Following function manage common mapping exceptions, for good or bad reasons

  function hasReleaseData(inputTagType: TagType): boolean {
    return inputTagType !== 'ID3v2.3';
  }

  function hasOriginalData(inputTagType: TagType): boolean {
    switch (inputTagType) {
      case 'ID3v2.3': // has original year, not the original date
        return false;
      default:
        return true;
    }
  }

  function calcHash(buf: Uint8Array): string {
    const hash = crypto.createHash('md5');
    hash.update(buf);
    return hash.digest('hex');
  }

  /**
   * Check common output
   * @param inputTagType Meta-data header format
   * @param common Common tag mapping
   */
  function checkCommonMapping(inputTagType: TagType, common: ICommonTagsResult) {
    // Compare expectedCommonTags with result.common
    expect(common.title, `${inputTagType} => common.title`).toBe("Sinner's Prayer");
    // Picard distinguishes the artist credit from the individual artist names.
    // https://picard-docs.musicbrainz.org/en/v2.13/appendices/tag_mapping.html#artists
    expect(common.artist, `${inputTagType} => common.artist`).toBe('Beth Hart & Joe Bonamassa');

    if (inputTagType === 'asf') {
      expect(common.artists, `${inputTagType} => common.artists`).toStrictEqual(['Joe Bonamassa', 'Beth Hart']);
      expect(common.mbArtistId, `${inputTagType} => common.musicbrainz_artistid`).toStrictEqual([
        '984f8239-8fe1-4683-9c54-10ffb14439e9',
        '3fe817fc-966e-4ece-b00a-76be43e7e73c'
      ]);
    } else {
      expect(common.artists, `${inputTagType} => common.artists`).toStrictEqual(['Beth Hart', 'Joe Bonamassa']);
      expect(common.mbArtistId, `${inputTagType} => common.musicbrainz_artistid`).toStrictEqual([
        '3fe817fc-966e-4ece-b00a-76be43e7e73c',
        '984f8239-8fe1-4683-9c54-10ffb14439e9'
      ]);
    }

    expect(common.albumArtist, 'common.albumArtist').toBe('Beth Hart & Joe Bonamassa');
    // Sort names contain punctuation that must not be interpreted as list separators.
    // https://picard-docs.musicbrainz.org/en/v2.13/appendices/tag_mapping.html#artist-sort-order
    expect(common.artistSort, `${inputTagType} => common.artistsort`).toBe('Hart, Beth & Bonamassa, Joe');
    expect(common.albumArtistSort, `${inputTagType} =>  common.albumArtistsort`).toStrictEqual(
      'Hart, Beth & Bonamassa, Joe'
    );
    expect(common.album, `${inputTagType} => common.album = Don't Explain`).toBe("Don't Explain");
    expect(common.trackNumber, `${inputTagType} => common.trackNumber`).toBe(1);
    expect(common.discNumber, `${inputTagType} => common.disk`).toStrictEqual(1);
    expect(common.trackTotal, `${inputTagType} => common.trackTotal`).toBe(inputTagType === 'asf' ? undefined : 10);
    expect(common.discTotal, `${inputTagType} => common.discTotal`).toBe(1);
    if (hasOriginalData(inputTagType)) {
      expect(common.originalDate, `${inputTagType} => common.originaldate = 2011-09-26`).toBe('2011-09-26');
    }
    if (hasReleaseData(inputTagType)) {
      expect(common.date, `${inputTagType} => common.date`).toBe('2011-09-27');
    }
    expect(common.year, `${inputTagType} => common.year`).toBe(2011);
    expect(common.originalYear, `${inputTagType} => common.year`).toBe(2011);
    expect(common.media, `${inputTagType} => common.media = CD`).toBe('CD');
    // https://picard-docs.musicbrainz.org/en/v2.13/appendices/tag_mapping.html#release-country
    expect(common.releaseCountry, `${inputTagType} => common.releasecountry`).toBe('US');
    expect(common.barcode, `${inputTagType} => common.barcode`).toBe('804879313915');
    expect(common.producers, `${inputTagType} => common.producer`).toStrictEqual(['Roy Weisman']);
    expect(common.labels, `${inputTagType} => common.label = 'J&R Adventures'`).toStrictEqual(['J&R Adventures']);
    expect(common.catalogNumber, `${inputTagType} => common.catalognumber = PRAR931391`).toStrictEqual(['PRAR931391']);
    expect(common.originalYear, `${inputTagType} => common.originalyear = 2011`).toBe(2011);
    expect(common.releaseStatus, `${inputTagType} => common.releasestatus = official`).toBe('official');
    expect(common.releaseType, `${inputTagType} => common.releasetype`).toStrictEqual(['album']);
    expect(common.mbReleaseId, `${inputTagType} => common.musicbrainz_albumid`).toBe(
      'e7050302-74e6-42e4-aba0-09efd5d431d8'
    );
    // Recording IDs and release-track IDs identify different MusicBrainz entities.
    // https://picard-docs.musicbrainz.org/en/v2.13/appendices/tag_mapping.html#musicbrainz-recording-id
    // https://picard-docs.musicbrainz.org/en/v2.13/appendices/tag_mapping.html#musicbrainz-track-id
    expect(common.mbRecordingId, `${inputTagType} => common.musicbrainz_recordingid`).toBe(
      'f151cb94-c909-46a8-ad99-fb77391abfb8'
    );

    if (inputTagType === 'asf') {
      expect(common.mbAlbumArtistId, `${inputTagType} => common.musicbrainz_albumArtistid`).toStrictEqual([
        '984f8239-8fe1-4683-9c54-10ffb14439e9',
        '3fe817fc-966e-4ece-b00a-76be43e7e73c'
      ]);
    } else {
      expect(common.mbAlbumArtistId, `${inputTagType} => common.musicbrainz_albumArtistid`).toStrictEqual([
        '3fe817fc-966e-4ece-b00a-76be43e7e73c',
        '984f8239-8fe1-4683-9c54-10ffb14439e9'
      ]);
    }

    expect(common.mbReleaseGroupId, `${inputTagType} => common.musicbrainz_releasegroupid`).toBe(
      'e00305af-1c72-469b-9a7c-6dc665ca9adc'
    );
    expect(common.mbReleaseTrackId, `${inputTagType} => common.musicbrainz_trackid`).toBe(
      'd062f484-253c-374b-85f7-89aab45551c7'
    );
    expect(common.asin, `${inputTagType} => common.asin`).toBe('B005NPEUB2');
    expect(common.acoustId, `${inputTagType} => common.acoustid_id`).toBe('09c06fac-679a-45b1-8ea0-6ce532318363');

    // TODO: ASF picture decoding returns invalid MIME metadata for this fixture.
    // Keep checking its common text tags while cover decoding is unresolved.
    if (inputTagType !== 'asf') {
      // Check front cover
      expect(common.picture[0].format, 'picture format').toBe('image/jpeg');
      expect(common.picture[0].data.length, 'picture length').toBe(98008);
      expect(calcHash(common.picture[0].data), 'hash front cover data').toBe('c57bec49b36ebf422018f82273d1995a');

      // Check back cover
      expect(common.picture[1].format, 'picture format').toBe('image/png');
      expect(common.picture[1].data.length, 'picture length').toBe(120291);
      expect(calcHash(common.picture[1].data), 'hash back cover data').toBe('90ec686eb82e745e737b2c7aa706eeaa');
    }

    // ISRC
    expect(common.isrcs, `${inputTagType} => common.isrc`).toStrictEqual(
      inputTagType === 'asf' ? ['USMH51100098', 'NLB931100460'] : ['NLB931100460', 'USMH51100098']
    );

    // Rating
    switch (inputTagType) {
      case 'APEv2':
      case 'iTunes':
        break; // Skip rating tests for mapping type

      default:
        expect(common.rating, `'${inputTagType}' has rating`).toBeDefined();
        expect(common.rating[0].rating, `'${inputTagType}': rating=3.0`).closeTo(0.6, 0.1);
    }
  }

  describe('Home fixtures', () => {
    function checkHomeCommonMapping(common: ICommonTagsResult, tagType: TagType = 'ID3v2.4') {
      const isAsf = tagType === 'asf';
      expect(common.title, 'common.title').toStrictEqual('Home');
      expect(common.artist, 'common.artist').toStrictEqual('Explosions in the Sky');
      expect(common.albumArtist, 'common.albumArtist').toStrictEqual('Explosions in the Sky');
      expect(common.album, 'common.album').toStrictEqual('Friday Night Lights: Original Motion Picture Soundtrack');
      expect(common.year, 'common.year').toStrictEqual(2004);
      expect(common.date, 'common.date').toStrictEqual('2004-10-12');
      // The Picard WMA fixture contains neither a track total nor an arranger tag.
      expect(common.trackNumber).toBe(5);
      expect(common.trackTotal).toBe(isAsf ? undefined : 14);
      expect(common.discNumber).toBe(1);
      expect(common.discTotal).toBe(1);
      expect(common.artists, 'common.artists').toStrictEqual(['Explosions in the Sky']);
      expect(common.albumArtists, 'common.albumArtists').toStrictEqual(['Explosions in the Sky']);
      expect(common.artistSort, 'common.artistsort').toBe('Explosions in the Sky');
      expect(common.albumArtistSort, 'common.albumArtistsort').toBe('Explosions in the Sky');
      expect(common.originalDate, 'common.originaldate').toBe('2004-10-12');
      expect(common.originalYear, 'common.originalyear').toBe(2004);
      expect(common.conductors, 'common.conductor').toStrictEqual(['David Campbell']);
      expect(common.producers, 'common.producer').toStrictEqual(
        isAsf
          ? ['Brian Grazer', 'Brian Reitzell', 'Justin Stanley', 'Peter Berg']
          : ['Peter Berg', 'Brian Grazer', 'Brian Reitzell', 'Justin Stanley']
      );
      // ASF stores repeated values across separate header objects, affecting their read order.
      expect(common.engineers, 'common.engineer').toStrictEqual(
        isAsf ? ['Justin Stanley', 'Richard Jory'] : ['Richard Jory', 'Justin Stanley']
      );
      expect(common.arrangers, 'common.arranger').toStrictEqual(isAsf ? undefined : ['David Campbell']);
      expect(common.mixers, 'common.mixer').toStrictEqual(
        isAsf ? ['Justin Stanley', 'Andy Brohard'] : ['Andy Brohard', 'Justin Stanley']
      );
      expect(common.releaseStatus, 'common.releasestatus').toBe('official');
      expect(common.releaseType, 'common.releasetype').toStrictEqual(
        isAsf ? ['soundtrack', 'album'] : ['album', 'soundtrack']
      );
      expect(common.script, 'common.script').toBe('Latn');
      expect(common.asin, 'common.asin').toBe('B000649YAM');

      expect(common.barcode, 'common.barcode').toStrictEqual('602498644102');
      expect(common.isrcs, 'common.isrc').toStrictEqual(['USUG10400421']);
      expect(common.labels, 'common.label').toStrictEqual(
        isAsf ? ['UMG Soundtracks', 'Hip‐O Records'] : ['Hip‐O Records', 'UMG Soundtracks']
      );
      expect(common.catalogNumber, 'common.catalognumber').toStrictEqual(['B0003663-02']);
      expect(common.releaseCountry, 'common.releasecountry').toStrictEqual('US');
      expect(common.media, 'common.media').toStrictEqual('CD');
      expect(common.mbArtistId, 'MusicBrainz Artist Id').toStrictEqual(['4236acde-2ce2-441c-a3d4-38d55f1b5474']);
      expect(common.mbRecordingId, 'MusicBrainz Recording Id').toStrictEqual('84851150-a196-48fa-ada5-1a012b1cd9ed');
      expect(common.mbAlbumArtistId, 'MusicBrainz Release Artist Id').toStrictEqual([
        '4236acde-2ce2-441c-a3d4-38d55f1b5474'
      ]);
      expect(common.mbReleaseGroupId, 'MusicBrainz Release Group Id').toStrictEqual(
        'afe7c5d8-f8bc-32cf-b77d-8fb8561989a7'
      );
      expect(common.mbReleaseId, 'MusicBrainz Release Id').toStrictEqual('2644f258-0619-4beb-a150-0c0069ca6699');
      expect(common.mbReleaseTrackId, 'MusicBrainz Track Id').toStrictEqual('d87d56d0-9bd3-3199-8ff3-d03dff3abb13');
    }

    it('should expose all common tags from home_id3v2.4.mp3', async () => {
      const filename = 'picard/home_id3v2.4.mp3';
      const filePath = path.join(samplePath, filename);

      const metadata = await parseFile(filePath, { duration: true });
      const { common, format, quality } = metadata;

      expect(format.tagTypes, 'format.tagTypes').toStrictEqual(['ID3v2.4', 'ID3v1']);
      expect(quality.warnings, 'quality.warnings').toStrictEqual([]);
      expect(format.duration, 'format.duration').toStrictEqual(0.7836734693877551);

      checkHomeCommonMapping(common);
      // The current Picard save does not contain the extra tags from the old fixture.
      for (const field of [
        'genres',
        'composers',
        'performer:instrument',
        'averageLevel',
        'peakLevel',
        'picture'
      ] as const) {
        expect(common[field], `common.${field}`).toBeUndefined();
      }
    });

    // These conversions were tagged independently in Picard.
    const taggedFixtures: [string, TagType[], string][] = [
      // Despite its filename, Picard saved this fixture with ID3v2.4.
      ['home_id3v2.3.mp3', ['ID3v2.4', 'ID3v1'], 'MPEG'],
      ['home.mp3', ['ID3v2.4', 'ID3v1'], 'MPEG'],
      ['home_ape.aac', ['APEv2'], 'ADTS/MPEG-4'],
      ['home.flac', ['vorbis'], 'FLAC'],
      ['home.ogg', ['vorbis'], 'Ogg'],
      ['home.opus', ['vorbis'], 'Ogg'],
      ['home.ape', ['APEv2'], "Monkey's Audio"],
      ['home.wv', ['APEv2'], 'WavPack'],
      ['home.mpc', ['APEv2'], 'Musepack, SV8'],
      ['home.wav', ['ID3v2.4', 'exif'], 'WAVE'],
      ['home.m4a', ['iTunes'], 'M4A/isom/iso2'],
      ['home.alac.m4a', ['iTunes'], 'M4A/isom/iso2']
    ];

    for (const [filename, tagTypes, container] of taggedFixtures) {
      it(`should expose Picard tags through the common interface for ${filename}`, async () => {
        const { common, format, quality } = await parseFile(path.join(samplePath, 'picard', filename));

        expect(format.tagTypes, 'format.tagTypes').toStrictEqual(tagTypes);
        expect(format.container, 'format.container').toBe(container);
        expect(quality.warnings, 'quality.warnings').toStrictEqual([]);
        checkHomeCommonMapping(common);
      });
    }

    it('should expose Picard tags through the common interface for home.wma', async () => {
      const { common, format, quality } = await parseFile(path.join(samplePath, 'picard', 'home.wma'));

      expect(format.container, 'format.container').toBe('ASF/audio');
      expect(format.codec, 'format.codec').toBe('Windows Media Audio V8');
      expect(format.sampleRate, 'format.sampleRate').toBe(44100);
      expect(format.numberOfChannels, 'format.numberOfChannels').toBe(2);
      expect(format.tagTypes, 'format.tagTypes').toStrictEqual(['asf']);

      expect(quality.warnings, 'quality.warnings').toStrictEqual([]);
      checkHomeCommonMapping(common, 'asf');
    });
  });

  describe('Vorbis mappings', () => {
    it('should map FLAC/Vorbis', async () => {
      const filename = "flac/MusicBrainz - Beth Hart - Sinner's Prayer.flac";

      function checkFormat(format) {
        expect(format.container, 'format.container').toBe('FLAC');
        expect(format.codec, 'format.codec').toBe('FLAC');
        expect(format.duration, 'format.duration = 2.123 seconds').toBe(2.1229931972789116);
        expect(format.sampleRate, 'format.sampleRate = 44100 samples/sec').toBe(44100);
        expect(format.bitsPerSample, 'format.bitsPerSample = 16 bits').toBe(16);
        expect(format.numberOfChannels, 'format.numberOfChannels = 2 channels').toBe(2);
      }

      // Parse flac/Vorbis file
      const metadata = await parseFile(path.join(samplePath, filename));
      expect(metadata, 'should return metadata').toBeDefined();

      checkFormat(metadata.format);

      checkCommonMapping('vorbis', metadata.common);
    });

    it('should map ogg/Vorbis', async () => {
      const filePath = path.join(samplePath, "ogg/MusicBrainz - Beth Hart - Sinner's Prayer.ogg");

      // Parse ogg/Vorbis file
      const metadata = await parseFile(filePath);
      expect(metadata, 'should return metadata').toBeDefined();

      // Check common mappings
      checkCommonMapping('vorbis', metadata.common);
    });
  });

  describe('APEv2 header', () => {
    it("should map Monkey's Audio / APEv2", async () => {
      const filePath = path.join(samplePath, "ape/MusicBrainz - Beth Hart - Sinner's Prayer.ape");

      function checkFormat(format) {
        expect(format.duration, 'format.duration = 2.123 seconds').toBe(2.1229931972789116);
        expect(format.sampleRate, 'format.sampleRate').toBe(44100);
        expect(format.sampleRate, 'format.sampleRate').toBe(44100);
        expect(format.bitsPerSample, 'format.bitsPerSample').toBe(16);
        expect(format.numberOfChannels, 'format.numberOfChannels').toBe(2);
      }

      // Run with default options
      const metadata = await parseFile(filePath);
      expect(metadata, 'should return metadata').toBeDefined();

      checkFormat(metadata.format);

      checkCommonMapping('APEv2', metadata.common);
    });

    it('should map WavPack / APEv2', async () => {
      const filePath = path.join(samplePath, 'wavpack', "MusicBrainz - Beth Hart - Sinner's Prayer.wv");

      function checkFormat(format) {
        expect(format.duration, 'format.duration = 2.123 seconds').toBe(2.1229931972789116);
        expect(format.sampleRate, 'format.sampleRate').toBe(44100);
        expect(format.sampleRate, 'format.sampleRate').toBe(44100);
        expect(format.bitsPerSample, 'format.bitsPerSample').toBe(16);
        expect(format.numberOfChannels, 'format.numberOfChannels').toBe(2);
      }

      // Run with default options
      const metadata = await parseFile(filePath);
      expect(metadata, 'should return metadata').toBeDefined();

      checkFormat(metadata.format);

      checkCommonMapping('APEv2', metadata.common);
    });
  });

  describe('ID3v2.3 header', () => {
    it('MP3 / ID3v2.3', async () => {
      const filePath = path.join(samplePath, "mp3/MusicBrainz - Beth Hart - Sinner's Prayer [id3v2.3].V2.mp3");

      function checkFormat(format) {
        expect(format.tagTypes, 'format.tagTypes').toStrictEqual(['ID3v2.3']);
        expect(format.container, 'format.container').toStrictEqual('MPEG');
        expect(format.codec, 'format.codec').toStrictEqual('MPEG 1 Layer 3');
        expect(format.duration, 'format.duration').toBe(2.1681632653061222);
        expect(format.sampleRate, 'format.sampleRate').toBe(44100);
        expect(format.numberOfChannels, 'format.numberOfChannels').toBe(2);
        expect(format.codecProfile, 'format.codecProfile').toBe('V2');
        expect(format.tool, 'format.tool').toBe('LAME 3.99r');
      }

      // Run with default options
      const metadata = await parseFile(filePath);
      expect(metadata, 'should return metadata').toBeDefined();

      checkFormat(metadata.format);

      checkCommonMapping('ID3v2.3', metadata.common);
    });

    /**
     * Historical fixture workaround for Picard issue PICARD-653.
     * This file has been fixed with Mp3Tag to have a valid ID3v2.3 tag
     */
    it('should map RIFF/WAVE/PCM / ID3v2.3', async () => {
      const filePath = path.join(samplePath, "wav/MusicBrainz - Beth Hart - Sinner's Prayer [id3v2.3].wav");

      function checkFormat(format: IFormat) {
        expect(format.container, 'format.container').toBe('WAVE');
        expect(format.tagTypes, 'format.tagTypes)').to.have.members(['exif', 'ID3v2.3']);
        expect(format.sampleRate, 'format.sampleRate = 44.1 kHz').toBe(44100);
        expect(format.bitsPerSample, 'format.bitsPerSample = 16 bits').toBe(16);
        expect(format.numberOfChannels, 'format.numberOfChannels = 2 channels').toBe(2);
        expect(format.numberOfSamples, 'format.numberOfSamples = 88200').toBe(93624);
        expect(format.duration, 'format.duration = 2 seconds').toBe(2.1229931972789116);
      }

      // Parse the fixture
      const result = await parseFile(filePath);
      // Check audio format
      checkFormat(result.format);

      checkCommonMapping('ID3v2.3', result.common);
    });
  });

  describe('ID3v2.4 header', () => {
    it('should map MP3/ID3v2.4 header', async () => {
      const filePath = path.join(samplePath, "mp3/MusicBrainz - Beth Hart - Sinner's Prayer [id3v2.4].V2.mp3");

      function checkFormat(format: IFormat) {
        expect(format.tagTypes, 'format.tagTypes').toStrictEqual(['ID3v2.4']);
        expect(format.container, 'format.container').toBe('MPEG');
        expect(format.codec, 'format.codec').toBe('MPEG 1 Layer 3');
        expect(format.codecProfile, 'format.codecProfile = V2').toBe('V2');
        expect(format.tool, 'format.tool').toBe('LAME 3.99r');
        expect(format.duration, 'format.duration').toBe(2.1681632653061222);
        expect(format.sampleRate, 'format.sampleRate = 44.1 kHz').toBe(44100);
        expect(format.numberOfChannels, 'format.numberOfChannels').toBe(2);
      }

      // Run with default options
      const metadata = await parseFile(filePath);

      expect(metadata, 'should return metadata').toBeDefined();

      checkFormat(metadata.format);

      checkCommonMapping('ID3v2.4', metadata.common);
    });

    it('should parse AIFF/ID3v2.4 audio file', async () => {
      const filePath = path.join(samplePath, "aiff/MusicBrainz - Beth Hart - Sinner's Prayer [id3v2.4].aiff");

      function checkFormat(format: IFormat) {
        expect(format.container, "format.container = 'AIFF'").toBe('AIFF');
        expect(format.tagTypes, "format.tagTypes = 'ID3v2.4'").toStrictEqual(['ID3v2.4']);
        expect(format.sampleRate, 'format.sampleRate = 44.1 kHz').toBe(44100);
        expect(format.bitsPerSample, 'format.bitsPerSample = 16 bits').toBe(16);
        expect(format.numberOfChannels, 'format.numberOfChannels = 2 channels').toBe(2);
        expect(format.numberOfSamples, 'format.bitsPerSample = 93624').toBe(93624);
        expect(format.duration, 'format.duration = ~2.123').toBe(2.1229931972789116);
      }

      // Parse the fixture
      const metadata = await parseFile(filePath);
      expect(metadata, 'should return metadata').toBeDefined();

      // Check audio format
      checkFormat(metadata.format);

      // Check common tag mappings
      checkCommonMapping('ID3v2.4', metadata.common);
    });
  });

  it('should map M4A / (Apple) iTunes header', async () => {
    const filePath = path.join(samplePath, "mp4/MusicBrainz - Beth Hart - Sinner's Prayer.m4a");

    function checkFormat(format: IFormat) {
      expect(format.tagTypes, 'format.tagTypes').toStrictEqual(['iTunes']);
      expect(format.container, 'format.container').toBe('M4A/mp42/isom');
      expect(format.codec, 'format.codec').toBe('ALAC');
      expect(format.lossless, 'ALAC is a lossless format').toBe(true);
      expect(format.duration, 'format.duration').toBe(2.1229931972789116);
      expect(format.sampleRate, 'format.sampleRate = 44.1 kHz').toBe(44100);
      expect(format.bitsPerSample, 'format.bitsPerSample').toBe(16);
      expect(format.numberOfChannels, 'format.numberOfChannels').toBe(2);
    }

    function checkCommonTags(common) {
      expect(common.picture[0].format, 'picture format').toBe('image/jpeg');
      expect(common.picture[0].data.length, 'picture length').toBe(98008);
    }

    // Run with default options
    const metadata = await parseFile(filePath);
    expect(metadata, 'should return metadata').toBeDefined();

    checkFormat(metadata.format);

    checkCommonTags(metadata.common);
    checkCommonMapping('iTunes', metadata.common);
  });

  it('should map WMA/ASF header', async () => {
    const filePath = path.join(samplePath, "asf/MusicBrainz - Beth Hart - Sinner's Prayer.wma");

    function checkFormat(format: IFormat) {
      expect(format.tagTypes, 'format.tagTypes = asf').toStrictEqual(['asf']);
      expect(format.bitrate, 'format.bitrate = 320000').toBe(320000);
      expect(format.container, 'format.container').toBe('ASF/audio');
      expect(format.codec, 'format.codec').toBe('Windows Media Audio V8');
      expect(format.duration, 'format.duration').closeTo(2.135, 1 / 10000);
      // TODO: ASF parsing does not expose sample rate, bit depth or channel count
      // for this fixture. Add assertions once those audio properties are available.
    }

    // Parse wma/asf file
    const metadata = await parseFile(filePath);

    expect(metadata, 'should return metadata').toBeDefined();

    // Check wma format
    checkFormat(metadata.format);

    // Check common tag mappings
    checkCommonMapping('asf', metadata.common);
  });

  /**
   * Picard's "Join ID3v23 tags with" setting is configurable; '/' is the choice
   * in this legacy fixture, not a separator required for every Picard file.
   * Returning separate common values is our compatibility contract for it.
   * The ID3v2.4 fixture instead uses native multi-value text frames.
   * https://picard-docs.musicbrainz.org/en/v2.13/config/options_tags_compatibility_id3.html
   */
  describe('Multi-value compatibility', () => {
    const expected: [keyof ICommonTagsResult, string[]][] = [
      // TXXX:Artists: https://picard-docs.musicbrainz.org/en/v2.13/appendices/tag_mapping.html#artists
      ['artists', ['Beth Hart', 'Joe Bonamassa']],
      // https://picard-docs.musicbrainz.org/en/v2.13/appendices/tag_mapping.html#musicbrainz-artist-id
      ['mbArtistId', ['3fe817fc-966e-4ece-b00a-76be43e7e73c', '984f8239-8fe1-4683-9c54-10ffb14439e9']],
      // https://picard-docs.musicbrainz.org/en/v2.13/appendices/tag_mapping.html#musicbrainz-release-artist-id
      ['mbAlbumArtistId', ['3fe817fc-966e-4ece-b00a-76be43e7e73c', '984f8239-8fe1-4683-9c54-10ffb14439e9']],
      // TSRC: https://picard-docs.musicbrainz.org/en/v2.13/appendices/tag_mapping.html#isrc
      ['isrcs', ['NLB931100460', 'USMH51100098']]
    ];

    for (const version of ['2.3', '2.4']) {
      describe(`ID3v${version}`, () => {
        let common: ICommonTagsResult;

        beforeAll(async () => {
          const filePath = path.join(
            samplePath,
            'mp3',
            `MusicBrainz - Beth Hart - Sinner's Prayer [id3v${version}].V2.mp3`
          );
          const metadata = await parseFile(filePath);
          expect(metadata.format.tagTypes).toContain(`ID3v${version}`);
          common = metadata.common;
        });

        for (const [field, values] of expected) {
          it(`should preserve separate ${field} values`, () => {
            expect(common[field]).toStrictEqual(values);
          });
        }
      });
    }
  });

  describe('Contributor mappings to common metadata', () => {
    // Picard stores each contributor role independently. Check common output to catch lost role mappings.
    const credits: [keyof ICommonTagsResult, string[]][] = [
      // https://picard-docs.musicbrainz.org/en/v2.13/appendices/tag_mapping.html#producers
      ['producers', ['Roy Weisman']],
      // https://picard-docs.musicbrainz.org/en/v2.13/appendices/tag_mapping.html#engineer
      ['engineers', ['James McCullagh', 'Jared Kvitka']],
      // https://picard-docs.musicbrainz.org/en/v2.13/appendices/tag_mapping.html#arranger
      ['arrangers', ['Jeff Bova']],
      [
        'performer:instrument',
        [
          'Carmine Rojas (bass guitar)',
          'The Bovaland Orchestra (orchestra)',
          'Anton Fig (drums)',
          'Blondie Chaplin (guitar)',
          'Joe Bonamassa (guitar)',
          'Anton Fig (percussion)',
          'Arlan Schierbaum (keyboard)',
          'Beth Hart (vocals)',
          'Joe Bonamassa (vocals)',
          'Beth Hart (piano)'
        ]
      ]
    ];
    const fixtures = [
      ['ID3v2.3 / IPLS', "mp3/MusicBrainz - Beth Hart - Sinner's Prayer [id3v2.3].V2.mp3"],
      ['ID3v2.4 / TIPL', "mp3/MusicBrainz - Beth Hart - Sinner's Prayer [id3v2.4].V2.mp3"],
      ['FLAC / Vorbis', "flac/MusicBrainz - Beth Hart - Sinner's Prayer.flac"],
      ['Ogg / Vorbis', "ogg/MusicBrainz - Beth Hart - Sinner's Prayer.ogg"],
      ["Monkey's Audio / APEv2", "ape/MusicBrainz - Beth Hart - Sinner's Prayer.ape"],
      ['WavPack / APEv2', "wavpack/MusicBrainz - Beth Hart - Sinner's Prayer.wv"]
    ];

    for (const [format, filename] of fixtures) {
      describe(format, () => {
        let common: ICommonTagsResult;

        beforeAll(async () => {
          const metadata = await parseFile(path.join(samplePath, filename));
          common = metadata.common;
        });

        for (const [role, names] of credits) {
          it(`should map all ${role} credits without mixing roles`, () => {
            expect(common[role]).toStrictEqual(names);
          });
        }

        it('writes contributor common values with the same result as Picard', async () => {
          const input = await readFile(path.join(samplePath, filename));
          const options = format.startsWith('ID3v2.3') ? { replaceId3: true } : {};
          const clear = Object.fromEntries(credits.map(([role]) => [role, null]));
          const cleared = await updateBuffer(input, clear, options);
          const empty = (await parseBuffer(cleared)).common;
          for (const [role] of credits) {
            expect(empty[role], `clear ${role}`).toBeUndefined();
          }
          const patch = Object.fromEntries(credits.map(([role]) => [role, common[role]]));
          const rewritten = (await parseBuffer(await updateBuffer(cleared, patch))).common;
          for (const [role, names] of credits) {
            expect(rewritten[role]).toStrictEqual(names);
          }
        });
      });
    }
  });
});

/**
 * Ensure the mapping of native comments field to the common comments field is done correctly
 * Ref: https://github.com/Borewit/music-metadata/issues/50
 */
describe('Mapping of common comment tag', () => {
  describe('Vorbis', () => {
    it('FLAC/Vorbis', async () => {
      const filePath = path.join(samplePath, "flac/MusicBrainz - Beth Hart - Sinner's Prayer.flac");

      // Parse flac/Vorbis file
      const metadata = await mm.parseFile(filePath);
      expect(metadata.common.comments).toStrictEqual([{ text: 'Test 123' }]);
    });

    it('should map ogg/Vorbis', async () => {
      const filePath = path.join(samplePath, "ogg/MusicBrainz - Beth Hart - Sinner's Prayer.ogg");

      // Parse ogg/Vorbis file
      const metadata = await mm.parseFile(filePath);
      expect(metadata.common.comments).toStrictEqual([{ text: 'Test 123' }]);
    });
  });

  describe('APEv2 header', async () => {
    it("Monkey's Audio / APEv2", async () => {
      const filePath = path.join(samplePath, "ape/MusicBrainz - Beth Hart - Sinner's Prayer.ape");

      // Run with default options
      const metadata = await mm.parseFile(filePath);
      expect(metadata.common.comments).toStrictEqual([{ text: 'Test 123' }]);
    });

    it('WavPack / APEv2', async () => {
      const filePath = path.join(samplePath, 'wavpack', "MusicBrainz - Beth Hart - Sinner's Prayer.wv");

      // Run with default options
      const metadata = await mm.parseFile(filePath);
      expect(metadata.common.comments).toStrictEqual([{ text: 'Test 123' }]);
    });
  });

  describe('ID3v2.3 header', async () => {
    it('MP3 / ID3v2.3', async () => {
      const filePath = path.join(samplePath, "mp3/MusicBrainz - Beth Hart - Sinner's Prayer [id3v2.3].V2.mp3");

      // Run with default options
      const metadata = await mm.parseFile(filePath);
      expect(metadata.common.comments).toStrictEqual([
        {
          descriptor: '',
          language: 'eng',
          text: 'Test 123'
        }
      ]);
    });

    it('RIFF/WAVE/PCM / ID3v2.3', async () => {
      const filePath = path.join(samplePath, "wav/MusicBrainz - Beth Hart - Sinner's Prayer [id3v2.3].wav");

      const metadata = await mm.parseFile(filePath);
      expect(metadata.common.comments).toStrictEqual([
        {
          descriptor: '',
          language: 'eng',
          text: 'Test 123'
        }
      ]);
    });
  });

  describe('ID3v2.4 header', () => {
    it('MP3/ID3v2.4 header', async () => {
      const filename = "mp3/MusicBrainz - Beth Hart - Sinner's Prayer [id3v2.4].V2.mp3";
      const filePath = path.join(samplePath, filename);

      // Run with default options
      const metadata = await mm.parseFile(filePath);
      expect(metadata.common.comments).toStrictEqual([
        {
          descriptor: '',
          language: 'eng',
          text: 'Test 123'
        }
      ]);
    });

    it('should parse AIFF/ID3v2.4 audio file', async () => {
      const filePath = path.join(samplePath, "aiff/MusicBrainz - Beth Hart - Sinner's Prayer [id3v2.4].aiff");

      // Run with default options
      const metadata = await mm.parseFile(filePath);
      expect(metadata.common.comments).toStrictEqual([
        {
          descriptor: '',
          language: 'eng',
          text: 'Test 123'
        }
      ]);
    });
  });

  it('should map M4A / (Apple) iTunes header', async () => {
    const filePath = path.join(samplePath, "mp4/MusicBrainz - Beth Hart - Sinner's Prayer.m4a");

    // Run with default options
    const metadata = await mm.parseFile(filePath);
    // Aggregation of '----:com.apple.iTunes:NOTES' & '©cmt'
    expect(metadata.common.comments).toStrictEqual([
      { text: 'Medieval CUE Splitter (www.medieval.it)' },
      { text: 'Test 123' }
    ]);
  });

  it('should map WMA/ASF header', async () => {
    // ToDo: update sample file
    const filePath = path.join(samplePath, "asf/MusicBrainz - Beth Hart - Sinner's Prayer.wma");

    // Parse wma/asf file
    const metadata = await mm.parseFile(filePath);
    expect(metadata.common.comments).toStrictEqual([{ text: 'Test 123' }]);
  });
});

describe('Additional Picard metadata through common', () => {
  for (const tagType of ['ID3v2.3', 'ID3v2.4'] as const) {
    it(`keeps production roles separate from instrument credits in ${tagType}`, async () => {
      const metadata = new MetadataCollector();
      if (tagType === 'ID3v2.3') {
        await metadata.addTag(tagType, 'IPLS', {
          producer: ['Producer'],
          guitar: ['Player', 'Player'],
          performer: ['Guest'],
          '': ['Soloist']
        });
      } else {
        await metadata.addTag(tagType, 'TIPL', { producer: ['Producer'], unknown: ['Not an instrument'] });
        await metadata.addTag(tagType, 'TMCL', { guitar: ['Player', 'Player'], performer: ['Guest'], '': ['Soloist'] });
      }
      expect(metadata.common.producers).toStrictEqual(['Producer']);
      expect(metadata.common['performer:instrument']).toStrictEqual(['Player (guitar)', 'Guest', 'Soloist']);
    });
  }

  for (const tagType of ['vorbis', 'APEv2'] as const) {
    for (const totalFirst of [true, false]) {
      it(`maps Picard movement names, numbers and totals in ${tagType}, total first: ${totalFirst}`, async () => {
        const metadata = new MetadataCollector();
        await metadata.addTag(tagType, 'MOVEMENTNAME', 'Allegro');
        for (const [key, value] of totalFirst
          ? [
              ['MOVEMENTTOTAL', '4'],
              ['MOVEMENT', '2']
            ]
          : [
              ['MOVEMENT', '2'],
              ['MOVEMENTTOTAL', '4']
            ]) {
          await metadata.addTag(tagType, key, value);
        }
        await metadata.addTag(tagType, 'SHOWMOVEMENT', '1');
        expect(metadata.common.movement).toBe('Allegro');
        expect(metadata.common.movementNumber).toBe(2);
        expect(metadata.common.movementTotal).toBe(4);
        expect(metadata.common.showMovement).toBe(true);
      });
    }
  }

  it('retains legacy Vorbis movement aliases, preferring the explicit name in either order', async () => {
    for (const nameFirst of [true, false]) {
      const metadata = new MetadataCollector();
      if (nameFirst) {
        await metadata.addTag('vorbis', 'MOVEMENTNAME', '123');
      }
      await metadata.addTag('vorbis', 'MOVEMENT', 'Legacy name');
      await metadata.addTag('vorbis', 'MOVEMENTNUMBER', '2/4');
      if (!nameFirst) {
        await metadata.addTag('vorbis', 'MOVEMENTNAME', '123');
      }
      expect(metadata.common.movement).toBe('123');
      expect(metadata.common.movementNumber).toBe(2);
      expect(metadata.common.movementTotal).toBe(4);
    }
  });

  for (const order of [
    [0, 1, 2],
    [0, 2, 1],
    [1, 0, 2],
    [1, 2, 0],
    [2, 0, 1],
    [2, 1, 0]
  ]) {
    for (const legacyIndex of ['2', '2/6', '3/6']) {
      it(`prefers canonical movement over legacy index ${legacyIndex}: ${order}`, async () => {
        // A dedicated total takes precedence over either pair, in every position.
        for (const totalPosition of [-1, 0, 1, 2, 3]) {
          const metadata = new MetadataCollector();
          const tags = [
            ['MOVEMENTNAME', 'Allegro'],
            ['MOVEMENT', '2/4'],
            ['MOVEMENTNUMBER', legacyIndex]
          ];
          const ordered = order.map(index => tags[index]);
          if (totalPosition >= 0) {
            ordered.splice(totalPosition, 0, ['MOVEMENTTOTAL', '8']);
          }
          for (const [key, value] of ordered) {
            await metadata.addTag('vorbis', key, value);
          }
          expect(metadata.common.movement).toBe('Allegro');
          expect(metadata.common.movementNumber).toBe(2);
          expect(metadata.common.movementTotal).toBe(totalPosition >= 0 ? 8 : 4);
        }
      });
    }
  }

  it('selects numeric and textual repeated Vorbis movements independently of tag order', async () => {
    const tags = [
      ['MOVEMENTNAME', 'Allegro'],
      ['MOVEMENT', '2/4'],
      ['MOVEMENT', 'Legacy title'],
      ['MOVEMENTNUMBER', '3/6']
    ];
    async function checkOrders(remaining: string[][], ordered: string[][] = []): Promise<void> {
      if (remaining.length === 0) {
        const metadata = new MetadataCollector();
        for (const [key, value] of ordered) {
          await metadata.addTag('vorbis', key, value);
        }
        expect(metadata.common.movement).toBe('Allegro');
        expect(metadata.common.movementNumber).toBe(2);
        expect(metadata.common.movementTotal).toBe(4);
        return;
      }
      for (let i = 0; i < remaining.length; i++) {
        await checkOrders(
          remaining.filter((_, index) => index !== i),
          [...ordered, remaining[i]]
        );
      }
    }
    await checkOrders(tags);
  });

  it('collects large repeated movement lists without rescanning preceding tags', async () => {
    const metadata = new MetadataCollector();
    for (let index = 1; index <= 50000; index++) {
      await metadata.addTag('vorbis', 'MOVEMENTNUMBER', String(index));
    }
    expect(metadata.common.movement).toBeUndefined();
    expect(metadata.common.movementNumber).toBe(50000);
    expect(metadata.common.movementTotal).toBe(undefined);
  }, 10000);

  for (const name of ['1984', '1/4']) {
    for (const numberFirst of [false, true]) {
      it(`preserves numeric legacy Vorbis name ${name}, number first: ${numberFirst}`, async () => {
        const metadata = new MetadataCollector();
        const tags = [
          ['MOVEMENT', name],
          ['MOVEMENTNUMBER', '2']
        ];
        for (const [key, value] of numberFirst ? tags.reverse() : tags) {
          await metadata.addTag('vorbis', key, value);
        }
        expect(metadata.common.movement).toBe(name);
        expect(metadata.common.movementNumber).toBe(2);
        expect(metadata.common.movementTotal).toBe(undefined);
      });
    }
  }

  it('maps APEv2 key and original artist, and the ID3 license alias', async () => {
    const ape = new MetadataCollector();
    await ape.addTag('APEv2', 'Key', 'C#m');
    await ape.addTag('APEv2', 'Original Artist', 'Original Artist');
    expect(ape.common.key).toBe('C#m');
    expect(ape.common.originalArtist).toBe('Original Artist');
    const id3 = new MetadataCollector();
    await id3.addTag('ID3v2.4', 'TXXX:LICENSE', 'CC BY 4.0');
    expect(id3.common.license).toBe('CC BY 4.0');
  });

  for (const [tagType, key] of [
    ['vorbis', 'FINGERPRINT'],
    ['iTunes', '----:com.apple.iTunes:fingerprint']
  ] as const) {
    it(`removes the MusicMagic wrapper from ${tagType} fingerprints`, async () => {
      const metadata = new MetadataCollector();
      await metadata.addTag(tagType, key, 'MusicMagic Fingerprintabc123');
      expect(metadata.common.musicIpFingerprint).toBe('abc123');
    });
  }

  it('does not mistake another Vorbis fingerprint scheme for MusicIP', async () => {
    const metadata = new MetadataCollector();
    await metadata.addTag('vorbis', 'FINGERPRINT', 'Other fingerprint');
    expect(metadata.common.musicIpFingerprint).toBeUndefined();
  });

  for (const field of fields.filter(field => field.common.startsWith('replayGain'))) {
    for (const [column, tagType] of [
      [0, 'ID3v2.4'],
      [1, 'vorbis'],
      [2, 'APEv2'],
      [3, 'iTunes'],
      [4, 'asf']
    ] as const) {
      it(`rejects invalid ${field.common} in ${tagType} without replacing a valid value`, async () => {
        const metadata = new MetadataCollector();
        await metadata.addTag(tagType, field.tags[column], field.value);
        for (const invalid of ['', 'NaN', 'Infinity', '1e999', '8 garbage', '8 dB junk']) {
          await metadata.addTag(tagType, field.tags[column], invalid);
        }
        expect(metadata.common[field.common]).toBe(field.expected);
        expect(metadata.quality.warnings).toHaveLength(6);
      });
    }
  }

  it('decodes slash-separated composer and original artist MBIDs in ID3v2.3', async () => {
    const source = await readFile(path.join(samplePath, 'picard/home.mp3'));
    const sourceSize = source.subarray(6, 10).reduce((size, byte) => (size << 7) | byte, 0);
    const frames = [
      ['MusicBrainz Composer Id', composerIds],
      ['MusicBrainz Original Artist Id', originalArtistIds]
    ] as const;
    const body = Buffer.concat(
      frames.map(([description, ids]) => {
        const text = Buffer.from(`\0${description}\0${ids.join('/')}`);
        const header = Buffer.alloc(10);
        header.write('TXXX');
        header.writeUInt32BE(text.length, 4);
        return Buffer.concat([header, text]);
      })
    );
    const header = Buffer.from([73, 68, 51, 3, 0, 0, 0, 0, body.length >> 7, body.length & 127]);
    const { common } = await parseBuffer(Buffer.concat([header, body, source.subarray(10 + sourceSize)]));
    expect(common.mbComposerId).toStrictEqual(composerIds);
    expect(common.mbOriginalArtistId).toStrictEqual(originalArtistIds);
  });

  it('does not treat binary ASF synchronized lyrics as common lyric objects', async () => {
    const metadata = new MetadataCollector();
    await metadata.addTag('asf', 'WM/Lyrics_Synchronised', new Uint8Array([1, 2, 3]));
    expect(metadata.common.lyrics).toBeUndefined();
    expect(metadata.quality.warnings).toHaveLength(1);
  });

  it('accepts loudness units but rejects negative ranges', async () => {
    const metadata = new MetadataCollector();
    await metadata.addTag('vorbis', 'REPLAYGAIN_TRACK_RANGE', '8.25 LU');
    await metadata.addTag('vorbis', 'REPLAYGAIN_TRACK_RANGE', '-1 dB');
    await metadata.addTag('vorbis', 'REPLAYGAIN_ALBUM_RANGE', '0 dB');
    await metadata.addTag('vorbis', 'REPLAYGAIN_REFERENCE_LOUDNESS', '-18 dB');
    expect(metadata.common.replayGainTrackRange).toBe(8.25);
    expect(metadata.common.replayGainAlbumRange).toBe(0);
    expect(metadata.common.replayGainReferenceLoudness).toBe(-18);
  });
});
