import { CommonTagMapper } from '../../common/GenericTagMapper.js';
import { isSingleton } from '../../common/GenericTagTypes.js';
import { VorbisMovement } from '../../common/VorbisMovement.js';
import { isLrc } from '../../lrc/LyricsParser.js';
import { chapterKey } from '../../ogg/vorbis/VorbisChapters.js';
import { vorbisTagMap } from '../../ogg/vorbis/VorbisTagMapper.js';
import type { ICommonTagsResult } from '../../type.js';
import { InvalidPatchError } from '../core/errors.js';
import { matchSources, normalizeLyrics, vorbisLrc } from '../core/lyrics.js';
import { normalizeComments, normalizeNumberPair, numberValue, textValues } from '../core/patch.js';
import type { TextPatch } from '../core/types.js';
import { makeChapterComments } from '../vorbis/chapters.js';
import type { VorbisComment, VorbisFields } from '../vorbis/comment.js';
import type { InternalPatch } from './common.js';
import { commonText, structuredText } from './common.js';
import { EXTRA_COMMON_FIELDS, textFieldName } from './fields.js';

/** Vorbis Comment field name. */
const fieldName = textFieldName(vorbisTagMap, {
  albumArtist: 'ALBUMARTIST',
  artists: 'ARTISTS',
  albumArtists: 'ALBUMARTISTS',
  date: 'DATE',
  originalDate: 'ORIGINALDATE',
  genres: 'GENRE',
  labels: 'LABEL',
  catalogNumber: 'CATALOGNUMBER',
  releaseCountry: 'RELEASECOUNTRY',
  key: 'KEY',
  acoustIdFingerprint: 'ACOUSTID_FINGERPRINT',
  musicIpFingerprint: 'MUSICIP_FINGERPRINT'
});

/** Patch property names, in the order in which new fields are written. */
const textFields = [
  'notes',
  'barcode',
  'releaseCountry',
  'asin',
  'albumArtistSort',
  'artistSort',
  'script',
  'releaseStatus',
  'releaseType',
  'acoustId',
  'title',
  'artist',
  'artists',
  'albumArtist',
  'albumArtists',
  'album',
  'date',
  'originalDate',
  'releaseDate',
  'recordingDate',
  'genres',
  'composers',
  'lyricists',
  'writers',
  'conductors',
  'remixers',
  'arrangers',
  'engineers',
  'producers',
  'mixers',
  'technicians',
  'labels',
  'catalogNumber',
  'isrcs',
  'copyright',
  'media',
  'mood',
  'grouping',
  'subtitles',
  'website',
  'mbRecordingId',
  'mbReleaseTrackId',
  'mbReleaseId',
  'mbArtistId',
  'mbAlbumArtistId',
  'mbReleaseGroupId',
  'mbWorkId',
  'replayGainTrackGain',
  'replayGainTrackPeak',
  'replayGainAlbumGain',
  'replayGainAlbumPeak'
] as const;

/** Fields which the parser reads into a common field, next to the field which is written for it. */
const readAliases = {
  albumArtist: ['ALBUM ARTIST'],
  date: ['DISCOGS_RELEASED'],
  originalDate: ['DISCOGS_DATE'],
  lyrics: ['UNSYNCEDLYRICS'],
  genres: ['STYLE'],
  labels: ['ORGANIZATION', 'PUBLISHER', 'DISCOGS_LABEL'],
  catalogNumber: ['DISCOGS_CATALOG', 'CATALOGID'],
  releaseCountry: ['DISCOGS_COUNTRY'],
  key: ['INITIALKEY']
} as const;

export interface VorbisPatchOptions {
  /**
   * Comments representing a common `picture` patch. They are inserted before
   * native fields, so an explicit `native.METADATA_BLOCK_PICTURE` still wins.
   */
  pictureComments?: readonly VorbisComment[];
}

/**
 * Apply a common/native tag patch to a Vorbis Comment block.
 *
 * Existing fields are updated in place, unknown fields are preserved, and
 * repeated values are supported.
 */
export function applyVorbisPatch(
  fields: VorbisFields,
  patch: InternalPatch,
  options: VorbisPatchOptions = {}
): VorbisFields {
  const comments = fields.comments.map(comment => ({ ...comment }));
  // A changed or removed field would read back from these fields.
  // They are removed first.
  for (const [key, aliases] of Object.entries(readAliases)) {
    if (patch[key as keyof typeof readAliases] !== undefined) {
      for (const alias of aliases) {
        removeField(comments, alias);
      }
    }
  }
  for (const key of EXTRA_COMMON_FIELDS) {
    if (patch[key] !== undefined && key !== 'movement') {
      if (key === 'acoustIdFingerprint') {
        removeField(comments, 'ACOUSTID_ID_FINGERPRINT');
      }
      if (key === 'musicIpFingerprint') {
        for (let index = comments.length - 1; index >= 0; index--) {
          const comment = comments[index];
          if (comment.key.toUpperCase() === 'FINGERPRINT' && comment.value.startsWith('MusicMagic Fingerprint')) {
            comments.splice(index, 1);
          }
        }
      }
      setField(comments, fieldName(key), commonText(patch[key], key));
    }
  }

  for (const [key, value] of Object.entries(structuredText(patch, 'plain'))) {
    setField(comments, fieldName(key as keyof ICommonTagsResult), value === null ? null : [value]);
  }
  if (patch['performer:instrument'] !== undefined) {
    removeField(comments, 'PERFORMER');
    setField(comments, 'PERFORMER:INSTRUMENT', commonText(patch['performer:instrument'], 'performer:instrument'));
  }
  if (patch.movement !== undefined || patch.movementIndex !== undefined) {
    // Canonicalize both Picard and legacy movement fields before applying a
    // partial edit, so clearing a number cannot leave an alias behind.
    const movement = new VorbisMovement();
    for (const comment of comments) {
      movement.add(comment.key, comment.value);
    }
    const { name, index: existing } = movement.value;
    removeField(comments, 'MOVEMENT');
    removeField(comments, 'MOVEMENTNUMBER');
    setField(
      comments,
      'MOVEMENTNAME',
      patch.movement === undefined ? (name == null ? null : [name]) : commonText(patch.movement, 'movement')
    );
    const pair = normalizeNumberPair(patch.movementIndex, 'movementIndex');
    const no = pair === null ? null : pair?.no === undefined ? existing.no : pair.no;
    const of = pair === null ? null : pair?.of === undefined ? existing.of : pair.of;
    setField(comments, 'MOVEMENT', no === null ? null : [String(no)]);
    setField(comments, 'MOVEMENTTOTAL', of === null ? null : [String(of)]);
  }
  const lyrics = normalizeLyrics(patch.lyrics);
  if (lyrics !== undefined) {
    if (lyrics === null) {
      removeField(comments, 'LYRICS');
    } else {
      // A single LYRICS field cannot hold plain text and synchronized text at
      // the same time; synchronized lines take precedence.
      // LRC text which is stored already is written as it is, with its own time tags and spacing
      const stored = matchSources(
        lyrics,
        comments
          .filter(comment => comment.key.toUpperCase() === 'LYRICS' && isLrc(comment.value))
          .map(comment => ({ text: comment.value }))
      );
      setField(
        comments,
        'LYRICS',
        lyrics.map(
          (entry, index) =>
            stored.get(index)?.text ?? (entry.syncText.length > 0 ? vorbisLrc(entry) : (entry.text ?? ''))
        )
      );
    }
  }

  if (patch.artists !== undefined) {
    removeField(comments, 'DISCOGS_ARTISTS');
    removeField(comments, 'DISCOGS_ARTIST_NAME');
  }
  if (patch.albumArtists !== undefined) {
    removeField(comments, 'DISCOGS_ALBUM_ARTISTS');
  }

  for (const key of textFields) {
    const values = textValues(patch[key] as TextPatch | undefined);
    if (values !== undefined) {
      // The common tag definition determines whether repeated values are allowed.
      if (values && values.length > 1 && isSingleton(key)) {
        throw new InvalidPatchError(`${key} accepts a single value`);
      }
      setField(comments, fieldName(key), values);
    }
  }

  if (patch.rating !== undefined) {
    for (let index = comments.length - 1; index >= 0; index--) {
      const key = comments[index]?.key.toUpperCase();
      if (key === 'RATING' || key.startsWith('RATING:')) {
        comments.splice(index, 1);
      }
    }
    for (const rating of patch.rating ?? []) {
      if (rating.rating === undefined || !Number.isFinite(rating.rating) || rating.rating < 0 || rating.rating > 1) {
        throw new InvalidPatchError('rating must be a number between 0 and 1');
      }
      if (rating.source?.includes(':')) {
        throw new InvalidPatchError('rating source must not contain a colon');
      }
      const key = rating.source ? `RATING:${rating.source}` : 'RATING';
      validateFieldName(key);
      setField(comments, key, [String(rating.source ? rating.rating : rating.rating * 100)]);
    }
  }

  const commentsPatch = normalizeComments(patch.comments);
  if (commentsPatch !== undefined) {
    setField(comments, 'COMMENT', commentsPatch?.map(comment => comment.text ?? '') ?? null);
  }

  const bpm = numberValue(patch.bpm);
  if (bpm !== undefined) {
    setField(comments, 'BPM', bpm === null ? null : [String(bpm)]);
  }

  const originalYear = numberValue(patch.originalYear);
  if (originalYear !== undefined) {
    setField(comments, 'ORIGINALYEAR', originalYear === null ? null : [String(Math.trunc(originalYear))]);
  }

  applyNumberPair(comments, normalizeNumberPair(patch.track, 'track'), 'TRACKNUMBER', ['TRACKTOTAL', 'TOTALTRACKS']);
  applyNumberPair(comments, normalizeNumberPair(patch.disk, 'disk'), 'DISCNUMBER', ['DISCTOTAL', 'TOTALDISCS']);

  // Ogg supplies pictures as base64 comments and FLAC writes native PICTURE
  // blocks. Remove all artwork fields when the caller explicitly updates
  // pictures, then insert supplied comments before native fields are applied.
  if (patch.picture !== undefined) {
    removeField(comments, 'METADATA_BLOCK_PICTURE');
    removeField(comments, 'COVERART');
    removeField(comments, 'COVERARTMIME');
    if (options.pictureComments) {
      for (const comment of options.pictureComments) {
        comments.push(comment);
      }
    }
  }

  if (patch.chapters !== undefined) {
    const chapterComments = makeChapterComments(patch.chapters ?? []);
    for (let index = comments.length - 1; index >= 0; index--) {
      if (chapterKey.test(comments[index].key)) {
        comments.splice(index, 1);
      }
    }
    for (const comment of chapterComments) {
      comments.push(comment);
    }
  }

  if (patch.native !== undefined) {
    if (patch.native === null) {
      // A null native patch is a no-op: it does not mean "remove all tags".
    } else {
      for (const [key, value] of Object.entries(patch.native)) {
        validateFieldName(key);
        if (value === null) {
          removeField(comments, key);
          continue;
        }
        if (typeof value !== 'string' && !Array.isArray(value)) {
          throw new InvalidPatchError(`native.${key} must be a string, an array of strings, or null`);
        }
        const values = typeof value === 'string' ? [value] : [...value];
        for (const entry of values) {
          if (typeof entry !== 'string') {
            throw new InvalidPatchError(`native.${key} must contain only strings`);
          }
        }
        setField(comments, key, values);
      }
    }
  }

  // Keep the total aliases consistent when native overrides one of them: the alias native sets takes precedence
  const nativeKeys =
    patch.native && typeof patch.native === 'object'
      ? new Set(Object.keys(patch.native).map(key => key.toUpperCase()))
      : new Set<string>();
  for (const aliases of [
    ['TRACKTOTAL', 'TOTALTRACKS'],
    ['DISCTOTAL', 'TOTALDISCS']
  ]) {
    const source = aliases.find(alias => nativeKeys.has(alias));
    if (source !== undefined) {
      const value = findFieldValue(comments, source);
      for (const alias of aliases) {
        setField(comments, alias, value == null ? null : [value]);
      }
    }
  }

  // Validate the final field set, including values inherited from the input.
  for (const comment of comments) {
    validateFieldName(comment.key);
    if (comment.value.includes('\u0000')) {
      throw new InvalidPatchError(`Vorbis Comment field '${comment.key}' contains a NUL character`);
    }
  }

  return { vendor: fields.vendor, comments };
}

/**
 * Write a number and its total, each to its own field.
 * A number field can hold the total as well, as `1/10`: the part which the patch leaves is kept, in its own field.
 */
function applyNumberPair(
  comments: VorbisComment[],
  pair: ReturnType<typeof normalizeNumberPair>,
  numberField: string,
  totalFields: readonly string[]
): void {
  if (pair === undefined) {
    return;
  }
  if (pair === null) {
    for (const field of [numberField, ...totalFields]) {
      removeField(comments, field);
    }
    return;
  }
  const stored = findFieldValue(comments, numberField);
  const [storedNo, storedOf] = CommonTagMapper.splitNumberPair(stored ?? '');
  let no: number | string | null | undefined = pair.no;
  let of: number | string | null | undefined = pair.of;
  if (storedOf !== undefined) {
    // The combined field is split: what the patch does not change, is written as it was
    if (no === undefined) {
      no = storedNo.trim() || null;
    }
    if (of === undefined && totalFields.every(field => findFieldValue(comments, field) === undefined)) {
      // The reader takes a total of zero as absent
      of = Number.parseInt(storedOf, 10) ? storedOf.trim() : null;
    }
  }
  if (no !== undefined) {
    setField(comments, numberField, no === null ? null : [String(no)]);
  }
  if (of !== undefined) {
    for (const field of totalFields) {
      setField(comments, field, of === null ? null : [String(of)]);
    }
  }
}

function findFieldValue(comments: VorbisComment[], key: string): string | null | undefined {
  const upper = key.toUpperCase();
  for (const comment of comments) {
    if (comment.key.toUpperCase() === upper) {
      return comment.value;
    }
  }
  return undefined;
}

function setField(comments: VorbisComment[], key: string, values: readonly string[] | null): void {
  const insertAt = removeField(comments, key);
  if (values?.length) {
    comments.splice(insertAt, 0, ...values.map(value => ({ key, value })));
  }
}

/** Return the first removed position, or the end of the list for a new field. */
function removeField(comments: VorbisComment[], key: string): number {
  const upper = key.toUpperCase();
  let first = comments.length;
  for (let index = comments.length - 1; index >= 0; index--) {
    const comment = comments[index];
    if (comment !== undefined && comment.key.toUpperCase() === upper) {
      first = index;
      comments.splice(index, 1);
    }
  }
  return first;
}

function validateFieldName(key: string): void {
  if (key.length === 0) {
    throw new InvalidPatchError('Vorbis Comment field name must not be empty');
  }
  for (const character of key) {
    const code = character.charCodeAt(0);
    if (code < 0x20 || code > 0x7d || character === '=') {
      throw new InvalidPatchError(`Invalid Vorbis Comment field name '${key}'`);
    }
  }
}
