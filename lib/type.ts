import type { IFooter } from './apev2/APEv2Token.js';
import type { IWmPicture } from './asf/AsfObject.js';
import type { AttributeParser } from './asf/AsfUtil.js';
import type { IChannelDescription } from './caf/CafToken.js';
import type { TagType } from './common/GenericTagTypes.js';
import type { InflateBudget } from './common/Inflate.js';
import type {
  ICustomDataTag,
  Chapter as ID3v2Chapter,
  TableOfContents as ID3v2TableOfContents,
  IGeneralEncapsulatedObject,
  IIdentifierTag,
  IPopularimeter
} from './id3v2/FrameParser.js';
import type { LyricsContentType, TimestampFormat } from './id3v2/ID3v2Token.js';
import type { IVorbisPicture } from './ogg/vorbis/Vorbis.js';
import type { IBroadcastAudioExtensionChunk } from './wav/BwfChunk.js';

export { LyricsContentType, TimestampFormat } from './id3v2/ID3v2Token.js';
/** Container-independent track types. Existing Matroska values are preserved. */
export const TrackType = {
  video: 0x01,
  audio: 0x02,
  complex: 0x03,
  logo: 0x04,
  subtitle: 0x11,
  button: 0x12,
  control: 0x20,
  /** Timed metadata (library extension to the Matroska track types). */
  metadata: 0x21
};
export type TrackType = (typeof TrackType)[keyof typeof TrackType];
export type TrackTypeKey = keyof typeof TrackType;
export const TrackTypeValueToKeyMap: Record<TrackType, TrackTypeKey> = {
  [TrackType.video]: 'video',
  [TrackType.audio]: 'audio',
  [TrackType.complex]: 'complex',
  [TrackType.logo]: 'logo',
  [TrackType.subtitle]: 'subtitle',
  [TrackType.button]: 'button',
  [TrackType.control]: 'control',
  [TrackType.metadata]: 'metadata'
};

export type AnyTagValue = unknown;

/**
 * Attached picture, typically used for cover art
 */
export interface IPicture {
  /**
   * Image mime type
   */
  format: string;
  /**
   * Image data
   */
  data: Uint8Array;
  /**
   * Optional description
   */
  description?: string;
  /**
   * Picture type
   */
  type?: string;
  /**
   * File name
   */
  name?: string;
}

/**
 * Abstract interface to access rating information
 */
export interface IRating {
  /**
   * Rating source, could be an e-mail address
   */
  source?: string;
  /**
   * Rating [0..1]
   */
  rating?: number;
}

/** Normalized access to the artist tags */
export interface IArtistAccessors {
  /** Return the display credit, or join the artist list with commas, also for repeated artist fields. */
  getArtist(): string | undefined;
  /** Return the artist list, or a one-entry list containing the display credit. */
  getArtists(): string[] | undefined;
}

/** Common tags of the file with normalized accessors. The underlying tag fields are unchanged. */
export interface ICommonMetadata extends ICommonTagsResult, IArtistAccessors {}

/** Common tags of a single track with normalized accessors. A tag about the release or the file is kept as a native tag only. */
export interface ITrackCommon extends ISharedTagsResult, IArtistAccessors {}

/** Tags which describe either the file or a single track */
export interface ISharedTagsResult {
  /**
   * Release year
   */
  year?: number;
  /**
   * Track title
   */
  title?: string;
  /**
   * Track, maybe several artists written in a single string.
   */
  artist?: string;
  /**
   * Track artists, one individual name per entry. Set only from a stored list or repeated artist values;
   * a single display credit such as "A feat. B" stays in `artist`.
   */
  artists?: string[];
  /**
   * Release date, as in Picard: the date on which this release was issued
   */
  date?: string;
  /**
   * Date on which the recording was made
   */
  recordingDate?: string;
  /**
   * Text tags defined by a user or an application, which map to no other common tag
   */
  customTags?: ICustomTag[];
  /**
   * Links to web pages about the recording, other than `website`, `license` and `podcastUrl`
   */
  urls?: IUrlTag[];
  /**
   * List of comments
   */
  comments?: IComment[];
  /**
   * Genre
   */
  genres?: string[];
  /**
   * Embedded album art
   */
  picture?: IPicture[];
  /**
   * Track composer
   */
  composers?: string[];
  /**
   * Unsynchronized and synchronized lyrics, in source order within the selected tag format.
   */
  lyrics?: ILyricsTag[];
  /**
   * Track title, formatted for alphabetic ordering
   */
  titleSort?: string;
  /**
   * The canonical title of the work
   */
  work?: string;
  /**
   * Track artist, formatted for alphabetic ordering
   */
  artistSort?: string;
  /**
   * Composer, formatted for alphabetic ordering
   */
  composerSort?: string;
  /**
   * Lyricist(s)
   */
  lyricists?: string[];
  /**
   * Writer(s)
   */
  writers?: string[];
  /**
   * Conductor(s)
   */
  conductors?: string[];
  /**
   * Remixer(s)
   */
  remixers?: string[];
  /**
   * Arranger(s)
   */
  arrangers?: string[];
  /**
   * Engineer(s)
   */
  engineers?: string[];
  /**
   * Producer(s)
   */
  producers?: string[];
  /**
   * Mix-DJ(s)
   */
  djMixers?: string[];
  /**
   * Mixed by
   */
  mixers?: string[];
  /**
   * Technician(s) involved in the production
   */
  technicians?: string[];
  /**
   * Content group or grouping, used to group related tracks
   */
  grouping?: string;
  /**
   * Subtitle(s)
   */
  subtitles?: string[];
  /**
   * Description(s)
   */
  description?: string[];
  /**
   * Extended description, e.g. for podcasts or audiobooks
   */
  longDescription?: string;
  /** Total movements in the work. */
  movementTotal?: number;
  /**
   * Rating(s) associated with the track or album
   */
  rating?: IRating[];
  /**
   * Beats per minute
   */
  bpm?: number;
  /**
   * Keywords to reflect the mood of the audio, e.g. 'Romantic' or 'Sad'
   */
  mood?: string;
  /**
   * Script used for the lyrics or text, e.g. 'Latn'
   */
  script?: string;
  /**
   * Language used for the lyrics or metadata, e.g. 'eng'
   */
  language?: string;
  /**
   * Copyright message
   */
  copyright?: string;
  /**
   * License under which the release is distributed
   */
  license?: string;
  /**
   * Person or organisation that encoded the file
   */
  encodedBy?: string;
  /**
   * Settings used by the encoder
   */
  encoderSettings?: string;
  /**
   * International Standard Recording Code(s)
   */
  isrcs?: string[];
  /** MusicBrainz composer identifiers. */
  mbComposerId?: string[];
  /** MusicBrainz original artist identifiers. */
  mbOriginalArtistId?: string[];
  /** Director credits. */
  directors?: string[];
  /** Track loudness range, in dB (LU). */
  replayGainTrackRange?: number;
  /** ReplayGain reference loudness, in dB SPL. */
  replayGainReferenceLoudness?: number;
  /**
   * MusicBrainz recording ID
   */
  mbRecordingId?: string;
  /**
   * MusicBrainz artist ID(s)
   */
  mbArtistId?: string[];
  /**
   * MusicBrainz work ID
   */
  mbWorkId?: string;
  /**
   * MusicBrainz TRM ID (legacy audio fingerprint)
   */
  mbTrmId?: string;
  /**
   * AcoustID
   */
  acoustId?: string;
  /**
   * Chromaprint fingerprint associated with the AcoustID
   */
  acoustIdFingerprint?: string;
  /**
   * MusicIP PUID (legacy audio fingerprint)
   */
  musicIpPuid?: string;
  /**
   * MusicIP fingerprint
   */
  musicIpFingerprint?: string;
  /**
   * Related website URL
   */
  website?: string;
  /**
   * Performer(s) with the instrument they play, e.g. 'Joe:guitar'
   */
  'performer:instrument'?: string[];
  /**
   * Average volume level
   */
  averageLevel?: number;
  /**
   * Peak volume level
   */
  peakLevel?: number;
  /**
   * Free-form notes
   */
  notes?: string[];
  /**
   * Original artist
   */
  originalArtist?: string;
  /**
   * Discogs artist ID(s)
   */
  discogsArtistId?: number[];
  /**
   * Track gain ratio [0..1]
   */
  replayGainTrackGainRatio?: number;
  /**
   * Track peak ratio [0..1]
   */
  replayGainTrackPeakRatio?: number;
  /**
   * Track gain ratio
   */
  replayGainTrackGain?: IRatio;
  /**
   * Track peak ratio
   */
  replayGainTrackPeak?: IRatio;
  /**
   * ReplayGain undo information: gain adjustments applied to the left and right channels
   */
  replayGainUndo?: {
    leftChannel: number;
    rightChannel: number;
    /**
     * True when MP3Gain wrapped the gain values instead of clipping them; ID3v2 and APEv2 hold it, MP4 and Vorbis do not
     */
    wrap?: boolean;
  };
  /**
   * minimum & maximum global gain values across a set of files
   */
  replayGainTrackMinMax?: number[];
  /**
   * The initial key of the music in the file, e.g. "A Minor".
   * Ref: https://docs.microsoft.com/en-us/windows/win32/wmformat/wm-initialkey
   */
  key?: string;
  /**
   * Movement
   */
  movement?: string;
  /**
   * Movement number within the work
   */
  movementNumber?: number;
}

/** Tags of the file: next to the shared tags, those about the release and about the file as a whole */
export interface ICommonTagsResult extends ISharedTagsResult {
  /**
   * Chapter titles and timestamps, independent of the on-disk chapter format.
   * MP4 chapter reading requires includeChapters; timestamps use each chapter's
   * timeScale (default 1). MP4 writing supports Nero chapter lists and QuickTime chapter tracks,
   * ID3v2 writing chapter frames, FLAC and Ogg writing Vorbis chapter comments.
   */
  chapters?: IChapter[];
  /** Track number on the release. */
  trackNumber?: number;
  /** Disc number on the release. */
  discNumber?: number;
  /**
   * Track album artist/s. Contains the first album artist if multiple tags exist, or maybe several album artists written in a single string.
   */
  albumArtist?: string;
  /**
   * Track album artists, one individual name per entry. Set only from a stored list or repeated album
   * artist values; a single display credit stays in `albumArtist`.
   */
  albumArtists?: string[];
  /**
   * Album title
   */
  album?: string;
  /**
   * Original release date
   */
  originalDate?: string;
  /**
   * Original release year
   */
  originalYear?: number;
  /**
   * Release date from a tag which is specific to it. Most files only have `date`.
   */
  releaseDate?: string;
  /**
   * Album title, formatted for alphabetic ordering
   */
  albumSort?: string;
  /**
   * Album artist, formatted for alphabetic ordering
   */
  albumArtistSort?: string;
  /**
   * Publisher(s)
   * @deprecated Use `labels`: the publisher of a file is read as its label, and `publishers` is written as `labels`.
   */
  publishers?: string[];
  /**
   * Record label(s)
   */
  labels?: string[];
  /**
   * Disc subtitle(s), such as 'Data' or 'Bonus'
   */
  discSubtitle?: string[];
  /**
   * Total number of tracks on the release
   */
  trackTotal?: number;
  /**
   * Total number of discs on the release
   */
  discTotal?: number;
  /**
   * Indicates whether the release is a compilation
   */
  compilation?: boolean;
  /**
   * Release format, e.g. 'CD'
   */
  media?: string;
  /**
   * Release catalog number(s)
   */
  catalogNumber?: string[];
  /**
   * TV show title
   */
  tvShow?: string;
  /**
   * TV show title, formatted for alphabetic ordering
   */
  tvShowSort?: string;
  /**
   * TV season title sequence number
   */
  tvSeason?: number;
  /**
   * TV Episode sequence number
   */
  tvEpisode?: number;
  /**
   * TV episode ID
   */
  tvEpisodeId?: string;
  /**
   * TV network
   */
  tvNetwork?: string;
  /**
   * Indicates whether the track belongs to a podcast
   */
  podcast?: boolean;
  /**
   * Podcast URL
   */
  podcastUrl?: string;
  /**
   * Release status, e.g. 'Official'
   */
  releaseStatus?: string;
  /**
   * Release type(s), e.g. 'Album' or 'Single'
   */
  releaseType?: string[];
  /**
   * Release country
   */
  releaseCountry?: string;
  /**
   * Indicates whether the track is gapless
   */
  gapless?: boolean;
  /**
   * Release barcode
   */
  barcode?: string; // ToDo: multiple??
  /**
   * Amazon Standard Identification Number
   */
  asin?: string;
  /** MusicBrainz original release identifier. */
  mbOriginalReleaseId?: string;
  /** Original filename stored in the tags, not the current file path. */
  originalFilename?: string;
  /** iTunes CDDB metadata. */
  itunesCddb1?: string;
  /** Album loudness range, in dB (LU). */
  replayGainAlbumRange?: number;
  /**
   * MusicBrainz release track ID
   */
  mbReleaseTrackId?: string;
  /**
   * MusicBrainz release ID
   */
  mbReleaseId?: string;
  /**
   * MusicBrainz album artist ID(s)
   */
  mbAlbumArtistId?: string[];
  /**
   * MusicBrainz release group ID
   */
  mbReleaseGroupId?: string;
  /**
   * MusicBrainz disc ID
   */
  mbDiscId?: string;
  /**
   * Original album title
   */
  originalAlbum?: string;
  /**
   * Discogs release ID
   */
  discogsReleaseId?: number;
  /**
   * Discogs label ID
   */
  discogsLabelId?: number;
  /**
   * Discogs master release ID
   */
  discogsMasterReleaseId?: number;
  /**
   * Number of Discogs votes
   */
  discogsVotes?: number;
  /**
   * Discogs rating
   */
  discogsRating?: number;
  /**
   * Album gain ratio
   */
  replayGainAlbumGain?: IRatio;
  /**
   * Album peak ratio
   */
  replayGainAlbumPeak?: IRatio;
  /**
   * minimum & maximum global gain values across a set of files scanned as an album
   */
  replayGainAlbumMinMax?: number[];
  /**
   * Podcast Category
   */
  categories?: string[];
  /**
   * iTunes Video Quality
   *
   * 2: Full HD
   * 1: HD
   * 0: SD
   */
  hdVideo?: number;
  /**
   * Podcast Keywords
   */
  keywords?: string[];
  /**
   * Podcast Identifier
   */
  podcastId?: string;
  /**
   * Show Movement
   */
  showMovement?: boolean;
  /**
   * iTunes Media Type
   *
   * 1: Normal
   * 2: Audiobook
   * 6: Music Video
   * 9: Movie
   * 10: TV Show
   * 11: Booklet
   * 14: Ringtone
   *
   * https://github.com/sergiomb2/libmp4v2/wiki/iTunesMetadata#user-content-media-type-stik
   */
  stik?: number;
  /**
   * Number of times the track has been played
   */
  playCounter?: number;
}

export interface IRatio {
  /**
   * [0..1]
   */
  ratio: number;

  /**
   * Decibel
   */
  dB: number;
}

export type FormatId = keyof IFormat;

export interface IAudioTrack {
  /** Number of decoded audio samples, when known. */
  numberOfSamples?: number;
  samplingFrequency?: number;
  outputSamplingFrequency?: number;
  channels?: number;
  channelPositions?: Uint8Array;
  bitDepth?: number;
}

/** Projection of a spherical (360° or VR) video; `rectangular` is that of a regular video. */
export type ProjectionType = 'rectangular' | 'equirectangular' | 'cubemap' | 'mesh';

/** Rotation of a projection in degrees, applied in the order yaw, pitch, roll. */
export interface IProjectionPose {
  /** Counter-clockwise rotation around the up vector. */
  yaw: number;
  /** Counter-clockwise rotation around the right vector. */
  pitch: number;
  /** Clockwise rotation around the forward vector. */
  roll: number;
}

/** Part of a projection which the picture does not cover, at each edge: a fraction of its height or width, from 0 to 1. */
export interface IProjectionBounds {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

export interface IVideoTrack {
  /** Frames per second, when known. */
  frameRate?: number;
  /** Raw Spherical Video V1 XML from an MP4 or Matroska/WebM video track. */
  sphericalXml?: string;
  /** Projection, from Spherical Video V2 metadata; MP4 and Matroska/WebM. Takes priority over `sphericalXml`. */
  projectionType?: ProjectionType;
  /** Rotation of the projection; present together with `projectionType`. */
  projectionPose?: IProjectionPose;
  /** Uncovered edges of an equirectangular projection. */
  projectionBounds?: IProjectionBounds;
  /** First image of a track which holds JPEG or PNG images: a still image, or the first frame of a video; MP4 only. */
  picture?: IPicture;
  flagInterlaced?: boolean;
  /**
   * Layout of stereoscopic (3D) video, as numbered by Matroska, also for MP4:
   * 0: mono, 1: left-right, 3: top-bottom, 11: right-left, 15: custom, as defined by the mesh projection.
   * Ref: https://www.matroska.org/technical/elements.html#StereoMode
   */
  stereoMode?: number;
  pixelWidth?: number;
  pixelHeight?: number;
  displayWidth?: number;
  displayHeight?: number;
  /**
   * Degrees, clockwise, by which the picture is to be rotated for display: 90, 180 or 270; MP4 only.
   * The widths and heights are those of the picture as stored: a rotation of 90 or 270 swaps them on display.
   */
  rotation?: number;
  displayUnit?: number;
  aspectRatioType?: number;
  colourSpace?: Uint8Array;
  gammaValue?: number;
}

/** Uncompressed audio, with the size and the byte order of the samples */
export type PcmCodec = `pcm_${'s8' | 'u8'}` | `pcm_${'s16' | 's24' | 's32' | 's64' | 'f32' | 'f64'}${'le' | 'be'}`;

export type AudioCodec =
  | PcmCodec
  | 'aac'
  | 'aac_latm'
  | 'ac3'
  | 'ac4'
  | 'adpcm_ima_qt'
  | 'adpcm_ima_wav'
  | 'adpcm_ms'
  | 'alac'
  | 'amr_nb'
  | 'amr_wb'
  | 'ape'
  | 'dsd_lsbf_planar'
  | 'dsd_msbf'
  | 'dsd_msbf_planar'
  | 'dst'
  | 'dts'
  | 'eac3'
  | 'flac'
  | 'gsm'
  | 'gsm_ms'
  | 'mace3'
  | 'mace6'
  | 'mlp'
  | 'mp1'
  | 'mp2'
  | 'mp3'
  | 'mp4als'
  | 'musepack7'
  | 'musepack8'
  | 'opus'
  | 'pcm_alaw'
  | 'pcm_mulaw'
  | 'qcelp'
  | 'speex'
  | 'truehd'
  | 'tta'
  | 'vorbis'
  | 'wavpack'
  | 'wmalossless'
  | 'wmapro'
  | 'wmav1'
  | 'wmav2'
  | 'wmavoice';

export type VideoCodec =
  | 'av1'
  | 'ffv1'
  | 'h263'
  | 'h264'
  | 'hevc'
  | 'jpeg2000'
  | 'mjpeg'
  | 'mpeg1video'
  | 'mpeg2video'
  | 'mpeg4'
  | 'msmpeg4v2'
  | 'msmpeg4v3'
  | 'png'
  | 'prores'
  | 'theora'
  | 'vc1'
  | 'vp8'
  | 'vp9'
  | 'vvc'
  | 'wmv1'
  | 'wmv2'
  | 'wmv3';

export type SubtitleCodec =
  | 'arib_caption'
  | 'ass'
  | 'dvb_subtitle'
  | 'dvd_subtitle'
  | 'eia_608'
  | 'hdmv_pgs_subtitle'
  | 'hdmv_text_subtitle'
  | 'mov_text'
  | 'subrip'
  | 'text'
  | 'webvtt';

/** Name of a codec, as FFmpeg names it. A minor release may add names. */
export type Codec = AudioCodec | VideoCodec | SubtitleCodec;

/** Codec of the audio or video of the file, or of a track */
export interface ICodec<C extends Codec = Codec> {
  /** Name of the codec, the same for every container, such as 'aac' or 'hevc'; omitted when unknown. */
  name?: C;
  /** Code of the codec in the container, such as 'mp4a', 'A_AAC' or WAVE format tag '0x0055'; omitted when it has none. */
  id?: string;
  /** Profile of the codec, such as 'LC' or 'HE-AAC'. */
  profile?: string;
  /** Constant or variable bitrate. */
  bitrateMode?: 'CBR' | 'VBR';
  /** Quality of variable bitrate, from 0 (best) to 10: 2 is known as 'V2'. */
  vbrQuality?: number;
  /** Text the file gives on the codec, such as 'Windows Media Audio 9.2'. */
  description?: string;
}

/** Encoding properties with the same name and meaning in the summary of the file and in each track */
export interface IStreamFormat {
  /** @deprecated Use `profile`, `bitrateMode` and `vbrQuality` of the codec: `format.audioCodec` or `track.codec`. */
  codecProfile?: string;
  /** Duration in seconds. */
  duration?: number;
  /** Bitrate in bits per second. */
  bitrate?: number;
  /** `true` for lossless, `false` for lossy encoding. */
  lossless?: boolean;
}

export interface ITrackInfo extends IStreamFormat {
  /**
   * Seconds per tick of the track's media timestamps, expressed as numerator / denominator.
   * Both values are positive integers. Currently populated for MP4 media timescales;
   * omitted when unknown or unsupported. This is not the sample rate or frame rate,
   * and does not change duration fields, which remain in seconds.
   */
  timeBase?: { numerator: number; denominator: number };

  /** Container track ID/number, or Ogg logical stream serial number. */
  id?: number;
  type?: TrackType;
  /** Codec of the track; use `getCodecDisplayName` for a readable name. */
  codec?: ICodec;
  /**
   * Container-specific codec identifier, e.g. 'mp4a' or 'A_AAC'.
   * @deprecated Use `codec.id`.
   */
  codecId?: string;
  /** @deprecated Use `codec.name`, or `getCodecDisplayName(codec)` for a readable name. */
  codecName?: string;
  /** Positive, finite encoded track bitrate in bits per second; omitted when unknown. */
  bitrate?: number;
  codecSettings?: string;
  flagEnabled?: boolean;
  flagDefault?: boolean;
  /** Track must be displayed even when not explicitly selected (e.g. forced subtitles). */
  flagForced?: boolean;
  flagLacing?: boolean;
  /** Name of the track; the title tag of the track when the container gives it no name (MP4, Matroska). */
  name?: string;
  /**
   * Language as the container gives it: an ISO 639-2 code such as `eng`, or a language tag such as `en-us`.
   * The language tag of the track when the container gives none (MP4, Matroska).
   */
  language?: string;
  /** Comment of the track, from the tags of the track (MP4, Matroska). */
  comment?: string;
  /** Description of the track, from the tags of the track (MP4, Matroska). */
  description?: string;
  /**
   * Native tags held by the track itself (MP4), or which target the track (Matroska).
   * @deprecated Use `native` or `common` of the track in `metadata.tracks`.
   */
  tags?: ITag[];
  audio?: IAudioTrack;
  video?: IVideoTrack;
}

/** Native tags, and the common metadata these are mapped to: of the file, or of a single track */
export interface ITagContainer<TCommon extends ISharedTagsResult = ICommonMetadata> {
  /** Metadata, format independent interface */
  common: TCommon;
  /** Native tags, by tag type */
  native: INativeTags;
}

/** A track: its technical description, together with the tags of the track itself */
export interface ITrack extends Omit<ITrackInfo, 'tags' | 'comment' | 'description'>, ITagContainer<ITrackCommon> {}

export interface IFormat extends Readonly<IStreamFormat> {
  /**
   * Technical description of each track, including single-track audio files.
   * @deprecated Use `metadata.tracks`, which holds the tags of each track as well.
   */
  readonly trackInfo: ITrackInfo[];

  /**
   * E.g.: 'flac'
   */
  readonly container?: string; // ToDo: make mandatory

  /**
   * List of tags found in parsed audio file
   */
  readonly tagTypes: TagType[];

  /**
   * Duration in seconds
   */
  readonly duration?: number;

  /** Duration of the complete media presentation in seconds, including video. */
  readonly containerDuration?: number;

  /** Average bitrate of the entire file in bits per second, including container overhead. */
  readonly overallBitrate?: number;

  /**
   * Number bits per second of encoded audio file
   */
  readonly bitrate?: number;

  /**
   * Sampling rate in Samples per second (S/s)
   */
  readonly sampleRate?: number;

  /**
   * Audio bit depth
   */
  readonly bitsPerSample?: number;

  /**
   * Encoder brand, e.g.: LAME3.99r
   */
  readonly tool?: string;

  /**
   * Encoder name / compressionType, e.g.: 'PCM', 'ITU-T G.711 mu-law'
   * @deprecated Use `audioCodec`, and `getCodecDisplayName(audioCodec)` for a readable name.
   */
  readonly codec?: string;

  /**
   * Codec of the audio: that of the first audio track; in Matroska of the first enabled audio track, a default one first.
   * Use `getCodecDisplayName` for a readable name.
   */
  readonly audioCodec?: ICodec<AudioCodec>;

  /** Codec of the video: that of the first video track. */
  readonly videoCodec?: ICodec<VideoCodec>;

  /**
   * Number of audio channels
   */
  readonly numberOfChannels?: number;

  /**
   * Number of samples frames.
   * One sample contains all channels
   * The duration is: numberOfSamples / sampleRate
   */
  readonly numberOfSamples?: number;

  /**
   * 16-byte MD5 of raw audio
   */
  readonly audioMD5?: Uint8Array;

  /**
   * Chapters in audio stream. Also available as common.chapters.
   * @deprecated Use common.chapters for reading and editing chapter metadata.
   */
  readonly chapters?: IChapter[];

  /**
   * Time file was created
   */
  readonly creationTime?: Date;

  /**
   * Time file was modified
   */
  readonly modificationTime?: Date;

  readonly trackGain?: number;
  readonly trackPeakLevel?: number;
  readonly albumGain?: number;

  /**
   * Indicates if the audio files contains an audio stream
   */
  hasAudio?: boolean;

  /**
   * Indicates if the media files contains a video stream
   */
  hasVideo?: boolean;
}

/**
 * A native tag as emitted by a parser.
 */
export interface ITag<TValue = AnyTagValue> {
  id: string;
  value: TValue;
}

/**
 * Native ID3v1 tag values, keyed by tag identifier.
 */
export interface IID3v1NativeTagMap {
  title: string;
  artist: string;
  album: string;
  year: string;
  comment: string;
  track: number;
  genre: string;
}

/**
 * Native ID3v2.2 tag values, keyed by tag identifier.
 */
export interface IID3v22NativeTagMap {
  TT1: string;
  TT2: string;
  TT3: string;
  TP1: string;
  TP2: string;
  TP3: string;
  TP4: string;
  TAL: string;
  TBP: string;
  TCM: string;
  TCO: string;
  TCP: string;
  TCR: string;
  TDA: string;
  TDY: string;
  TEN: string;
  TFT: string;
  TIM: string;
  TKE: string;
  TLA: string;
  TLE: string;
  TMT: string;
  TOA: string;
  TOF: string;
  TOL: string;
  TOR: string;
  TOT: string;
  TPA: string;
  TPB: string;
  TRC: string;
  TRD: string;
  TRK: string;
  TSI: string;
  TSS: string;
  TXT: string;
  TYE: string;
  GP1: string;
  COM: IComment;
  SLT: ISynchronizedLyricsFrame;
  ULT: IComment;
  PIC: IPicture;
  CNT: number;
  IPL: Record<string, string[]>;
  PCS: number;
  TXX: string;

  [id: `TXX:${string}`]: string;
}

/**
 * Text information frames shared by ID3v2.3 and ID3v2.4.
 *
 * ID3v2 parsers add one native tag per decoded text value, so these values
 * are strings even when the frame itself contains a list.
 */
interface IID3v2TextNativeTagMap {
  TALB: string;
  TBPM: string;
  TCAT: string;
  TCMP: string;
  TCOM: string;
  TCON: string;
  TCOP: string;
  TDAT: string;
  TDEN: string;
  TDES: string;
  TDLY: string;
  TDOR: string;
  TDRC: string;
  TDRL: string;
  TDRV: string;
  TDTG: string;
  TEXT: string;
  TFLT: string;
  TGID: string;
  TIME: string;
  TIT1: string;
  TIT2: string;
  TIT3: string;
  TKEY: string;
  TKWD: string;
  TLAN: string;
  TLEN: string;
  TMED: string;
  TMOO: string;
  TOAL: string;
  TOFN: string;
  TOLY: string;
  TOPE: string;
  TORY: string;
  TOWN: string;
  TPE1: string;
  TPE2: string;
  TPE3: string;
  TPE4: string;
  TPOS: string;
  TPRO: string;
  TPUB: string;
  TRCK: string;
  TRDA: string;
  TRSN: string;
  TRSO: string;
  TSIZ: string;
  TSOA: string;
  TSOC: string;
  TSOP: string;
  TSO2: string;
  TSOT: string;
  TSRC: string;
  TSSE: string;
  TSST: string;
  TYER: string;
  GRP1: string;
  MVIN: string;
  MVNM: string;
  WFD: string;
  WFED: string;
}

/**
 * Structured ID3v2.3 and ID3v2.4 frames shared by both versions.
 */
interface IID3v2CommonNativeTagMap {
  APIC: IPicture;
  COMM: IComment;
  GEOB: IGeneralEncapsulatedObject;
  MCDI: Uint8Array;
  PCNT: number;
  POPM: IPopularimeter;
  PRIV: ICustomDataTag;
  SYLT: ISynchronizedLyricsFrame;
  UFID: IIdentifierTag;
  USLT: IComment;
  WCOM: string;
  WCOP: string;
  WOAF: string;
  WOAR: string;
  WOAS: string;
  WORS: string;
  WPAY: string;
  WPUB: string;
  WXXX: { description: string; url: string };
  CHAP: ID3v2Chapter;
  CTOC: ID3v2TableOfContents;
  TXXX: string;

  [id: `TXXX:${string}`]: string;
}

/**
 * Native ID3v2.3 tag values, keyed by tag identifier.
 */
export interface IID3v23NativeTagMap extends IID3v2TextNativeTagMap, IID3v2CommonNativeTagMap {
  IPLS: Record<string, string[]>;
  TIPL: Record<string, string[]>;
  TMCL: Record<string, string[]>;
  PCS: number;
  PCST: number;
}

/**
 * Native ID3v2.4 tag values, keyed by tag identifier.
 */
export interface IID3v24NativeTagMap extends IID3v2TextNativeTagMap, IID3v2CommonNativeTagMap {
  IPLS: Record<string, string[]>;
  TIPL: Record<string, string[]>;
  TMCL: Record<string, string[]>;
  PCS: number;
  PCST: number;
}

/**
 * Native Vorbis comments (also used by FLAC, Opus and Speex).
 * Text values remain strings, including numeric-looking comments.
 */
export type IVorbisNativeTagMap = Record<
  | 'TITLE'
  | 'ARTIST'
  | 'ARTISTS'
  | 'ALBUMARTIST'
  | 'ALBUMARTISTS'
  | 'ALBUM ARTIST'
  | 'ALBUM'
  | 'DATE'
  | 'ORIGINALDATE'
  | 'ORIGINALYEAR'
  | 'RELEASEDATE'
  | 'RECORDINGDATE'
  | 'COMMENT'
  | 'DESCRIPTION'
  | 'TRACKNUMBER'
  | 'DISCNUMBER'
  | 'GENRE'
  | 'COMPOSER'
  | 'LYRICS'
  | 'UNSYNCEDLYRICS'
  | 'ALBUMSORT'
  | 'TITLESORT'
  | 'WORK'
  | 'ARTISTSORT'
  | 'ALBUMARTISTSORT'
  | 'COMPOSERSORT'
  | 'LYRICIST'
  | 'WRITER'
  | 'CONDUCTOR'
  | 'REMIXER'
  | 'ARRANGER'
  | 'ENGINEER'
  | 'PRODUCER'
  | 'DJMIXER'
  | 'MIXER'
  | 'LABEL'
  | 'ORGANIZATION'
  | 'PUBLISHER'
  | 'GROUPING'
  | 'SUBTITLE'
  | 'DISCSUBTITLE'
  | 'TRACKTOTAL'
  | 'DISCTOTAL'
  | 'COMPILATION'
  | 'RATING'
  | 'BPM'
  | 'KEY'
  | 'MOOD'
  | 'MEDIA'
  | 'CATALOGNUMBER'
  | 'RELEASESTATUS'
  | 'RELEASETYPE'
  | 'RELEASECOUNTRY'
  | 'SCRIPT'
  | 'LANGUAGE'
  | 'COPYRIGHT'
  | 'LICENSE'
  | 'ENCODEDBY'
  | 'ENCODERSETTINGS'
  | 'BARCODE'
  | 'ISRC'
  | 'ASIN'
  | 'MUSICBRAINZ_TRACKID'
  | 'MUSICBRAINZ_RELEASETRACKID'
  | 'MUSICBRAINZ_ALBUMID'
  | 'MUSICBRAINZ_ARTISTID'
  | 'MUSICBRAINZ_ALBUMARTISTID'
  | 'MUSICBRAINZ_RELEASEGROUPID'
  | 'MUSICBRAINZ_WORKID'
  | 'MUSICBRAINZ_TRMID'
  | 'MUSICBRAINZ_DISCID'
  | 'ACOUSTID_ID'
  | 'ACOUSTID_ID_FINGERPRINT'
  | 'MUSICIP_PUID'
  | 'WEBSITE'
  | 'NOTES'
  | 'TOTALTRACKS'
  | 'TOTALDISCS'
  | 'DISCOGS_ARTIST_ID'
  | 'DISCOGS_ARTISTS'
  | 'DISCOGS_ARTIST_NAME'
  | 'DISCOGS_ALBUM_ARTISTS'
  | 'DISCOGS_CATALOG'
  | 'DISCOGS_COUNTRY'
  | 'DISCOGS_DATE'
  | 'DISCOGS_LABEL'
  | 'DISCOGS_LABEL_ID'
  | 'DISCOGS_MASTER_RELEASE_ID'
  | 'DISCOGS_RATING'
  | 'DISCOGS_RELEASED'
  | 'DISCOGS_RELEASE_ID'
  | 'DISCOGS_VOTES'
  | 'CATALOGID'
  | 'STYLE'
  | 'REPLAYGAIN_TRACK_GAIN'
  | 'REPLAYGAIN_TRACK_PEAK'
  | 'REPLAYGAIN_ALBUM_GAIN'
  | 'REPLAYGAIN_ALBUM_PEAK'
  | 'REPLAYGAIN_MINMAX'
  | 'REPLAYGAIN_ALBUM_MINMAX'
  | 'REPLAYGAIN_UNDO'
  | 'ENCODER'
  | 'COVERART'
  | 'COVERARTMIME',
  string
> & {
  METADATA_BLOCK_PICTURE: IVorbisPicture;
};

/** Binary APEv2 items are emitted as description/data pairs, without a MIME type. */
export interface IAPEv2Picture {
  description: string;
  data: Uint8Array;
}

/**
 * Native APEv2 values. The item datatype, not its name, selects text or binary.
 * Names retain their original casing; unlisted variants remain unknown.
 */
export type IAPEv2NativeTagMap = Record<
  | 'Title'
  | 'Artist'
  | 'Artists'
  | 'ALBUMARTISTS'
  | 'Album Artist'
  | 'Album'
  | 'Year'
  | 'Date'
  | 'Originalyear'
  | 'Originaldate'
  | 'Releasedate'
  | 'Recordingdate'
  | 'Comment'
  | 'Track'
  | 'Disc'
  | 'DISCNUMBER'
  | 'Genre'
  | 'Cover Art (Front)'
  | 'Cover Art (Back)'
  | 'Composer'
  | 'Lyrics'
  | 'ALBUMSORT'
  | 'TITLESORT'
  | 'WORK'
  | 'ARTISTSORT'
  | 'ALBUMARTISTSORT'
  | 'COMPOSERSORT'
  | 'Lyricist'
  | 'Writer'
  | 'Conductor'
  | 'MixArtist'
  | 'Arranger'
  | 'Engineer'
  | 'Producer'
  | 'DJMixer'
  | 'Mixer'
  | 'Label'
  | 'Grouping'
  | 'Subtitle'
  | 'DiscSubtitle'
  | 'Compilation'
  | 'BPM'
  | 'Mood'
  | 'Media'
  | 'CatalogNumber'
  | 'MUSICBRAINZ_ALBUMSTATUS'
  | 'MUSICBRAINZ_ALBUMTYPE'
  | 'RELEASECOUNTRY'
  | 'Script'
  | 'Language'
  | 'Copyright'
  | 'LICENSE'
  | 'EncodedBy'
  | 'EncoderSettings'
  | 'Barcode'
  | 'ISRC'
  | 'ASIN'
  | 'musicbrainz_trackid'
  | 'musicbrainz_releasetrackid'
  | 'MUSICBRAINZ_ALBUMID'
  | 'MUSICBRAINZ_ARTISTID'
  | 'MUSICBRAINZ_ALBUMARTISTID'
  | 'MUSICBRAINZ_RELEASEGROUPID'
  | 'MUSICBRAINZ_WORKID'
  | 'MUSICBRAINZ_TRMID'
  | 'MUSICBRAINZ_DISCID'
  | 'Acoustid_Id'
  | 'ACOUSTID_FINGERPRINT'
  | 'MUSICIP_PUID'
  | 'Weblink'
  | 'REPLAYGAIN_TRACK_GAIN'
  | 'REPLAYGAIN_TRACK_PEAK'
  | 'MP3GAIN_MINMAX'
  | 'MP3GAIN_UNDO'
  | 'ENSEMBLE'
  | 'Publisher'
  | 'REPLAYGAIN_ALBUM_GAIN'
  | 'REPLAYGAIN_ALBUM_PEAK',
  string | IAPEv2Picture
>;

/**
 * Native ASF attributes. Except for WM/Picture, the stored datatype determines
 * the value, so even familiar names may contain text, numbers, booleans or bytes.
 */
export type IAsfNativeTagMap = Record<
  | 'Title'
  | 'Author'
  | 'WM/AlbumArtist'
  | 'WM/AlbumTitle'
  | 'WM/Year'
  | 'WM/OriginalReleaseTime'
  | 'WM/RecordingDate'
  | 'WM/OriginalReleaseYear'
  | 'Description'
  | 'WM/TrackNumber'
  | 'TotalTracks'
  | 'WM/PartOfSet'
  | 'WM/Genre'
  | 'WM/Composer'
  | 'WM/Lyrics'
  | 'WM/AlbumSortOrder'
  | 'WM/TitleSortOrder'
  | 'WM/ArtistSortOrder'
  | 'WM/AlbumArtistSortOrder'
  | 'WM/ComposerSortOrder'
  | 'WM/Writer'
  | 'WM/Conductor'
  | 'WM/ModifiedBy'
  | 'WM/Engineer'
  | 'WM/Producer'
  | 'WM/DJMixer'
  | 'WM/Mixer'
  | 'WM/Publisher'
  | 'WM/ContentGroupDescription'
  | 'WM/SubTitle'
  | 'WM/SetSubTitle'
  | 'REPLAYGAIN_TRACK_GAIN'
  | 'REPLAYGAIN_TRACK_PEAK'
  | 'REPLAYGAIN_ALBUM_GAIN'
  | 'REPLAYGAIN_ALBUM_PEAK'
  | 'replaygain_track_gain'
  | 'replaygain_track_peak'
  | 'replaygain_album_gain'
  | 'replaygain_album_peak'
  | 'WM/IsCompilation'
  | 'WM/SharedUserRating'
  | 'POPULARIMETER'
  | 'WM/BeatsPerMinute'
  | 'WM/Mood'
  | 'WM/Media'
  | 'WM/CatalogNo'
  | 'MusicBrainz/Album Status'
  | 'MusicBrainz/Album Type'
  | 'MusicBrainz/Album Release Country'
  | 'WM/Script'
  | 'WM/Language'
  | 'Copyright'
  | 'LICENSE'
  | 'WM/EncodedBy'
  | 'WM/EncodingSettings'
  | 'WM/Barcode'
  | 'WM/ISRC'
  | 'MusicBrainz/Track Id'
  | 'MusicBrainz/Release Track Id'
  | 'MusicBrainz/Album Id'
  | 'MusicBrainz/Artist Id'
  | 'MusicBrainz/Album Artist Id'
  | 'MusicBrainz/Release Group Id'
  | 'MusicBrainz/Work Id'
  | 'MusicBrainz/TRM Id'
  | 'MusicBrainz/Disc Id'
  | 'Acoustid/Id'
  | 'Acoustid/Fingerprint'
  | 'MusicIP/PUID'
  | 'WM/ARTISTS'
  | 'WM/ALBUMARTISTS'
  | 'WM/InitialKey'
  | 'ASIN'
  | 'WM/Work'
  | 'WM/AuthorURL'
  | 'Rating'
  | 'WM/Track'
  | 'WM/WMADRCAverageReference'
  | 'WM/WMADRCPeakReference',
  ReturnType<AttributeParser>
> & {
  'WM/Picture': IWmPicture;
};

/**
 * Native MP4/iTunes values, including indexed mdta metadata.
 * The data atom type determines the value, independently of the tag identifier.
 * Values without a data type (type 0) are provided as Uint8Array.
 */
export type IITunesNativeTagMap = Record<
  | 'mdta:title'
  | 'mdta:album'
  | 'mdta:artist'
  | 'mdta:album_artist'
  | 'mdta:albumartist'
  | 'mdta:composer'
  | 'mdta:date'
  | 'mdta:comment'
  | 'mdta:description'
  | 'mdta:synopsis'
  | 'mdta:genre'
  | 'mdta:track'
  | 'mdta:disc'
  | 'mdta:publisher'
  | 'mdta:subtitle'
  | 'mdta:language'
  | 'mdta:copyright'
  | 'mdta:encoder'
  | 'mdta:asin'
  | 'mdta:com.apple.quicktime.title'
  | 'mdta:com.apple.quicktime.album'
  | 'mdta:com.apple.quicktime.artist'
  | 'mdta:com.apple.quicktime.creationdate'
  | 'mdta:com.apple.quicktime.comment'
  | 'mdta:com.apple.quicktime.description'
  | 'mdta:com.apple.quicktime.genre'
  | 'mdta:com.apple.quicktime.copyright'
  | '©nam'
  | '©ART'
  | 'aART'
  | '----:com.apple.iTunes:Band'
  | '©alb'
  | '©day'
  | '©cmt'
  | '©com'
  | 'trkn'
  | 'disk'
  | '©gen'
  | 'covr'
  | '©wrt'
  | '©lyr'
  | 'soal'
  | 'sonm'
  | 'soar'
  | 'soaa'
  | 'soco'
  | '----:com.apple.iTunes:LYRICIST'
  | '----:com.apple.iTunes:CONDUCTOR'
  | '----:com.apple.iTunes:REMIXER'
  | '----:com.apple.iTunes:ENGINEER'
  | '----:com.apple.iTunes:PRODUCER'
  | '----:com.apple.iTunes:DJMIXER'
  | '----:com.apple.iTunes:MIXER'
  | '----:com.apple.iTunes:LABEL'
  | '©grp'
  | '----:com.apple.iTunes:SUBTITLE'
  | '----:com.apple.iTunes:DISCSUBTITLE'
  | 'cpil'
  | 'tmpo'
  | '----:com.apple.iTunes:MOOD'
  | '----:com.apple.iTunes:MEDIA'
  | '----:com.apple.iTunes:CATALOGNUMBER'
  | 'tvsh'
  | 'tvsn'
  | 'tves'
  | 'sosn'
  | 'tven'
  | 'tvnn'
  | 'pcst'
  | 'purl'
  | '----:com.apple.iTunes:MusicBrainz Album Status'
  | '----:com.apple.iTunes:MusicBrainz Album Type'
  | '----:com.apple.iTunes:MusicBrainz Album Release Country'
  | '----:com.apple.iTunes:SCRIPT'
  | '----:com.apple.iTunes:LANGUAGE'
  | 'cprt'
  | '©cpy'
  | '©swr'
  | '----:com.apple.iTunes:LICENSE'
  | '©too'
  | 'pgap'
  | '----:com.apple.iTunes:BARCODE'
  | '----:com.apple.iTunes:ISRC'
  | '----:com.apple.iTunes:ASIN'
  | '----:com.apple.iTunes:NOTES'
  | '----:com.apple.iTunes:MusicBrainz Track Id'
  | '----:com.apple.iTunes:MusicBrainz Release Track Id'
  | '----:com.apple.iTunes:MusicBrainz Album Id'
  | '----:com.apple.iTunes:MusicBrainz Artist Id'
  | '----:com.apple.iTunes:MusicBrainz Album Artist Id'
  | '----:com.apple.iTunes:MusicBrainz Release Group Id'
  | '----:com.apple.iTunes:MusicBrainz Work Id'
  | '----:com.apple.iTunes:MusicBrainz TRM Id'
  | '----:com.apple.iTunes:MusicBrainz Disc Id'
  | '----:com.apple.iTunes:Acoustid Id'
  | '----:com.apple.iTunes:Acoustid Fingerprint'
  | '----:com.apple.iTunes:MusicIP PUID'
  | '----:com.apple.iTunes:fingerprint'
  | '----:com.apple.iTunes:replaygain_track_gain'
  | '----:com.apple.iTunes:replaygain_track_peak'
  | '----:com.apple.iTunes:replaygain_album_gain'
  | '----:com.apple.iTunes:replaygain_album_peak'
  | '----:com.apple.iTunes:replaygain_track_minmax'
  | '----:com.apple.iTunes:replaygain_album_minmax'
  | '----:com.apple.iTunes:replaygain_undo'
  | '----:com.apple.iTunes:Movement Name'
  | '----:com.apple.iTunes:Movement'
  | '----:com.apple.iTunes:Movement Total'
  | '----:com.apple.iTunes:ALBUMARTISTSORT'
  | '----:com.apple.iTunes:ARTISTS'
  | '----:com.apple.iTunes:ALBUMARTISTS'
  | '----:com.apple.iTunes:ORIGINALDATE'
  | '----:com.apple.iTunes:ORIGINALYEAR'
  | '----:com.apple.iTunes:RELEASEDATE'
  | '----:com.apple.iTunes:RECORDINGDATE'
  | 'desc'
  | 'ldes'
  | '©mvn'
  | '©mvi'
  | '©mvc'
  | '©wrk'
  | 'catg'
  | 'egid'
  | 'hdvd'
  | 'keyw'
  | 'shwm'
  | 'stik'
  | 'rate'
  | '----:com.apple.iTunes:iTunNORM'
  | '----:com.apple.iTunes:iTunSMPB',
  string | number | IPicture | Uint8Array
> & {
  /** An out-of-range proprietary genre index can produce undefined. */
  gnre: string | number | IPicture | undefined;
  date: string | number | IPicture | Uint8Array;
};

/**
 * Native RIFF INFO text and Broadcast Wave extension fields (under exif).
 */
export type IRiffNativeTagMap = Record<
  | 'IART'
  | 'ICRD'
  | 'INAM'
  | 'TITL'
  | 'IPRD'
  | 'ITRK'
  | 'IPRT'
  | 'COMM'
  | 'ICMT'
  | 'ICOP'
  | 'ICNT'
  | 'GNRE'
  | 'IWRI'
  | 'RATE'
  | 'YEAR'
  | 'ISFT'
  | 'CODE'
  | 'TURL'
  | 'IGNR'
  | 'IENG'
  | 'ITCH'
  | 'IMED'
  | 'IRPD'
  | 'IARL'
  | 'ICMS'
  | 'IKEY'
  | 'ISBJ'
  | 'ISRC',
  string
> & {
  [K in keyof IBroadcastAudioExtensionChunk as `bext.${K}`]-?: IBroadcastAudioExtensionChunk[K];
};

/**
 * Native Matroska tags may contain a string or binary SimpleTag.
 * The segment title and image attachments have distinct value shapes.
 */
export type IMatroskaNativeTagMap = Record<
  | 'album:ARTIST'
  | 'album:ARTISTSORT'
  | 'album:TITLE'
  | 'album:DATE_RECORDED'
  | 'album:DATE_RELEASED'
  | 'album:PART_NUMBER'
  | 'album:TOTAL_PARTS'
  | 'track:ALBUM'
  | 'track:ALBUM_ARTIST'
  | 'track:COMPOSER'
  | 'track:DATE'
  | 'track:DATE_RECORDED'
  | 'track:DISC'
  | 'track:ARTIST'
  | 'track:ARTISTSORT'
  | 'track:TITLE'
  | 'track:PART_NUMBER'
  | 'track:COMMENT'
  | 'track:DESCRIPTION'
  | 'track:LANGUAGE'
  | 'track:MUSICBRAINZ_TRACKID'
  | 'track:MUSICBRAINZ_ALBUMID'
  | 'track:MUSICBRAINZ_ARTISTID'
  | 'track:PUBLISHER'
  | 'track:GENRE'
  | 'track:ENCODER'
  | 'track:ENCODER_OPTIONS'
  | 'edition:TOTAL_PARTS',
  string | Uint8Array
> & {
  'segment:title': string;
  picture: IPicture & { name?: string };
};

/**
 * Native AIFF text chunks; each decoded value is emitted separately.
 */
export type IAiffNativeTagMap = Record<'NAME' | 'AUTH' | '(c) ' | 'ANNO' | 'COMT', string>;

/**
 * Native CAF information entries and channel-layout chunks.
 * Information entries are literal strings; an info key can also use a layout name,
 * so those keys include string alongside the structured channel-layout value.
 */
export type ICafNativeTagMap = Record<
  | 'tempo'
  | 'key signature'
  | 'artist'
  | 'album'
  | 'track number'
  | 'year'
  | 'composer'
  | 'lyricist'
  | 'genre'
  | 'title'
  | 'recorded date'
  | 'comments'
  | 'copyright'
  | 'source encoder'
  | 'encoding application'
  | 'time signature'
  | 'nominal bit rate'
  | 'channel layout'
  | 'encoder'
  | 'approximate duration in seconds',
  string
> & {
  channelLayoutTag: string | number;
  channelLayoutBitmap: string | number;
  channelLayoutDescriptions: string | IChannelDescription[];
};

/**
 * Maps every supported native tag format to its known identifiers and values.
 * Unknown identifiers remain accessible through INativeTagDict's index signature.
 */
export interface INativeTagTypeMap {
  ID3v1: IID3v1NativeTagMap;
  'ID3v2.2': IID3v22NativeTagMap;
  'ID3v2.3': IID3v23NativeTagMap;
  'ID3v2.4': IID3v24NativeTagMap;
  vorbis: IVorbisNativeTagMap;
  APEv2: IAPEv2NativeTagMap;
  asf: IAsfNativeTagMap;
  iTunes: IITunesNativeTagMap;
  exif: IRiffNativeTagMap;
  matroska: IMatroskaNativeTagMap;
  AIFF: IAiffNativeTagMap;
  CAF: ICafNativeTagMap;
}

/**
 * All currently typed identifiers. Identical names in different formats combine
 * their value types rather than intersecting incompatible types (e.g. COMM).
 * Use a format-specific map when the originating format is known.
 */
export type INativeTagValueMap = {
  [Tag in {
    [K in keyof INativeTagTypeMap]: INativeTag<INativeTagTypeMap[K]>;
  }[keyof INativeTagTypeMap] as Tag['id']]: Tag['value'];
};

/**
 * A native tag whose identifier and value type are derived from a tag map.
 */
export type INativeTag<T extends object = INativeTagValueMap> = {
  [K in keyof T & string]: { id: K; value: T[K] };
}[keyof T & string];

export interface IUrl {
  url: string;
  description: string;
}

export interface IChapter {
  /**
   * Internal chapter reference
   */
  id?: string;

  /**
   * Chapter title; may be empty when the source supplies no title.
   */
  title: string;

  /**
   * Subtitle(s), of ID3v2 chapters only
   */
  subtitles?: string[];

  /**
   * Comments, of ID3v2 chapters only
   */
  comments?: IComment[];

  /**
   * URL
   */
  url?: IUrl;

  /**
   * Audio offset in sample number, 0 is the first sample.
   * Duration offset is sampleOffset / format.sampleRate
   */
  sampleOffset?: number;
  /**
   * Timestamp where the chapter starts, in units of timeScale.
   * Convert to seconds with start / (timeScale ?? 1).
   * When timeScale is omitted, start is already in seconds.
   */
  start: number;

  /**
   * Timestamp where the chapter ends, in units of timeScale, when available.
   * Convert to seconds with end / (timeScale ?? 1).
   * When timeScale is omitted, end is already in seconds.
   * ID3v2 preserves explicit ends, including gaps and overlaps. QuickTime uses
   * the chapter sample's end. Nero derives ends from the following start when
   * strictly later or, for the final chapter, the known file duration.
   * Unknown, unsafe or non-increasing Nero ends are omitted. Vorbis comments
   * hold no ends, these are derived the same way. The last track of a FLAC cue sheet ends at its lead-out.
   */
  end?: number;

  /**
   * Number of timestamp units per second for start and end; defaults to 1 when omitted.
   * ID3v2, Vorbis and FLAC cue sheet chapters omit this field and use seconds. QuickTime chapters use their
   * chapter track's timescale; Nero chapters use 10,000,000 units per second.
   * This timescale is independent of the audio sample rate.
   */
  timeScale?: number;

  /**
   * Picture
   */
  image?: IPicture;
}

/**
 * Flat list of tags per tag type.
 *
 * Identifiers remain unrestricted, including custom tags.
 */
export interface INativeTags {
  [tagType: string]: ITag[];
}

/**
 * Tags ordered by tag-ID.
 *
 * Known identifiers expose their specific value type. Unmapped identifiers
 * remain accessible as unknown values.
 */
export type INativeTagDict<T extends object = Record<string, AnyTagValue>> = {
  [K in keyof T]?: T[K][];
} & {
  [tagId: string]: AnyTagValue[];
};

/** Known values grouped by identifier; custom identifiers have unknown values. */
export type ITypedNativeTagDict<T extends object = Record<string, AnyTagValue>> = {
  [K in keyof T]?: T[K][];
} & {
  [tagId: string]: AnyTagValue[] | undefined;
};

/** Dictionaries per native format. Absent formats and identifiers are undefined. */
export type ITypedNativeTags<T extends object = INativeTagTypeMap> = {
  [K in keyof T]?: T[K] extends object ? ITypedNativeTagDict<T[K]> : ITypedNativeTagDict;
} & {
  [tagType: string]: ITypedNativeTagDict | undefined;
};

export interface INativeAudioMetadata<T extends object = INativeTagTypeMap> {
  format: IFormat;
  native: INativeTags;
  /**
   * Lazily groups the current native tags by format and identifier on each access.
   * The dictionaries and value arrays are fresh snapshots; values are not cloned.
   */
  readonly nativeTyped: ITypedNativeTags<T>;
  quality: IQualityInformation;
}

export interface IQualityInformation {
  /**
   * Warnings
   */
  warnings: IParserWarning[];
}

export interface IParserWarning {
  message: string;
}

export interface IAudioMetadata<T extends object = INativeTagTypeMap> extends INativeAudioMetadata<T>, ITagContainer {
  /**
   * One entry per track, including single-track audio files.
   * `common` and `native` of a track hold the tags of that track itself (MP4, Matroska), and are empty without any.
   */
  tracks: ITrack[];
}

/**
 * Corresponds with parser module name
 */
export type ParserType =
  | 'id3v2'
  | 'ape-tag'
  | 'mpeg'
  | 'apev2'
  | 'mp4'
  | 'asf'
  | 'flac'
  | 'ogg'
  | 'aiff'
  | 'wavpack'
  | 'riff'
  | 'musepack'
  | 'dsf'
  | 'dsdiff'
  | 'adts'
  | 'matroska'
  | 'caf'
  | 'amr';

export interface IOptions {
  /**
   * Maximum bytes buffered for a single metadata payload, accumulated Ogg packet, or tokenizer stream lookahead.
   * Defaults to 64 MiB (67108864 bytes). Must be a positive safe integer.
   * Also caps the media format detection prefix (at most 16 bytes). Cover art detection does not copy image data.
   * This is not a limit on total process memory or the size of skipped audio/video data.
   */
  maxMemoryAllocation?: number;

  /**
   * Maximum entries in an individual decoded user metadata list or table.
   * MP4 media indexes and container structures use a separate internal limit of 5000000 entries.
   * Defaults to 100000. Must be a positive safe integer.
   * Independent of maxMemoryAllocation; does not limit process memory.
   * All tags of a file together may hold 100000 entries, or maxMetadataEntries if that is higher.
   */
  maxMetadataEntries?: number;

  /**
   * Maximum warnings kept in quality.warnings.
   * Defaults to 1000. Must be a positive safe integer.
   * Further warnings are omitted, which a final warning tells.
   */
  maxWarnings?: number;

  /**
   * Stops reading when it is aborted, and rejects with its `reason`.
   */
  signal?: AbortSignal;

  /**
   * default: `false`, if set to `true`, it will parse the whole media file if required to determine the duration.
   */
  duration?: boolean;

  /**
   * default: `false`, if set to `true` together with `duration`, the duration of an MPEG audio stream without
   * a VBR header is estimated where possible, instead of counting all its frames.
   * Enables both `estimateCbrDuration` and `estimateVbrDuration`.
   * Requires a random-access source, such as a file, `Blob` or buffer; the frames of a stream are counted.
   * Also takes the duration of an AMR file from its size, and of a fragmented MP4 from its fragment index,
   * as happens without `duration`.
   */
  estimateDuration?: boolean;

  /**
   * default: `false`, if set to `true` together with `duration`, an MPEG audio stream without a VBR header
   * whose leading frames share one bitrate takes its duration from the file size, as it does without `duration`,
   * instead of counting all its frames. Faster on large files, but junk or damaged data between the frames
   * makes the estimate deviate from the decoded duration.
   * The bitrate is confirmed in the middle of a random-access source, such as a file, `Blob` or buffer.
   */
  estimateCbrDuration?: boolean;

  /**
   * default: `false`, if set to `true` together with `duration`, the duration of a variable bitrate MPEG audio stream
   * without a VBR header is estimated from samples spread over the file, instead of counting all its frames.
   * Requires a random-access source, such as a file, `Blob` or buffer; the frames of a stream are counted.
   */
  estimateVbrDuration?: boolean;

  /**
   * Separator of multiple values in an ID3v2.2 or ID3v2.3 text frame, such as two artists in `TPE1`.
   * Default `'/'`; set it to the separator configured in the tagger, or to `''` to keep each value whole, as "AC/DC".
   * Album artists, conductors and remixers, and the artists of ID3v2.2, are only separated when it is set.
   */
  id3v23Separator?: string;

  /**
   * default: `false`, if set to `true`, it will skip parsing covers, and the picture of a video track.
   */
  skipCovers?: boolean;

  /**
   * default: `false`. If `true`, skips the ID3v1, Lyrics3 and APEv2 tags at the end of MPEG, FLAC and DSF files
   * when other tags were found, so a stream is not read to its end.
   * For Monkey's Audio, WavPack and Musepack, APEv2 tags are still read.
   * Only the trailing ID3v1 tag is skipped, and only if other tags were found.
   * A Matroska or WebM file is read up to its first Cluster, unless `duration` needs the Clusters.
   * Tags and cover art behind the Clusters are read when the source supports random access and the SeekHead of the file
   * lists them, and are skipped otherwise.
   */
  skipPostHeaders?: boolean;

  /**
   * default: `false`, if set to `true`, it will include QuickTime and Nero MP4 chapters,
   * and the tracks of a FLAC CUESHEET block.
   * Forward-only streams require the moov box to precede the chapter data.
   */
  includeChapters?: boolean;

  /**
   * Maximum chapters returned for QuickTime/Nero MP4, ID3v2, Vorbis comment and FLAC cue sheet chapter lists.
   * Defaults to 1000. Must be a positive safe integer.
   * Excess chapters are omitted with a warning; does not enable the chapters which require includeChapters.
   */
  maxChapterCount?: number;

  /**
   * Called synchronously after common tag or format updates. Returned promises are not awaited.
   * Unchanged primitive format values do not trigger a callback.
   */
  observer?: Observer;

  /**
   * In Matroska based files, use the  _SeekHead_ element index to skip _segment/cluster_ elements.
   * By default, disabled
   * Can have a significant performance impact if enabled.
   * Possible side effect can be that certain metadata maybe skipped, depending on the index.
   * If there is no _SeekHead_ element present in the Matroska file, this flag has no effect
   * Ref: https://www.matroska.org/technical/diagram.html
   */
  mkvUseIndex?: boolean;
}

export interface IApeHeader extends IOptions {
  /**
   * Offset of APE-header
   */
  offset: number;

  /**
   * APEv1 / APEv2 header offset
   */
  footer: IFooter;
}

export interface IPrivateOptions extends IOptions {
  hasID3v1?: boolean;
  apeHeader?: IApeHeader;
  /** Number of bytes which may still be decompressed, shared by all ID3v2 tags of the input */
  inflateBudget?: InflateBudget;
}

export interface IMetadataEventTag {
  /**
   * Either `common` if it is a generic tag event, or `format` for format related updates
   */
  type: 'common' | 'format';

  /**
   * Tag id
   */
  id: keyof ICommonTagsResult | FormatId;

  /**
   * Tag value
   */
  value: AnyTagValue;
}

/**
 * Event definition send after each change to common/format metadata change to observer.
 */
export interface IMetadataEvent {
  /**
   * Tag which has been updated.
   */
  tag: IMetadataEventTag;

  /**
   * Metadata model including the attached tag
   */
  metadata: IAudioMetadata;
}

export type Observer = (update: IMetadataEvent) => void;

/** Entry of an ID3v2 synchronized lyrics frame: a line, or a part of a line, such as a word or a syllable */
export interface ILyricsText {
  text: string;
  timestamp?: number;
}

/** Word, syllable or other part of a line of lyrics, including the spaces around it */
export interface ILyricsWord {
  text: string;
  timestamp: number;
}

/** Line of lyrics */
export interface ILyricsLine {
  /** Text of the whole line */
  text: string;
  /** Start of the line; not set for a line without a time */
  timestamp?: number;
  /** The words of the line, if these have a time; the first one can start after the line */
  words?: ILyricsWord[];
}

/**
 * Text tag defined by a user or an application
 */
export interface ICustomTag {
  /**
   * Name of the tag, as stored in the file
   */
  name: string;
  value: string;
}

/**
 * Kind of a link, after the ID3v2 URL link frame which holds it:
 * `commercial` (`WCOM`), `audioFile` (`WOAF`), `audioSource` (`WOAS`), `radioStation` (`WORS`),
 * `payment` (`WPAY`), `publisher` (`WPUB`), `user` (`WXXX`)
 */
export type UrlType = 'commercial' | 'audioFile' | 'audioSource' | 'radioStation' | 'payment' | 'publisher' | 'user';

/**
 * Link to a web page
 */
export interface IUrlTag {
  type: UrlType;
  url: string;
  /**
   * Description of a link of type `user`
   */
  description?: string;
}

export interface IComment {
  descriptor?: string;
  language?: string;
  text?: string;
}

export interface ILyricsTag extends IComment {
  contentType: LyricsContentType;
  /** Unit of the timestamps of `lines` */
  timeStampFormat: TimestampFormat;
  /**
   * Un-synchronized lyrics, or the text of `lines` when the lyrics are stored as LRC
   */
  text?: string;
  /**
   * Lines of synchronized lyrics; empty for un-synchronized lyrics
   */
  lines: ILyricsLine[];
}

/** ID3v2 synchronized lyrics frame (`SYLT`, `SLT`), with the entries as these are stored */
export interface ISynchronizedLyricsFrame extends IComment {
  contentType: LyricsContentType;
  timeStampFormat: TimestampFormat;
  syncText: ILyricsText[];
}
