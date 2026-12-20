import type { AnyTagValue, ICommonTagsResult } from '../type.js';

export const tagTypes = [
  'vorbis',
  'ID3v1',
  'ID3v2.2',
  'ID3v2.3',
  'ID3v2.4',
  'APEv2',
  'asf',
  'iTunes',
  'exif',
  'matroska',
  'AIFF',
  'CAF'
] as const;

export type TagType = (typeof tagTypes)[number];

export type GenericTagId = keyof ICommonTagsResult;

export interface IGenericTag {
  id: GenericTagId;
  value: AnyTagValue;
}

export interface INativeTagMap {
  [index: string]: GenericTagId | undefined;
}

export interface ITagInfo {
  /**
   * True if result is an array
   */
  multiple: boolean;
  /**
   * True if the result is an array and each value in the array should be unique
   */
  unique?: boolean;
}

export type ITagInfoMap = Record<GenericTagId, ITagInfo>;

const single = { multiple: false, unique: true } as const;
const list = { multiple: true, unique: false } as const;
const uniqueList = { multiple: true, unique: true } as const;

// A ReplayGain min/max pair is a single value even though it is represented by an array.
type TagInfo<K extends GenericTagId> = K extends 'replayGainTrackMinMax' | 'replayGainAlbumMinMax'
  ? typeof single
  : NonNullable<ICommonTagsResult[K]> extends readonly unknown[]
    ? typeof list | typeof uniqueList
    : typeof single;

const commonTags: ITagInfoMap = {
  chapters: list,
  customTags: list,
  urls: list,
  year: single,
  trackNumber: single,
  discNumber: single,
  title: single,
  artist: single,
  artists: uniqueList,
  albumArtist: single,
  albumArtists: uniqueList,
  album: single,
  date: single,
  originalDate: single,
  originalYear: single,
  releaseDate: single,
  recordingDate: single,
  comments: list,
  genres: uniqueList,
  picture: uniqueList,
  composers: uniqueList,
  lyrics: list,
  albumSort: single,
  titleSort: single,
  work: single,
  artistSort: single,
  albumArtistSort: single,
  composerSort: single,
  lyricists: uniqueList,
  writers: uniqueList,
  conductors: uniqueList,
  remixers: uniqueList,
  arrangers: uniqueList,
  engineers: uniqueList,
  publishers: uniqueList,
  producers: uniqueList,
  djMixers: uniqueList,
  mixers: uniqueList,
  technicians: uniqueList,
  labels: uniqueList,
  grouping: single,
  subtitles: list,
  description: list,
  longDescription: single,
  discSubtitle: list,
  trackTotal: single,
  discTotal: single,
  movementTotal: single,
  compilation: single,
  rating: list,
  bpm: single,
  mood: single,
  media: single,
  catalogNumber: uniqueList,
  tvShow: single,
  tvShowSort: single,
  tvSeason: single,
  tvEpisode: single,
  tvEpisodeId: single,
  tvNetwork: single,
  podcast: single,
  podcastUrl: single,
  releaseStatus: single,
  releaseType: list,
  releaseCountry: single,
  script: single,
  language: single,
  copyright: single,
  license: single,
  encodedBy: single,
  encoderSettings: single,
  gapless: single,
  barcode: single,
  isrcs: list,
  asin: single,
  mbComposerId: list,
  mbOriginalArtistId: list,
  mbOriginalReleaseId: single,
  directors: list,
  originalFilename: single,
  itunesCddb1: single,
  replayGainAlbumRange: single,
  replayGainTrackRange: single,
  replayGainReferenceLoudness: single,
  mbRecordingId: single,
  mbReleaseTrackId: single,
  mbReleaseId: single,
  mbArtistId: list,
  mbAlbumArtistId: list,
  mbReleaseGroupId: single,
  mbWorkId: single,
  mbTrmId: single,
  mbDiscId: single,
  acoustId: single,
  acoustIdFingerprint: single,
  musicIpPuid: single,
  musicIpFingerprint: single,
  website: single,
  'performer:instrument': uniqueList,
  averageLevel: single,
  peakLevel: single,
  notes: list,
  originalAlbum: single,
  originalArtist: single,
  discogsArtistId: uniqueList,
  discogsReleaseId: single,
  discogsLabelId: single,
  discogsMasterReleaseId: single,
  discogsVotes: single,
  discogsRating: single,

  replayGainTrackGainRatio: single,
  replayGainTrackPeakRatio: single,
  replayGainTrackGain: single,
  replayGainTrackPeak: single,
  replayGainAlbumGain: single,
  replayGainAlbumPeak: single,
  replayGainUndo: single,
  replayGainTrackMinMax: single,
  replayGainAlbumMinMax: single,

  key: single,
  categories: list,
  hdVideo: single,
  keywords: list,
  movement: single,
  movementNumber: single,
  podcastId: single,
  showMovement: single,
  stik: single,
  playCounter: single
} satisfies { [K in GenericTagId]: TagInfo<K> };

export const commonTagsKeys = /* @__PURE__ */ Object.keys(commonTags) as GenericTagId[];

/**
 * @param alias Name of common tag
 * @returns {boolean|*} true if given alias is mapped as a singleton', otherwise false
 */
export function isSingleton(alias: GenericTagId): boolean {
  return commonTags[alias]?.multiple === false;
}

/**
 * @param alias Common (generic) tag
 * @returns {boolean|*} true if given alias is a singleton or explicitly marked as unique
 */
export function isUnique(alias: GenericTagId): boolean {
  return commonTags[alias]?.unique !== false;
}
