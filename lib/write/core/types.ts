import type { IChapter, IComment, ICommonTagsResult, ICustomTag, ILyricsText, IPicture, IUrlTag } from '../../type.js';

/**
 * A tag value that may be set, replaced, or removed.
 *
 * - `undefined` (or an absent property) leaves the existing value untouched.
 * - `null` removes the value.
 * - a string or array of strings sets the value.
 */
export type TextPatch = string | readonly string[] | null;

/**
 * Track or disc number, with an optional total.
 *
 * A missing property is left untouched; `null` removes it.
 */
export type NumberPairPatch = { no?: number | null; of?: number | null };

/**
 * Track or disc number as returned by `music-metadata`.
 */
export type NumberPair = { no: number | null; of: number | null };

/**
 * Embedded picture, extending `music-metadata`'s `IPicture` with the optional
 * dimensions that can be stored in a FLAC PICTURE block.
 */
export interface Picture extends IPicture {
  /** Image width in pixels, when known. */
  width?: number;
  /** Image height in pixels, when known. */
  height?: number;
  /** Bits per pixel, when known. */
  colour_depth?: number;
  indexed_color?: number;
  colourDepth?: number;
  /** Number of colours for indexed images, when known. */
  colours?: number;
}

/**
 * Comment value accepted by a patch.
 *
 * This is structurally identical to `music-metadata`'s `IComment`.
 */
export type Comment = IComment;

/**
 * One line of synchronized lyrics.
 *
 * Identical to `music-metadata`'s `ILyricsText`.
 */
export type SynchronizedLyricsText = ILyricsText;

/**
 * One lyrics entry accepted by `TagPatch.lyrics`.
 *
 * This is structurally compatible with `music-metadata`'s `IComment` and
 * `ILyricsTag`, so reader results can be written back without translation.
 * Unlike `ILyricsTag`, all fields are optional to accept partial input patches.
 *
 * Which properties survive depends on the container:
 *
 * - MP3/ADTS AAC/WAV preserve `language`, `descriptor`, `contentType`, `timeStampFormat`
 *   and `syncText` by writing `USLT` and/or `SYLT` frames.
 *   An entry as it is read from LRC text, with a `text` which holds the lines of `syncText`,
 *   is written as LRC text in one `USLT` frame.
 * - FLAC stores `text` in `LYRICS`, or an LRC string when `syncText` is present.
 *   Language, descriptor, content type and timestamp format are not stored.
 * - LRC text is written with a time of the form `[mm:ss.xxx]` for each line; lines of `text` without a time are kept,
 *   LRC ID tags such as `[ar:Artist]` are not.
 * - WMA/ASF stores plain text in `WM/Lyrics`; synchronized lines are joined with newlines.
 *   Timing, language, descriptor and other ID3 attributes are not stored.
 * - APEv2 stores plain text in `Lyrics`; synchronized lines are joined with newlines.
 *   Timing and ID3 attributes are not stored.
 * - MP4 stores `text` in `©lyr`; when only `syncText` is supplied, the line
 *   texts are joined with newlines. Timing and ID3 attributes are not stored.
 */
export interface LyricsEntry {
  /** Un-synchronized lyrics text. */
  text?: string;
  /** Three-letter ID3 language code, for example `eng` or `zho`. */
  language?: string;
  /** Content descriptor stored in `USLT`/`SYLT`. */
  descriptor?: string;
  /** ID3 `SYLT` content type from 0 to 8. Defaults to lyrics (`1`) for ID3 output. */
  contentType?: number;
  /**
   * ID3 `SYLT` timestamp format. Defaults to milliseconds (`2`) for ID3 output.
   * A value of `1` or `2` preserves an empty ID3 synchronized entry even when `syncText` is empty or omitted.
   * FLAC LRC output requires milliseconds (`2`); MP4 ignores it.
   */
  timeStampFormat?: number;
  /**
   * Synchronized lines. FLAC rejects CR/LF in line text, writes these as LRC and requires millisecond
   * timestamps on every line.
   */
  syncText?: readonly SynchronizedLyricsText[];
}

/**
 * Lyrics value accepted by a patch.
 *
 * - A string sets un-synchronized text.
 * - A single entry or an array of entries sets one or more lyrics records.
 * - An empty string, an empty array or `null` removes all lyrics.
 *
 * A lyrics patch replaces the complete lyrics value for the edited format.
 * On MP3/ADTS AAC/WAV, text-only input removes existing `SYLT` frames and synchronized
 * input removes existing `USLT` frames. Use an entry containing both `text` and
 * `syncText` to keep both representations.
 * ID3 writing preserves the order of reader-produced lyrics entries, including empty synchronized entries.
 * A combined entry is written as `USLT` followed by `SYLT` and reads back as two common entries.
 *
 * Writing parsed LRC lyrics back normalizes the timestamps (for example `[00:01.25]` becomes `[00:01.250]`).
 * `MediaFile.save()` keeps the stored LRC text of lyrics which were not changed.
 */
export type LyricsPatch = string | LyricsEntry | readonly (string | LyricsEntry)[] | null;

/**
 * Common tag patch.
 *
 * Fields use the same names as `music-metadata`'s `ICommonTagsResult`, so a
 * caller can round-trip values read by `music-metadata` without a translation
 * table.
 */
interface CustomTagPatch {
  notes?: TextPatch;
  barcode?: TextPatch;
  releaseCountry?: TextPatch;
  asin?: TextPatch;
  albumArtistSort?: TextPatch;
  artistSort?: TextPatch;
  script?: TextPatch;
  releaseStatus?: TextPatch;
  releaseType?: TextPatch;
  acoustId?: TextPatch;
  rating?: Readonly<NonNullable<ICommonTagsResult['rating']>> | null;
  title?: TextPatch;
  artist?: TextPatch;
  artists?: TextPatch;
  albumArtist?: TextPatch;
  albumArtists?: TextPatch;
  album?: TextPatch;
  date?: TextPatch;
  originalDate?: TextPatch;
  originalYear?: number | null;
  releaseDate?: TextPatch;
  recordingDate?: TextPatch;
  genres?: TextPatch;
  comments?: Comment | readonly Comment[] | string | null;
  composers?: TextPatch;
  lyricists?: TextPatch;
  writers?: TextPatch;
  conductors?: TextPatch;
  remixers?: TextPatch;
  arrangers?: TextPatch;
  engineers?: TextPatch;
  producers?: TextPatch;
  mixers?: TextPatch;
  technicians?: TextPatch;
  labels?: TextPatch;
  catalogNumber?: TextPatch;
  isrcs?: TextPatch;
  /** iTunes MP4 media kind. */
  stik?: number | null;
  bpm?: number | string | null;
  copyright?: TextPatch;
  media?: TextPatch;
  mood?: TextPatch;
  grouping?: TextPatch;
  subtitles?: TextPatch;
  /**
   * Common chapter metadata to write as an MP4 Nero chapter list or QuickTime chapter track,
   * as ID3v2 chapter frames, or as Vorbis chapter comments (FLAC and Ogg).
   * The same values are accepted from ICommonTagsResult.chapters.
   * Undefined preserves existing chapters, null/[] removes them, an array replaces.
   * ID3v2: at most 255 chapters, with their id, title, subtitles, comments, start, end, URL and image.
   * Vorbis: at most 1000 chapters in order of their start, with their title, start and URL.
   * An explicit end must match the next start; subtitles, comments, images and URL descriptions are unsupported.
   * MP4: uses each chapter's timeScale (default 1). Nero supports at most 255 chapters and 255 UTF-8 bytes per title,
   * QuickTime 65535 bytes per title. Starts must increase and come before the movie duration.
   * Explicit ends must match the next start (Nero also requires the final end
   * to match movie duration); subtitles, comments, URLs and images are unsupported.
   * Replacing/removing chapters retires dedicated QuickTime chapter
   * tracks, but leaves their media bytes intact. Select QuickTime output with
   * WriteOptions.mp4ChapterFormat; Nero is the default.
   */
  chapters?: readonly IChapter[] | null;
  website?: TextPatch;
  /**
   * Text tags defined by a user or an application, written to ID3v2 as user defined text frames (TXXX).
   * Undefined preserves the existing ones, null/[] removes them, an array replaces them.
   */
  customTags?: readonly ICustomTag[] | null;
  /**
   * Links to web pages, written to ID3v2 as URL link frames.
   * Undefined preserves the existing ones, null/[] removes them, an array replaces them.
   */
  urls?: readonly IUrlTag[] | null;
  lyrics?: LyricsPatch;
  picture?: readonly Picture[] | null;
  movementIndex?: NumberPairPatch | null;
  track?: NumberPairPatch | null;
  disk?: NumberPairPatch | null;
  /** MusicBrainz recording identifier (the Vorbis `MUSICBRAINZ_TRACKID` field). */
  mbRecordingId?: TextPatch;
  /** MusicBrainz release-track identifier (the Vorbis `MUSICBRAINZ_RELEASETRACKID` field). */
  mbReleaseTrackId?: TextPatch;
  /** MusicBrainz release identifier. */
  mbReleaseId?: TextPatch;
  /** MusicBrainz artist identifier. */
  mbArtistId?: TextPatch;
  /** MusicBrainz album-artist identifier. */
  mbAlbumArtistId?: TextPatch;
  /** MusicBrainz release-group identifier. */
  mbReleaseGroupId?: TextPatch;
  /** MusicBrainz work identifier. */
  mbWorkId?: TextPatch;
  /** ReplayGain track gain, e.g. `-6.20 dB`. */
  replayGainTrackGain?: TextPatch | ICommonTagsResult['replayGainTrackGain'];
  /** ReplayGain track peak, e.g. `0.988`. */
  replayGainTrackPeak?: TextPatch | ICommonTagsResult['replayGainTrackPeak'];
  /** ReplayGain album gain, e.g. `-6.20 dB`. */
  replayGainAlbumGain?: TextPatch | ICommonTagsResult['replayGainAlbumGain'];
  /** ReplayGain album peak, e.g. `0.988`. */
  replayGainAlbumPeak?: TextPatch | ICommonTagsResult['replayGainAlbumPeak'];
  /**
   * Format-native fields, applied after the common mapping.
   *
   * For MP3, ADTS AAC and WAV use frame IDs (TXXX:description for user text), structured native
   * objects for APIC/COMM/USLT/UFID/POPM/TIPL/TMCL, or raw Uint8Array bodies
   * for binary frames. For MP4 use four-character item names or ----:mean:name;
   * strings write UTF-8 data and Uint8Array supplies a complete raw item body
   * (including matching mean/name children for freeform keys).
   * For Monkey’s Audio, WavPack and Musepack use APEv2 item names. Strings
   * (including arrays) write UTF-8 text; Uint8Array writes a complete binary
   * value (cover values include a UTF-8 filename and NUL before the image).
   * Unedited items retain their bytes and flags; read-only edits are rejected.
   * For WMA/ASF use attribute names. Strings write UTF-16LE text; Uint8Array writes
   * binary data. Typed objects use `{ type, value, language?, stream? }`, with
   * type unicode/binary/bool/word/dword/qword/guid. QWORD accepts bigint or a safe
   * integer; GUID accepts a dashed GUID string. Arrays store multiple values.
   * language/stream select existing language indexes/audio stream numbers.
   * Replacements/removals cover all language/stream variants of the edited name.
   * For FLAC use Vorbis Comment field names, e.g.
   * `{ "MY_FIELD": "value" }`. Use `null` to remove a field.
   */
  native?: Readonly<
    Record<
      string,
      | string
      | readonly string[]
      | Uint8Array
      | Readonly<Record<string, unknown>>
      | readonly Readonly<Record<string, unknown>>[]
      | null
    >
  > | null;
}

type CommonPatch = { [K in keyof ICommonTagsResult]?: ICommonTagsResult[K] | null };

/** All reader common fields are accepted, plus the editor's patch conveniences. */
export type TagPatch = Omit<CommonPatch, keyof CustomTagPatch> & CustomTagPatch;

export type PaddingOption = number;

export interface WriteOptions {
  /**
   * On-disk representation for writing common.chapters to MP4 audio files. Defaults
   * to 'nero'. 'quicktime' writes a disabled text track referenced by enabled
   * audio/video tracks, for players requiring QuickTime chapter tracks.
   * QuickTime timestamps are rounded to the movie timescale. Intermediate ends
   * must match the next start; the final end may precede the movie end.
   * Does not affect lyrics or other common fields. A chapter value must be supplied
   * to updateFile/updateBuffer; MediaFile.save can use its loaded common.chapters.
   * MP4 only.
   */
  mp4ChapterFormat?: 'nero' | 'quicktime';
  /**
   * Discard the existing leading ID3v2.2/2.3/2.4 tag and trailing ID3v1 tag
   * before writing the patch as ID3v2.4, or as ID3v2.3 with `id3Version: 3`. In WAV, replaces the ID3 chunk contents.
   * Unspecified common fields are lost.
   * Other trailing metadata (such as APE) is preserved. MP3, ADTS AAC and WAV ID3 chunks only.
   *
   * A frame which is read into no common field is carried over to the new tag, converted to its version:
   * application data (`GEOB`, `PRIV`), the CD table of contents (`MCDI`), `TLEN`, the seek point index (`ASPI`).
   * A key in `native` replaces such a frame or, with `null`, removes it.
   * Not carried over are:
   * - chapter frames (`CHAP`, `CTOC`), which are written from `chapters`;
   * - user-defined text frames (`TXXX`);
   * - compressed, encrypted and grouped frames;
   * - the frames ID3v2.4 has no place for: `EQUA`, `RVAD`, `TSIZ`, `TRDA`;
   * - ID3v2.2 frames with a different layout in ID3v2.4, and frames which cannot be decoded;
   * - with `id3Version: 3`, the frames which ID3v2.4 added, such as `RVA2` and `ASPI`,
   *   and `USER`, `OWNE` and `COMR` with text in UTF-8 or UTF-16BE.
   */
  replaceId3?: boolean;
  /**
   * Text encoding of the ID3v2.4 frames which are written: `utf-8` (default) or `utf-16`.
   * UTF-16 is more compact for scripts such as Chinese, and is read by players which do not read UTF-8.
   */
  id3TextEncoding?: 'utf-8' | 'utf-16';
  /**
   * ID3v2 version of a tag which is created, or replaced with `replaceId3`. Defaults to 4.
   * ID3v2.3 stores text in UTF-16 and a date as year, day and month.
   * To edit an existing ID3v2.3 tag without `replaceId3`, set this to 3.
   */
  id3Version?: 3 | 4;
  /**
   * Separator of multiple values in an ID3v2.3 text frame, such as two artists in `TPE1`.
   * Without it, ID3v2.3 holds one value in such a frame, and several are rejected.
   * Read the file with the same `id3v23Separator`.
   */
  id3v23Separator?: string;
  /** Remove a nonstandard leading ID3 tag when rewriting FLAC metadata. Ignored for other formats. */
  stripFlacId3?: boolean;
  /**
   * Target amount of padding to keep or add, in bytes. Defaults to 0.
   * ASF adds a Padding Object when padding is greater than 0.
   * MP4, Ogg and APEv2 do not add padding and reject this option.
   */
  padding?: PaddingOption;
  /**
   * Write through a temporary file and rename it into place. Defaults to
   * `true`. Only applies to `updateFile`. When false, stage output in memory
   * and overwrite the existing file in place; MP4, WMA/ASF and Ogg instead
   * stage on disk, requiring directory write access and space for a second
   * copy. Neither overwrite is crash-atomic.
   * A file with more than one hard link is always overwritten, to keep its links.
   */
  atomic?: boolean;
  /**
   * Keep a backup before changing the original file. Defaults to `false`.
   */
  backup?: boolean;
  /**
   * Parse and build the output, but do not write anything. `updateFile`
   * returns the byte count that would be written.
   */
  dryRun?: boolean;
}

/**
 * Result of a supported audio metadata write operation.
 */
export interface WriteResult {
  /** Container format that was written. */
  format: 'flac' | 'mp3' | 'aac' | 'wav' | 'mp4' | 'ogg' | 'ape' | 'wv' | 'mpc' | 'asf';
  /** Bytes written (or planned for a dry run). Zero when the planned output matches the file. */
  bytesWritten: number;
  /** Padding bytes in the resulting metadata section. */
  paddingBytes: number;
  /** Whether an atomic rename was performed or planned for a dry run. */
  atomic: boolean;
}

/** Options of `planUpdate`: the write options, without those on how `updateFile` saves the file */
export type PlanOptions = Omit<WriteOptions, 'atomic' | 'backup' | 'dryRun'>;

/** New bytes of an updated file */
export interface UpdateBytes {
  /** Position in the updated file */
  position: number;
  data: Uint8Array;
}

/** Bytes which the updated file takes from the original */
export interface UpdateRange {
  /** Position in the updated file */
  position: number;
  /** Position in the original */
  offset: number;
  length: number;
}

/** Distinguish the two kinds with `'data' in part`; there is no other kind. */
export type UpdatePart = UpdateBytes | UpdateRange;

/** What to write to save the updated file */
export interface UpdatePlan {
  /** Container format of the file. */
  format: WriteResult['format'];
  /** Padding bytes in the resulting metadata section. */
  paddingBytes: number;
  /**
   * - `none`: the updated file has the same bytes. This depends on the options as well, such as `padding`.
   * - `patch`: write the parts with `data` into the original, and set its size to `size`.
   *   An interruption leaves a damaged file: `rewrite` is always possible instead.
   * - `rewrite`: write all parts to a new file, and replace the original by it.
   *
   * There is no other action.
   */
  action: 'none' | 'patch' | 'rewrite';
  /** Size of the updated file. */
  size: number;
  /**
   * The entire updated file, in order and without gaps. The ranges are in the order of the original, and do not overlap.
   * Do not rely on the number of parts or their sizes.
   */
  parts: UpdatePart[];
}

export type CommonTags = ICommonTagsResult;
