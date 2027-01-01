import { textDecode } from '@borewit/text-codec';
import type { IGetToken } from '@tokenizer/token';
import { createTokenizerView, EndOfStreamError, type IRandomAccessTokenizer, type ITokenizer } from 'strtok3';
import * as Token from 'token-types';
import { readProgramConfigChannels } from '../common/AacProgramConfig.js';
import { getMaxChapterCount, getMaxMetadataEntries, readToken, validateAllocation } from '../common/Allocation.js';
import { BasicParser } from '../common/BasicParser.js';
import { getAacProfile, getPcmCodec } from '../common/Codec.js';
import { detectImageType } from '../common/MediaFileType.js';
import { readProjectionBounds } from '../common/SphericalVideo.js';
import { applyTrackTags, type TrackTagProperty } from '../common/TrackInfo.js';
import { decodeString, getBitAllignedNumber, isBitSet, uint8ArrayToHex } from '../common/Util.js';
import { BlockHeader, BlockStreamInfo, BlockType } from '../flac/FlacToken.js';
import { Genres } from '../id3v1/ID3v1Parser.js';
import { AdtsFrameHeader } from '../mpeg/AdtsFrameHeader.js';
import { CommonHeader, IdentificationHeader } from '../ogg/vorbis/Vorbis.js';
import {
  type AnyTagValue,
  type AudioCodec,
  type IChapter,
  type ICodec,
  type IPicture,
  type IProjectionPose,
  type ITag,
  type ITrackInfo,
  type IVideoTrack,
  type ProjectionType,
  type SubtitleCodec,
  TrackType,
  type VideoCodec
} from '../type.js';
import { getWaveCodec, isLosslessWaveFormat, waveFormats } from '../wav/WaveChunk.js';
import { Atom } from './Atom.js';
import * as AtomToken from './AtomToken.js';
import { ChapterTrackReferenceBox, Mp4ContentError } from './AtomToken.js';
import { chapterEditBounds, editedDelay, editedDuration } from './ChapterEdit.js';
import { MediaDataTracks } from './MediaDataTracks.js';
import { readUserDataText } from './UserDataText.js';

const tagFormat = 'iTunes';
// https://github.com/google/spatial-media/blob/master/docs/spherical-video-rfc.md#mp4
const sphericalVideoUuid = 'ffcc8263f8554a938814587a02521fdd';

/** Tags of a track which provide a format-neutral property of that track, by lower case tag ID */
const trackTagProperties: Readonly<Record<string, TrackTagProperty | undefined>> = {
  '©nam': 'name',
  'mdta:title': 'name',
  'mdta:com.apple.quicktime.title': 'name',
  '©cmt': 'comment',
  'mdta:comment': 'comment',
  'mdta:com.apple.quicktime.comment': 'comment',
  desc: 'description',
  'mdta:description': 'description',
  'mdta:com.apple.quicktime.description': 'description',
  '----:com.apple.itunes:language': 'language',
  'mdta:language': 'language'
};
/** A title sample starts with a 16-bit length and the title; modifier atoms such as `encd` follow */
const maxChapterTitleBytes = 2 + 0xffff;

interface IMediaDataRange {
  offset: number;
  end: number;
}

interface IMetadataTag {
  id: string;
  value: AnyTagValue;
  scope?: Atom;
  /** Whether the tag is QuickTime user data text, rather than a metadata item */
  userData?: boolean;
  /** The track which holds the tag; not set for a tag of the movie */
  track?: Pick<ITrackDescription, 'soundSampleDescription' | 'handler' | 'tags'>;
}

interface IEncoder {
  /** Not set when unknown */
  lossy?: boolean;
  /** Text of the deprecated `format.codec`; not set for audio that had none */
  format?: string;
  /** Not set for uncompressed audio, of which the codec depends on the sample entry, and for captions */
  codec?: AudioCodec;
  /** Bits of a stored sample, when the sample entry gives another number */
  bitsPerSample?: number;
  /** Profile of the codec, when the sample entry tells it */
  profile?: string;
}

interface ISoundSampleDescription {
  encoder?: IEncoder;
  /** Text of the deprecated `format.codecProfile`: only set for xHE-AAC */
  codecProfile?: string;
  /** Profile of the codec, named as FFmpeg does */
  profile?: string;
  dataFormat: string;
  dataReferenceIndex: number;
  description?: {
    numAudioChannels: number;
    /**
     * Number of bits in each uncompressed sound sample
     */
    sampleSize?: number;
    /** Format flags of uncompressed audio, from sound sample description version 2 */
    formatFlags?: number;
    /**
     * Compression ID
     */
    compressionId?: number;
    packetSize?: number;
    sampleRate: number;
    /** Sample rate of the output, when SBR gives another one */
    outputSampleRate?: number;
  };
  /** Byte order of uncompressed audio, when the codec configuration tells it */
  littleEndian?: boolean;
  /** Packets of audio which is stored in blocks, from sound sample description version 1 */
  packet?: { samples: number; bytes: number };
}

interface ITrackDescription {
  header: AtomToken.ITrackHeaderAtom;
  /** Tags held by the track itself */
  tags: ITag[];
  soundSampleDescription: ISoundSampleDescription[];
  sampleDescriptions?: AtomToken.ISampleDescription[];
  /** First image of a track which holds images */
  picture?: IPicture;
  media: {
    header?: AtomToken.IAtomMdhd;
  };
  chapterList?: number[];
  /** The edit list of the track, when it holds at most two edits; null when it is not retained */
  chapterEdits?: Uint8Array | null;
  /** The time the track is presented, in seconds, when its edit list selects a part of the media */
  presentedDuration?: number;
  chunkOffsetTable: number[];
  sampleSize: number;
  sampleCount: number;
  sampleSizeTable: number[];
  sampleToChunkTable: AtomToken.ISampleToChunk[];
  timeToSampleTable: AtomToken.ITimeToSampleToken[];
  handler?: AtomToken.IHandlerBox;
  fragmentStatistics?: IFragmentStatistics;
  endTime?: number;
  frameRate?: number;
  sphericalXml?: string;

  duration?: number;
  sizeInBytes?: number;
}

interface IFragmentStatistics {
  cursor: number;
  start?: number;
  end: number;
  sampleCount: number;
  size: number;
  timingComplete: boolean;
  sizesComplete: boolean;
}

type IAtomParser = (payloadLength: number) => Promise<void>;

/** A chapter of a QuickTime chapter track: its timestamps count ticks of the chapter media */
type ITrackChapter = IChapter & { timeScale: number };

const encoderDict: { [dataFormatId: string]: IEncoder } = {
  MAC3: {
    format: 'MACE 3:1',
    lossy: true,
    codec: 'mace3'
  },
  MAC6: {
    format: 'MACE 6:1',
    lossy: true,
    codec: 'mace6'
  },
  // The sample entry of ADPCM, u-law and A-law has the 16 bits of a decoded sample: a stored sample has 4 or 8
  ima4: {
    format: 'IMA 4:1',
    lossy: true,
    codec: 'adpcm_ima_qt',
    bitsPerSample: 4
  },
  ulaw: {
    format: 'uLaw 2:1',
    lossy: true,
    codec: 'pcm_mulaw',
    bitsPerSample: 8
  },
  alaw: {
    format: 'ALaw 2:1',
    lossy: true,
    codec: 'pcm_alaw',
    bitsPerSample: 8
  },
  agsm: {
    format: 'GSM 06.10',
    lossy: true,
    codec: 'gsm'
  },
  Qclp: {
    format: 'QUALCOMM PureVoice',
    lossy: true,
    codec: 'qcelp'
  },
  '.mp2': {
    format: 'MPEG-1 layer 2',
    lossy: true,
    codec: 'mp2'
  },
  '.mp3': {
    format: 'MPEG-1 layer 3',
    lossy: true,
    codec: 'mp3'
  },
  // 3GPP, named as the AMR parser does
  samr: {
    format: 'AMR',
    lossy: true,
    codec: 'amr_nb'
  },
  sawb: {
    format: 'AMR-WB',
    lossy: true,
    codec: 'amr_wb'
  },
  alac: {
    format: 'ALAC',
    lossy: false,
    codec: 'alac'
  },
  'ac-3': {
    format: 'AC-3',
    lossy: true,
    codec: 'ac3'
  },
  'ac-4': {
    format: 'AC-4',
    lossy: true,
    codec: 'ac4'
  },
  'ec-3': {
    format: 'E-AC-3',
    lossy: true,
    codec: 'eac3'
  },
  dtsc: {
    lossy: true,
    codec: 'dts'
  },
  dtse: {
    lossy: true,
    codec: 'dts',
    profile: 'DTS Express'
  },
  // DTS-HD is lossy (High Resolution Audio) as well as lossless: the sample entry does not tell which
  dtsh: {
    codec: 'dts'
  },
  dtsl: {
    lossy: false,
    codec: 'dts',
    profile: 'DTS-HD MA'
  },
  fLaC: {
    format: 'FLAC',
    lossy: false,
    codec: 'flac'
  },
  mlpa: {
    format: 'Dolby TrueHD',
    lossy: false,
    codec: 'truehd'
  },
  Opus: {
    format: 'Opus',
    lossy: true,
    codec: 'opus'
  },
  mp4a: {
    format: 'MPEG-4/AAC',
    lossy: true,
    codec: 'aac'
  },
  mp4s: {
    format: 'MP4S',
    lossy: true
  },
  // Closed Captioning Media, https://developer.apple.com/library/archive/documentation/QuickTime/QTFF/QTFFChap3/qtff3.html#//apple_ref/doc/uid/TP40000939-CH205-SW87
  c608: {
    format: 'CEA-608',
    lossy: true
  },
  c708: {
    format: 'CEA-708',
    lossy: true
  }
};

const pcmEncoder: IEncoder = { lossy: false, format: 'PCM' };

/**
 * Uncompressed audio, with the number of bits per sample when the data format determines it.
 * The sample entry of these has 16 bits, whatever the actual number is.
 * Some of the names are in use for video as well: `raw ` is uncompressed RGB in a video track.
 *
 * Ref:
 * - https://developer.apple.com/library/archive/documentation/QuickTime/QTFF/QTFFChap3/qtff3.html#//apple_ref/doc/uid/TP40000939-CH205-75770
 * - ISO/IEC 23003-5 (`ipcm` and `fpcm`)
 */
const pcmFormats: { [dataFormatId: string]: { bitsPerSample?: number } } = {
  'raw ': {},
  NONE: {},
  twos: {},
  sowt: {},
  lpcm: {},
  ipcm: {},
  fpcm: {},
  in24: { bitsPerSample: 24 },
  in32: { bitsPerSample: 32 },
  fl32: { bitsPerSample: 32 },
  fl64: { bitsPerSample: 64 }
};

/** Chapter offsets can be revisited even when the total input size is unknown. */
function supportsSeeking(tokenizer: ITokenizer): tokenizer is ITokenizer & Pick<IRandomAccessTokenizer, 'setPosition'> {
  return tokenizer.supportsRandomAccess() && 'setPosition' in tokenizer && typeof tokenizer.setPosition === 'function';
}

/** Media payloads are disjoint and in file order. Chapter chunks need not be. */
function containsChapterSample(ranges: IMediaDataRange[], offset: number, size: number): boolean {
  let low = 0;
  let high = ranges.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    const range = ranges[mid];
    if (offset < range.offset) {
      high = mid;
    } else if (offset > range.end) {
      low = mid + 1;
    } else {
      // An empty sample may start exactly at the end of the payload.
      return size <= range.end - offset;
    }
  }
  return false;
}

/**
 * Iterate the child boxes of a sample entry.
 * @param data Sample entry
 * @param offset Offset of the first child box
 * @throws Mp4ContentError when a box does not fit in the sample entry
 */
function* sampleEntryChildren(data: Uint8Array, offset: number): Generator<{ name: string; payload: Uint8Array }> {
  while (offset < data.length) {
    const available = data.length - offset;
    if (available < AtomToken.Header.len) {
      throw new Mp4ContentError('Truncated child box header in sample entry');
    }
    let size = Token.UINT32_BE.get(data, offset);
    let headerSize = AtomToken.Header.len;
    if (size === 1) {
      // A 64-bit size follows the name of the box
      headerSize += Token.UINT64_BE.len;
      size = available < headerSize ? 0 : Number(Token.UINT64_BE.get(data, offset + AtomToken.Header.len));
    } else if (size === 0) {
      size = available; // The box extends to the end of the sample entry
    }
    if (size < headerSize || size > available) {
      throw new Mp4ContentError('Invalid child box size in sample entry');
    }
    yield {
      name: AtomToken.Header.get(data, offset).name,
      payload: data.subarray(offset + headerSize, offset + size)
    };
    offset += size;
  }
}

interface ICodecConfig {
  littleEndian?: boolean;
  sampleRate?: number;
  bitsPerSample?: number;
  channels?: number;
}

/**
 * Read the sample rate, the bits per sample and the channels from the codec configuration of lossless audio,
 * and the channels from that of Opus.
 * The 16.16 fixed-point sample rate of an AudioSampleEntry cannot hold more than 65535 Hz:
 * a file of 96 or 192 kHz has 48 kHz there. The number of bits is 16 in most sample entries.
 * Apple writes 2 channels there for every ALAC or Opus track of an MP4 file.
 * PCM above 65535 Hz has its actual rate in a sampling rate box, before or after the PCM configuration box.
 *
 * Ref:
 * - https://github.com/macosforge/alac/blob/master/ALACMagicCookieDescription.txt
 * - https://github.com/xiph/flac/blob/master/doc/isoflac.txt
 * - ISO/IEC 14496-12:2026, 12.2.3, sampling rate box
 * - ISO/IEC 23003-5, PCM configuration box
 * - Dolby TrueHD (MLP) bitstreams within the ISO base media file format, MLP specific box
 * - https://opus-codec.org/docs/opus_in_isobmff.html#4.3.2, Opus specific box
 * @returns Values which the codec configuration has, undefined for the others
 */
function readCodecConfig(dataFormat: string, sampleEntry: Uint8Array, offset: number): ICodecConfig {
  const pcm: ICodecConfig = {};
  try {
    for (const { name, payload } of sampleEntryChildren(sampleEntry, offset)) {
      // The configuration follows the version and flags of the box
      const config = payload.subarray(4);
      switch (name) {
        case 'wave': // QuickTime puts the codec configuration in a box of its own
          return readCodecConfig(dataFormat, payload, 0);

        case 'alac':
          return dataFormat === 'alac' && config.length >= 24
            ? {
                sampleRate: Token.UINT32_BE.get(config, 20) || undefined,
                bitsPerSample: config[5] || undefined,
                channels: config[9] || undefined
              }
            : {};

        case 'dfLa': {
          if (dataFormat !== 'fLaC' || config.length < BlockHeader.len + BlockStreamInfo.len) {
            return {};
          }
          const block = BlockHeader.get(config, 0);
          if (block.type !== BlockType.STREAMINFO || block.length !== BlockStreamInfo.len) {
            return {};
          }
          const { sampleRate, bitsPerSample } = BlockStreamInfo.get(config, BlockHeader.len);
          // FLAC has at least 4 bits per sample
          return { sampleRate: sampleRate || undefined, bitsPerSample: bitsPerSample < 4 ? undefined : bitsPerSample };
        }

        case 'dmlp': {
          // Unlike the others, this box has no version and flags. The format info starts with 4 bits of sample rate.
          const rate = payload.length > 0 ? payload[0] >>> 4 : 0xf;
          return { sampleRate: rate === 0xf ? undefined : (rate & 8 ? 44100 : 48000) << (rate & 7) };
        }

        case 'dOps':
          // No version and flags either. Version 0 has at least 11 bytes, the fields of another version shall not be read.
          return payload.length >= 11 && payload[0] === 0 ? { channels: payload[1] || undefined } : {};

        case 'enda': // QuickTime: not zero for little-endian
          pcm.littleEndian = payload.length >= 2 && payload[1] !== 0;
          break;

        case 'srat':
          if (config.length >= 4) {
            pcm.sampleRate = Token.UINT32_BE.get(config, 0) || undefined;
          }
          break;

        case 'pcmC':
          pcm.littleEndian = (config[0] & 1) !== 0;
          pcm.bitsPerSample = config[1] || undefined;
          break;
      }
    }
  } catch {
    // Without a readable codec configuration, the values of the sample entry are kept
  }
  return pcm;
}

/**
 * Determine if a track carries audio.
 *
 * Ref: ISO/IEC 14496-12, 8.5.2: the sample entries in a sample description box are track-type specific,
 * selected by the handler type of the enclosing track. Only an audio track holds an AudioSampleEntry.
 * Both the 'soun' and 'audi' handler types are treated as audio.
 *
 * Falls back to the sample description when no handler box was found, preserving the previous behavior.
 */
function isAudioTrack(track: Pick<ITrackDescription, 'soundSampleDescription' | 'handler'>): boolean {
  const [ssd] = track.soundSampleDescription ?? [];
  if (!ssd) {
    return false;
  }
  if (track.handler) {
    return track.handler.handlerType === 'soun' || track.handler.handlerType === 'audi';
  }
  return !!ssd.description && ssd.description.numAudioChannels > 0;
}

/**
 * QuickTime names the codecs of WAVE files `ms`, followed by the 16-bit WAVE format tag.
 * Ref: https://developer.apple.com/library/archive/documentation/QuickTime/QTFF/QTFFChap3/qtff3.html#//apple_ref/doc/uid/TP40000939-CH205-75770
 */
function getWaveEncoder(dataFormat: string, sampleSize?: number): IEncoder | undefined {
  if (!dataFormat.startsWith('ms')) {
    return undefined;
  }
  const formatTag = (dataFormat.charCodeAt(2) << 8) | dataFormat.charCodeAt(3);
  // Microsoft ADPCM (2) and DVI/IMA ADPCM (0x11) store 4 bits per sample
  const bitsPerSample = formatTag === 0x02 || formatTag === 0x11 ? 4 : undefined;
  return waveFormats[formatTag]
    ? {
        lossy: !isLosslessWaveFormat(formatTag),
        // MP3 has the same name as in an MP4 file
        format: formatTag === 0x55 ? 'MPEG-1 layer 3' : waveFormats[formatTag]?.name,
        codec: getWaveCodec(formatTag, sampleSize),
        bitsPerSample
      }
    : undefined;
}

/** Codec of a sample description, undefined when it is not a known audio codec. */
function getEncoder(
  track: Pick<ITrackDescription, 'soundSampleDescription' | 'handler'>,
  ssd: ISoundSampleDescription
): IEncoder | undefined {
  return (
    ssd.encoder ??
    encoderDict[ssd.dataFormat] ??
    (isAudioTrack(track)
      ? ssd.dataFormat in pcmFormats
        ? pcmEncoder
        : getWaveEncoder(ssd.dataFormat, ssd.description?.sampleSize)
      : undefined)
  );
}

/** Codec of the audio of a sample description; only the code of the container when the codec is not known */
function getAudioCodec(
  track: Pick<ITrackDescription, 'soundSampleDescription' | 'handler'>,
  ssd: ISoundSampleDescription
): ICodec<AudioCodec> {
  const encoder = getEncoder(track, ssd);
  const name = encoder?.codec ?? (encoder && getPcmCodecOfTrack(ssd));
  const profile = ssd.profile ?? encoder?.profile;
  return { ...(name ? { name } : {}), id: ssd.dataFormat, ...(profile ? { profile } : {}) };
}

/** Codec of uncompressed audio, undefined for any other */
function getPcmCodecOfTrack({
  dataFormat,
  description,
  littleEndian
}: ISoundSampleDescription): AudioCodec | undefined {
  if (!(dataFormat in pcmFormats)) {
    return undefined;
  }
  // Bits of the format flags, which are defined for `lpcm` only: floating point, big-endian, signed integer
  const flags = dataFormat === 'lpcm' ? description?.formatFlags : undefined;
  return getPcmCodec(description?.sampleSize, {
    float: ['fl32', 'fl64', 'fpcm'].includes(dataFormat) || (!!flags && (flags & 1) !== 0),
    bigEndian: dataFormat !== 'sowt' && (flags === undefined ? !littleEndian : (flags & 2) !== 0),
    unsigned:
      dataFormat === 'raw ' ||
      dataFormat === 'NONE' ||
      (dataFormat === 'lpcm' && flags !== undefined && (flags & 4) === 0)
  });
}

/**
 * Audio in an `mp4a` sample entry which is not AAC: without a codec when it has no name.
 * The deprecated `format.codec` and `lossless` are those of AAC, as before the codec got a name.
 */
const unnamedMp4a: IEncoder = { format: 'MPEG-4/AAC', lossy: true };

/**
 * Audio other than MPEG-4 within an `mp4a` sample entry, by its object type indication (ISO/IEC 14496-1).
 * Ref: https://mp4ra.org/registered-types/object-types
 * That of MPEG audio covers layers I to III, layer III is the one used in practice: https://www.w3.org/TR/webcodecs-mp3-codec-registration/
 */
const objectTypeEncoders: { [objectTypeIndication: number]: IEncoder } = {
  105: { lossy: true, format: 'MPEG-2 layer 3', codec: 'mp3' },
  107: { lossy: true, format: 'MPEG-1 layer 3', codec: 'mp3' },
  165: { ...unnamedMp4a, codec: 'ac3' },
  166: { ...unnamedMp4a, codec: 'eac3' },
  169: { lossy: true, format: 'DTS', codec: 'dts' },
  173: { ...unnamedMp4a, codec: 'opus' },
  225: { ...unnamedMp4a, codec: 'qcelp' },
  // Not registered, FFmpeg writes it: https://github.com/FFmpeg/FFmpeg/blob/master/libavformat/isom.c
  221: { lossy: true, format: 'Vorbis', codec: 'vorbis' }
};

/**
 * Video codecs, by sample entry; that of `mp4v` depends on its object type indication
 * Ref: https://mp4ra.org/registered-types/sample-entries
 */
const videoCodecs: { [dataFormatId: string]: VideoCodec | undefined } = {
  jpeg: 'mjpeg',
  'png ': 'png',
  avc1: 'h264',
  avc2: 'h264',
  avc3: 'h264',
  avc4: 'h264',
  hvc1: 'hevc',
  hev1: 'hevc',
  vvc1: 'vvc',
  vvi1: 'vvc',
  // Dolby Vision, by the codec it is based on
  dva1: 'h264',
  dvav: 'h264',
  dvh1: 'hevc',
  dvhe: 'hevc',
  h263: 'h263',
  s263: 'h263',
  vp08: 'vp8',
  vp09: 'vp9',
  av01: 'av1',
  apco: 'prores',
  apcs: 'prores',
  apcn: 'prores',
  apch: 'prores',
  ap4h: 'prores',
  ap4x: 'prores'
};

/** Video within an `mp4v` sample entry, by its object type indication: https://mp4ra.org/registered-types/object-types */
const mpegVideoCodecs: { [objectTypeIndication: number]: VideoCodec | undefined } = {
  0x20: 'mpeg4',
  // One for each of the MPEG-2 profiles
  0x60: 'mpeg2video',
  0x61: 'mpeg2video',
  0x62: 'mpeg2video',
  0x63: 'mpeg2video',
  0x64: 'mpeg2video',
  0x65: 'mpeg2video',
  0x6a: 'mpeg1video',
  0x6c: 'mjpeg',
  0x6d: 'png'
};

/** Projection of spherical video, by the name of its box within `proj` */
const projectionBoxes: { [boxName: string]: ProjectionType } = {
  equi: 'equirectangular',
  cbmp: 'cubemap',
  mshp: 'mesh'
};

/** Matroska `StereoMode` of each `stereo_mode` in an `st3d` box: mono, top-bottom, left-right, custom, right-left */
const stereoModes = [0, 3, 1, 15, 11];

/** Length of the fields of a VisualSampleEntry, after those of the SampleEntry base (ISO/IEC 14496-12, 12.1.3) */
const visualSampleEntryLength = 70;

interface IAudioConfig {
  /** Profile of AAC, when it is not that of the object type */
  profile?: string;
  /** MPEG-4 Audio Object Type, when the audio is MPEG-4 */
  objectType?: number;
  encoder?: IEncoder;
  channels?: number;
  sampleRate?: number;
  outputSampleRate?: number;
}

/** Audio other than AAC by MPEG-4 Audio Object Type (ISO/IEC 14496-3, table 1.17), without a codec when it has no name */
function getMpeg4Encoder(objectType: number): IEncoder | undefined {
  switch (objectType) {
    case 32:
      return { ...unnamedMp4a, codec: 'mp1' };
    case 33:
      return { ...unnamedMp4a, codec: 'mp2' };
    case 34:
      return { ...unnamedMp4a, codec: 'mp3' };
    case 35:
      return { ...unnamedMp4a, codec: 'dst' };
    case 36:
      return { codec: 'mp4als', format: 'MPEG-4/ALS', lossy: false };
    default:
      return aacObjectTypes.has(objectType) ? undefined : unnamedMp4a;
  }
}

/** Text of the deprecated `track.codecName` for the video which had one: images, and video of `mp4v` */
const legacyVideoCodecNames: Readonly<Record<string, string | undefined>> = {
  mjpeg: 'JPEG',
  png: 'PNG',
  mpeg4: 'MPEG-4 Visual',
  mpeg2video: 'MPEG-2 Video',
  mpeg1video: 'MPEG-1 Video'
};

/** Subtitle codecs, by sample entry: https://github.com/FFmpeg/FFmpeg/blob/master/libavformat/isom.c */
const subtitleCodecs: Readonly<Record<string, SubtitleCodec | undefined>> = {
  text: 'mov_text',
  tx3g: 'mov_text',
  c608: 'eia_608'
};

/** Main, LC, SSR, LTP, SBR, scalable, the error resilient ones, PS, ELD and USAC */
const aacObjectTypes: ReadonlySet<number> = new Set([1, 2, 3, 4, 5, 6, 17, 19, 20, 22, 23, 29, 39, 42]);

/**
 * Read the sample rate from the Vorbis identification header, as the 16.16 sample entry cannot hold rates above 65535 Hz.
 * The three header packets follow the number of packets minus one, and the size of the first two in Xiph lacing.
 * Ref: https://xiph.org/vorbis/doc/Vorbis_I_spec.html#x1-630004.2.2
 */
function readVorbisSampleRate(config: Uint8Array): number | undefined {
  if (config[0] !== 2) {
    return undefined;
  }
  let offset = 1;
  const sizes = [0, 0];
  for (let packet = 0; packet < sizes.length; ++packet) {
    while (config[offset] === 0xff) {
      sizes[packet] += 0xff;
      ++offset;
    }
    sizes[packet] += config[offset++];
  }
  const headerLength = CommonHeader.len + IdentificationHeader.len;
  if (sizes[0] < headerLength || config.length < offset + headerLength) {
    return undefined;
  }
  const { packetType, vorbis } = CommonHeader.get(config, offset);
  if (packetType !== 1 || vorbis !== 'vorbis') {
    return undefined;
  }
  return IdentificationHeader.get(config, offset + CommonHeader.len).sampleRate || undefined;
}

/**
 * AAC-LC AudioSpecificConfig (ISO/IEC 14496-3:2019, 1.6.3.4, Table 1.22).
 * The 16.16 sample entry cannot hold rates above 65535 Hz. Leave lower rates alone:
 * with implicit SBR the core frequency can be half the output rate.
 */
function readAudioSpecificConfig(objectType: number, config: Uint8Array): IAudioConfig {
  if (objectType !== 2 || config.length < 2) {
    return { objectType };
  }
  const frequencyIndex = ((config[0] & 7) << 1) | (config[1] >>> 7);
  if (frequencyIndex === 15 && config.length < 5) {
    return { objectType };
  }
  const rate = frequencyIndex === 15 ? getBitAllignedNumber(config, 1, 1, 24) : [96000, 88200][frequencyIndex];
  const { channels, end } = readAacLcChannels(config, frequencyIndex === 15 ? 4 : 1);
  const extension = readSbrExtension(config.subarray(end));
  return {
    objectType,
    // SBR and PS which the configuration signals on top of AAC-LC
    profile: extension ? (extension.isStereo ? 'HE-AACv2' : 'HE-AAC') : undefined,
    sampleRate: rate > 65535 ? rate : undefined,
    outputSampleRate: extension?.sampleRate,
    channels: extension?.isStereo && channels === 1 ? 2 : channels
  };
}

/** Whether the name of a metadata item is a 32-bit index in the keys box, instead of four characters */
const isKeyIndex = (name: string): boolean => name.length === 4 && name.charCodeAt(0) === 0;

const getKeyIndex = (name: string): number =>
  [...name].reduce((value, character) => value * 256 + character.charCodeAt(0), 0);

/**
 * HE-AAC can announce its extensions behind the AAC-LC configuration (ISO/IEC 14496-3:2019, 1.6.2.1, Table 1.19).
 * SBR gives the sample rate of the output, PS turns the single channel of the core into stereo.
 */
function readSbrExtension(data: Uint8Array): { sampleRate?: number; isStereo: boolean } | undefined {
  // The sync word 0x2b7, object type 5 for SBR, and the flag that SBR is present
  if (data[0] !== 0x56 || data[1] !== 0xe5 || !isBitSet(data, 2, 0)) {
    return undefined;
  }
  const frequencyIndex = getBitAllignedNumber(data, 2, 1, 4);
  // Index 15 is followed by the sample rate itself, in 24 bits
  const explicit = frequencyIndex === 15;
  if (explicit && data.length < 6) {
    return undefined;
  }
  // The sync word 0x548 and the flag that PS is present
  const ps = explicit ? 5 : 2;
  return {
    sampleRate:
      (explicit ? getBitAllignedNumber(data, 2, 5, 24) : AdtsFrameHeader.samplingRates[frequencyIndex]) || undefined,
    isStereo: getBitAllignedNumber(data, ps, 5, 11) === 0x548 && isBitSet(data, ps + 2, 0)
  };
}

// Some encoders leave the channel count in the sample entry at the default of 2.
// GASpecificConfig stops at the byte `end`, where the extensions can start.
function readAacLcChannels(config: Uint8Array, channelConfigByte: number): { channels?: number; end: number } {
  const channelConfig = (config[channelConfigByte] >>> 3) & 0xf;
  const end = channelConfigByte + 1;
  if (channelConfig >= 1 && channelConfig <= 7) {
    return { channels: channelConfig === 7 ? 8 : channelConfig, end };
  }
  if (channelConfig !== 0) {
    return { end };
  }
  // Three flags follow channelConfiguration. dependsOnCoreCoder adds a 14-bit delay.
  const programConfigBit = end * 8 + (config[channelConfigByte] & 2 ? 14 : 0);
  return readProgramConfigChannels(config, programConfigBit, 1); // AAC-LC
}

/*
 * Parser for the MP4 (MPEG-4 Part 14) container format
 * Standard: ISO/IEC 14496-14
 * supporting:
 * - QuickTime container
 * - MP4 File Format
 * - 3GPP file format
 * - 3GPP2 file format
 *
 * MPEG-4 Audio / Part 3 (.m4a)& MPEG 4 Video (m4v, mp4) extension.
 * Support for Apple iTunes tags as found in a M4A/M4V files.
 * Ref:
 *   https://en.wikipedia.org/wiki/ISO_base_media_file_format
 *   https://developer.apple.com/library/archive/documentation/QuickTime/QTFF/Metadata/Metadata.html
 *   http://atomicparsley.sourceforge.net/mpeg-4files.html
 *   https://github.com/sergiomb2/libmp4v2/wiki/iTunesMetadata
 *   https://wiki.multimedia.cx/index.php/QuickTime_container
 */
export class MP4Parser extends BasicParser {
  private readonly maxChapterCount = getMaxChapterCount(this.options);
  private static read_BE_Integer(array: Uint8Array, signed: boolean): number {
    const integerType = (signed ? 'INT' : 'UINT') + array.length * 8 + (array.length > 1 ? '_BE' : '');
    const token: IGetToken<number | bigint> = (Token as unknown as { [id: string]: IGetToken<number | bigint> })[
      integerType
    ];
    if (!token) {
      throw new Mp4ContentError(`Token for integer type not found: "${integerType}"`);
    }
    return Number(token.get(array, 0));
  }

  // Metadata and sample tables are buffered; media data is skipped separately.
  // A bound is also necessary for streams whose total size is unknown.
  private validatePayloadLength(length: number): void {
    validateAllocation(length, this.options, message => new Mp4ContentError(message));
  }

  protected async readToken<T>(token: IGetToken<T>, position?: number): Promise<T> {
    return readToken(this.tokenizer, token, this.options, position, message => new Mp4ContentError(message));
  }

  private movieHeader?: AtomToken.IAtomMvhd;
  private trackDefaults = new Map<number, { duration: number; size: number }>();
  private tracks = new Map<number, ITrackDescription>();
  private mediaDataRanges: IMediaDataRange[] = [];
  /** Whether the fragment index may still be used to skip movie fragments */
  private fragmentIndexUsable = false;
  /** The movie fragments skipped with the fragment index */
  private skippedFragments?: IMediaDataRange;
  /** The tracks of the movie fragments read since fragments were skipped */
  private fragmentTracks = new Set<number>();
  /** The fragment statistics of each track, when fragments were skipped */
  private statisticsBeforeSkipping = new Map<number, IFragmentStatistics>();
  /** Whether a fragment read after the skipped fragments continues their timing */
  private skippedTimingNeeded = false;
  /** Whether only movie fragments are handled */
  private fragmentsOnly = false;
  private streamedChapters = new Map<number, ITrackChapter>();
  private streamedChapterCount?: number;
  private neroChapters: IChapter[] = [];
  private neroChaptersComplete = false;
  /** The chapters of the QuickTime chapter track, published once their audio sample offsets are known */
  private quickTimeChapters?: ITrackChapter[];
  /** Number of bytes read for the pictures of the tracks */
  private pictureBytesRead = 0;
  /** The image tracks and the chapter track, resolved again after a track is registered */
  private mediaDataTracks = new MediaDataTracks(this.tracks, track => this.isImageTrack(track));
  /** The lowest offset of the chapters a stream has not given yet; not set while the chapter track is not walked */
  private nextStreamedChapterOffset?: number;
  private hasVideoTrack = false;
  private hasAudioTrack = false;
  private remainingAtoms = 0;
  private maxMetadataEntries = 0;
  private metadataKeys = new WeakMap<Atom, string[]>();
  private pendingTags: IMetadataTag[] = [];
  private tagTrack: IMetadataTag['track'];

  public async parse(): Promise<void> {
    this.hasVideoTrack = false;
    this.hasAudioTrack = false;
    this.maxMetadataEntries = getMaxMetadataEntries(this.options);
    this.remainingAtoms = AtomToken.maxMp4StructureEntries;
    this.tracks.clear();
    this.mediaDataRanges = [];
    this.streamedChapters.clear();
    this.streamedChapterCount = undefined;
    this.neroChapters = [];
    this.neroChaptersComplete = false;
    this.quickTimeChapters = undefined;
    this.pictureBytesRead = 0;
    this.mediaDataTracks.reset();
    this.nextStreamedChapterOffset = undefined;
    this.trackDefaults.clear();
    this.movieHeader = undefined;
    this.pendingTags = [];
    this.metadataKeys = new WeakMap();

    this.skippedFragments = undefined;
    this.skippedTimingNeeded = false;
    this.fragmentsOnly = false;
    this.fragmentTracks.clear();
    // Visiting every movie fragment is the complete scan the duration option asks for, unless an estimate will do
    this.fragmentIndexUsable =
      (!this.options.duration || !!this.options.estimateDuration) &&
      this.tokenizer.fileInfo.size !== undefined &&
      supportsSeeking(this.tokenizer);

    await this.parseRootAtoms(this.tokenizer.fileInfo.size ?? Number.POSITIVE_INFINITY);
    await this.parseSkippedFragments();

    if (supportsSeeking(this.tokenizer)) {
      // Track references and sample tables may follow the media data in a trailing moov box.
      const tokenizer = this.tokenizer;
      const position = tokenizer.position;
      try {
        if (this.mediaDataRanges.length > 0) {
          await this.parseChapters(this.mediaDataRanges);
        }
        await this.readTrackPictures();
      } finally {
        tokenizer.setPosition(position);
      }
    }

    if (this.streamedChapterCount !== undefined && this.streamedChapters.size !== this.streamedChapterCount) {
      if (this.neroChapters.length === 0) {
        throw new Mp4ContentError('Chapter chunk exceeding media data bounds');
      }
      this.addWarning('Cannot read chapter track: Chapter chunk exceeding media data bounds');
    }

    // Post process metadata
    const formatList: string[] = [];
    this.tracks.forEach(track => {
      const trackFormats: string[] = [];

      // Sample descriptions are alternative encodings of one track, not separate tracks.
      for (const ssd of track.soundSampleDescription) {
        const encoderInfo = getEncoder(track, ssd);
        if (encoderInfo?.format) {
          trackFormats.push(encoderInfo.format);
        }
      }

      if (trackFormats.length >= 1) {
        formatList.push(trackFormats.join('/'));
      }
    });

    if (formatList.length > 0) {
      this.metadata.setFormat('codec', [...new Set(formatList)].join('+'));
    }

    const audioTracks = [...this.tracks.values()].filter(isAudioTrack);

    // Both audio and video use the same sample tables and fragment timing.
    for (const track of this.tracks.values()) {
      this.calculateTrackTiming(track);
    }

    for (const audioTrack of audioTracks) {
      const ssd = audioTrack.soundSampleDescription[0];
      this.metadata.setFormat('codecProfile', ssd.codecProfile);
      if (audioTracks.length > 1 && !(ssd.description && audioTrack.media.header)) {
        this.metadata.setFormat('sampleRate', undefined);
        this.metadata.setFormat('bitsPerSample', undefined);
        this.metadata.setFormat('numberOfChannels', undefined);
      }
      if (ssd.description && audioTrack.media.header) {
        this.metadata.setFormat('sampleRate', ssd.description.outputSampleRate ?? ssd.description.sampleRate);
        this.metadata.setFormat('bitsPerSample', ssd.description.sampleSize);
        this.metadata.setFormat('numberOfChannels', ssd.description.numAudioChannels);

        if (
          audioTrack.media.header.timeScale === 0 &&
          audioTrack.timeToSampleTable.length > 0 &&
          ssd.description.sampleRate > 0
        ) {
          const totalSampleSize = audioTrack.timeToSampleTable
            .map(ttstEntry => ttstEntry.count * ttstEntry.duration)
            .reduce((total, sampleSize) => total + sampleSize);
          audioTrack.duration = totalSampleSize / ssd.description.sampleRate;
        }
      }
      const encoderInfo = getEncoder(audioTrack, ssd);
      if (encoderInfo) {
        this.metadata.setFormat('lossless', encoderInfo.lossy === undefined ? undefined : !encoderInfo.lossy);
      } else if (audioTracks.length > 1) {
        this.metadata.setFormat('lossless', undefined);
      }
    }

    if (audioTracks.length >= 1) {
      const firstAudioTrack = audioTracks[0];
      const [ssd] = firstAudioTrack.soundSampleDescription;
      this.metadata.setFormat('audioCodec', getAudioCodec(firstAudioTrack, ssd));
      if (firstAudioTrack.duration) {
        this.metadata.setFormat('duration', firstAudioTrack.duration);
        if (firstAudioTrack.sizeInBytes) {
          this.metadata.setFormat('bitrate', (8 * firstAudioTrack.sizeInBytes) / firstAudioTrack.duration);
        }
      }
    }

    for (const track of this.tracks.values()) {
      this.metadata.addStreamInfo(this.getTrackInfo(track));
    }

    this.setTrackKinds();
    const movieDuration = this.getDuration(this.movieHeader);
    const endTimes = [...this.tracks.values()]
      .filter(track => isAudioTrack(track) || track.handler?.handlerType === 'vide')
      .map(track => track.endTime);
    // The movie header of a fragmented file covers only the samples in the movie box, not those in the fragments
    const fragmented = [...this.tracks.values()].some(track => track.fragmentStatistics);
    if (
      (movieDuration === undefined || fragmented) &&
      endTimes.length > 0 &&
      endTimes.every(endTime => endTime !== undefined)
    ) {
      this.metadata.setFormat(
        'containerDuration',
        endTimes.reduce((maximum, endTime) => Math.max(maximum, endTime), movieDuration ?? 0)
      );
    } else if (movieDuration !== undefined) {
      this.metadata.setFormat('containerDuration', movieDuration);
    }

    // A file plays from the start of its first track to the end of its last, after the edit lists:
    // the movie header can be shorter or longer.
    // The tracks of a fragmented file do not apply their edit list: it plays from its first fragment to its last.
    const presented = [...this.tracks.values()].map(track => ({
      presentation: this.presentation(track),
      audioOrVideo: isAudioTrack(track) || track.handler?.handlerType === 'vide'
    }));
    // A track without timing does not count, unless it is audio or video: then the container duration stands,
    // as it does when the edit list of any track is not understood
    const timed = presented.map(track => track.presentation).filter(presentation => !!presentation);
    if (
      !fragmented &&
      presented.some(track => track.audioOrVideo) &&
      presented.every(track => track.presentation !== null && (track.presentation || !track.audioOrVideo))
    ) {
      const start = Math.min(...timed.map(track => track.delay));
      this.metadata.playbackDuration = Math.max(...timed.map(track => track.delay + track.duration)) - start;
    } else if (fragmented && endTimes.length > 0) {
      // The fragments of a stream which is recorded or cut do not start at zero.
      // A track with samples in the movie box starts there, and so does a track whose timing is not known.
      const starts = [...this.tracks.values()].map(track => {
        const timeScale = track.media.header?.timeScale;
        const fragments = track.fragmentStatistics;
        return track.timeToSampleTable.length > 0 || !fragments?.timingComplete || !timeScale
          ? 0
          : (fragments.start ?? 0) / timeScale;
      });
      const start = Math.min(...starts);
      // The end of the last track: the movie header of a cut file can state more
      const end = Math.max(...endTimes.map(endTime => endTime ?? Number.NaN));
      if (start > 0 && end > start) {
        this.metadata.playbackDuration = end - start;
      }
    }

    // Assigned while parsing the chapter track: the reset at the start of this method does not narrow it
    const quickTimeChapters = this.quickTimeChapters as ITrackChapter[] | undefined;
    if (
      this.options.includeChapters &&
      this.neroChapters.length > 0 &&
      !quickTimeChapters?.some(chapter => chapter.title)
    ) {
      // Only the actual final entry can end at the file duration, not a limited or truncated list.
      const finalChapter = this.neroChapters[this.neroChapters.length - 1];
      const duration = this.metadata.format.containerDuration ?? this.metadata.format.duration;
      if (this.neroChaptersComplete && duration !== undefined) {
        const end = Math.round(duration * (finalChapter.timeScale ?? 1));
        if (Number.isSafeInteger(end) && end > finalChapter.start) {
          finalChapter.end = end;
        }
      }
      this.metadata.setFormat('chapters', this.neroChapters);
    } else if (quickTimeChapters) {
      // Set the sample offsets before publishing: an observer may copy the chapters during the event
      for (const chapter of quickTimeChapters) {
        const sampleOffset = this.chapterSampleOffset(
          chapter.start,
          chapter.timeScale,
          this.metadata.format.sampleRate
        );
        if (sampleOffset !== undefined) {
          chapter.sampleOffset = sampleOffset;
        }
      }
      this.metadata.setFormat('chapters', quickTimeChapters);
    }
  }

  /**
   * Read the boxes at the top level
   * @param remainingFileSize - Number of bytes to read, from the current position
   */
  private async parseRootAtoms(remainingFileSize: number): Promise<void> {
    while (remainingFileSize > 0) {
      let token: AtomToken.IAtomHeader;
      try {
        token = await this.tokenizer.peekToken(AtomToken.Header);
        if (token.name === '\0\0\0\0') {
          const errMsg = `Error at offset=${this.tokenizer.position}: box.id=0`;
          this.addWarning(errMsg);
          break;
        }
      } catch (error) {
        // The file may end where a box is expected; any other error, such as a failed read, is not of the file
        if (!(error instanceof EndOfStreamError)) {
          throw error;
        }
        this.addWarning(`Error at offset=${this.tokenizer.position}: ${error.message}`);
        break;
      }
      const atomsBeforeRoot = this.remainingAtoms;
      const rootAtom = await Atom.readAtom(
        this.tokenizer,
        (atom, remaining) => this.handleAtom(atom, remaining),
        null,
        remainingFileSize,
        () => this.reserveAtom(),
        token
      );
      // Release the root tree budget; each table is limited separately.
      this.remainingAtoms = atomsBeforeRoot;
      if (rootAtom.header.name === 'moov') {
        // The movie box holds all tracks: tell an observer which kinds there are, before the media data is passed
        this.setTrackKinds();
      }
      remainingFileSize = rootAtom.header.length === 0n ? 0 : remainingFileSize - Number(rootAtom.header.length);
      if (rootAtom.header.name === 'moof' && (await this.skipIndexedFragments())) {
        remainingFileSize = (this.tokenizer.fileInfo.size as number) - this.tokenizer.position;
      }
      // A keys box can follow its ilst. Keep wire order and resolve only within the owning meta box.
      const tags = this.pendingTags.map(tag => {
        let id = tag.id;
        if (tag.scope && isKeyIndex(id)) {
          const index = getKeyIndex(id);
          const key = this.metadataKeys.get(tag.scope)?.[index - 1];
          if (key !== undefined) {
            id = key;
          } else {
            this.addWarning(`Unresolved MP4 metadata key index ${index}`);
          }
        }
        return { ...tag, id };
      });
      const singleAudioTrack =
        tags.some(tag => tag.track) && [...this.tracks.values()].filter(isAudioTrack).length === 1;
      const movieTagIds = new Set(tags.filter(tag => !tag.track).map(tag => tag.id));
      // The items of a metadata box take precedence over user data text: add that text first, the last value is kept
      const movieItemIds = new Set(tags.filter(tag => !tag.track && !tag.userData).map(tag => tag.id));
      const userDataTags = tags.filter(tag => tag.userData && !movieItemIds.has(tag.id));
      for (const tag of [...userDataTags, ...tags.filter(tag => !tag.userData)]) {
        if (tag.track) {
          // The tag of a track is kept with that track
          this.metadata.reserveTagValue(tag.value);
          tag.track.tags.push({ id: tag.id, value: tag.value });
          // It is a tag of the file as well when that is the only audio track, unless the movie holds that tag
          if (!singleAudioTrack || !isAudioTrack(tag.track) || movieTagIds.has(tag.id)) {
            continue;
          }
        }
        await this.metadata.addTag(tagFormat, tag.id, tag.value);
      }
      this.pendingTags = [];
      this.metadataKeys = new WeakMap();
    }
  }

  /**
   * Use the fragment random access index (mfra), at the end of the file, to skip movie fragments.
   * Called after a movie fragment: the first fragment of each track gives the start of its timing.
   * Continues at the last indexed fragment, which is at or before the last fragment of each indexed track.
   * @returns true if fragments are skipped
   */
  private async skipIndexedFragments(): Promise<boolean> {
    const tokenizer = this.tokenizer;
    const size = tokenizer.fileInfo.size;
    if (!this.fragmentIndexUsable || size === undefined || !supportsSeeking(tokenizer)) {
      return false;
    }
    const tracks = [...this.tracks.values()];
    if (this.options.includeChapters && tracks.some(track => track.chapterList?.length)) {
      // The samples of a chapter track are read from the media data
      this.fragmentIndexUsable = false;
      return false;
    }
    if (
      [...this.trackDefaults.keys()].some(trackId => !this.tracks.get(trackId)?.fragmentStatistics) ||
      // A track without samples in the movie box has them in fragments, also without defaults (trex)
      tracks.some(track => track.sampleCount === 0 && !track.fragmentStatistics)
    ) {
      return false; // Wait for the first fragment of each track
    }
    this.fragmentIndexUsable = false;
    const position = tokenizer.position;
    let target: number | undefined;
    try {
      target = await this.readLastIndexedFragmentOffset(position, size);
    } finally {
      tokenizer.setPosition(target ?? position);
    }
    if (target === undefined) {
      return false;
    }
    this.skippedFragments = { offset: position, end: target };
    this.statisticsBeforeSkipping = new Map(
      tracks.flatMap(track =>
        track.fragmentStatistics ? [[track.header.trackId, { ...track.fragmentStatistics }]] : []
      )
    );
    this.fragmentTracks.clear();
    return true;
  }

  /**
   * @param position - Offset after the movie fragments read
   * @param size - File size
   * @returns Offset of the last movie fragment each indexed track has an entry for, if beyond the given position
   */
  private async readLastIndexedFragmentOffset(position: number, size: number): Promise<number | undefined> {
    const tokenizer = this.tokenizer as ITokenizer & Pick<IRandomAccessTokenizer, 'setPosition'>;
    const headerLength = AtomToken.Header.len;
    // The movie fragment random access offset box (mfro) is the last box of the file, and gives the size of mfra
    const offsetBoxLength = 16;
    if (size - position < headerLength + offsetBoxLength) {
      return;
    }
    const buffer = new Uint8Array(24);
    const read = async (offset: number, length: number): Promise<boolean> => {
      tokenizer.setPosition(offset);
      return (await tokenizer.readBuffer(buffer, { length, mayBeLess: true })) === length;
    };
    const boxName = () => textDecode(buffer.subarray(4, 8), 'latin1');

    if (
      !(await read(size - offsetBoxLength, offsetBoxLength)) ||
      Token.UINT32_BE.get(buffer, 0) !== offsetBoxLength ||
      boxName() !== 'mfro'
    ) {
      return;
    }
    const indexOffset = size - Token.UINT32_BE.get(buffer, 12);
    const indexEnd = size - offsetBoxLength;
    if (
      indexOffset < position ||
      indexOffset + headerLength > indexEnd ||
      !(await read(indexOffset, headerLength)) ||
      Token.UINT32_BE.get(buffer, 0) !== size - indexOffset ||
      boxName() !== 'mfra'
    ) {
      return;
    }

    let target: number | undefined;
    let offset = indexOffset + headerLength;
    // One track fragment random access box (tfra) per indexed track
    for (let remainingBoxes = this.tracks.size + 1; offset + headerLength <= indexEnd; --remainingBoxes) {
      if (remainingBoxes === 0 || !(await read(offset, headerLength))) {
        return;
      }
      const length = Token.UINT32_BE.get(buffer, 0);
      if (length < headerLength || offset + length > indexEnd) {
        return;
      }
      if (boxName() === 'tfra') {
        const entriesOffset = offset + headerLength + 16;
        if (entriesOffset > offset + length || !(await read(offset + headerLength, 16))) {
          return;
        }
        const wide = buffer[0] === 1;
        const lengthSizes = Token.UINT32_BE.get(buffer, 8);
        const entryCount = Token.UINT32_BE.get(buffer, 12);
        // Time and moof offset, followed by the numbers of the traf, the trun and the sample
        const entryLength =
          (wide ? 16 : 8) + ((lengthSizes >> 4) & 3) + ((lengthSizes >> 2) & 3) + (lengthSizes & 3) + 3;
        if (entryCount > 0) {
          const lastEntry = entriesOffset + (entryCount - 1) * entryLength;
          if (lastEntry + entryLength > offset + length || !(await read(lastEntry, wide ? 16 : 8))) {
            return;
          }
          const fragmentOffset = wide ? Number(Token.UINT64_BE.get(buffer, 8)) : Token.UINT32_BE.get(buffer, 4);
          target = Math.min(target ?? fragmentOffset, fragmentOffset);
        }
      }
      offset += length;
    }
    if (
      target === undefined ||
      target <= position ||
      target + headerLength > indexOffset ||
      !(await read(target, headerLength)) ||
      boxName() !== 'moof' ||
      Token.UINT32_BE.get(buffer, 0) < headerLength ||
      target + Token.UINT32_BE.get(buffer, 0) > indexOffset ||
      !(await read(position, headerLength))
    ) {
      return;
    }
    // No fragment to skip, if the next box ends at the indexed fragment; the fragment cannot be within that box
    const nextBoxLength = Token.UINT32_BE.get(buffer, 0);
    return nextBoxLength >= headerLength && nextBoxLength < target - position ? target : undefined;
  }

  /**
   * Read every movie fragment after all, if the durations do not follow from the fragments read
   */
  private async parseSkippedFragments(): Promise<void> {
    const skipped = this.skippedFragments;
    const tokenizer = this.tokenizer;
    if (!skipped || !supportsSeeking(tokenizer)) {
      return;
    }
    const before = this.statisticsBeforeSkipping;
    if (
      !this.skippedTimingNeeded &&
      before.size === this.fragmentTracks.size &&
      [...before.keys()].every(trackId => this.fragmentTracks.has(trackId))
    ) {
      return; // Each track starts before and ends after the skipped fragments
    }
    // Read the fragments in the order of the file, as a fragment may continue the timing of the one before
    for (const track of this.tracks.values()) {
      track.fragmentStatistics = before.get(track.header.trackId);
    }
    this.skippedFragments = undefined;
    const end = tokenizer.position;
    tokenizer.setPosition(skipped.offset);
    try {
      await this.parseRootAtoms(skipped.end - skipped.offset);
      // The other boxes after the skipped fragments are already handled
      this.fragmentsOnly = true;
      tokenizer.setPosition(skipped.end);
      await this.parseRootAtoms(end - skipped.end);
      // Either replay pass can append earlier media ranges after those from the end of the file.
      this.mediaDataRanges.sort((a, b) => a.offset - b.offset);
    } finally {
      this.fragmentsOnly = false;
      tokenizer.setPosition(end);
    }
  }

  private setTrackKinds(): void {
    this.metadata.setFormat('hasAudio', this.hasAudioTrack || [...this.tracks.values()].some(isAudioTrack));
    this.metadata.setFormat('hasVideo', this.hasVideoTrack);
  }

  public async handleAtom(atom: Atom, remaining: number): Promise<void> {
    if (this.fragmentsOnly && !atom.atomPath.startsWith('moof')) {
      await this.tokenizer.ignore(remaining);
      return;
    }
    if (atom.header.name === 'keys' && atom.parent?.header.name === 'meta') {
      return this.parseMetadataKeys(atom.parent, remaining);
    }
    if (atom.parent) {
      switch (atom.parent.header.name) {
        case 'ilst':
        case '<id>':
          return this.parseMetadataItemData(atom);
        case 'udta':
          // '©com' is the composer in user data, but a comment as metadata item: it is not read
          if (/^moov\.udta\.©(?!com)/.test(atom.atomPath)) {
            return this.parseUserDataText(atom.header.name, remaining);
          }
          break;
        case 'moov':
          switch (atom.header.name) {
            case 'trak':
              return this.parseTrackBox(atom);
            case 'udta':
              return this.parseTrackBox(atom);
          }
          break;
        case 'moof':
          switch (atom.header.name) {
            case 'traf':
              return this.parseTrackFragmentBox(atom);
          }
      }
    }

    // Track-specific boxes are handled by parseTrackBox's local track context.
    // An orphan box must not modify whichever track happened to be registered last.
    if (['chap', 'stsd', 'stsz'].includes(atom.header.name)) {
      this.validatePayloadLength(remaining);
      // Retain structural validation of sample tables, including malformed-entry rejection.
      if (atom.header.name === 'stsd') {
        await this.readToken(new AtomToken.StsdAtom(remaining, AtomToken.maxMp4StructureEntries));
      } else if (atom.header.name === 'stsz') {
        await this.readToken(new AtomToken.StszAtom(remaining));
      } else {
        await this.tokenizer.ignore(remaining);
      }
      this.addWarning(`Ignoring track-specific atom ${atom.atomPath} outside a track`);
      return;
    }

    if (this.atomParsers[atom.header.name]) {
      if (atom.header.name !== 'mdat') {
        this.validatePayloadLength(remaining);
      }
      return this.atomParsers[atom.header.name](remaining);
    }
    await this.tokenizer.ignore(remaining);
  }

  private reserveAtom(): void {
    if (this.remainingAtoms === 0) {
      throw new Mp4ContentError('MP4 atom count exceeds entry limit');
    }
    --this.remainingAtoms;
  }

  private assertRetainedEntryCapacity(
    count: number,
    collection: string,
    limit = AtomToken.maxMp4StructureEntries
  ): void {
    if (count >= limit) {
      throw new Mp4ContentError(`${collection} count exceeds entry limit ${limit}`);
    }
  }

  private async addTag(id: string, value: AnyTagValue, scope?: Atom): Promise<void> {
    this.assertRetainedEntryCapacity(this.pendingTags.length, 'MP4 metadata value', this.maxMetadataEntries);
    this.pendingTags.push({ id, value, scope, track: this.tagTrack });
  }

  private async parseMetadataKeys(scope: Atom, length: number): Promise<void> {
    if (length < 8) {
      throw new Mp4ContentError('Truncated metadata keys header');
    }
    const data = await this.readToken(new Token.Uint8ArrayType(length));
    if (Token.UINT32_BE.get(data, 0) !== 0) {
      throw new Mp4ContentError('Unsupported metadata keys version or flags');
    }
    const count = Token.UINT32_BE.get(data, 4);
    if (count > this.maxMetadataEntries || count > Math.floor((length - 8) / 8)) {
      throw new Mp4ContentError('Metadata keys count exceeds entry limit or payload bounds');
    }
    const keys: string[] = [];
    let offset = 8;
    for (let index = 0; index < count; ++index) {
      if (offset + 8 > length) {
        throw new Mp4ContentError('Truncated metadata key entry');
      }
      const size = Token.UINT32_BE.get(data, offset);
      if (size < 8 || size > length - offset) {
        throw new Mp4ContentError('Invalid metadata key entry size');
      }
      const namespace = new Token.StringType(4, 'latin1').get(data, offset + 4);
      keys.push(`${namespace}:${textDecode(data.subarray(offset + 8, offset + size))}`);
      offset += size;
    }
    if (offset !== length) {
      throw new Mp4ContentError('Unexpected bytes after metadata keys');
    }
    if (this.metadataKeys.has(scope)) {
      this.addWarning('Duplicate MP4 metadata keys table; keeping the first table');
    } else {
      this.metadataKeys.set(scope, keys);
    }
  }

  /** Readable key of a metadata item: an index is replaced by its key, unless the keys box is not read yet */
  private describeKey(tagKey: string, scope?: Atom | null): string {
    if (!scope || !isKeyIndex(tagKey)) {
      return tagKey;
    }
    const index = getKeyIndex(tagKey);
    return this.metadataKeys.get(scope)?.[index - 1] ?? `index ${index}`;
  }

  private addWarning(message: string) {
    this.metadata.addWarning(message);
  }

  /**
   * Parse user data text of the movie, which is a tag that starts with '©'
   * Ref: https://developer.apple.com/documentation/quicktime-file-format/user_data_atoms
   */
  private async parseUserDataText(id: string, length: number): Promise<void> {
    this.validatePayloadLength(length);
    const text = readUserDataText(await this.readToken(new Token.Uint8ArrayType(length)));
    if (text === undefined) {
      this.addWarning(`Invalid user data text: ${id}`);
    } else if (text.length > 0) {
      this.assertRetainedEntryCapacity(this.pendingTags.length, 'MP4 metadata value', this.maxMetadataEntries);
      this.pendingTags.push({ id, value: text, userData: true });
    }
  }

  /**
   * Parse data of Meta-item-list-atom (item of 'ilst' atom)
   * @param metaAtom
   * Ref: https://developer.apple.com/library/content/documentation/QuickTime/QTFF/Metadata/Metadata.html#//apple_ref/doc/uid/TP40000939-CH1-SW8
   */
  private parseMetadataItemData(metaAtom: Atom): Promise<void> {
    let tagKey = metaAtom.header.name;
    let scope = metaAtom.parent;
    while (scope && scope.header.name !== 'meta') {
      scope = scope.parent;
    }
    const indexed = scope !== null && isKeyIndex(tagKey);

    return metaAtom.readAtoms(
      this.tokenizer,
      async child => {
        const payLoadLength = child.getPayloadLength();
        switch (child.header.name) {
          case 'data': // value atom
            return this.parseValueAtom(tagKey, child, scope ?? undefined);

          case 'name': // name atom (optional)
          case 'mean':
          case 'rate': {
            const name = await this.readToken<AtomToken.INameAtom>(new AtomToken.NameAtom(payLoadLength));
            if (!indexed) {
              tagKey += `:${name.name}`;
            }
            break;
          }

          default: {
            const uint8Array = await this.readToken<Uint8Array>(new Token.Uint8ArrayType(payLoadLength));
            this.addWarning(
              `Unsupported meta-item: ${this.describeKey(tagKey, scope)}[${child.header.name}] => value=${uint8ArrayToHex(uint8Array)} ascii=${textDecode(uint8Array, 'ascii')}`
            );
          }
        }
      },
      metaAtom.getPayloadLength()
    );
  }

  private async parseValueAtom(tagKey: string, metaAtom: Atom, scope?: Atom): Promise<void> {
    const length = metaAtom.getPayloadLength();
    if (length < AtomToken.DataAtomHeader.len) {
      throw new Mp4ContentError('Truncated data atom header');
    }
    const header = await this.readToken(AtomToken.DataAtomHeader);
    if (header.type.set !== 0) {
      throw new Mp4ContentError(`Unsupported type-set != 0: ${header.type.set}`);
    }
    const bodyLength = length - AtomToken.DataAtomHeader.len;
    const isCover = header.type.type === 13 || header.type.type === 14 || (header.type.type === 0 && tagKey === 'covr');
    if (this.options.skipCovers && isCover) {
      const body = createTokenizerView(this.tokenizer, bodyLength);
      try {
        await body.consumeRemainder();
      } finally {
        await body.close();
      }
      return;
    }
    // Preserve the complete value's allocation policy when buffering its body.
    this.validatePayloadLength(length);
    const dataAtom = { ...header, value: await this.readToken(new Token.Uint8ArrayType(bodyLength)) };

    // Use well-known-type table
    // Ref: https://developer.apple.com/library/content/documentation/QuickTime/QTFF/Metadata/Metadata.html#//apple_ref/doc/uid/TP40000939-CH1-SW35
    switch (dataAtom.type.type) {
      case 0: // reserved: Reserved for use where no type needs to be indicated
        switch (tagKey) {
          case 'covr': {
            const format = detectImageType(dataAtom.value);
            if (format) {
              await this.addTag(tagKey, { format, data: Uint8Array.from(dataAtom.value) }, scope);
            } else if (bodyLength > 0) {
              this.addWarning('Ignoring cover art with an unknown image format');
            }
            break;
          }

          case 'trkn':
          case 'disk': {
            // 16-bit number and total, the value may end after the number
            const { value } = dataAtom;
            if (value.length >= 4) {
              const num = Token.UINT16_BE.get(value, 2);
              const tag = value.length >= 6 ? `${num}/${Token.UINT16_BE.get(value, 4)}` : `${num}`;
              await this.addTag(tagKey, tag, scope);
            }
            break;
          }

          case 'gnre': {
            const genreInt = Token.UINT8.get(dataAtom.value, 1);
            const genreStr = Genres[genreInt - 1];
            // console.log("  %s[data] = %s", tagKey, genreStr);
            await this.addTag(tagKey, genreStr, scope);
            break;
          }

          case 'rate': {
            const rate = textDecode(dataAtom.value, 'ascii');
            await this.addTag(tagKey, rate, scope);
            break;
          }

          default: // binary data, kept as native tag only
            await this.addTag(tagKey, Uint8Array.from(dataAtom.value), scope);
        }
        break;

      case 1: // UTF-8: Without any count or NULL terminator
      case 18: // Unknown: Found in m4b in combination with a '©gen' tag
        await this.addTag(tagKey, textDecode(dataAtom.value), scope);
        break;

      case 2: {
        // UTF-16BE, a value which starts with a little endian byte order mark is read as such
        const text = dataAtom.value.subarray(0, bodyLength - (bodyLength % 2));
        const littleEndian = text[0] === 0xff && text[1] === 0xfe;
        const value = littleEndian ? textDecode(text, 'utf-16le') : decodeString(text, 'utf-16be');
        await this.addTag(tagKey, value, scope);
        break;
      }

      case 13: // JPEG
        await this.addTag(
          tagKey,
          {
            format: 'image/jpeg',
            data: Uint8Array.from(dataAtom.value)
          },
          scope
        );
        break;

      case 14: // PNG
        await this.addTag(
          tagKey,
          {
            format: 'image/png',
            data: Uint8Array.from(dataAtom.value)
          },
          scope
        );
        break;

      case 21: // BE Signed Integer
        await this.addTag(tagKey, MP4Parser.read_BE_Integer(dataAtom.value, true), scope);
        break;

      case 22: // BE Unsigned Integer
        await this.addTag(tagKey, MP4Parser.read_BE_Integer(dataAtom.value, false), scope);
        break;

      case 23: // BE Float32
      case 24: {
        // BE Float64
        const token = dataAtom.type.type === 23 ? Token.Float32_BE : Token.Float64_BE;
        if (bodyLength < token.len) {
          this.addWarning(`atom key=${this.describeKey(tagKey, scope)}, has a truncated floating point value`);
        } else {
          await this.addTag(tagKey, token.get(dataAtom.value, 0), scope);
        }
        break;
      }

      case 65: // An 8-bit signed integer
        await this.addTag(tagKey, Token.INT8.get(dataAtom.value, 0), scope);
        break;

      case 66: // A big-endian 16-bit signed integer
        await this.addTag(tagKey, Token.INT16_BE.get(dataAtom.value, 0), scope);
        break;

      case 67: // A big-endian 32-bit signed integer
        await this.addTag(tagKey, Token.INT32_BE.get(dataAtom.value, 0), scope);
        break;

      default:
        this.addWarning(
          `atom key=${this.describeKey(tagKey, scope)}, has unknown well-known-type (data-type): ${dataAtom.type.type}`
        );
    }
  }

  private getDuration(header?: AtomToken.IAtomMxhd): number | undefined {
    if (
      header &&
      header.timeScale > 0 &&
      header.duration > 0 &&
      header.duration !== 0xffffffff &&
      header.duration !== Number(0xffffffffffffffffn)
    ) {
      return header.duration / header.timeScale;
    }
    return undefined;
  }

  private calculateTrackTiming(track: ITrackDescription): void {
    const descriptions = track.soundSampleDescription;
    // With several sample descriptions, each chunk selects its own: the size of the samples is kept
    const packet = descriptions?.length === 1 ? descriptions[0].packet : undefined;
    if (packet && track.sampleSize === 1 && track.sizeInBytes !== undefined) {
      // QuickTime counts each audio sample of such a track as a sample of one byte: the packets give the size
      track.sizeInBytes = Math.floor(track.sampleCount / packet.samples) * packet.bytes;
    }
    const timeScale = track.media.header?.timeScale;
    track.duration = this.getDuration(track.media.header);
    track.endTime = track.duration;
    let sampleCount = track.timeToSampleTable.reduce((sum, entry) => sum + entry.count, 0);
    let timeUnits = track.timeToSampleTable.reduce((sum, entry) => sum + entry.count * entry.duration, 0);
    const fragments = track.fragmentStatistics;
    if (fragments) {
      const size = (track.sizeInBytes ?? 0) + fragments.size;
      const sizesComplete =
        (track.sampleCount === 0 || track.sizeInBytes !== undefined) &&
        fragments.sizesComplete &&
        !this.skippedFragments;
      // The samples of skipped fragments are not counted
      sampleCount = this.skippedFragments ? 0 : sampleCount + fragments.sampleCount;
      if (sizesComplete && Number.isSafeInteger(size)) {
        track.sizeInBytes = size;
      } else {
        track.sizeInBytes = undefined;
      }
      if (
        fragments.timingComplete &&
        timeScale &&
        fragments.start !== undefined &&
        Number.isSafeInteger(fragments.end)
      ) {
        timeUnits += fragments.end - fragments.start;
        track.duration = Math.max(track.duration ?? 0, timeUnits / timeScale);
        track.endTime = Math.max(fragments.end / timeScale, track.duration);
      } else {
        timeUnits = 0;
      }
    } else if (track.duration === undefined && timeScale && timeUnits > 0) {
      track.duration = timeUnits / timeScale;
      track.endTime = track.duration;
    }
    if (timeScale && timeUnits > 0 && sampleCount > 0 && Number.isSafeInteger(sampleCount)) {
      track.frameRate = (sampleCount * timeScale) / timeUnits;
    }
    if (
      track.duration === undefined &&
      this.movieHeader &&
      track.header.duration > 0 &&
      track.header.duration !== 0xffffffff &&
      track.header.duration !== Number(0xffffffffffffffffn) &&
      this.movieHeader.timeScale > 0
    ) {
      track.duration = track.header.duration / this.movieHeader.timeScale;
      track.endTime = track.duration;
    }
    // An edit list can select a part of the media, such as a trimmed start or the samples behind the encoder delay
    if (track.chapterEdits && this.movieHeader && track.duration !== undefined && !fragments) {
      const presented = editedDuration(track.chapterEdits, this.movieHeader.timeScale);
      if (presented !== undefined && presented < track.duration) {
        track.presentedDuration = presented;
      }
    }
  }

  /**
   * When a track starts and how long it is presented, in seconds, after its edit list.
   * @returns undefined for a track without timing, and null when its edit list is not understood:
   * too long to be evaluated, not at the normal rate, with an empty edit after the media,
   * or presenting more than the media holds
   */
  private presentation(track: ITrackDescription): { delay: number; duration: number } | null | undefined {
    if (track.duration === undefined) {
      return track.chapterEdits === undefined ? undefined : null;
    }
    if (track.chapterEdits === undefined) {
      return { delay: 0, duration: track.duration };
    }
    const movieScale = this.movieHeader?.timeScale;
    if (!track.chapterEdits || !movieScale) {
      return null;
    }
    const delay = editedDelay(track.chapterEdits, movieScale);
    const edited = editedDuration(track.chapterEdits, movieScale);
    // The edits are in the time scale of the movie: allow for a tick of rounding
    if (delay === undefined || edited === undefined || edited > track.duration + 1 / movieScale) {
      return null;
    }
    return { delay, duration: Math.min(edited, track.duration) };
  }

  private aggregateFragment(
    track: ITrackDescription,
    header: AtomToken.ITrackFragmentHeaderBox,
    run: AtomToken.ITrackRunBox,
    decodeTime?: number
  ): void {
    if (run.sampleCount === 0) {
      return;
    }
    const defaults = this.trackDefaults.get(track.header.trackId);
    const fragments = (track.fragmentStatistics ??= {
      cursor: track.timeToSampleTable.reduce((sum, entry) => sum + entry.count * entry.duration, 0),
      end: 0,
      sampleCount: 0,
      size: 0,
      timingComplete: true,
      sizesComplete: true
    });
    fragments.cursor = decodeTime ?? fragments.cursor;
    fragments.start = fragments.start === undefined ? fragments.cursor : Math.min(fragments.start, fragments.cursor);
    const defaultDuration = header.defaultSampleDuration ?? defaults?.duration;
    const defaultSize = header.defaultSampleSize ?? defaults?.size;
    if (run.flags.sampleDurationPresent) {
      fragments.cursor += run.duration;
      fragments.timingComplete &&= run.timingComplete;
    } else if (defaultDuration !== undefined && defaultDuration > 0) {
      fragments.cursor += defaultDuration * run.sampleCount;
    } else {
      fragments.timingComplete = false;
    }
    if (run.flags.sampleSizePresent) {
      fragments.size += run.size;
    } else if (defaultSize !== undefined) {
      fragments.size += defaultSize * run.sampleCount;
    } else {
      fragments.sizesComplete = false;
    }
    fragments.sampleCount += run.sampleCount;
    fragments.end = Math.max(fragments.end, fragments.cursor);
  }

  private getTrackInfo(track: ITrackDescription): ITrackInfo {
    const info: ITrackInfo = {
      id: track.header.trackId,
      flagEnabled: (track.header.flags & 1) !== 0
    };
    switch (track.handler?.handlerType) {
      case 'soun':
      case 'audi':
        info.type = TrackType.audio;
        break;
      case 'vide':
        info.type = TrackType.video;
        break;
      case 'text':
      case 'sbtl':
      case 'subt':
      case 'clcp':
        info.type = TrackType.subtitle;
        break;
      case 'meta':
      case 'mdta':
        info.type = TrackType.metadata;
        break;
      default:
        if (isAudioTrack(track)) {
          info.type = TrackType.audio;
        }
    }

    const mediaHeader = track.media.header;
    if (mediaHeader) {
      if (mediaHeader.timeScale > 0) {
        info.timeBase = { numerator: 1, denominator: mediaHeader.timeScale };
      }
      // ISO BMFF stores three lowercase letters in three 5-bit fields.
      const letters = [10, 5, 0].map(shift => (mediaHeader.language >> shift) & 0x1f);
      if (letters.every(letter => letter >= 1 && letter <= 26)) {
        info.language = String.fromCharCode(...letters.map(letter => letter + 0x60));
      }
    }
    if (track.tags.length > 0) {
      info.tags = track.tags;
      this.metadata.addTrackTags(info, tagFormat, track.tags);
      applyTrackTags(info, track.tags, id => trackTagProperties[id.toLowerCase()]);
    }
    if (track.duration !== undefined) {
      info.duration = track.presentedDuration ?? track.duration;
    }
    // The bitrate is that of all samples of the track, also of those which an edit list leaves out
    const size = track.sizeInBytes;
    if (size !== undefined && track.duration && track.duration > 0) {
      info.bitrate = (8 * size) / track.duration;
    }

    const ssd = track.soundSampleDescription[0];
    const description = track.sampleDescriptions?.[0]?.description;
    if (ssd) {
      const encoder = getEncoder(track, ssd);
      const name =
        info.type === TrackType.video
          ? this.readVideoCodec(ssd, description)
          : // A track with the handler `text` holds chapter titles, or text of QuickTime: FFmpeg has no name for it
            info.type === TrackType.subtitle && track.handler?.handlerType !== 'text'
            ? subtitleCodecs[ssd.dataFormat]
            : undefined;
      info.codec = name ? { name, id: ssd.dataFormat } : getAudioCodec(track, ssd);
      info.codecId = ssd.dataFormat;
      // Not part of format.codec, which names the audio
      const videoCodecName =
        info.type === TrackType.video && ['jpeg', 'png ', 'mp4v'].includes(ssd.dataFormat) && name
          ? legacyVideoCodecNames[name]
          : undefined;
      info.codecName = encoder?.format ?? videoCodecName ?? `<${ssd.dataFormat}>`;
      if (info.type === TrackType.audio) {
        if (encoder?.lossy !== undefined) {
          info.lossless = !encoder.lossy;
        }
        if (ssd.description) {
          info.audio = {};
          if (ssd.description.sampleRate > 0) {
            info.audio.samplingFrequency = ssd.description.sampleRate;
          }
          if (ssd.description.outputSampleRate) {
            info.audio.outputSamplingFrequency = ssd.description.outputSampleRate;
          }
          if (ssd.description.numAudioChannels > 0) {
            info.audio.channels = ssd.description.numAudioChannels;
          }
          if (ssd.description.sampleSize && ssd.description.sampleSize > 0) {
            info.audio.bitDepth = ssd.description.sampleSize;
          }
        }
      }
    }
    if (info.type === TrackType.video) {
      info.video = {};
      if (track.sphericalXml) {
        info.video.sphericalXml = track.sphericalXml;
      }
      if (track.picture) {
        info.video.picture = track.picture;
      }
      if (track.frameRate !== undefined) {
        info.video.frameRate = track.frameRate;
      }
      if (track.header.displayWidth && track.header.displayHeight) {
        info.video.displayWidth = track.header.displayWidth;
        info.video.displayHeight = track.header.displayHeight;
      }
      if (track.header.rotation) {
        info.video.rotation = track.header.rotation;
      }
    }
    if (info.video && description) {
      this.readSphericalVideo(info.video, description);
    }
    // A VisualSampleEntry has width and height 16 bytes after the SampleEntry base.
    if (info.video && description && description.length >= 20) {
      const pixelWidth = Token.UINT16_BE.get(description, 16);
      const pixelHeight = Token.UINT16_BE.get(description, 18);
      if (pixelWidth > 0 && pixelHeight > 0) {
        info.video.pixelWidth = pixelWidth;
        info.video.pixelHeight = pixelHeight;
      }
    }
    return info;
  }

  private async parseTrackBox(trakBox: Atom): Promise<void> {
    // The handler and header can occur in any order; resolve them after parsing the track.
    const track: Omit<ITrackDescription, 'header'> & { header?: AtomToken.ITrackHeaderAtom } = {
      media: {},
      tags: [],
      soundSampleDescription: [],
      chunkOffsetTable: [],
      sampleSize: 0,
      sampleCount: 0,
      sampleSizeTable: [],
      sampleToChunkTable: [],
      timeToSampleTable: []
    };
    this.tagTrack = trakBox.header.name === 'trak' ? track : undefined;

    await trakBox.readAtoms(
      this.tokenizer,
      async child => {
        const payLoadLength = child.getPayloadLength();
        if (child.atomPath === 'moov.trak.uuid' && payLoadLength > 16) {
          const uuid = await this.readToken(new Token.Uint8ArrayType(16));
          const length = payLoadLength - uuid.length;
          if (uint8ArrayToHex(uuid) === sphericalVideoUuid) {
            track.sphericalXml = await this.readToken(new Token.StringType(length, 'utf-8'));
            this.metadata.reserveTagValue(track.sphericalXml);
          } else {
            await this.tokenizer.ignore(length);
          }
          return;
        }
        switch (child.header.name) {
          case 'chap': {
            const chap = await this.readToken(
              new ChapterTrackReferenceBox(payLoadLength, AtomToken.maxMp4StructureEntries)
            );

            track.chapterList = chap;
            break;
          }

          case 'tkhd': // TrackHeaderBox
            track.header = await this.readToken(new AtomToken.TrackHeaderAtom(payLoadLength));
            break;

          case 'edts': {
            if (child.parent !== trakBox || child.parent.header.name !== 'trak') {
              // An ilst item named edts is metadata, not a track edit container.
              await this.handleAtom(child, payLoadLength);
              break;
            }
            // The outer edts boundary has already been validated by Atom.readAtom.
            // Retain only bounded edits; unrelated track edits must not
            // prevent chapter recovery when their internal headers are unreadable.
            {
              const end = this.tokenizer.position + payLoadLength;
              try {
                await child.readAtoms(
                  this.tokenizer,
                  async edit => {
                    const length = edit.getPayloadLength();
                    if (edit.header.name === 'elst' && edit.parent === child) {
                      if (length <= 48 && track.chapterEdits === undefined) {
                        track.chapterEdits = await this.readToken(new Token.Uint8ArrayType(length));
                        return;
                      }
                      track.chapterEdits = null;
                    }
                    await this.tokenizer.ignore(length);
                  },
                  payLoadLength
                );
              } catch (error) {
                if (!(error instanceof Mp4ContentError) || this.tokenizer.position > end) {
                  throw error;
                }
                track.chapterEdits = null;
                await this.tokenizer.ignore(end - this.tokenizer.position);
              }
            }
            break;
          }

          case 'hdlr': // Media handler; metadata and data handlers do not identify the track type.
            // QuickTime File Format, Media atom: Handler reference atom ('hdlr').
            // https://developer.apple.com/documentation/quicktime-file-format/media_atom/handler_reference_atom
            if (child.parent?.header.name !== 'mdia' || child.parent.parent !== trakBox) {
              await this.tokenizer.ignore(payLoadLength);
              break;
            }
            track.handler = await this.readToken(new AtomToken.HandlerBox(payLoadLength));

            if (track.handler.handlerType === 'audi' || track.handler.handlerType === 'soun') {
              this.hasAudioTrack = true;
            } else if (track.handler.handlerType === 'vide') {
              this.hasVideoTrack = true;
            }
            break;

          case 'mdhd': {
            // Parse media header (mdhd) box
            const mdhd_data = await this.readToken(new AtomToken.MdhdAtom(payLoadLength));
            track.media.header = mdhd_data;
            break;
          }

          case 'stco':
          case 'co64': {
            // Pictures use only the first offset. Keep checking every 64-bit offset for safe integer range.
            const token =
              child.header.name === 'co64'
                ? new AtomToken.Co64Atom(payLoadLength, AtomToken.maxMp4StructureEntries)
                : new AtomToken.StcoAtom(
                    payLoadLength,
                    AtomToken.maxMp4StructureEntries,
                    this.options.includeChapters ? undefined : 1
                  );
            const stco = await this.readToken(token);

            track.chunkOffsetTable = stco.entries; // remember chunk offsets
            break;
          }

          case 'stsc': {
            // Only chapter extraction needs the sample-to-chunk runs.
            const stsc = await this.readToken(
              new AtomToken.StscAtom(
                payLoadLength,
                AtomToken.maxMp4StructureEntries,
                this.options.includeChapters ? undefined : 0
              )
            );

            track.sampleToChunkTable = stsc.entries;
            break;
          }

          case 'stsd': {
            // sample description box
            const stsd = await this.readToken(new AtomToken.StsdAtom(payLoadLength, AtomToken.maxMp4StructureEntries));

            track.sampleDescriptions = stsd.table;
            track.soundSampleDescription = stsd.table.map(dfEntry =>
              this.parseSoundSampleDescription(dfEntry, stsd.header.version)
            );
            break;
          }

          case 'stts': {
            // time-to-sample table
            const stts = await this.readToken(new AtomToken.SttsAtom(payLoadLength, AtomToken.maxMp4StructureEntries));

            track.timeToSampleTable = stts.entries;
            break;
          }

          case 'stsz': {
            // References and handlers may appear later; retain a bounded chapter prefix for any track,
            // or the first size, which is that of the picture.
            const stsz = await this.readToken(
              new AtomToken.StszAtom(payLoadLength, this.options.includeChapters ? this.maxChapterCount : 1)
            );
            track.sampleSize = stsz.sampleSize;
            track.sampleCount = stsz.numberOfEntries;
            track.sampleSizeTable = stsz.entries;
            track.sizeInBytes = stsz.totalSize;
            break;
          }

          case 'dinf':
          case 'vmhd':
          case 'smhd':
            await this.tokenizer.ignore(payLoadLength);
            break;

          default: {
            if (
              child.parent?.header.name === 'ilst' ||
              child.parent?.header.name === '<id>' ||
              (child.header.name === 'keys' && child.parent?.header.name === 'meta')
            ) {
              await this.handleAtom(child, payLoadLength);
              break;
            }
            await this.tokenizer.ignore(payLoadLength);
          }
        }
      },
      trakBox.getPayloadLength()
    );
    this.tagTrack = undefined;
    // Register track
    if (track.header) {
      if (!this.tracks.has(track.header.trackId)) {
        this.assertRetainedEntryCapacity(this.tracks.size, 'MP4 track');
      }
      this.tracks.set(track.header.trackId, { ...track, header: track.header });
      this.mediaDataTracks.reset();
      this.nextStreamedChapterOffset = undefined;
    }
  }

  private async parseTrackFragmentBox(trafBox: Atom): Promise<void> {
    let tfhd: AtomToken.ITrackFragmentHeaderBox | undefined;
    let decodeTime: number | undefined;
    const runs: AtomToken.ITrackRunBox[] = [];
    let remainingSamples = AtomToken.maxMp4StructureEntries;
    await trafBox.readAtoms(
      this.tokenizer,
      async child => {
        const length = child.getPayloadLength();
        switch (child.header.name) {
          case 'tfhd':
            tfhd = await this.readToken(new AtomToken.TrackFragmentHeaderBox(length));
            break;
          case 'tfdt': {
            const data = await this.readToken(new Token.Uint8ArrayType(length));
            if (length < 4 || (data[0] === 0 && length < 8) || (data[0] === 1 && length < 12)) {
              throw new Mp4ContentError('Truncated tfdt box');
            }
            if (data[0] === 0) {
              decodeTime = Token.UINT32_BE.get(data, 4);
            } else if (data[0] === 1) {
              decodeTime = Number(Token.UINT64_BE.get(data, 4));
            } else {
              throw new Mp4ContentError('Invalid tfdt version');
            }
            if (!Number.isSafeInteger(decodeTime)) {
              throw new Mp4ContentError('Unsafe tfdt decode time');
            }
            break;
          }
          case 'trun': {
            const run = await this.readToken(new AtomToken.TrackRunBox(length, remainingSamples));
            remainingSamples -= run.explicitSampleCount;
            runs.push(run);
            break;
          }
          default:
            await this.tokenizer.ignore(length);
        }
      },
      trafBox.getPayloadLength()
    );
    if (tfhd) {
      const track = this.tracks.get(tfhd.trackId);
      if (track && decodeTime === undefined) {
        // The fragments of this file do not state their own time
        this.fragmentIndexUsable = false;
      }
      const untimed = decodeTime === undefined;
      if (runs.some(run => run.sampleCount > 0)) {
        this.fragmentTracks.add(tfhd.trackId);
      }
      for (const run of runs) {
        if (track) {
          this.aggregateFragment(track, tfhd, run, decodeTime);
        }
        if (run.sampleCount > 0) {
          decodeTime = undefined;
        }
      }
      if (untimed && track && this.skippedFragments) {
        // Without a decode time, the timing follows from the fragments before, which are skipped
        this.skippedTimingNeeded = true;
      }
    }
  }

  private atomParsers: { [id: string]: IAtomParser } = {
    /**
     * Parse movie header (mvhd) atom
     * Ref: https://developer.apple.com/library/archive/documentation/QuickTime/QTFF/QTFFChap2/qtff2.html#//apple_ref/doc/uid/TP40000939-CH204-56313
     */
    mvhd: async (len: number) => {
      const mvhd = await this.readToken<AtomToken.IAtomMvhd>(new AtomToken.MvhdAtom(len));
      this.movieHeader = mvhd;
      // The edit list of the chapter track is in the timescale of the movie
      this.nextStreamedChapterOffset = undefined;
      // Zero, the Mac epoch, is what a muxer writes when it does not know the time
      if (mvhd.creationTime.getTime() !== AtomToken.macEpoch) {
        this.metadata.setFormat('creationTime', mvhd.creationTime);
      }
      if (mvhd.modificationTime.getTime() !== AtomToken.macEpoch) {
        this.metadata.setFormat('modificationTime', mvhd.modificationTime);
      }
    },

    chpl: async (len: number) => {
      if (this.options.includeChapters) {
        const token = new AtomToken.ChapterListAtom(len, this.maxChapterCount, () => {
          this.addWarning(`Chapter count exceeds the ${this.maxChapterCount} chapter limit`);
        });
        this.neroChapters = await this.readToken(token);
        this.neroChaptersComplete = token.isComplete;
      } else {
        await this.tokenizer.ignore(len);
      }
    },

    trex: async (len: number) => {
      const data = await this.readToken(new Token.Uint8ArrayType(len));
      if (len < 24) {
        throw new Mp4ContentError('Truncated trex box');
      }
      const trackId = Token.UINT32_BE.get(data, 4);
      if (!this.trackDefaults.has(trackId)) {
        this.assertRetainedEntryCapacity(this.trackDefaults.size, 'MP4 track-default');
      }
      this.trackDefaults.set(trackId, {
        duration: Token.UINT32_BE.get(data, 12),
        size: Token.UINT32_BE.get(data, 16)
      });
    },

    /**
     * Parse mdat atom.
     * Will scan for chapters
     */
    mdat: async (len: number) => {
      const range = { offset: this.tokenizer.position, end: this.tokenizer.position + len };
      if (supportsSeeking(this.tokenizer)) {
        if (this.options.includeChapters) {
          this.assertRetainedEntryCapacity(this.mediaDataRanges.length, 'MP4 media-data range');
          this.mediaDataRanges.push(range);
        }
      } else {
        if (this.options.includeChapters) {
          // Reading the chapters passes the images in front of them
          const end = Math.min(range.end, this.mediaDataTracks.getFirstChapterOffset());
          await this.readTrackPictures({ offset: range.offset, end });
          await this.parseChapters([range], true);
        }
        await this.readTrackPictures(range);
      }
      await this.tokenizer.ignore(range.end - this.tokenizer.position);
    },

    ftyp: async (len: number) => {
      if (len < 8 || len % AtomToken.ftyp.len !== 0) {
        throw new Mp4ContentError(`Invalid ftyp payload length: ${len}`);
      }
      const typeCount = len / AtomToken.ftyp.len;
      if (typeCount > AtomToken.maxMp4StructureEntries) {
        throw new Mp4ContentError(
          `ftyp entry count ${typeCount} exceeds entry limit ${AtomToken.maxMp4StructureEntries}`
        );
      }

      const types = [];
      while (len > 0) {
        const ftype = await this.readToken<AtomToken.IAtomFtyp>(AtomToken.ftyp);
        len -= AtomToken.ftyp.len;
        const value = ftype.type.replace(/\W/g, '');
        if (value.length > 0) {
          types.push(value); // unshift for backward compatibility
        }
      }
      const x = [...new Set(types)].join('/');
      this.metadata.setFormat('container', x);
    },

    date: async (len: number) => {
      const date = await this.readToken(new Token.StringType(len, 'utf-8'));
      await this.addTag('date', date);
    }
  };

  /**
   * @param sampleDescription
   * @param boxVersion Version of the sample description box
   * Ref: https://developer.apple.com/library/archive/documentation/QuickTime/QTFF/QTFFChap3/qtff3.html#//apple_ref/doc/uid/TP40000939-CH205-128916
   */
  private parseSoundSampleDescription(
    sampleDescription: AtomToken.ISampleDescription,
    boxVersion: number
  ): ISoundSampleDescription {
    const ssd: ISoundSampleDescription = {
      dataFormat: sampleDescription.dataFormat,
      dataReferenceIndex: sampleDescription.dataReferenceIndex
    };

    let offset = 0;
    const { description } = sampleDescription;
    // Only an AudioSampleEntry carries a sound sample description; it is at least 20 bytes beyond the
    // 16-byte SampleEntry base. A shorter description belongs to another sample entry class, or is truncated.
    if (description && description.length >= AtomToken.SoundSampleDescriptionVersion.len) {
      const version = AtomToken.SoundSampleDescriptionVersion.get(description, offset);
      offset += AtomToken.SoundSampleDescriptionVersion.len;

      // Version 1 of QuickTime adds four fields to version 0; version 2 is a layout of its own
      const token = [
        AtomToken.SoundSampleDescriptionV0,
        AtomToken.SoundSampleDescriptionV0,
        AtomToken.SoundSampleDescriptionV2
      ][version.version];
      if (token) {
        if (description.length >= offset + token.len) {
          ssd.description = token.get(description, offset);
          // ISO/IEC 14496-12 has a version 1 without these fields, in a sample description box of version 1
          const hasPacketFields = version.version === 1 && boxVersion !== 1;
          const childOffset = offset + token.len + (hasPacketFields ? 16 : 0);
          if (hasPacketFields && childOffset <= description.length) {
            // Samples per packet, bytes per packet, bytes per frame (a packet of each channel), bytes per sample
            const samples = Token.UINT32_BE.get(description, offset + token.len);
            const bytes = Token.UINT32_BE.get(description, offset + token.len + 8);
            if (samples > 1 && bytes > 0) {
              ssd.packet = { samples, bytes };
            }
          }
          if (ssd.dataFormat === 'mp4a') {
            if (childOffset > description.length) {
              throw new Mp4ContentError('Truncated mp4a sound sample description');
            }
            const audioConfig = this.readAudioConfig(description, childOffset);
            ssd.encoder =
              audioConfig?.objectType === undefined ? audioConfig?.encoder : getMpeg4Encoder(audioConfig.objectType);
            if (audioConfig?.objectType !== undefined && !ssd.encoder) {
              ssd.profile = audioConfig.profile ?? getAacProfile(audioConfig.objectType);
              // Escaped Audio Object Type 42 identifies USAC (xHE-AAC).
              if (audioConfig.objectType === 42) {
                ssd.codecProfile = 'xHE-AAC';
              }
            }
            if (audioConfig?.channels) {
              ssd.description.numAudioChannels = audioConfig.channels;
            }
            if (version.version !== 2 && audioConfig?.sampleRate) {
              ssd.description.sampleRate = audioConfig.sampleRate;
            }
            ssd.description.outputSampleRate = audioConfig?.outputSampleRate;
          } else if (ssd.dataFormat === 'mlpa') {
            // The sample entry of MLP has the sample rate as a 32-bit integer, not as a fixed-point number.
            // Version 2 has it as a floating-point number, as for any other codec.
            const { sampleRate } = readCodecConfig(ssd.dataFormat, description, childOffset);
            ssd.description.sampleRate = sampleRate ?? ssd.description.sampleRate * (version.version === 2 ? 1 : 65536);
          } else if (['alac', 'fLaC', 'ipcm', 'fpcm', 'Opus'].includes(ssd.dataFormat)) {
            const { sampleRate, bitsPerSample, channels, littleEndian } = readCodecConfig(
              ssd.dataFormat,
              description,
              childOffset
            );
            ssd.description.sampleRate = sampleRate ?? ssd.description.sampleRate;
            ssd.description.sampleSize = bitsPerSample ?? ssd.description.sampleSize;
            ssd.description.numAudioChannels = channels ?? ssd.description.numAudioChannels;
            ssd.littleEndian = littleEndian;
          } else {
            ssd.description.sampleSize =
              (pcmFormats[ssd.dataFormat] ?? encoderDict[ssd.dataFormat] ?? getWaveEncoder(ssd.dataFormat))
                ?.bitsPerSample ?? ssd.description.sampleSize;
            if (pcmFormats[ssd.dataFormat]?.bitsPerSample) {
              ssd.littleEndian = readCodecConfig(ssd.dataFormat, description, childOffset).littleEndian;
            }
          }
        }
      }
    }
    return ssd;
  }

  /** Read codec configuration only inside the bounded AudioSampleEntry child boxes. */
  private readAudioConfig(data: Uint8Array, offset: number): IAudioConfig | undefined {
    let wave: Uint8Array | undefined;
    for (const { name, payload } of sampleEntryChildren(data, offset)) {
      this.reserveAtom();
      if (name === 'esds') {
        return this.readEsdsAudioConfig(payload);
      }
      if (name === 'wave') {
        wave = payload;
      }
    }
    return wave && this.readWaveAudioConfig(wave);
  }

  /**
   * QuickTime can have the `esds` of an `mp4a` sample entry in a `wave` box, the siDecompressionParam atom.
   * Ref: https://developer.apple.com/library/archive/documentation/QuickTime/QTFF/QTFFChap3/qtff3.html#//apple_ref/doc/uid/TP40000939-CH205-75770
   */
  private readWaveAudioConfig(data: Uint8Array): IAudioConfig | undefined {
    try {
      for (const { name, payload } of sampleEntryChildren(data, 0)) {
        this.reserveAtom();
        if (name === 'esds') {
          return this.readEsdsAudioConfig(payload);
        }
      }
    } catch {
      // Without a readable codec configuration, the values of the sample entry are kept
    }
  }

  /** ISO/IEC 14496-1 descriptor sizes have at most four base-128 bytes. */
  private *readDescriptors(data: Uint8Array, offset: number) {
    while (offset < data.length) {
      this.reserveAtom();
      const tag = data[offset++];
      let size = 0;
      for (let i = 0; ; i++) {
        if (offset >= data.length || i === 4) {
          throw new Mp4ContentError('Truncated or invalid MPEG-4 descriptor length');
        }
        const byte = data[offset++];
        size = (size << 7) | (byte & 0x7f);
        if (!(byte & 0x80)) {
          break;
        }
      }
      if (size > data.length - offset) {
        throw new Mp4ContentError('MPEG-4 descriptor exceeds its parent');
      }
      yield { tag, body: data.subarray(offset, offset + size) };
      offset += size;
    }
  }

  /** Codec of a video track, undefined when the sample entry does not tell. */
  private readVideoCodec({ dataFormat }: ISoundSampleDescription, sampleEntry?: Uint8Array): VideoCodec | undefined {
    if (dataFormat !== 'mp4v' || !sampleEntry) {
      return videoCodecs[dataFormat];
    }
    try {
      for (const { name, payload } of sampleEntryChildren(sampleEntry, visualSampleEntryLength)) {
        this.reserveAtom();
        if (name === 'esds') {
          for (const [objectTypeIndication, streamType] of this.readDecoderConfigs(payload)) {
            const codec = mpegVideoCodecs[objectTypeIndication];
            // Stream type 4 is a visual stream
            if (codec && streamType >>> 2 === 4) {
              return codec;
            }
          }
        }
      }
    } catch {
      // Without a readable codec configuration, the track has the name of its sample entry
    }
  }

  /**
   * Read the stereo mode and the projection of Spherical Video V2.
   * Ref: https://github.com/google/spatial-media/blob/master/docs/spherical-video-v2-rfc.md#mp4-isobmff
   */
  private readSphericalVideo(video: IVideoTrack, sampleEntry: Uint8Array): void {
    try {
      for (const { name, payload } of sampleEntryChildren(sampleEntry, visualSampleEntryLength)) {
        this.reserveAtom();
        if (name === 'st3d' && payload.length >= 5 && payload[0] === 0) {
          const stereoMode = stereoModes[payload[4]];
          if (stereoMode !== undefined) {
            video.stereoMode = stereoMode;
          }
        } else if (name === 'sv3d') {
          for (const child of sampleEntryChildren(payload, 0)) {
            this.reserveAtom();
            if (child.name === 'proj') {
              this.readProjection(video, child.payload);
            }
          }
        }
      }
    } catch {
      // Video plays without its spherical metadata: keep what was read before the damaged box
    }
  }

  /** Read a `proj` box; sets nothing without a known projection. */
  private readProjection(video: IVideoTrack, data: Uint8Array): void {
    const pose: IProjectionPose = { yaw: 0, pitch: 0, roll: 0 };
    for (const { name, payload } of sampleEntryChildren(data, 0)) {
      this.reserveAtom();
      if (name === 'prhd' && payload.length >= 16 && payload[0] === 0) {
        // 16.16 fixed-point values
        [pose.yaw, pose.pitch, pose.roll] = [4, 8, 12].map(offset => Token.INT32_BE.get(payload, offset) / 0x10000);
      } else if (projectionBoxes[name]) {
        video.projectionType = projectionBoxes[name];
        video.projectionPose = pose;
        const bounds = name === 'equi' ? readProjectionBounds(payload) : undefined;
        if (bounds) {
          video.projectionBounds = bounds;
        }
      }
    }
  }

  /** Bodies of the decoder configuration descriptors in an `esds` box. */
  private *readDecoderConfigs(data: Uint8Array): Generator<Uint8Array> {
    if (data.length < 4) {
      throw new Mp4ContentError('Truncated esds full-box header');
    }
    for (const es of this.readDescriptors(data, 4)) {
      if (es.tag !== 3) {
        continue;
      }
      if (es.body.length < 3) {
        throw new Mp4ContentError('Truncated ES descriptor');
      }
      const flags = es.body[2];
      let offset = 3 + (flags & 0x80 ? 2 : 0);
      if (flags & 0x40) {
        if (offset >= es.body.length) {
          throw new Mp4ContentError('Truncated ES URL length');
        }
        offset += 1 + es.body[offset];
      }
      offset += flags & 0x20 ? 2 : 0;
      if (offset > es.body.length) {
        throw new Mp4ContentError('Truncated optional ES descriptor fields');
      }
      for (const decoder of this.readDescriptors(es.body, offset)) {
        if (decoder.tag !== 4) {
          continue;
        }
        if (decoder.body.length < 13) {
          throw new Mp4ContentError('Truncated decoder configuration');
        }
        yield decoder.body;
      }
    }
  }

  private readVorbisSampleRate(config: Uint8Array): number | undefined {
    try {
      const [specific] = this.readDescriptors(config, 13);
      return specific?.tag === 5 ? readVorbisSampleRate(specific.body) : undefined;
    } catch {
      // Without a readable decoder specific info, the track has the sample rate of its sample entry
    }
  }

  private readEsdsAudioConfig(data: Uint8Array): IAudioConfig | undefined {
    let unknown: IAudioConfig | undefined;
    for (const config of this.readDecoderConfigs(data)) {
      const [objectTypeIndication, streamType] = config;
      if (streamType >>> 2 !== 5) {
        continue; // Not an audio stream
      }
      const encoder = objectTypeEncoders[objectTypeIndication];
      if (encoder) {
        return { encoder, sampleRate: encoder.codec === 'vorbis' ? this.readVorbisSampleRate(config) : undefined };
      }
      // AudioSpecificConfig is defined for MPEG-4 Audio
      if (objectTypeIndication !== 0x40) {
        // 0x66 to 0x68 are AAC of MPEG-2
        if (objectTypeIndication < 0x66 || objectTypeIndication > 0x68) {
          unknown = { encoder: unnamedMp4a };
        }
        continue;
      }
      for (const specific of this.readDescriptors(config, 13)) {
        if (specific.tag !== 5) {
          continue;
        }
        if (specific.body.length === 0 || (specific.body[0] >>> 3 === 31 && specific.body.length < 2)) {
          throw new Mp4ContentError('Truncated AudioSpecificConfig object type');
        }
        const type = specific.body[0] >>> 3;
        if (type === 31) {
          return { objectType: 32 + ((specific.body[0] & 7) << 3) + (specific.body[1] >>> 5) };
        }
        return readAudioSpecificConfig(type, specific.body);
      }
    }
    return unknown;
  }

  /**
   * Read the first image of each video track which holds JPEG or PNG images.
   * @param range - Media data which a stream is about to pass; not set when any position can be read
   */
  private async readTrackPictures(range?: IMediaDataRange): Promise<void> {
    if (this.options.skipCovers) {
      return;
    }
    if (range) {
      await this.mediaDataTracks.readImageTracksBefore(
        range.end,
        () => this.tokenizer.position,
        track => this.readTrackPicture(track, range)
      );
    } else {
      // Any position can be read
      for (const track of this.mediaDataTracks.getImageTracks()) {
        await this.readTrackPicture(track);
      }
    }
  }

  /**
   * Read the first picture of a single image track, if it is readable in the given range.
   * @param track - The image track.
   * @param range - Media data which a stream is about to pass; not set when any position can be read.
   */
  private async readTrackPicture(track: ITrackDescription, range?: IMediaDataRange): Promise<void> {
    const [offset] = track.chunkOffsetTable;
    const size = track.sampleSize || track.sampleSizeTable[0];
    if (!size || (range && (offset < this.tokenizer.position || size > range.end - offset))) {
      return;
    }
    try {
      // Any number of tracks can refer to the same data: the limit is that of all data read, image or not
      this.validatePayloadLength(this.pictureBytesRead + size);
      this.pictureBytesRead += size;
      const data = await this.readToken(new Token.Uint8ArrayType(size), offset);
      const format = detectImageType(data);
      if (format === 'image/jpeg' || format === 'image/png') {
        track.picture = { format, data };
      }
    } catch (error) {
      if (!(error instanceof Mp4ContentError || error instanceof EndOfStreamError)) {
        throw error;
      }
      this.addWarning(`Cannot read the picture of track ${track.header.trackId}: ${error.message}`);
    }
  }

  private isImageTrack(track: ITrackDescription): boolean {
    const [ssd] = track.soundSampleDescription;
    if (!ssd || track.handler?.handlerType !== 'vide') {
      return false;
    }
    const codec = this.readVideoCodec(ssd, track.sampleDescriptions?.[0]?.description);
    return codec === 'mjpeg' || codec === 'png';
  }

  private async parseChapters(mediaDataRanges: IMediaDataRange[], forwardOnly = false): Promise<void> {
    const chapterTrack = this.mediaDataTracks.getChapterTrack();
    // A box of a stream which ends in front of the next chapter has nothing to add
    if (!chapterTrack || (forwardOnly && mediaDataRanges[0].end <= (this.nextStreamedChapterOffset ?? 0))) {
      return;
    }
    try {
      await this.parseChapterTrack(chapterTrack, mediaDataRanges, forwardOnly);
    } catch (error) {
      // A broken QuickTime track must not hide an independently usable Nero list.
      if (this.neroChapters.length === 0 || !(error instanceof Mp4ContentError)) {
        throw error;
      }
      this.streamedChapterCount = undefined;
      this.streamedChapters.clear();
      this.nextStreamedChapterOffset = undefined;
      this.addWarning(`Cannot read chapter track: ${error.message}`);
    }
  }

  private async parseChapterTrack(
    chapterTrack: ITrackDescription,
    mediaDataRanges: IMediaDataRange[],
    forwardOnly: boolean
  ): Promise<void> {
    const timeScale = chapterTrack.media.header?.timeScale;
    if (timeScale === undefined || timeScale <= 0) {
      throw new Mp4ContentError('Invalid chapter track timescale');
    }
    const sampleCount = Math.min(chapterTrack.sampleCount, this.maxChapterCount);
    if (chapterTrack.sampleCount > this.maxChapterCount) {
      this.addWarning(`Chapter count exceeds the ${this.maxChapterCount} chapter limit`);
    }
    const chapters: ITrackChapter[] = [];
    let selectedSampleCount = 0;
    let nextOffset = Number.POSITIVE_INFINITY;
    let sampleIndex = 0;
    let timeRun = 0;
    let samplesInTimeRun = chapterTrack.timeToSampleTable[0]?.count ?? 0;
    let start = 0;
    const movieScale = this.movieHeader?.timeScale ?? 0;
    let editEndTick = Number.POSITIVE_INFINITY;
    let editEndRemainder = 0;
    let selectionEnd = Number.POSITIVE_INFINITY;
    if (chapterTrack.chapterEdits !== undefined) {
      try {
        const bounds = chapterEditBounds(chapterTrack.chapterEdits, movieScale, timeScale);
        start = bounds.start;
        editEndTick = bounds.endTick;
        editEndRemainder = bounds.endRemainder;
        // Compare integer sample starts against the exact ceiling of the edit end.
        selectionEnd = editEndTick + (editEndRemainder > 0 ? 1 : 0);
      } catch (error) {
        if (!(error instanceof Mp4ContentError)) {
          throw error;
        }
        // The choice between the chapter track and a Nero list does not depend on the edit list
        this.addWarning(`Cannot map chapter edit list: ${error.message}; retaining unedited chapter timestamps`);
      }
    }
    // Where each sample starts without clipping: a clipped sample sets start to the end of the edit
    let mediaStart = start;
    const chunkRuns = chapterTrack.sampleToChunkTable;
    for (let run = 0; run < chunkRuns.length && sampleIndex < sampleCount; ++run) {
      const { firstChunk, samplesPerChunk } = chunkRuns[run];
      const nextFirstChunk = chunkRuns[run + 1]?.firstChunk ?? chapterTrack.chunkOffsetTable.length + 1;
      if (
        (run === 0 && firstChunk !== 1) ||
        firstChunk < 1 ||
        samplesPerChunk === 0 ||
        nextFirstChunk <= firstChunk ||
        nextFirstChunk > chapterTrack.chunkOffsetTable.length + 1
      ) {
        throw new Mp4ContentError('Invalid chapter sample-to-chunk table');
      }
      for (let chunk = firstChunk - 1; chunk < nextFirstChunk - 1 && sampleIndex < sampleCount; ++chunk) {
        let offset = chapterTrack.chunkOffsetTable[chunk];
        for (let sample = 0; sample < samplesPerChunk && sampleIndex < sampleCount; ++sample) {
          while (samplesInTimeRun === 0 && timeRun < chapterTrack.timeToSampleTable.length) {
            samplesInTimeRun = chapterTrack.timeToSampleTable[++timeRun]?.count ?? 0;
          }
          const timing = chapterTrack.timeToSampleTable[timeRun];
          if (!timing) {
            throw new Mp4ContentError('Missing chapter sample timing');
          }
          const size = chapterTrack.sampleSize || chapterTrack.sampleSizeTable[sampleIndex];
          // A sample without duration at the exact end of the edit marks a chapter which starts there,
          // as the last chapter of an audiobook often is
          const selected =
            start < selectionEnd || (timing.duration === 0 && editEndRemainder === 0 && mediaStart === editEndTick);
          const clipped = selected && timing.duration >= selectionEnd - start;
          let nextStart = start;
          if (selected) {
            ++selectedSampleCount;
            nextStart = clipped ? selectionEnd : start + timing.duration;
            if (!Number.isSafeInteger(nextStart)) {
              throw new Mp4ContentError('Chapter end exceeds Number.MAX_SAFE_INTEGER');
            }
          }
          const streamed = forwardOnly && this.streamedChapters.has(sampleIndex);
          const deferred = streamed || (forwardOnly && offset >= mediaDataRanges[0].end);
          if (selected && deferred && !streamed) {
            nextOffset = Math.min(nextOffset, offset);
          }
          if (selected && !deferred) {
            if (
              !Number.isSafeInteger(offset) ||
              !Number.isSafeInteger(size) ||
              size < 0 ||
              !containsChapterSample(mediaDataRanges, offset, size)
            ) {
              throw new Mp4ContentError('Chapter chunk exceeding media data bounds');
            }
            if (forwardOnly && offset < this.tokenizer.position) {
              throw new Mp4ContentError('Chapter chunk exceeding media data bounds');
            }
            // Only the title is read, not the modifier atoms after it; an empty sample keeps its timestamp
            const title =
              size < 2
                ? ''
                : await this.readToken(new AtomToken.ChapterText(Math.min(size, maxChapterTitleBytes)), offset);
            const chapter: ITrackChapter = { title, timeScale, start };
            if (clipped) {
              // An edit can end between two ticks of the chapter media
              const end = editEndTick + editEndRemainder / movieScale;
              if (end > start) {
                chapter.end = end;
              }
            } else {
              chapter.end = nextStart;
            }
            if (forwardOnly) {
              this.streamedChapters.set(sampleIndex, chapter);
            } else {
              chapters.push(chapter);
            }
          }
          offset += size;
          start = nextStart;
          mediaStart += timing.duration;
          --samplesInTimeRun;
          ++sampleIndex;
        }
      }
    }
    if (sampleIndex < sampleCount) {
      throw new Mp4ContentError('Missing chapter sample-to-chunk entries');
    }
    if (forwardOnly) {
      this.streamedChapterCount = selectedSampleCount;
      this.nextStreamedChapterOffset = nextOffset;
    }
    // Published after the audio rate is known and the choice between QuickTime and Nero chapters is made
    if (!forwardOnly) {
      this.quickTimeChapters = chapters;
    } else if (this.streamedChapters.size === selectedSampleCount) {
      this.quickTimeChapters = [...this.streamedChapters]
        .sort(([left], [right]) => left - right)
        .map(([, chapter]) => chapter);
    }
  }

  /** Audio sample numbers follow the chapter timeline. */
  private chapterSampleOffset(start: number, timeScale: number, sampleRate?: number): number | undefined {
    if (sampleRate === undefined || !Number.isFinite(sampleRate) || sampleRate <= 0 || start < 0) {
      return undefined;
    }
    // A fractional rate is a binary fraction: doubling it is exact, and gives its numerator over a power of two
    let rate = sampleRate;
    let denominator = 1n;
    for (let bits = 0; !Number.isInteger(rate) && bits < 64; ++bits) {
      rate *= 2;
      denominator *= 2n;
    }
    let sampleOffset: number;
    if (Number.isInteger(rate) && Number.isInteger(start) && Number.isInteger(timeScale)) {
      // Exact, rounding half a sample up
      const divisor = BigInt(timeScale) * denominator;
      const numerator = BigInt(start) * BigInt(rate);
      sampleOffset = Number((2n * numerator + divisor) / (2n * divisor));
    } else {
      sampleOffset = Math.round((start / timeScale) * sampleRate);
    }
    return Number.isSafeInteger(sampleOffset) ? sampleOffset : undefined;
  }
}
