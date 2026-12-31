import type { AudioCodec, Codec, PcmCodec, VideoCodec } from '../type.js';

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
  qcelp: 'QCELP',
  speex: 'Speex',
  truehd: 'Dolby TrueHD',
  tta: 'TTA',
  vorbis: 'Vorbis',
  wavpack: 'WavPack',
  wmalossless: 'Windows Media Audio Lossless',
  wmapro: 'Windows Media Audio Professional',
  wmav1: 'Windows Media Audio 1',
  wmav2: 'Windows Media Audio 2',
  wmavoice: 'Windows Media Audio Voice',
  av1: 'AV1',
  ffv1: 'FFV1',
  h263: 'H.263',
  h264: 'H.264/AVC',
  hevc: 'H.265/HEVC',
  jpeg2000: 'JPEG 2000',
  mjpeg: 'JPEG',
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
  wmv3: 'Windows Media Video 9'
};

/**
 * Name of a codec to show to a user, such as 'H.265/HEVC' for 'hevc'.
 * All uncompressed audio is 'PCM'; the size of the samples is in `bitsPerSample`.
 */
export function getCodecDisplayName(codec: Codec | undefined): string | undefined {
  if (codec === 'pcm_alaw') {
    return 'G.711 A-law';
  }
  if (codec === 'pcm_mulaw') {
    return 'G.711 µ-law';
  }
  return codec?.startsWith('pcm_') ? 'PCM' : displayNames[codec as Exclude<Codec, PcmCodec>];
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
