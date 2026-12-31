import type { Codec, ICodec, PcmCodec } from '../type.js';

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
