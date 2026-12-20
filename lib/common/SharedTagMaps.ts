import type { GenericTagId } from './GenericTagTypes.js';

type TagMap = Record<string, GenericTagId>;

/** Add the frame or atom prefix once when the format's lookup table is built. */
export function prefixTags(prefix: string, tags: TagMap): TagMap {
  const result: TagMap = {};
  for (const [name, field] of Object.entries(tags)) {
    result[prefix + name] = field;
  }
  return result;
}

/** Descriptions shared by ID3 user text frames and iTunes freeform items. */
export const musicBrainzDescriptions: TagMap = {
  'MusicBrainz Composer Id': 'mbComposerId',
  'MusicBrainz Original Artist Id': 'mbOriginalArtistId',
  'MusicBrainz Original Album Id': 'mbOriginalReleaseId',
  'MusicBrainz Album Status': 'releaseStatus',
  'MusicBrainz Album Type': 'releaseType',
  /**
   * Release country as documented: https://picard.musicbrainz.org/docs/mappings/#cite_note-0
   */
  'MusicBrainz Album Release Country': 'releaseCountry',
  'MusicBrainz Release Track Id': 'mbReleaseTrackId',
  'MusicBrainz Album Id': 'mbReleaseId',
  'MusicBrainz Artist Id': 'mbArtistId',
  'MusicBrainz Album Artist Id': 'mbAlbumArtistId',
  'MusicBrainz Release Group Id': 'mbReleaseGroupId',
  'MusicBrainz Work Id': 'mbWorkId',
  'MusicBrainz Disc Id': 'mbDiscId',
  'MusicBrainz TRM Id': 'mbTrmId'
};

/** Names with identical spelling in Vorbis comments and APEv2 items. */
export const musicBrainzIds: TagMap = {
  MUSICBRAINZ_COMPOSERID: 'mbComposerId',
  MUSICBRAINZ_ORIGINALARTISTID: 'mbOriginalArtistId',
  MUSICBRAINZ_ORIGINALALBUMID: 'mbOriginalReleaseId',
  MUSICBRAINZ_ALBUMID: 'mbReleaseId',
  MUSICBRAINZ_ARTISTID: 'mbArtistId',
  MUSICBRAINZ_ALBUMARTISTID: 'mbAlbumArtistId',
  MUSICBRAINZ_RELEASEGROUPID: 'mbReleaseGroupId',
  MUSICBRAINZ_WORKID: 'mbWorkId',
  MUSICBRAINZ_TRMID: 'mbTrmId',
  MUSICBRAINZ_DISCID: 'mbDiscId'
};

export const replayGainTags: TagMap = {
  REPLAYGAIN_ALBUM_RANGE: 'replayGainAlbumRange',
  REPLAYGAIN_TRACK_RANGE: 'replayGainTrackRange',
  REPLAYGAIN_REFERENCE_LOUDNESS: 'replayGainReferenceLoudness',
  REPLAYGAIN_TRACK_GAIN: 'replayGainTrackGain',
  REPLAYGAIN_TRACK_PEAK: 'replayGainTrackPeak',
  REPLAYGAIN_ALBUM_GAIN: 'replayGainAlbumGain',
  REPLAYGAIN_ALBUM_PEAK: 'replayGainAlbumPeak'
};

export const discogsTags: TagMap = {
  DISCOGS_ARTIST_ID: 'discogsArtistId',
  DISCOGS_ARTISTS: 'artists',
  DISCOGS_ARTIST_NAME: 'artists',
  DISCOGS_ALBUM_ARTISTS: 'albumArtists',
  DISCOGS_CATALOG: 'catalogNumber',
  DISCOGS_COUNTRY: 'releaseCountry',
  DISCOGS_DATE: 'originalDate',
  DISCOGS_LABEL: 'labels',
  DISCOGS_LABEL_ID: 'discogsLabelId',
  DISCOGS_MASTER_RELEASE_ID: 'discogsMasterReleaseId',
  DISCOGS_RATING: 'discogsRating',
  DISCOGS_RELEASED: 'date',
  DISCOGS_RELEASE_ID: 'discogsReleaseId',
  DISCOGS_VOTES: 'discogsVotes'
};
