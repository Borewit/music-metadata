import type { AudioCodec, Codec, ICodec, PcmCodec, VideoCodec } from '../type.js';

const displayNames: Readonly<Record<Exclude<Codec, PcmCodec>, string>> = {
  aac: 'AAC',
  aac_latm: 'AAC LATM',
  ac3: 'AC-3',
  ac4: 'AC-4',
  adpcm_ima_qt: 'IMA ADPCM',
  adpcm_ima_wav: 'IMA ADPCM',
  adpcm_ms: 'Microsoft ADPCM',
  alac: 'ALAC',
  amr_nb: 'AMR',
  amr_wb: 'AMR-WB',
  ape: "Monkey's Audio",
  dsd_lsbf_planar: 'DSD',
  dsd_msbf: 'DSD',
  dsd_msbf_planar: 'DSD',
  dst: 'DST',
  dts: 'DTS',
  eac3: 'E-AC-3',
  flac: 'FLAC',
  gsm: 'GSM 06.10',
  gsm_ms: 'GSM 06.10',
  mace3: 'MACE 3:1',
  mace6: 'MACE 6:1',
  mlp: 'MLP',
  mp1: 'MP1',
  mp2: 'MP2',
  mp3: 'MP3',
  mp4als: 'MPEG-4 ALS',
  musepack7: 'Musepack SV7',
  musepack8: 'Musepack SV8',
  opus: 'Opus',
  pcm_alaw: 'G.711 A-law',
  pcm_mulaw: 'G.711 µ-law',
  qcelp: 'QCELP',
  speex: 'Speex',
  truehd: 'Dolby TrueHD',
  tta: 'TTA',
  vorbis: 'Vorbis',
  wavpack: 'WavPack',
  wmalossless: 'Windows Media Audio Lossless',
  wmapro: 'Windows Media Audio Professional',
  wmav1: 'Windows Media Audio 1',
  // Windows Media Audio 2, 7, 8 and 9
  wmav2: 'Windows Media Audio',
  wmavoice: 'Windows Media Audio Voice',
  av1: 'AV1',
  ffv1: 'FFV1',
  h263: 'H.263',
  h264: 'H.264/AVC',
  hevc: 'H.265/HEVC',
  jpeg2000: 'JPEG 2000',
  mjpeg: 'Motion JPEG',
  mpeg1video: 'MPEG-1 Video',
  mpeg2video: 'MPEG-2 Video',
  mpeg4: 'MPEG-4 Visual',
  msmpeg4v2: 'Microsoft MPEG-4 V2',
  msmpeg4v3: 'Microsoft MPEG-4 V3',
  png: 'PNG',
  prores: 'Apple ProRes',
  theora: 'Theora',
  vc1: 'VC-1',
  vp8: 'VP8',
  vp9: 'VP9',
  vvc: 'H.266/VVC',
  wmv1: 'Windows Media Video 7',
  wmv2: 'Windows Media Video 8',
  wmv3: 'Windows Media Video 9',
  arib_caption: 'ARIB captions',
  ass: 'ASS',
  dvb_subtitle: 'DVB subtitles',
  dvd_subtitle: 'DVD subtitles',
  eia_608: 'CEA-608',
  hdmv_pgs_subtitle: 'PGS',
  hdmv_text_subtitle: 'HDMV text subtitles',
  mov_text: 'Timed Text',
  subrip: 'SubRip',
  text: 'Text',
  webvtt: 'WebVTT'
};

function getName(name: Codec | undefined): string | undefined {
  if (name === undefined) {
    return undefined;
  }
  if (Object.hasOwn(displayNames, name)) {
    return displayNames[name as Exclude<Codec, PcmCodec>];
  }
  return /^pcm_[sfu]\d/.test(name) ? 'PCM' : undefined;
}

/**
 * Name of a codec to show to a user, such as 'H.265/HEVC', 'AAC LC' or 'MP3 MPEG-1 V2'.
 * It holds the profile and the bitrate mode: pass `{ name: codec.name }` for the name of the codec only.
 * All uncompressed audio is 'PCM'; the size of the samples is in `bitsPerSample`.
 * Of a codec without a name it is the text or else the code the file gives.
 */
export function getCodecDisplayName(codec: ICodec | undefined): string | undefined {
  if (!codec) {
    return undefined;
  }
  const name = getName(codec.name);
  if (name === undefined) {
    return codec.description ?? codec.id;
  }
  const { profile } = codec;
  const parts =
    profile === undefined
      ? [name]
      : // A profile such as 'HE-AAC' or 'DTS-HD MA' holds the name
        profile.includes(name)
        ? [profile]
        : [name, profile];
  if (codec.vbrQuality !== undefined) {
    parts.push(`V${codec.vbrQuality}`);
  } else if (codec.bitrateMode) {
    parts.push(codec.bitrateMode);
  }
  return parts.join(' ');
}

/** Video codecs in AVI and ASF, by FourCC in upper case; the common ones */
const videoCodecsByFourCc: ReadonlyMap<string, VideoCodec> = new Map([
  ['AV01', 'av1'],
  ['AVC1', 'h264'],
  ['H264', 'h264'],
  ['X264', 'h264'],
  ['HEVC', 'hevc'],
  ['H265', 'hevc'],
  ['HVC1', 'hevc'],
  ['H263', 'h263'],
  ['DIVX', 'mpeg4'],
  ['DX50', 'mpeg4'],
  ['FMP4', 'mpeg4'],
  ['M4S2', 'mpeg4'],
  ['MP4S', 'mpeg4'],
  ['MP4V', 'mpeg4'],
  ['XVID', 'mpeg4'],
  ['MP42', 'msmpeg4v2'],
  ['DIV3', 'msmpeg4v3'],
  ['MP43', 'msmpeg4v3'],
  ['FFV1', 'ffv1'],
  ['MJPG', 'mjpeg'],
  ['MPG1', 'mpeg1video'],
  ['MPG2', 'mpeg2video'],
  ['MPNG', 'png'],
  ['VP80', 'vp8'],
  ['VP90', 'vp9'],
  ['WMV1', 'wmv1'],
  ['WMV2', 'wmv2'],
  ['WMV3', 'wmv3'],
  ['WVC1', 'vc1']
]);

export function getVideoCodecByFourCc(fourCc: string | undefined): VideoCodec | undefined {
  return fourCc === undefined ? undefined : videoCodecsByFourCc.get(fourCc.toUpperCase());
}

interface IPcmLayout {
  float?: boolean;
  bigEndian?: boolean;
  /** Samples of 8 bits are unsigned */
  unsigned?: boolean;
}

/**
 * Codec of uncompressed audio, undefined for a number of bits which is not in use.
 * @param bitsPerSample Samples are stored in whole bytes: 20 bits take 24
 */
export function getPcmCodec(bitsPerSample: number | undefined, layout: IPcmLayout = {}): AudioCodec | undefined {
  const size = Math.ceil((bitsPerSample ?? 0) / 8) * 8;
  const order = layout.bigEndian ? 'be' : 'le';
  if (layout.float) {
    return size === 32 || size === 64 ? `pcm_f${size}${order}` : undefined;
  }
  if (size === 8) {
    return layout.unsigned ? 'pcm_u8' : 'pcm_s8';
  }
  return size === 16 || size === 24 || size === 32 || size === 64 ? `pcm_s${size}${order}` : undefined;
}

/** Profile of AAC by MPEG-4 Audio Object Type (ISO/IEC 14496-3, table 1.17), named as FFmpeg does */
const aacProfiles: ReadonlyMap<number, string> = new Map([
  [1, 'Main'],
  [2, 'LC'],
  [3, 'SSR'],
  [4, 'LTP'],
  [5, 'HE-AAC'],
  [23, 'LD'],
  [29, 'HE-AACv2'],
  [39, 'ELD'],
  [42, 'xHE-AAC']
]);

export function getAacProfile(objectType: number): string | undefined {
  return aacProfiles.get(objectType);
}
