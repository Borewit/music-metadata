import * as Token from 'token-types';
import { getMaxMemoryAllocation, getMaxMetadataEntries, getMaxTotalEntries } from '../common/Allocation.js';
import { BasicParser } from '../common/BasicParser.js';
import { getPcmCodec, getVideoCodecByFourCc } from '../common/Codec.js';
import { projectionTypes, readProjectionBounds, type SphericalVideo } from '../common/SphericalVideo.js';
import { applyTrackTags, normalizeBitrate, type TrackTagProperty } from '../common/TrackInfo.js';
import { findLast, uint8ArrayToHex } from '../common/Util.js';
import { EbmlContentError, EbmlIterator, ParseAction } from '../ebml/EbmlIterator.js';
import type { IElementContext } from '../ebml/types.js';
import type {
  AnyTagValue,
  AudioCodec,
  ICodec,
  ITag,
  ITrackInfo,
  IVideoTrack,
  SubtitleCodec,
  VideoCodec
} from '../type.js';
import { Format, getWaveCodec } from '../wav/WaveChunk.js';
import { matroskaDtd } from './MatroskaDtd.js';
import {
  type IAttachedFile,
  type IDecodedAttachedFile,
  type IDecodedTrackEntry,
  type ISeekHead,
  type ITrackEntry,
  type ITrackVideo,
  TargetType,
  TrackType
} from './types.js';

const targetTypes: Readonly<Record<number, string | undefined>> = TargetType;

/** Tags of a track which provide a format-neutral property of that track, by upper case tag name */
const trackTagProperties: Readonly<Record<string, TrackTagProperty | undefined>> = {
  TITLE: 'name',
  COMMENT: 'comment',
  DESCRIPTION: 'description',
  LANGUAGE: 'language'
};

/** Names which describe the album at the album level, but the track if that has no tags at the track level */
const sharedTagNames = new Set(['ARTIST', 'ARTISTSORT', 'TITLE']);

/**
 * Tools write the tags of a track, such as its title, at the album level as well.
 * @param tags Native tags of a track
 * @returns Function which gives the ID by which a tag of that track is mapped, undefined for a binary or empty tag
 */
function trackTagMapping(tags: ITag[]): (tag: ITag) => string | undefined {
  const isText = ({ value }: ITag) => value !== '' && typeof value === 'string';
  const trackIds = new Set(
    tags
      .filter(isText)
      .map(({ id }) => id.toUpperCase())
      .filter(id => id.startsWith('TRACK:'))
  );
  return tag => {
    if (!isText(tag)) {
      return undefined;
    }
    const [level, name] = tag.id.toUpperCase().split(':', 2);
    const keepsLevel =
      level !== 'ALBUM' || (sharedTagNames.has(name) && trackIds.size > 0) || trackIds.has(`TRACK:${name}`);
    return keepsLevel ? tag.id : `track:${name}`;
  };
}

/** Tag which is a tag of the file as well, unless it targets other tracks than the selected audio track */
interface IFileTag {
  targetType: string;
  name: string;
  value: AnyTagValue;
  targetUIDs: string[];
  untargeted: boolean;
}

interface IAlbumCandidate {
  value: string;
  targetUIDs: string[];
  untargeted: boolean;
}

interface IClusterTrack {
  stream: ITrackInfo;
  defaultDurationNs?: number;
  timestampScale: number;
  codecDelayNs: number;
  lastTimestamp?: number;
  minDelta?: number;
  // Segment-tick endpoints keyed by their nanosecond adjustment. Keeping both
  // units separate allows Info/TimestampScale to arrive after the Clusters.
  maxEnds: Map<number, number>;
  maxEstimatedEnds: Map<number, number>;
}

interface IBlockTiming {
  trackNumber: number;
  timestamp: number;
  frameCount: number;
  duration?: number;
  padding: number;
}

function statisticsDuration(value: string | undefined): number | undefined {
  const match = value?.match(/^(\d+):([0-5]\d):([0-5]\d(?:\.\d+)?)$/);
  if (match) {
    const seconds = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
    if (Number.isFinite(seconds) && seconds > 0) {
      return seconds;
    }
  }
  return undefined;
}

function isCompleteTrack(entry: IDecodedTrackEntry): entry is ITrackEntry {
  return (
    typeof entry.trackNumber === 'number' &&
    Number.isSafeInteger(entry.trackNumber) &&
    entry.trackNumber > 0 &&
    typeof entry.codecID === 'string' &&
    entry.codecID.length > 0 &&
    Object.values(TrackType).some(type => type === entry.trackType)
  );
}

function isCompleteFile(file: IDecodedAttachedFile): file is IAttachedFile {
  return (
    typeof file.name === 'string' &&
    typeof file.mimeType === 'string' &&
    file.data instanceof Uint8Array &&
    file.uid instanceof Uint8Array
  );
}

/**
 * Whether the audio codec is lossless; undefined for a codec which can be either,
 * like WavPack (hybrid mode) and DTS (which may carry a lossless extension)
 * Ref: https://www.matroska.org/technical/codec_specs.html
 */
function isLosslessCodec(codecID: string): boolean | undefined {
  if (/^A_(PCM\/.+|FLAC|ALAC|TRUEHD|MLP|TTA1|DTS\/LOSSLESS)$/.test(codecID)) {
    return true;
  }
  if (/^A_(AAC|AC3|EAC3|OPUS|VORBIS|MPC|MPEG\/L[123]|DTS\/EXPRESS)(\/|$)/.test(codecID)) {
    return false;
  }
  return undefined;
}

/** Ref: https://github.com/google/spatial-media/blob/master/docs/spherical-video-v2-rfc.md#webm-matroska */
function sphericalVideo(projection: NonNullable<ITrackVideo['projection']>): SphericalVideo {
  const projectionType = projectionTypes[projection.type ?? 0];
  if (!projectionType) {
    return {};
  }
  const result: SphericalVideo = {
    projectionType,
    projectionPose: {
      yaw: projection.poseYaw ?? 0,
      pitch: projection.posePitch ?? 0,
      roll: projection.poseRoll ?? 0
    }
  };
  if (projectionType === 'equirectangular') {
    // Without private data, the picture covers the whole projection
    const bounds = projection.private
      ? readProjectionBounds(projection.private)
      : { top: 0, bottom: 0, left: 0, right: 0 };
    if (bounds) {
      result.projectionBounds = bounds;
    }
  }
  return result;
}

function videoInfo(video: ITrackVideo): IVideoTrack {
  const { flagInterlaced, projection, ...properties } = video;
  const result: IVideoTrack = { ...properties, ...(projection && sphericalVideo(projection)) };
  // Matroska uses 0=undetermined, 1=interlaced, 2=progressive.
  if (flagInterlaced === 1 || flagInterlaced === 2) {
    result.flagInterlaced = flagInterlaced === 1;
  }
  return result;
}

/** Ref: https://www.matroska.org/technical/codec_specs.html */
const videoCodecs: ReadonlyMap<string, VideoCodec> = new Map([
  ['V_AV1', 'av1'],
  ['V_FFV1', 'ffv1'],
  ['V_JPEG2000', 'jpeg2000'],
  ['V_MJPEG', 'mjpeg'],
  ['V_MPEG1', 'mpeg1video'],
  ['V_MPEG2', 'mpeg2video'],
  ['V_MPEG4/ISO/SP', 'mpeg4'],
  ['V_MPEG4/ISO/ASP', 'mpeg4'],
  ['V_MPEG4/ISO/AP', 'mpeg4'],
  ['V_MPEG4/ISO/AVC', 'h264'],
  ['V_MPEG4/MS/V3', 'msmpeg4v3'],
  ['V_MPEGH/ISO/HEVC', 'hevc'],
  ['V_MPEGI/ISO/VVC', 'vvc'],
  ['V_PRORES', 'prores'],
  ['V_THEORA', 'theora'],
  ['V_VP8', 'vp8'],
  ['V_VP9', 'vp9']
]);

/** Audio codecs, by codec ID without the variant which may follow it, as in `A_AAC/MPEG4/LC` */
const audioCodecs: ReadonlyMap<string, AudioCodec> = new Map([
  ['A_AAC', 'aac'],
  ['A_AC3', 'ac3'],
  ['A_ALAC', 'alac'],
  ['A_DTS', 'dts'],
  ['A_EAC3', 'eac3'],
  ['A_FLAC', 'flac'],
  ['A_MLP', 'mlp'],
  ['A_MPC', 'musepack8'],
  ['A_MPEG/L1', 'mp1'],
  ['A_MPEG/L2', 'mp2'],
  ['A_MPEG/L3', 'mp3'],
  ['A_OPUS', 'opus'],
  ['A_TRUEHD', 'truehd'],
  ['A_TTA1', 'tta'],
  ['A_VORBIS', 'vorbis'],
  ['A_WAVPACK4', 'wavpack']
]);

function getAudioCodec(codecID: string, bitDepth: number | undefined): AudioCodec | undefined {
  switch (codecID) {
    case 'A_PCM/INT/LIT':
      return getPcmCodec(bitDepth, { unsigned: true });
    case 'A_PCM/INT/BIG':
      return getPcmCodec(bitDepth, { unsigned: true, bigEndian: true });
    case 'A_PCM/FLOAT/IEEE':
      return getPcmCodec(bitDepth, { float: true });
    default:
      return audioCodecs.get(codecID) ?? audioCodecs.get(codecID.split('/', 1)[0]);
  }
}

/** Ref: https://github.com/FFmpeg/FFmpeg/blob/master/libavformat/matroska.c */
const subtitleCodecs: ReadonlyMap<string, SubtitleCodec> = new Map([
  ['S_TEXT/UTF8', 'subrip'],
  ['S_TEXT/ASCII', 'text'],
  ['S_TEXT/ASS', 'ass'],
  ['S_TEXT/SSA', 'ass'],
  ['S_ASS', 'ass'],
  ['S_SSA', 'ass'],
  ['S_TEXT/WEBVTT', 'webvtt'],
  ['S_VOBSUB', 'dvd_subtitle'],
  ['S_DVBSUB', 'dvb_subtitle'],
  ['S_HDMV/PGS', 'hdmv_pgs_subtitle'],
  ['S_HDMV/TEXTST', 'hdmv_text_subtitle'],
  ['S_ARIBSUB', 'arib_caption']
]);

/** Profile of DTS and AAC, by the variant in the codec ID */
const profiles: ReadonlyMap<string, string> = new Map([
  ['A_DTS/EXPRESS', 'DTS Express'],
  ['A_DTS/LOSSLESS', 'DTS-HD MA'],
  ['A_AAC/MPEG2/MAIN', 'Main'],
  ['A_AAC/MPEG2/LC', 'LC'],
  ['A_AAC/MPEG2/LC/SBR', 'HE-AAC'],
  ['A_AAC/MPEG2/SSR', 'SSR'],
  ['A_AAC/MPEG4/MAIN', 'Main'],
  ['A_AAC/MPEG4/LC', 'LC'],
  ['A_AAC/MPEG4/LC/SBR', 'HE-AAC'],
  ['A_AAC/MPEG4/SSR', 'SSR'],
  ['A_AAC/MPEG4/LTP', 'LTP']
]);

/**
 * Codec by the Windows header in CodecPrivate, for the codec IDs which leave it to that header
 * Ref: https://www.matroska.org/technical/codec_specs.html
 */
function getWindowsCodec(codecID: string, codecPrivate: Uint8Array): AudioCodec | VideoCodec | undefined {
  if (codecID === 'V_MS/VFW/FOURCC') {
    // Compression, in BITMAPINFOHEADER
    return getVideoCodecByFourCc(new Token.StringType(4, 'latin1').get(codecPrivate, 16));
  }
  if (codecID === 'A_MS/ACM' && codecPrivate.length >= 16) {
    // WAVEFORMATEX
    const format = new Format({ chunkID: 'fmt ', chunkSize: codecPrivate.length }).get(codecPrivate, 0);
    return getWaveCodec(format.wFormatTag, format.wBitsPerSample);
  }
  return undefined;
}

/** Codec of a track: its name by codec ID, and the name the file gives it */
function getCodec({ codecID, codecName, codecPrivate, audio }: ITrackEntry): ICodec {
  const name =
    videoCodecs.get(codecID) ??
    subtitleCodecs.get(codecID) ??
    getAudioCodec(codecID, audio?.bitDepth) ??
    (codecPrivate && getWindowsCodec(codecID, codecPrivate));
  const profile = profiles.get(codecID);
  return {
    ...(name ? { name } : {}),
    id: codecID,
    ...(profile ? { profile } : {}),
    ...(codecName ? { description: codecName } : {})
  };
}

/**
 * Extensible Binary Meta Language (EBML) parser
 * https://en.wikipedia.org/wiki/Extensible_Binary_Meta_Language
 * http://matroska.sourceforge.net/technical/specs/rfc/index.html
 *
 * WEBM VP8 AUDIO FILE
 */
export class MatroskaParser extends BasicParser {
  private tracksByUid = new Map<string, ITrackInfo>();
  private trackStatistics = new Map<string, Map<string, string>>();
  /** Tags which target a track, by the UID of that track */
  private trackTags = new Map<string, ITag[]>();
  /** SeekHead positions in the file, ascending */
  private seekOffsets: number[] = [];
  /** First entry of seekOffsets that may still lie ahead */
  private nextSeek = 0;
  private seekHeadCount = 0;
  private seekHeadOffset = 0;
  /** Positions in the file of the Tags and Attachments which the SeekHead lists, ascending */
  private postHeaderOffsets: number[] = [];
  private nextPostHeader = 0;
  private selectedAudioTrackUid?: string;
  private albumCandidates: IAlbumCandidate[] = [];
  /** Tags in front of the tracks, from the first one which targets a track: the selected audio track is not known yet */
  private heldFileTags: IFileTag[] = [];
  /**
   * Use index to skip multiple segment/cluster elements at once.
   * Significant performance impact
   */
  private flagUseIndexToSkipClusters = this.options.mkvUseIndex ?? false;
  /**
   * When `duration: true` and no duration from Segment Info / track statistics,
   * scan Cluster block timing to recover presentation duration.
   */
  private flagScanClusterTiming = false;
  private skippedClusterTiming = false;
  private timecodeScaleNs = 1000000;
  private clusterTimecode?: number;
  /** Bytes of all clusters, undefined when not known */
  private clusterBytes?: number = 0;
  private clusterTracks = new Map<number, IClusterTrack>();
  private selectedAudioTrackNumber?: number;
  private tracksRead = false;
  private pendingClusterBlocks: IBlockTiming[] = [];
  private pendingTrackBlocks: { block: IBlockTiming; clusterTimestamp: number }[] = [];

  public async parse(): Promise<void> {
    const containerSize = this.tokenizer.fileInfo.size ?? Number.MAX_SAFE_INTEGER;
    // With `skipPostHeaders`, the SeekHead leads to the tags and cover art behind the Clusters
    const usePostHeaderIndex = !!this.options.skipPostHeaders && this.tokenizer.supportsRandomAccess();

    const attachmentMimeTypes = new WeakMap<IElementContext, string>();
    const codecPrivates = new WeakMap<IElementContext, Uint8Array>();
    const matroskaIterator = new EbmlIterator(this.tokenizer, this.options);
    await matroskaIterator.iterate(matroskaDtd, containerSize, {
      // Process tags and attachments one at a time. Never assemble a Segment/root tree.
      collect: element =>
        [0x114d9b74, 0x1549a966, 0x1654ae6b, 0x7373, 0x61a7].includes(element.id) ||
        (this.flagScanClusterTiming && element.id === 0xa0),
      // Track VINT (up to 8 bytes), signed timestamp, flags and optional lace count.
      // Never allocate encoded frames or accumulate whole Clusters to recover timing.
      // Of ProjectionPrivate only the bounds are used, not the mesh it may hold.
      binaryPrefixLength: element =>
        element.id === 0xa1 || element.id === 0xa3 ? 12 : element.id === 0x7672 ? 20 : undefined,
      startNext: async element => {
        switch (element.id) {
          case 0x18538067: // SeekPosition is relative to the Segment payload, not the SeekHead.
            this.seekHeadOffset = this.tokenizer.position;
            this.seekOffsets = [];
            this.postHeaderOffsets = [];
            this.seekHeadCount = 0;
            return ParseAction.ReadNext;
          case 0x1941a469: // Attachments are only used for cover pictures.
            return this.options.skipCovers ? ParseAction.IgnoreElement : ParseAction.ReadNext;
          case 0x465c: {
            // FileData
            const mimeType = element.parent && attachmentMimeTypes.get(element.parent);
            // If MIME follows FileData, retain one payload under maxMemoryAllocation
            // until AttachedFile ends, then classify it. This also works on streams.
            return mimeType !== undefined && !mimeType.startsWith('image/')
              ? ParseAction.IgnoreElement
              : ParseAction.ReadNext;
          }
          case 0x63a2: {
            // Of CodecPrivate only a Windows header is used, of up to 40 bytes (WAVEFORMATEXTENSIBLE).
            // Peek it and skip the element: when that is cut off or has a wrong size, the track can still be read.
            if (element.parent) {
              const limit = Math.min(40, getMaxMemoryAllocation(this.options));
              const header = new Uint8Array(Math.min(Math.max(element.length ?? 0, 0), limit));
              const length = await this.tokenizer.peekBuffer(header, { mayBeLess: true });
              codecPrivates.set(element.parent, header.subarray(0, length));
            }
            return ParseAction.IgnoreElement;
          }
          case 0x114d9b74:
            // RFC 9559, section 5.1.1: a Segment holds at most two SeekHead elements.
            return (this.flagUseIndexToSkipClusters || usePostHeaderIndex) && ++this.seekHeadCount <= 2
              ? ParseAction.ReadNext
              : ParseAction.IgnoreElement;
          case 0x6240: // ContentEncoding: retain the presence of ContentEncodings, skip its settings
          case 0x1043a770: // Chapters are not currently exposed by this parser.
          case 0x1c53bb6b: // Cueing Data
            return ParseAction.IgnoreElement;
          case 0x1f43b675: // cluster
            this.clusterTimecode = undefined;
            this.pendingClusterBlocks = [];
            this.addClusterBytes(element.length);
            this.flagScanClusterTiming =
              !!this.options.duration &&
              this.metadata.format.duration === undefined &&
              statisticsDuration(
                this.selectedAudioTrackUid
                  ? this.trackStatistics.get(this.selectedAudioTrackUid)?.get('DURATION')
                  : undefined
              ) === undefined;
            this.skippedClusterTiming ||= !this.flagScanClusterTiming;
            if (this.options.skipPostHeaders && this.tracksRead && !this.flagScanClusterTiming) {
              // What follows the tracks is not asked for: stop at the first Cluster,
              // or go to the tags or cover art behind the Clusters when the SeekHead tells where these are
              this.clusterBytes = undefined;
              while (this.postHeaderOffsets[this.nextPostHeader] <= this.tokenizer.position) {
                ++this.nextPostHeader;
              }
              const next = this.postHeaderOffsets[this.nextPostHeader];
              if (!usePostHeaderIndex || next === undefined || next >= containerSize) {
                return ParseAction.TerminateParsing;
              }
              await this.tokenizer.ignore(next - this.tokenizer.position);
              return ParseAction.SkipElement;
            }
            if (this.flagScanClusterTiming || element.length === -1) {
              return ParseAction.ReadNext;
            }
            if (this.flagUseIndexToSkipClusters) {
              // The parser only moves forward, so entries behind it are never needed again.
              while (
                this.nextSeek < this.seekOffsets.length &&
                this.seekOffsets[this.nextSeek] <= this.tokenizer.position
              ) {
                ++this.nextSeek;
              }
              const next = this.seekOffsets[this.nextSeek];
              if (next !== undefined) {
                // Go to next index position
                const ignoreSize = next - this.tokenizer.position;
                this.clusterBytes = undefined; // Clusters may be skipped
                await this.tokenizer.ignore(ignoreSize);
                return ParseAction.SkipElement;
              }
            }
            return ParseAction.IgnoreElement;
          case 0xa0: // BlockGroup
            return this.flagScanClusterTiming ? ParseAction.ReadNext : ParseAction.IgnoreElement;
          case 0xa1: // Block
          case 0xa3: // SimpleBlock
            if (
              element.length !== undefined &&
              element.length > (this.tokenizer.fileInfo.size ?? Number.POSITIVE_INFINITY) - this.tokenizer.position
            ) {
              return ParseAction.IgnoreElement;
            }
            return this.flagScanClusterTiming ? ParseAction.ReadNext : ParseAction.IgnoreElement;
          case 0xa2: // Deprecated BlockVirtual has no presentation data.
            return ParseAction.IgnoreElement;
          default:
            return ParseAction.ReadNext;
        }
      },
      onElement: async event => {
        switch (event.id) {
          case 0x4282: // docType
            this.metadata.setFormat('container', `EBML/${event.value}`);
            break;

          case 0x114d9b74: {
            // Seek entries are not ordered by position: sort them once, to go to the nearest one ahead.
            const seekHead = event.value as ISeekHead;
            const offsets = (seekHead.seek ?? []).flatMap(({ position }) =>
              position === undefined ? [] : [position + this.seekHeadOffset]
            );
            // The second SeekHead adds to the first.
            this.seekOffsets = [...this.seekOffsets, ...offsets].sort((a, b) => a - b);
            this.nextSeek = 0;
            const postHeaders = (seekHead.seek ?? []).flatMap(({ id, position }) => {
              // Tags, and Attachments for the cover art
              const hex = id?.length === 4 ? uint8ArrayToHex(id) : '';
              return position !== undefined && (hex === '1254c367' || (hex === '1941a469' && !this.options.skipCovers))
                ? [position + this.seekHeadOffset]
                : [];
            });
            this.postHeaderOffsets = [...this.postHeaderOffsets, ...postHeaders].sort((a, b) => a - b);
            this.nextPostHeader = 0;
            break;
          }

          case 0x1549a966:
            {
              // Info (Segment Information)
              const info = event.value;
              if (info.title !== undefined) {
                await this.addTag('segment:title', info.title);
              }
              const timecodeScale = info.timecodeScale ? info.timecodeScale : 1000000;
              this.timecodeScaleNs = timecodeScale;
              if (typeof info.duration === 'number') {
                const duration = (info.duration * timecodeScale) / 1000000000;
                if (Number.isFinite(duration) && duration > 0) {
                  this.metadata.setFormat('duration', duration);
                  this.metadata.setFormat('containerDuration', duration);
                }
              }
            }
            break;

          case 0x1654ae6b:
            {
              // tracks
              const audioTracks = event.value;
              if (audioTracks?.entries) {
                const entries = audioTracks.entries
                  .filter(entry => {
                    if (isCompleteTrack(entry)) {
                      return true;
                    }
                    this.clusterBytes = undefined; // The clusters may hold the ignored track
                    this.metadata.addWarning('Ignoring Matroska track without valid TrackNumber, TrackType or CodecID');
                    return false;
                  })
                  .filter(isCompleteTrack);
                entries.forEach(entry => {
                  const audio =
                    entry.trackType === TrackType.audio
                      ? {
                          ...entry.audio,
                          samplingFrequency: entry.audio?.samplingFrequency ?? 8000,
                          channels: entry.audio?.channels ?? 1
                        }
                      : undefined;
                  const stream: ITrackInfo = {
                    id: entry.trackNumber,
                    codecId: entry.codecID,
                    codecName: entry.codecName ?? entry.codecID.replace(/^[AV]_/, ''),
                    codec: getCodec(entry),
                    codecSettings: entry.codecSettings,
                    lossless: entry.trackType === TrackType.audio ? isLosslessCodec(entry.codecID) : undefined,
                    flagDefault: entry.flagDefault ?? true,
                    flagLacing: entry.flagLacing ?? true,
                    flagEnabled: entry.flagEnabled ?? true,
                    flagForced: entry.flagForced ?? false,
                    language: entry.languageIETF ?? entry.language ?? 'eng',
                    name: entry.name,
                    type: entry.trackType,
                    audio,
                    video: entry.trackType === TrackType.video && entry.video ? videoInfo(entry.video) : undefined
                  };
                  // Byte-aligned PCM has a fixed bitrate even when the clusters also contain video.
                  // Track statistics, when present, take precedence below.
                  if (
                    audio?.bitDepth &&
                    audio.bitDepth % 8 === 0 &&
                    !entry.contentEncodings &&
                    ['A_PCM/INT/LIT', 'A_PCM/INT/BIG', 'A_PCM/FLOAT/IEEE'].includes(entry.codecID)
                  ) {
                    stream.bitrate = normalizeBitrate(audio.samplingFrequency * audio.channels * audio.bitDepth);
                  }
                  if (stream.video && entry.defaultDuration && entry.defaultDuration > 0) {
                    stream.video = { ...stream.video, frameRate: 1e9 / entry.defaultDuration };
                  }
                  this.clusterTracks.set(entry.trackNumber, {
                    stream,
                    defaultDurationNs:
                      entry.defaultDuration && entry.defaultDuration > 0 ? entry.defaultDuration : undefined,
                    timestampScale:
                      entry.trackTimecodeScale && entry.trackTimecodeScale > 0 ? entry.trackTimecodeScale : 1,
                    codecDelayNs: entry.codecDelay ?? 0,
                    maxEnds: new Map(),
                    maxEstimatedEnds: new Map()
                  });
                  if (entry.uid) {
                    const key = this.uidKey(entry.uid);
                    this.tracksByUid.set(key, stream);
                  }
                  this.metadata.addStreamInfo(stream);
                });
                this.tracksRead = true;
                for (const { block, clusterTimestamp } of this.pendingTrackBlocks) {
                  this.processBlockTiming(block, clusterTimestamp);
                }
                this.pendingTrackBlocks = [];

                const audioTrack = entries
                  .filter(entry => entry.trackType === TrackType.audio && entry.flagEnabled !== false)
                  .reduce((acc: ITrackEntry | null, cur: ITrackEntry): ITrackEntry => {
                    if (!acc) {
                      return cur;
                    }
                    const currentDefault = cur.flagDefault ?? true;
                    const previousDefault = acc.flagDefault ?? true;
                    if (currentDefault !== previousDefault) {
                      return currentDefault ? cur : acc;
                    }
                    if (cur.trackNumber < acc.trackNumber) {
                      return cur;
                    }
                    return acc;
                  }, null);

                if (audioTrack) {
                  this.selectedAudioTrackNumber = audioTrack.trackNumber;
                  if (audioTrack.uid) {
                    this.selectedAudioTrackUid = this.uidKey(audioTrack.uid);
                  }
                  this.metadata.setFormat('codec', audioTrack.codecID.replace(/^A_/, ''));
                  this.metadata.setFormat('audioCodec', getCodec(audioTrack) as ICodec<AudioCodec>);
                  this.metadata.setFormat('lossless', isLosslessCodec(audioTrack.codecID));
                  this.metadata.setFormat('hasAudio', true);
                  this.metadata.setFormat(
                    'sampleRate',
                    audioTrack.audio?.outputSamplingFrequency ?? audioTrack.audio?.samplingFrequency ?? 8000
                  );
                  this.metadata.setFormat('numberOfChannels', audioTrack.audio?.channels ?? 1);
                  if (audioTrack.audio?.bitDepth !== undefined) {
                    this.metadata.setFormat('bitsPerSample', audioTrack.audio.bitDepth);
                  }
                }
                // All tracks are known: tell an observer which kinds there are, before the clusters are passed
                for (const [flag, type] of [
                  ['hasAudio', TrackType.audio],
                  ['hasVideo', TrackType.video]
                ] as const) {
                  this.metadata.setFormat(
                    flag,
                    this.metadata.format.trackInfo.some(track => track.type === type)
                  );
                }
                await this.releaseFileTags();
              }
            }
            break;

          case 0x7373: {
            // One Tag, released before the next sibling.
            const tag = event.value;
            const target = tag.target;
            for (const uid of target?.tagTrackUID ?? []) {
              const key = this.uidKey(uid);
              if (key !== '0') {
                const statistics = this.trackStatistics.get(key) ?? new Map<string, string>();
                for (const simpleTag of tag.simpleTags ?? []) {
                  if (simpleTag.name && typeof simpleTag.string === 'string') {
                    statistics.set(simpleTag.name.toUpperCase(), simpleTag.string);
                  }
                }
                this.trackStatistics.set(key, statistics);
              }
            }
            const targetType =
              target?.targetTypeValue !== undefined
                ? (targetTypes[target.targetTypeValue] ?? 'track')
                : (target?.targetType ?? 'track');
            const uidKeys = (target?.tagTrackUID ?? []).map(uid => this.uidKey(uid));
            // A tag without a track UID, or with UID 0, applies to all tracks
            const isUntargeted = uidKeys.length === 0 || uidKeys.includes('0');
            const targetUidKeys = uidKeys.filter(uid => uid !== '0');
            for (const simpleTag of tag.simpleTags ?? []) {
              const value = simpleTag.string ?? simpleTag.binary;
              if (simpleTag.name && value !== undefined) {
                for (const uid of targetUidKeys) {
                  this.metadata.reserveTagValue(value);
                  const tags = this.trackTags.get(uid) ?? [];
                  tags.push({ id: `${targetType}:${simpleTag.name}`, value });
                  this.trackTags.set(uid, tags);
                }
                const fileTag: IFileTag = {
                  targetType,
                  name: simpleTag.name,
                  value,
                  targetUIDs: targetUidKeys,
                  untargeted: isUntargeted
                };
                if (!this.tracksRead && (!isUntargeted || this.heldFileTags.length > 0)) {
                  this.holdFileTag(fileTag);
                } else {
                  await this.addFileTag(fileTag);
                }
              }
            }
            break;
          }

          case 0xae: // TrackEntry
            event.value.codecPrivate = codecPrivates.get(event.element);
            break;

          case 0x4660: // FileMediaType
            if (event.element.parent) {
              attachmentMimeTypes.set(event.element.parent, event.value);
            }
            break;

          case 0x61a7: {
            // One AttachedFile, released before the next sibling.
            const file = event.value;
            if (file.mimeType?.startsWith('image/')) {
              if (isCompleteFile(file)) {
                await this.addTag('picture', {
                  data: file.data,
                  format: file.mimeType,
                  description: file.description,
                  name: file.name
                });
              } else {
                this.metadata.addWarning('Ignoring incomplete Matroska image attachment');
              }
            }
            break;
          }

          // Cluster block-timing duration scan (only when flagScanClusterTiming)
          case 0xe7: // ClusterTimecode
            if (this.flagScanClusterTiming) {
              this.clusterTimecode = event.value;
              for (const block of this.pendingClusterBlocks) {
                this.processBlockTiming(block, event.value);
              }
              this.pendingClusterBlocks = [];
            }
            break;

          case 0x1f43b675: // Cluster end
            // A missing Timestamp makes the scan incomplete; do not publish
            // durations from just the remaining, well-formed Clusters.
            this.skippedClusterTiming ||= this.pendingClusterBlocks.length > 0;
            this.pendingClusterBlocks = [];
            break;

          case 0xa3: // SimpleBlock
            if (this.flagScanClusterTiming) {
              this.processBlockPayload(event.value);
            }
            break;

          case 0xa0: // BlockGroup
            if (this.flagScanClusterTiming && event.value.block) {
              this.processBlockPayload(event.value.block, event.value.blockDuration, event.value.discardPadding);
            }
            break;
        }
      }
    });
    await this.releaseFileTags(); // Without any track
    this.skippedClusterTiming ||= matroskaIterator.hasTruncatedPayload;
    this.applyTrackStatistics();
    this.applyClusterTiming();
    if (matroskaIterator.hasTruncatedPayload) {
      this.clusterBytes = undefined;
    }
    this.applyBitrate();
    await this.resolveTrackAlbum();
  }

  /**
   * Parse a SimpleBlock / Block binary payload and update the max presentation
   * end time for the referenced track. Block payload layout:
   *   TrackNumber (vint), Timestamp (int16 BE), Flags (1 byte), [lace data], Frame data
   */
  private processBlockPayload(data: Uint8Array, blockDuration?: number, discardPadding = 0): void {
    if (data.length < 4) {
      return;
    }
    // Read VINT track number: count leading zero bits to determine length
    const first = data[0];
    let trackNumberLength = 1;
    let mask = 0x80;
    while ((first & mask) === 0) {
      ++trackNumberLength;
      mask >>= 1;
      if (trackNumberLength > 8) {
        return;
      }
    }
    if (trackNumberLength + 3 > data.length) {
      return;
    }
    let trackNumber = first & (0x7f >> (trackNumberLength - 1));
    for (let i = 1; i < trackNumberLength; ++i) {
      trackNumber = trackNumber * 256 + data[i];
    }
    if (!Number.isSafeInteger(trackNumber) || trackNumber <= 0) {
      return;
    }
    const pos = trackNumberLength;
    // Read int16 timestamp (relative to cluster timecode)
    const timestamp = (data[pos] << 8) | data[pos + 1];
    const signedTimestamp = timestamp & 0x8000 ? timestamp - 0x10000 : timestamp;
    // Flags byte
    const lacing = (data[pos + 2] >> 1) & 0x03;
    if (lacing && data.length < pos + 4) {
      return;
    }
    const frameCount = lacing ? data[pos + 3] + 1 : 1;
    const block: IBlockTiming = {
      trackNumber,
      timestamp: signedTimestamp,
      frameCount,
      duration: blockDuration,
      padding: Math.max(0, discardPadding)
    };
    if (this.clusterTimecode === undefined) {
      this.checkTimingEntryLimit(this.pendingClusterBlocks.length);
      this.pendingClusterBlocks.push(block);
    } else {
      this.processBlockTiming(block, this.clusterTimecode);
    }
  }

  private processBlockTiming(block: IBlockTiming, clusterTimestamp: number): void {
    const track = this.clusterTracks.get(block.trackNumber);
    if (!track) {
      if (!this.tracksRead) {
        // Only compact numeric observations are deferred, never frame payloads.
        this.checkTimingEntryLimit(this.pendingTrackBlocks.length);
        this.pendingTrackBlocks.push({ block, clusterTimestamp });
      }
      return;
    }

    // Cluster Timestamp is in Segment ticks; only the relative timestamp uses
    // TrackTimestampScale. Convert to nanoseconds after the final Info arrives.
    const presentation = clusterTimestamp + block.timestamp * track.timestampScale;
    if (!Number.isFinite(presentation)) {
      return;
    }

    // Track timestamp deltas to estimate block duration when BlockDuration is absent
    const lastTs = track.lastTimestamp;
    if (lastTs !== undefined) {
      const delta = presentation - lastTs;
      if (delta > 0) {
        const curMin = track.minDelta;
        if (curMin === undefined || delta < curMin) {
          track.minDelta = delta;
        }
      }
    }
    track.lastTimestamp = presentation;

    // BlockDuration covers the entire lace in timestamp units; DefaultDuration is ns per frame.
    if (block.duration !== undefined) {
      this.recordTimingEnd(track.maxEnds, presentation + block.duration * track.timestampScale, -block.padding);
    } else if (track.defaultDurationNs !== undefined) {
      this.recordTimingEnd(track.maxEnds, presentation, track.defaultDurationNs * block.frameCount - block.padding);
    } else {
      // Apply the final minimum delta only after every block has been visited, so
      // an early gap cannot inflate an endpoint after a smaller delta is found.
      this.recordTimingEnd(track.maxEstimatedEnds, presentation, -block.padding);
    }
  }

  private checkTimingEntryLimit(count: number): void {
    if (count >= getMaxMetadataEntries(this.options)) {
      throw new EbmlContentError('Matroska timing entry count exceeds entry limit');
    }
  }

  private recordTimingEnd(ends: Map<number, number>, timestamp: number, adjustmentNs: number): void {
    if (!Number.isFinite(timestamp) || !Number.isFinite(adjustmentNs)) {
      return;
    }
    const previous = ends.get(adjustmentNs);
    if (previous === undefined) {
      this.checkTimingEntryLimit(ends.size);
    }
    ends.set(adjustmentNs, Math.max(previous ?? Number.NEGATIVE_INFINITY, timestamp));
  }

  private applyClusterTiming(): void {
    for (const track of this.clusterTracks.values()) {
      if (this.skippedClusterTiming) {
        break; // Partial scans must not be reported as complete per-track timing.
      }
      let endNs = 0;
      for (const [adjustmentNs, timestamp] of track.maxEnds) {
        endNs = Math.max(endNs, timestamp * this.timecodeScaleNs + adjustmentNs - track.codecDelayNs);
      }
      if (track.minDelta !== undefined) {
        for (const [adjustmentNs, timestamp] of track.maxEstimatedEnds) {
          endNs = Math.max(
            endNs,
            (timestamp + track.minDelta) * this.timecodeScaleNs + adjustmentNs - track.codecDelayNs
          );
        }
      }
      const duration = endNs / 1e9;
      if (Number.isFinite(duration) && duration > 0) {
        track.stream.duration ??= duration;
      }
    }
    const duration =
      this.selectedAudioTrackNumber === undefined
        ? undefined
        : this.clusterTracks.get(this.selectedAudioTrackNumber)?.stream.duration;
    if (duration !== undefined && this.metadata.format.duration === undefined) {
      this.metadata.setFormat('duration', duration);
    }
  }

  private addClusterBytes(length: number | undefined): void {
    const size = this.tokenizer.fileInfo.size;
    if (
      length === undefined ||
      length < 0 || // Unknown length, as written to a stream
      (size !== undefined && length > size - this.tokenizer.position)
    ) {
      this.clusterBytes = undefined;
    } else if (this.clusterBytes !== undefined) {
      this.clusterBytes += length;
    }
  }

  /**
   * Set the bitrate of the selected audio track.
   * Fall back to the size of the clusters only if they hold no other track.
   */
  private applyBitrate(): void {
    const stream =
      this.selectedAudioTrackNumber === undefined
        ? undefined
        : this.clusterTracks.get(this.selectedAudioTrackNumber)?.stream;
    if (!stream) {
      return;
    }
    const duration = stream.duration ?? this.metadata.format.duration;
    let bitrate = normalizeBitrate(stream.bitrate);
    if (bitrate === undefined && this.metadata.format.trackInfo.length === 1 && this.clusterBytes && duration) {
      bitrate = normalizeBitrate((this.clusterBytes * 8) / duration);
    }
    if (bitrate !== undefined) {
      stream.bitrate = bitrate;
      this.metadata.setFormat('bitrate', bitrate);
    }
  }

  private holdFileTag(tag: IFileTag): void {
    // Counted as an entry of the file when released
    const limit = getMaxTotalEntries(this.options);
    if (this.heldFileTags.length >= limit) {
      throw new EbmlContentError(`Number of tags in front of the tracks exceeds limit ${limit}`);
    }
    this.heldFileTags.push(tag);
  }

  private async releaseFileTags(): Promise<void> {
    const tags = this.heldFileTags;
    this.heldFileTags = [];
    for (const tag of tags) {
      await this.addFileTag(tag);
    }
  }

  /** Add a tag to those of the file. A tag which targets a track is one when that is the selected audio track. */
  private async addFileTag({ targetType, name, value, targetUIDs, untargeted }: IFileTag): Promise<void> {
    const selectedAudioUid = this.selectedAudioTrackUid;
    const targetsSelectedAudio = selectedAudioUid !== undefined && targetUIDs.includes(selectedAudioUid);
    if (!untargeted && !targetsSelectedAudio && this.tracksRead) {
      return;
    }
    if (targetType.toLowerCase() === 'track' && name.toUpperCase() === 'ALBUM') {
      this.metadata.addNativeTag('matroska', 'track:ALBUM', value);
      if (typeof value === 'string') {
        this.albumCandidates.push({ value, targetUIDs, untargeted });
      }
    } else {
      await this.addTag(`${targetType}:${name}`, value);
    }
  }

  private async resolveTrackAlbum(): Promise<void> {
    if (this.albumCandidates.length === 0) {
      return;
    }
    const selectedAudioUid = this.selectedAudioTrackUid;
    const targetsSelectedAudio = (candidate: IAlbumCandidate) =>
      selectedAudioUid !== undefined && candidate.targetUIDs.includes(selectedAudioUid);
    const selected =
      findLast(this.albumCandidates, targetsSelectedAudio) ??
      findLast(this.albumCandidates, candidate => candidate.untargeted) ??
      this.albumCandidates[this.albumCandidates.length - 1];
    if (this.metadata.common.album === undefined) {
      await this.metadata.postMap('matroska', { id: 'album', value: selected.value });
    }
  }

  private uidKey(uid: Uint8Array): string {
    return (
      Array.from(uid, byte => byte.toString(16).padStart(2, '0'))
        .join('')
        .replace(/^0+/, '') || '0'
    );
  }

  private applyTrackStatistics(): void {
    for (const [uid, tags] of this.trackTags) {
      const track = this.tracksByUid.get(uid);
      if (track) {
        track.tags = tags;
        this.metadata.addTrackTags(track, 'matroska', tags, trackTagMapping(tags));
        // FFmpeg and mkvmerge write the tags of a track at the album level: the name of the tag decides
        applyTrackTags(track, tags, id => trackTagProperties[id.slice(id.indexOf(':') + 1).toUpperCase()]);
      }
    }
    for (const [uid, tags] of this.trackStatistics) {
      const track = this.tracksByUid.get(uid);
      if (!track) {
        continue;
      }
      const sphericalXml = tags.get('SPHERICAL-VIDEO');
      if (track.type === TrackType.video && sphericalXml) {
        track.video ??= {};
        track.video.sphericalXml = sphericalXml;
      }
      const duration = statisticsDuration(tags.get('DURATION'));
      if (duration !== undefined) {
        track.duration = duration;
      }
      const number = (name: string): number | undefined => {
        const value = tags.get(name);
        if (value && /^\d+$/.test(value)) {
          const result = Number(value);
          if (Number.isSafeInteger(result) && result >= 0) {
            return result;
          }
        }
        return undefined;
      };
      const bitrate = number('BPS');
      const size = number('NUMBER_OF_BYTES');
      if (bitrate !== undefined && bitrate > 0) {
        track.bitrate = bitrate;
      } else if (size !== undefined && track.duration) {
        track.bitrate = (size * 8) / track.duration;
      }
      const frames = number('NUMBER_OF_FRAMES');
      if (track.video && frames !== undefined && frames > 0 && track.duration) {
        track.video.frameRate ??= frames / track.duration;
      }
    }
  }

  private async addTag(tagId: string, value: AnyTagValue): Promise<void> {
    await this.metadata.addTag('matroska', tagId, value);
  }
}
