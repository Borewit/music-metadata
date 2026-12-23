import type { ICommonTagsResult } from '../../lib/index.js';

export const composerIds = ['af84b5c9-7ce4-4b86-9c5b-7f3f74b05349', '30a16c79-c396-4d2d-a061-bad32b5bac1d'];
export const originalArtistIds = ['4236acde-2ce2-441c-a3d4-38d55f1b5474', '984f8239-8fe1-4683-9c54-10ffb14439e9'];
// Native names in column order: ID3, Vorbis, APEv2, MP4, ASF.
export const fields: {
  common: keyof ICommonTagsResult;
  value: string | string[];
  expected: unknown;
  tags: (string | null)[];
}[] = [
  {
    common: 'mbComposerId',
    value: composerIds,
    expected: composerIds,
    tags: [
      'TXXX:MusicBrainz Composer Id',
      'MUSICBRAINZ_COMPOSERID',
      'Musicbrainz_Composerid',
      '----:com.apple.iTunes:MusicBrainz Composer Id',
      'MusicBrainz/Composer Id'
    ]
  },
  {
    common: 'mbOriginalArtistId',
    value: originalArtistIds,
    expected: originalArtistIds,
    tags: [
      'TXXX:MusicBrainz Original Artist Id',
      'MUSICBRAINZ_ORIGINALARTISTID',
      'Musicbrainz_Originalartistid',
      '----:com.apple.iTunes:MusicBrainz Original Artist Id',
      'MusicBrainz/Original Artist Id'
    ]
  },
  {
    common: 'mbOriginalReleaseId',
    value: '2644f258-0619-4beb-a150-0c0069ca6699',
    expected: '2644f258-0619-4beb-a150-0c0069ca6699',
    tags: [
      'TXXX:MusicBrainz Original Album Id',
      'MUSICBRAINZ_ORIGINALALBUMID',
      'Musicbrainz_Originalalbumid',
      '----:com.apple.iTunes:MusicBrainz Original Album Id',
      'MusicBrainz/Original Album Id'
    ]
  },
  {
    common: 'directors',
    value: ['Director A', 'Director B'],
    expected: ['Director A', 'Director B'],
    tags: ['TXXX:DIRECTOR', 'DIRECTOR', 'Director', '©dir', 'WM/Director']
  },
  {
    common: 'originalFilename',
    value: 'original track.wav',
    expected: 'original track.wav',
    tags: ['TOFN', 'ORIGINALFILENAME', 'Originalfilename', null, 'WM/OriginalFilename']
  },
  {
    common: 'itunesCddb1',
    value: 'CDDB data',
    expected: 'CDDB data',
    tags: ['TXXX:iTunes_CDDB_1', 'ITUNES_CDDB_1', 'itunes_cddb_1', '----:com.apple.iTunes:iTunes_CDDB_1', null]
  },
  {
    common: 'replayGainAlbumRange',
    value: '12.5 dB',
    expected: 12.5,
    tags: [
      'TXXX:REPLAYGAIN_ALBUM_RANGE',
      'REPLAYGAIN_ALBUM_RANGE',
      'REPLAYGAIN_ALBUM_RANGE',
      '----:com.apple.iTunes:REPLAYGAIN_ALBUM_RANGE',
      'REPLAYGAIN_ALBUM_RANGE'
    ]
  },
  {
    common: 'replayGainTrackRange',
    value: '8.25',
    expected: 8.25,
    tags: [
      'TXXX:REPLAYGAIN_TRACK_RANGE',
      'REPLAYGAIN_TRACK_RANGE',
      'REPLAYGAIN_TRACK_RANGE',
      '----:com.apple.iTunes:REPLAYGAIN_TRACK_RANGE',
      'REPLAYGAIN_TRACK_RANGE'
    ]
  },
  {
    common: 'replayGainReferenceLoudness',
    value: '89.0 dB',
    expected: 89,
    tags: [
      'TXXX:REPLAYGAIN_REFERENCE_LOUDNESS',
      'REPLAYGAIN_REFERENCE_LOUDNESS',
      'REPLAYGAIN_REFERENCE_LOUDNESS',
      '----:com.apple.iTunes:REPLAYGAIN_REFERENCE_LOUDNESS',
      'REPLAYGAIN_REFERENCE_LOUDNESS'
    ]
  }
];
