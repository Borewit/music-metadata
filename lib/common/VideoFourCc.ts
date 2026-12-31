import type { VideoCodec } from '../type.js';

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
