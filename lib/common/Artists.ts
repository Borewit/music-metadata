import type { ICommonTagsResult } from '../type.js';

type ArtistTags = Pick<ICommonTagsResult, 'artist' | 'artists'>;

/**
 * Return the display credit, or join the artist list with commas, also for repeated artist fields.
 * Same as `common.getArtist()`, for common tags which lost their methods, such as a copy or parsed JSON.
 * @param common Usually metadata.common
 * @returns Display credit, if any
 */
export function getArtist(common: ArtistTags): string | undefined {
  const { artist, artists } = common;
  // Repeated artist fields give the first value as artist, and all values as artists
  const repeated = artists !== undefined && artists.length > 1 && artists[0] === artist;
  if (artist !== undefined && !repeated) {
    return artist;
  }
  return artists?.length ? artists.join(', ') : artist;
}

/**
 * Return the artist list, or a one-entry list containing the display credit.
 * Same as `common.getArtists()`, for common tags which lost their methods, such as a copy or parsed JSON.
 * @param common Usually metadata.common
 * @returns List of artists, if any
 */
export function getArtists(common: ArtistTags): string[] | undefined {
  return common.artists ?? (common.artist !== undefined ? [common.artist] : undefined);
}
