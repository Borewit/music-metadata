import { textDecode, textEncode } from '@borewit/text-codec';
import { getListSeparator } from '../../id3v2/FrameParser.js';
import { isCustomTextFrame } from '../../id3v2/ID3v24TagMapper.js';
import { isLrc } from '../../lrc/LyricsParser.js';
import type { IUrlTag, UrlType } from '../../type.js';
import { InvalidFileError, InvalidPatchError, UnsupportedFeatureError } from '../core/errors.js';
import { combinedLrc, type LrcSource, matchSources, normalizeLyrics } from '../core/lyrics.js';
import {
  groupCustomTags,
  normalizeComments,
  normalizeNumberPair,
  textValues,
  validatePictures,
  validateUrls
} from '../core/patch.js';
import type { TagPatch } from '../core/types.js';
import { makeChapterFrames } from '../id3v2/chapters.js';
import {
  decodeFrameData,
  decodeText,
  type Frame,
  type Id3TextEncoding,
  type Id3Version,
  makeFrames
} from '../id3v2/frames.js';
import type { InternalPatch } from './common.js';
import { COMMON_FIELDS, commonText, EXTRA_COMMON_FIELDS, structuredText } from './common.js';

const textFields = {
  title: 'TIT2',
  album: 'TALB',
  date: 'TDRC',
  originalDate: 'TDOR',
  releaseDate: 'TDRL',
  recordingDate: 'TXXX:RECORDINGDATE',
  genres: 'TCON',
  composers: 'TCOM',
  lyricists: 'TEXT',
  writers: 'TXXX:Writer',
  conductors: 'TPE3',
  remixers: 'TPE4',
  labels: 'TPUB',
  catalogNumber: 'TXXX:CATALOGNUMBER',
  isrcs: 'TSRC',
  copyright: 'TCOP',
  media: 'TMED',
  mood: 'TMOO',
  grouping: 'TIT1',
  subtitles: 'TIT3',
  website: 'WOAR',
  barcode: 'TXXX:BARCODE',
  asin: 'TXXX:ASIN',
  script: 'TXXX:SCRIPT',
  releaseStatus: 'TXXX:MusicBrainz Album Status',
  releaseType: 'TXXX:MusicBrainz Album Type',
  releaseCountry: 'TXXX:MusicBrainz Album Release Country',
  acoustId: 'TXXX:Acoustid Id',
  artistSort: 'TSOP',
  albumArtistSort: 'TSO2',
  mbReleaseTrackId: 'TXXX:MusicBrainz Release Track Id',
  mbReleaseId: 'TXXX:MusicBrainz Album Id',
  mbArtistId: 'TXXX:MusicBrainz Artist Id',
  mbAlbumArtistId: 'TXXX:MusicBrainz Album Artist Id',
  mbReleaseGroupId: 'TXXX:MusicBrainz Release Group Id',
  mbWorkId: 'TXXX:MusicBrainz Work Id',
  replayGainTrackGain: 'TXXX:REPLAYGAIN_TRACK_GAIN',
  replayGainTrackPeak: 'TXXX:REPLAYGAIN_TRACK_PEAK',
  replayGainAlbumGain: 'TXXX:REPLAYGAIN_ALBUM_GAIN',
  replayGainAlbumPeak: 'TXXX:REPLAYGAIN_ALBUM_PEAK'
} as const;

/**
 * Number and total of the existing number-pair frames; the text may end in a terminator.
 * Of frames which repeat, the parser reads the last number and the first total.
 */
function previousNumberPair(frames: Frame[], id: string): (string | undefined)[] {
  let no: string | undefined;
  let of: string | undefined;
  for (const frame of frames) {
    if (frame.id === id) {
      // A frame can be unsynchronised or start with a data length indicator
      const [number, total] = decodeText(decodeFrameData(frame)).split('\0')[0].split('/');
      // The reader takes a number or a total of zero as absent
      no = Number.parseInt(number, 10) ? number : no;
      of ||= Number.parseInt(total, 10) ? total : undefined;
    }
  }
  return [no, of];
}

function ratingFrames(frames: Frame[], ratings: NonNullable<TagPatch['rating']>) {
  const existing = new Map<string, Uint8Array>();
  for (const frame of frames) {
    if (frame.id !== 'POPM') {
      continue;
    }
    if (frame.flags & 0x4f) {
      throw new UnsupportedFeatureError('Cannot edit flagged POPM frames');
    }
    const end = frame.data.indexOf(0);
    if (end < 0 || end + 1 >= frame.data.length) {
      throw new InvalidFileError('Malformed POPM frame');
    }
    existing.set(textDecode(frame.data.subarray(0, end), 'latin1'), frame.data);
  }
  return ratings.map(({ source = '', rating }) => {
    if (rating !== undefined && (!Number.isFinite(rating) || rating < 0 || rating > 1)) {
      throw new InvalidPatchError('rating must be between 0 and 1');
    }
    const score = rating === undefined ? 0 : Math.round(rating * 254) + 1;
    const body = existing.get(source)?.slice();
    if (!body) {
      return { email: source, rating: score, counter: 0 };
    }
    // Retain the original counter bytes, including an omitted or extended counter.
    body[body.indexOf(0) + 1] = score;
    return body;
  });
}

/** Native tag ID under which the parser reports a user defined text frame. */
function userTextId(description: string): string {
  return description ? `TXXX:${description}` : 'TXXX';
}

function isCustomFrame(frame: Frame): boolean {
  if (frame.id !== 'TXXX') {
    return false;
  }
  try {
    return isCustomTextFrame(userTextId(decodeText(decodeFrameData(frame)).split('\0')[0]));
  } catch {
    // A frame which cannot be identified is not read as a custom tag: preserve it.
    return false;
  }
}

/** Frame ID of each type of link */
const urlFrameIds: Record<UrlType, string> = {
  commercial: 'WCOM',
  audioFile: 'WOAF',
  audioSource: 'WOAS',
  radioStation: 'WORS',
  payment: 'WPAY',
  publisher: 'WPUB',
  user: 'WXXX'
};
const urlFrames = new Set(Object.values(urlFrameIds));

/** Replace the URL link frames which are read into `urls`, at the place of the first one. */
function replaceUrls(
  frames: Frame[],
  urls: readonly IUrlTag[],
  textEncoding: Id3TextEncoding | undefined,
  version: Id3Version
): void {
  const replacement = urls.flatMap(link =>
    makeFrames(
      link.type === 'user' ? `WXXX:${link.description ?? ''}` : urlFrameIds[link.type],
      link.url,
      textEncoding,
      version
    )
  );
  const isUrlFrame = (frame: Frame) => urlFrames.has(frame.id);
  const retained = frames.filter(frame => !isUrlFrame(frame));
  const index = frames.findIndex(isUrlFrame);
  retained.splice(index < 0 ? retained.length : index, 0, ...replacement);
  frames.splice(0, frames.length, ...retained);
}

function replaceCustomTags(
  frames: Frame[],
  tags: Map<string, string[]>,
  textEncoding: Id3TextEncoding | undefined,
  version: Id3Version
): void {
  const replacement: Frame[] = [];
  for (const [name, values] of tags) {
    if (!isCustomTextFrame(userTextId(name))) {
      throw new InvalidPatchError(`Custom tag ${name} is read as another common tag`);
    }
    replacement.push(...makeFrames(`TXXX:${name}`, values, textEncoding, version));
  }
  const retained = frames.filter(frame => !isCustomFrame(frame));
  const index = frames.findIndex(isCustomFrame);
  retained.splice(index < 0 ? retained.length : index, 0, ...replacement);
  frames.splice(0, frames.length, ...retained);
}

/** Frames which the parser reads into a common field, next to the frame which is written for it. */
const readAliases = {
  date: ['TDRV', 'TXXX:DISCOGS_RELEASED'],
  originalDate: ['TXXX:DISCOGS_DATE'],
  originalYear: ['TORY'],
  releaseDate: ['TXXX:RELEASEDATE'],
  genres: ['TXXX:STYLE'],
  labels: ['TXXX:DISCOGS_LABEL'],
  catalogNumber: ['TXXX:DISCOGS_CATALOG', 'TXXX:CATALOGID'],
  releaseCountry: ['TXXX:RELEASECOUNTRY', 'TXXX:DISCOGS_COUNTRY'],
  isrcs: ['TXXX:ISRC'],
  mood: ['TXXX:MOOD'],
  acoustId: ['TXXX:ACOUSTID_ID']
} as const;

/** User defined text frames which Picard writes in ID3v2.3 for the frames ID3v2.4 added */
const v23TextFrames: Record<string, string> = {
  TMOO: 'TXXX:MOOD',
  TDRL: 'TXXX:RELEASEDATE'
};

/**
 * ID3v2.3 has no timestamp frame: a date is written as year (TYER), day and month (TDAT) and time (TIME),
 * an original date as year (TORY). The full date is kept in a user defined text frame the reader reads.
 */
function writeV23Date(
  key: 'date' | 'originalDate',
  values: string[] | null,
  replace: (key: string, value: unknown) => void,
  withYear = true
): void {
  if (values && values.length !== 1) {
    throw new InvalidPatchError(`ID3v2.3 ${key} holds one value`);
  }
  const date = values?.[0];
  if (date) {
    const match =
      /^(\d{4})(?:-(0[1-9]|1[0-2])(?:-(0[1-9]|[12]\d|3[01])(?:T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)?)?)?)?)?$/.exec(
        date
      );
    const year = Number(match?.[1]);
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    if (!match || (match[3] && Number(match[3]) > days[Number(match[2]) - 1])) {
      throw new InvalidPatchError(`Invalid ID3v2.3 ${key}; expected an ISO date`);
    }
  }
  if (key === 'date') {
    replace('TYER', date ? date.slice(0, 4) : null);
    replace('TDAT', date && date.length >= 10 ? date.slice(8, 10) + date.slice(5, 7) : null);
    replace('TIME', date && date.length >= 16 ? date.slice(11, 13) + date.slice(14, 16) : null);
    replace(
      'TXXX:DISCOGS_RELEASED',
      date && date.length !== 4 && date.length !== 10 && date.length !== 16 ? date : null
    );
    replace('TDRC', null);
  } else {
    // The original year is a field of its own: it follows the date only when it was written for that date
    if (withYear) {
      replace('TORY', date ? date.slice(0, 4) : null);
    }
    replace('TXXX:DISCOGS_DATE', date ?? null);
    replace('TDOR', null);
  }
}

export function applyId3Patch(
  frames: Frame[],
  patch: InternalPatch,
  replace: (key: string, value: unknown) => void,
  textEncoding?: Id3TextEncoding,
  version: Id3Version = 4,
  separator?: string,
  replacedLyrics: Frame[][] = []
): void {
  // ID3v2.3 has no frame for these: Picard writes them as user defined text
  const replaceText = (key: string, value: unknown) => {
    const textFrame = version === 3 ? v23TextFrames[key] : undefined;
    if (textFrame) {
      replace(key, null); // The frame of ID3v2.4 can be in an ID3v2.3 tag, and would be read as well
    }
    replace(textFrame ?? key, value);
  };
  const peopleId = version === 3 ? 'IPLS' : 'TIPL';
  const make = (key: string, value: unknown) => makeFrames(key, value, textEncoding, version);
  let originalYearOfDate = true;
  if (version === 3 && patch.originalDate !== undefined && patch.originalYear === undefined) {
    // A stored original year which differs from that of the original date was not written for that date
    const [year] = frameValues(frames, 'TORY');
    originalYearOfDate =
      userText(frames, 'ORIGINALYEAR') === undefined &&
      (year === undefined || year === userText(frames, 'DISCOGS_DATE')?.slice(0, 4));
  }
  // A changed or removed field would read back from these frames
  for (const [key, aliases] of Object.entries(readAliases)) {
    if (patch[key as keyof typeof readAliases] !== undefined) {
      for (const alias of aliases) {
        replace(alias, null);
      }
    }
  }
  if (patch.chapters !== undefined) {
    // The chapters are one list: frames of a chapter or a table of contents which is not in it would be read with it
    for (let i = frames.length - 1; i >= 0; i--) {
      if (frames[i].id === 'CHAP' || frames[i].id === 'CTOC') {
        frames.splice(i, 1);
      }
    }
    frames.push(...makeChapterFrames(patch.chapters ?? [], textEncoding, version));
  }
  for (const key of EXTRA_COMMON_FIELDS) {
    if (patch[key] !== undefined) {
      if (key === 'djMixers' || key === 'gapless') {
        continue;
      }
      if (key === 'averageLevel' || key === 'peakLevel') {
        const value = patch[key];
        const owner = key === 'averageLevel' ? 'AverageLevel' : 'PeakLevel';
        const prefix = textEncode(`${owner}\0`, 'latin1');
        if (value !== null && (!Number.isInteger(value) || value < 0 || value > 0xffffffff)) {
          throw new InvalidPatchError(`Invalid ${key}`);
        }
        for (let i = frames.length - 1; i >= 0; i--) {
          const frame = frames[i];
          if (frame.id === 'PRIV' && prefix.every((byte, index) => frame.data[index] === byte)) {
            frames.splice(i, 1);
          }
        }
        if (value !== null) {
          const data = new Uint8Array(prefix.length + 4);
          data.set(prefix);
          new DataView(data.buffer).setUint32(prefix.length, value, true);
          frames.push({ id: 'PRIV', flags: 0, data });
        }
        continue;
      }
      if (key === 'license') {
        replace('TXXX:LICENSE', null);
      }
      const values = commonText(patch[key], key);
      replaceText(COMMON_FIELDS[key].id3, values);
    }
  }
  if (patch.artists !== undefined) {
    replace('TXXX:DISCOGS_ARTISTS', null);
    replace('TXXX:DISCOGS_ARTIST_NAME', null);
  }
  if (patch.albumArtists !== undefined) {
    replace('TXXX:DISCOGS_ALBUM_ARTISTS', null);
  }
  if (patch.date !== undefined) {
    // TDRC replaces these recording time frames of ID3v2.3, which would keep the previous date
    for (const id of ['TYER', 'TDAT', 'TIME', 'TRDA']) {
      replace(id, null);
    }
  }
  for (const role of artistRoles) {
    if (patch[role.singular] !== undefined || patch[role.plural] !== undefined) {
      writeArtists(frames, patch, replace, role, version, separator);
    }
  }
  for (const [key, frame] of Object.entries(textFields)) {
    const value = patch[key as keyof typeof textFields];
    if (value !== undefined) {
      const values = textValues(value as import('../core/types.js').TextPatch);
      if (version === 3 && (key === 'date' || key === 'originalDate')) {
        writeV23Date(key, values ?? null, replace, originalYearOfDate);
      } else {
        replaceText(frame, values);
      }
    }
  }
  if (patch.notes !== undefined) {
    replace('TXXX:NOTES', textValues(patch.notes));
  }
  if (patch.technicians !== undefined) {
    replace('TXXX:TECHNICIAN', textValues(patch.technicians));
  }
  if (patch['performer:instrument'] !== undefined) {
    replace('TXXX:PERFORMER', null);
    replace('TXXX:PERFORMER:INSTRUMENT', null);
    const performers = commonText(patch['performer:instrument'], 'performer:instrument') ?? [];
    if (version === 3) {
      // ID3v2.3 has no musician credits frame: the reader takes the other roles of IPLS as performers
      const people = involvedPeople(frames, peopleId, version, separator);
      const production = Object.create(null) as Record<string, string[]>;
      for (const [name, values] of people) {
        if (productionRoles.has(name.toLowerCase())) {
          production[name] = values;
        }
      }
      if (Object.keys(production).length < people.size) {
        replace(peopleId, Object.keys(production).length ? production : null);
      }
      replace('TXXX:PERFORMER:INSTRUMENT', performers.length ? performers : null);
    } else {
      replace('TMCL', musicianCredits(performers));
    }
  }
  for (const [key, value] of Object.entries(structuredText(patch, 'mp3gain'))) {
    replaceText(COMMON_FIELDS[key as keyof typeof COMMON_FIELDS].id3, value);
  }
  if (patch.movementIndex !== undefined) {
    const pair = normalizeNumberPair(patch.movementIndex, 'movementIndex');
    // Only a partial patch reads the frames it replaces, which may not be readable
    const previous =
      pair === null || (pair?.no !== undefined && pair.of !== undefined) ? [] : previousNumberPair(frames, 'MVIN');
    replace(
      'MVIN',
      pair === null
        ? null
        : `${pair?.no === undefined ? (previous[0] ?? '') : (pair.no ?? '')}/${pair?.of === undefined ? (previous[1] ?? '') : (pair.of ?? '')}`
    );
  }
  for (const [key, frame] of [
    ['bpm', 'TBPM'],
    ['originalYear', 'TXXX:originalyear']
  ] as const) {
    const value = patch[key];
    if (value !== undefined) {
      if (value !== null && !Number.isFinite(Number(value))) {
        throw new InvalidPatchError(`Invalid ${key}`);
      }
      if (version === 3 && key === 'originalYear') {
        if (value !== null && (!Number.isInteger(value) || (value as number) < 0 || (value as number) > 9999)) {
          throw new InvalidPatchError('ID3v2.3 originalYear must be a four-digit year');
        }
        replace(frame, null);
        replace('TORY', value === null ? null : String(value).padStart(4, '0'));
        continue;
      }
      replace(frame, value === null ? null : String(value));
    }
  }
  for (const [key, id] of [
    ['track', 'TRCK'],
    ['disk', 'TPOS']
  ] as const) {
    const pair = normalizeNumberPair(patch[key], key);
    if (pair === undefined) {
      continue;
    }
    if (pair === null) {
      replace(id, null);
      continue;
    }
    if (frames.some(frame => frame.id === id && frame.flags & 0x4f)) {
      throw new UnsupportedFeatureError(`Cannot edit flagged ${id}`);
    }
    // Only a partial patch reads the frames it replaces, which may not be readable
    const previous = pair.no !== undefined && pair.of !== undefined ? [] : previousNumberPair(frames, id);
    const no = pair.no === undefined ? previous[0] : pair.no;
    const of = pair.of === undefined ? previous[1] : pair.of;
    replace(id, no == null && of == null ? null : `${no ?? ''}${of == null ? '' : `/${of}`}`);
  }
  const customTags = groupCustomTags(patch.customTags);
  if (customTags) {
    replaceCustomTags(frames, customTags, textEncoding, version);
  }
  const urls = validateUrls(patch.urls);
  if (urls !== undefined) {
    replaceUrls(frames, urls ?? [], textEncoding, version);
  }
  if (patch.comments !== undefined) {
    const comments = normalizeComments(patch.comments);
    const cddbComment = comments?.findLast(comment => comment.descriptor === 'iTunes_CDDB_1');
    const retainCddb = patch.itunesCddb1 === undefined && !cddbComment;
    // The gapless flag is a comment as well: it is kept unless the patch writes it
    const retainGapless = patch.gapless === undefined && !comments?.some(comment => comment.descriptor === 'iTunPGAP');
    if (patch.itunesCddb1 === undefined && cddbComment) {
      replace('TXXX:iTunes_CDDB_1', cddbComment.text ?? '');
    }
    const retainedComments = frames.filter(frame => {
      if (frame.id !== 'COMM') {
        return false;
      }
      try {
        return (retainCddb && isCddbComment(frame)) || (retainGapless && commentDescriptor(frame) === 'iTunPGAP');
      } catch (error) {
        if (!(error instanceof InvalidFileError || error instanceof UnsupportedFeatureError)) {
          throw error;
        }
        // An unidentifiable comment may contain unrelated metadata: preserve it.
        return true;
      }
    });
    replace('COMM', comments);
    frames.push(...retainedComments);
  }
  if (patch.gapless !== undefined) {
    // iTunes holds the gapless flag in a comment
    replace('TXXX:GAPLESS', null);
    for (let i = frames.length - 1; i >= 0; i--) {
      if (hasCommentDescriptor(frames[i], 'iTunPGAP')) {
        frames.splice(i, 1);
      }
    }
    const gapless = commonText(patch.gapless, 'gapless');
    if (gapless) {
      frames.push(...make('COMM', { language: 'eng', descriptor: 'iTunPGAP', text: gapless[0] }));
    }
  }
  if (patch.itunesCddb1 !== undefined) {
    // Preserve Picard's described comment representation when present, and
    // leave ordinary comments untouched. A clear removes both representations.
    const values = commonText(patch.itunesCddb1, 'itunesCddb1');
    for (let i = frames.length - 1; i >= 0; i--) {
      const frame = frames[i];
      if (frame.id !== 'COMM') {
        continue;
      }
      if (isCddbComment(frame)) {
        const comments = values?.length
          ? make('COMM', {
              language: textDecode(decodeFrameData(frame).subarray(1, 4), 'latin1'),
              descriptor: 'iTunes_CDDB_1',
              text: values[0]
            })
          : [];
        frames.splice(i, 1, ...comments);
      }
    }
  }
  if (patch.lyrics !== undefined) {
    const lyrics = normalizeLyrics(patch.lyrics) ?? [];
    const replacementFrames: Frame[] = [];
    // LRC text which is stored already is written as it is, with its own time tags and spacing
    const stored = matchSources(lyrics, storedLrcTexts([frames, ...replacedLyrics]));
    for (const [index, entry] of lyrics.entries()) {
      // Lyrics which were read from LRC text are stored as LRC text again: one frame which holds the text and its times
      const lrc = stored.get(index)?.text ?? combinedLrc(entry);
      if (lrc !== undefined) {
        replacementFrames.push(...make('USLT', { language: entry.language, descriptor: entry.descriptor, text: lrc }));
        continue;
      }
      // An empty SYLT still carries its timestamp format in common.lyrics.
      const synchronized = entry.syncText.length > 0 || entry.timeStampFormat === 1 || entry.timeStampFormat === 2;
      if (entry.text !== undefined || !synchronized) {
        replacementFrames.push(
          ...make('USLT', {
            language: entry.language,
            descriptor: entry.descriptor,
            text: entry.text ?? ''
          })
        );
      }
      if (synchronized) {
        replacementFrames.push(
          ...make('SYLT', {
            language: entry.language,
            descriptor: entry.descriptor,
            contentType: entry.contentType ?? 1,
            timeStampFormat: entry.timeStampFormat ?? 2,
            syncText: entry.syncText
          })
        );
      }
    }
    // Replace both forms together so interleaved common entries keep their order.
    // An entry which is no LRC text emits USLT followed by SYLT, while unrelated frames stay intact.
    const index = frames.findIndex(frame => frame.id === 'USLT' || frame.id === 'SYLT');
    replace('USLT', null);
    replace('SYLT', null);
    frames.splice(index < 0 ? frames.length : index, 0, ...replacementFrames);
  }
  if (patch.picture !== undefined) {
    replace('APIC', validatePictures(patch.picture));
  }
  if (patch.mbRecordingId !== undefined) {
    const values = textValues(patch.mbRecordingId);
    if (values && values.length !== 1) {
      throw new InvalidPatchError('musicbrainz_recordingid requires one value');
    }
    // Preserve identifiers belonging to other owners.
    for (let i = frames.length - 1; i >= 0; i--) {
      const frame = frames[i];
      if (frame.id !== 'UFID') {
        continue;
      }
      if (frame.flags & 0x4f) {
        throw new UnsupportedFeatureError('Cannot edit flagged UFID');
      }
      const end = frame.data.indexOf(0);
      const owner = String.fromCharCode(...frame.data.subarray(0, end < 0 ? frame.data.length : end));
      if (owner === 'http://musicbrainz.org') {
        frames.splice(i, 1);
      }
    }
    if (values) {
      // Append without removing UFIDs from other owners.
      const owner = textEncode('http://musicbrainz.org\0', 'latin1');
      const identifier = textEncode(values[0], 'latin1');
      if (identifier.length > 64) {
        throw new InvalidPatchError('MusicBrainz identifier exceeds 64 bytes');
      }
      const data = new Uint8Array(owner.length + identifier.length);
      data.set(owner);
      data.set(identifier, owner.length);
      frames.push({ id: 'UFID', flags: 0, data });
    }
  }
  if (patch.rating !== undefined) {
    replace('POPM', patch.rating?.length ? ratingFrames(frames, patch.rating) : null);
  }
  const roles = ['producers', 'engineers', 'arrangers', 'mixers', 'djMixers'] as const;
  if (roles.some(role => patch[role] !== undefined)) {
    const stored = involvedPeople(frames, peopleId, version, separator);
    // The written roles, by the upper case name, as the reader matches a role without regard to case
    const written = new Map<string, { name: string; values: string[] }>();
    for (const role of roles) {
      if (patch[role] !== undefined) {
        const name = role === 'mixers' ? 'mix' : role === 'djMixers' ? 'DJ-mix' : role.slice(0, -1);
        written.set(name.toUpperCase(), { name, values: textValues(patch[role]) ?? [] });
      }
    }
    // A written role takes the place of the first role it replaces, so the order of the credits is kept
    const people = Object.create(null) as Record<string, string[]>;
    for (const [name, values] of stored) {
      const role = written.get(name.toUpperCase());
      if (!role) {
        people[name] = values;
      } else if (!(role.name in people)) {
        people[role.name] = role.values;
      }
    }
    for (const { name, values } of written.values()) {
      if (!(name in people)) {
        people[name] = values;
      }
    }
    for (const [name, values] of Object.entries(people)) {
      if (values.length === 0) {
        delete people[name];
      }
    }
    replace(peopleId, Object.keys(people).length ? people : null);
  }
}

/** Roles of the involved people list which the reader takes as another field than the performers */
const productionRoles = new Set(['arranger', 'engineer', 'producer', 'dj-mix', 'mix']);

/** The people by role of the involved people list */
function involvedPeople(
  frames: Frame[],
  id: string,
  version: Id3Version,
  separator: string | undefined
): Map<string, string[]> {
  const people = new Map<string, string[]>();
  for (const frame of frames) {
    if (frame.id !== id) {
      continue;
    }
    if (frame.flags & 0x4f) {
      throw new UnsupportedFeatureError(`Cannot edit flagged ${id}`);
    }
    const text = decodeText(frame.data);
    let pairs = text.split('\0').map(value => value.trim());
    const listSeparator = version === 3 ? getListSeparator(id, '', separator) : '';
    if (listSeparator && !text.replace(/\0+$/, '').includes('\0')) {
      // As the reader does: the separator counts only in a text without NUL separators
      pairs = text
        .replace(/\0+$/, '')
        .split(listSeparator)
        .map(value => value.trim());
    }
    for (let i = 0; i + 1 < pairs.length; i += 2) {
      const values = people.get(pairs[i]);
      if (values) {
        values.push(pairs[i + 1]);
      } else {
        people.set(pairs[i], [pairs[i + 1]]);
      }
    }
  }
  return people;
}

/** Identify the described comment without interpreting its free-text payload. */
function isCddbComment(frame: Frame): boolean {
  return commentDescriptor(frame) === 'iTunes_CDDB_1';
}

function commentDescriptor(frame: Frame): string {
  const data = decodeFrameData(frame);
  if (data.length < 4) {
    throw new InvalidFileError('Malformed COMM frame');
  }
  const text = new Uint8Array(data.length - 3);
  text[0] = data[0];
  text.set(data.subarray(4), 1); // Skip the three-byte language code.
  return decodeText(text).split('\0')[0];
}

/**
 * The LRC texts of the un-synchronized lyrics frames; a frame which cannot be read has none.
 * As the reader does, a frame of a later tag replaces the frames with the same language and descriptor of earlier tags.
 * @param tags - Frames of each tag, in the order of the file
 */
function storedLrcTexts(tags: Frame[][]): LrcSource[] {
  const sources: LrcSource[] = [];
  const replaced = new Set<string>();
  for (const frames of tags.toReversed()) {
    const found: LrcSource[] = [];
    const keys: string[] = [];
    for (const frame of frames) {
      if (frame.id !== 'USLT') {
        continue;
      }
      try {
        const data = decodeFrameData(frame);
        const body = new Uint8Array(Math.max(1, data.length - 3));
        body[0] = data[0];
        body.set(data.subarray(4), 1); // Skip the three-byte language code.
        const [descriptor, text] = decodeText(body).split('\0');
        const code = textDecode(data.subarray(1, 4), 'latin1');
        // As the reader: no language when it is not known
        const language = /^[a-zA-Z]{3}$/.test(code) && code.toUpperCase() !== 'XXX' ? code : undefined;
        const key = `${language}\0${descriptor}`;
        if (text && !replaced.has(key)) {
          keys.push(key);
          if (isLrc(text)) {
            found.push({ text, language, descriptor });
          }
        }
      } catch (error) {
        if (!(error instanceof InvalidFileError || error instanceof UnsupportedFeatureError)) {
          throw error;
        }
      }
    }
    sources.unshift(...found);
    for (const key of keys) {
      replaced.add(key);
    }
  }
  return sources;
}

/** The values of the text frames with this id, which ID3v2.3 separates with `separator` */
function frameValues(frames: Frame[], id: string, separator?: string): string[] {
  return frames
    .filter(frame => frame.id === id)
    .flatMap(frame => {
      const values = decodeText(decodeFrameData(frame))
        .split('\0')
        .filter(value => value !== '');
      // As the reader does: the separator counts only in a text without NUL separators
      return separator && values.length === 1 ? values[0].split(separator).map(value => value.trim()) : values;
    });
}

/** Whether a comment frame has this descriptor; a frame which cannot be read has none */
function hasCommentDescriptor(frame: Frame, descriptor: string): boolean {
  try {
    return frame.id === 'COMM' && commentDescriptor(frame) === descriptor;
  } catch (error) {
    if (!(error instanceof InvalidFileError || error instanceof UnsupportedFeatureError)) {
      throw error;
    }
    return false;
  }
}

/** Value of the user defined text frame with this description, in upper case */
function userText(frames: Frame[], description: string): string | undefined {
  return frames
    .filter(frame => frame.id === 'TXXX')
    .map(frame => decodeText(decodeFrameData(frame)).split('\0'))
    .find(([name]) => name.toUpperCase() === description)?.[1];
}

interface ArtistRole {
  singular: 'artist' | 'albumArtist';
  plural: 'artists' | 'albumArtists';
  /** The standard text frame, which holds several values */
  frame: 'TPE1' | 'TPE2';
  /** The user defined text frame for the list, as MusicBrainz Picard writes it */
  userFrame: string;
  /** Descriptions of the user defined text frames which the reader reads as the list */
  userDescriptions: ReadonlySet<string>;
}

const artistRoles: readonly ArtistRole[] = [
  {
    singular: 'artist',
    plural: 'artists',
    frame: 'TPE1',
    userFrame: 'TXXX:ARTISTS',
    userDescriptions: new Set(['artists', 'discogs_artists', 'discogs_artist_name'])
  },
  {
    singular: 'albumArtist',
    plural: 'albumArtists',
    frame: 'TPE2',
    userFrame: 'TXXX:ALBUMARTISTS',
    userDescriptions: new Set(['albumartists', 'discogs_album_artists'])
  }
];

/**
 * Write the artist and the artists to the standard TPE1, or the album artist and the album artists to TPE2,
 * which holds several values.
 * The list needs a frame of its own, as MusicBrainz Picard writes it, only for one artist,
 * or for an artist which is not the first of the artists, such as `A feat. B`.
 */
function writeArtists(
  frames: Frame[],
  patch: InternalPatch,
  replace: (key: string, value: unknown) => void,
  role: ArtistRole,
  version: Id3Version,
  separator?: string
): void {
  const { frame, userFrame } = role;
  const listSeparator = version === 3 ? getListSeparator(frame, '', separator) : '';
  const singular = patch[role.singular];
  const plural = patch[role.plural];
  // The stored artists are read only when the patch leaves them: a frame which is replaced may not be readable
  const stored = singular === undefined || plural === undefined ? frameValues(frames, frame, listSeparator) : [];
  const artist = singular === undefined ? stored.slice(0, 1) : (textValues(singular) ?? []);
  let artists: string[] | undefined;
  if (plural !== undefined) {
    artists = textValues(plural) ?? [];
  } else if (stored.length > 1 && !frames.some(f => isUserArtists(f, role))) {
    // The artists are held in the standard frame, which the artist replaces
    const whole = stored.join(listSeparator);
    // Artists with NUL separators can hold the separator themselves: these are rejected, like those of a patch
    if (version === 3 && !separator && listSeparator && !stored.some(value => value.includes(listSeparator))) {
      // Keep them as they are stored: several values cannot be written without a separator.
      // The artist can be the whole text, such as AC/DC.
      artists = artist.length === 1 && artist[0] === whole ? undefined : [whole];
    } else {
      artists = stored;
    }
  }
  if (artists === undefined) {
    replace(frame, artist.length ? artist : null);
    return;
  }
  // A description is matched without regard to case: this also replaces TXXX:Artists
  replace(userFrame, null);
  // A removed artist is not written to the standard frame, which would read as the artist again
  const inFrame =
    singular !== null && (artist.length === 0 || artist.every((value, index) => value === artists[index]));
  // A single value of the standard frame reads as the artist only
  if (artists.length > 1 && inFrame) {
    replace(frame, artists);
  } else {
    replace(frame, artist.length ? artist : null);
    replace(userFrame, artists.length ? artists : null);
  }
}

function isUserArtists(frame: Frame, role: ArtistRole): boolean {
  return (
    frame.id === 'TXXX' && role.userDescriptions.has(decodeText(decodeFrameData(frame)).split('\0')[0].toLowerCase())
  );
}

/**
 * The performers as musician credits: `Name (instrument)` is credited for the instrument, a name alone as performer.
 */
function musicianCredits(performers: string[]): Record<string, string[]> | null {
  const credits = Object.create(null) as Record<string, string[]>;
  for (const performer of performers) {
    const match = /^(.+) \(([^()]+)\)$/.exec(performer);
    const [name, role] = match ? [match[1], match[2]] : [performer, 'performer'];
    (credits[role] ??= []).push(name);
  }
  return Object.keys(credits).length ? credits : null;
}
