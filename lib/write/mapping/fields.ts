import type { GenericTagId, INativeTagMap } from '../../common/GenericTagTypes.js';

/** Group the reader's native names by common field, preserving their order for APEv2 and ASF. */
export function nativeAliases(tagMap: INativeTagMap): Map<string, string[]> {
  const aliases = new Map<string, string[]>();
  for (const [key, field] of Object.entries(tagMap)) {
    if (field !== undefined) {
      aliases.set(field, [...(aliases.get(field) ?? []), key]);
    }
  }
  return aliases;
}

/**
 * Use the reader's spelling for text fields with one native name.
 * Where several names read as the same field, choose explicitly so adding or reordering aliases cannot change writes.
 */
export function textFieldName(tagMap: INativeTagMap, preferred: Partial<Record<GenericTagId, string>>) {
  const aliases = nativeAliases(tagMap);
  return (field: GenericTagId): string => {
    const names = aliases.get(field);
    const name = preferred[field] ?? (names?.length === 1 ? names[0] : undefined);
    if (!name) {
      throw new Error(`Missing canonical text field for ${field}`);
    }
    return name;
  };
}

export const EXTRA_COMMON_FIELDS = [
  'mbComposerId',
  'mbOriginalArtistId',
  'mbOriginalReleaseId',
  'directors',
  'originalFilename',
  'itunesCddb1',
  'replayGainAlbumRange',
  'replayGainTrackRange',
  'replayGainReferenceLoudness',
  'albumSort',
  'titleSort',
  'work',
  'composerSort',
  'djMixers',
  'description',
  'longDescription',
  'discSubtitle',
  'compilation',
  'tvShow',
  'tvShowSort',
  'tvSeason',
  'tvEpisode',
  'tvEpisodeId',
  'tvNetwork',
  'podcast',
  'podcastUrl',
  'language',
  'license',
  'encodedBy',
  'encoderSettings',
  'gapless',
  'mbTrmId',
  'mbDiscId',
  'acoustIdFingerprint',
  'musicIpPuid',
  'musicIpFingerprint',
  'averageLevel',
  'peakLevel',
  'originalAlbum',
  'originalArtist',
  'discogsArtistId',
  'discogsReleaseId',
  'discogsLabelId',
  'discogsMasterReleaseId',
  'discogsVotes',
  'discogsRating',
  'key',
  'categories',
  'hdVideo',
  'keywords',
  'movement',
  'podcastId',
  'showMovement',
  'stik',
  'playCounter'
] as const;
