import path from 'node:path';
import { getPcmCodec } from '../lib/common/Codec.js';
import * as mm from '../lib/index.js';
import { samplePath } from './helpers/util.js';

const { TrackType } = mm;

/** The codec names are those FFprobe 9.0.3 reports for the same file */
const audio: [file: string, codec: mm.Codec][] = [
  ['mp3/id3v2.4.mp3', 'mp3'],
  ['mp3/layer1/fl7.mp1', 'mp1'],
  ['mp3/layer2/fl15.mp2', 'mp2'],
  ['picard/home_ape.aac', 'aac'],
  ['amr/sine-1s.amr', 'amr_nb'],
  ['amr/sine-1s.awb', 'amr_wb'],
  ['picard/home.ape', 'ape'],
  ['picard/home.flac', 'flac'],
  ['mpc/apev2.sv7.mpc', 'musepack7'],
  ['picard/home.mpc', 'musepack8'],
  ['wavpack/unknown-count-zero.wv', 'wavpack'],
  ['wavpack/DSD128 high compression.wv', 'wavpack'],
  ['dsf/2L-110_stereo-5644k-1b_04_0.1-sec.dsf', 'dsd_lsbf_planar'],
  ['dsdiff/DSD64.dff', 'dsd_msbf'],
  // MP4 and QuickTime
  ['picard/home.m4a', 'aac'],
  ['picard/home.alac.m4a', 'alac'],
  ['mp4/mp3-in-mp4.m4a', 'mp3'],
  ['mp4/luckynight-als.mp4', 'mp4als'],
  ['mp4/pcm-96khz.mp4', 'pcm_s24le'],
  // ffmpeg -bitexact -f lavfi -t 0.01 -i sine=440:sample_rate=48000 -c:a pcm_s24le pcm-s24le.mov
  ['mp4/pcm-s24le.mov', 'pcm_s24le'],
  ['mp4/vorbis-96khz.mp4', 'vorbis'],
  ['video/chrome-vp9-opus.mp4', 'opus'],
  // Matroska
  ['video/subtitles-v3-a2-s4.mkv', 'aac'],
  ['video/mpeg2-v3-a2.mkv', 'mp2'],
  ['video/webm-v3-a2.webm', 'opus'],
  ['matroska/alac-in-matroska-short.mka', 'alac'],
  ['matroska/pcm-s24le.mkv', 'pcm_s24le'],
  // Ogg
  ['picard/home.opus', 'opus'],
  ['ogg/ogg-flac-skeleton-v3.ogg', 'flac'],
  ['ogg/ogg-speex-skeleton-v3.ogg', 'speex'],
  ['ogg/ogg-vorbis-skeleton-v3.ogg', 'vorbis'],
  // WAVE, AVI and ASF
  ['wav/rf64.wav', 'pcm_s16le'],
  ['wav/f32-fact.wav', 'pcm_f32le'],
  ['wav/mulaw.wav', 'pcm_mulaw'],
  ['wav/dvi_adpcm.wav', 'adpcm_ima_wav'],
  ['wav/rf64-adpcm.wav', 'adpcm_ms'],
  ['wav/gsm610.wav', 'gsm_ms'],
  ['wav/mpeglayer3.wav', 'mp3'],
  ['wav/flac-in-wav.wav', 'flac'],
  ['avi/audio-only.avi', 'pcm_s16le'],
  ['asf/issue_57.wma', 'wmav2'],
  ['asf/asf-audio-video-no-codec-list.asf', 'wmav2'],
  // AIFF and CAF
  ['aiff/sox-comment.aiff', 'pcm_s16be'],
  ['aiff/M1F1-int8-AFsp.aif', 'pcm_s8'],
  ['aiff/hit-broken.aif', 'pcm_f32be'],
  ['aiff/openclaw-ulaw.aifc', 'pcm_mulaw'],
  ['aiff/openclaw-ima4-stereo.aifc', 'adpcm_ima_qt'],
  ['caf/lpcm-le-16bit.caf', 'pcm_s16le'],
  ['caf/lpcm-be-24bit.caf', 'pcm_s24be'],
  ['caf/lpcm-float64.caf', 'pcm_f64be'],
  ['caf/alaw.caf', 'pcm_alaw'],
  ['caf/ac3.caf', 'ac3'],
  ['caf/amr.caf', 'amr_nb']
];

const video: [file: string, codec: mm.Codec][] = [
  ['video/h264-v3-a2.mp4', 'h264'],
  ['video/av1-v3-a2.mp4', 'av1'],
  ['video/3gpp-v3-a2.3gp', 'mpeg4'],
  ['video/motion-jpeg-v3-a2.mov', 'mjpeg'],
  ['video/av1-v3-a2.webm', 'av1'],
  ['video/webm-v3-a2.webm', 'vp8'],
  ['video/vp9-v3-a2.webm', 'vp9'],
  ['video/mpeg2-v3-a2.mkv', 'mpeg2video'],
  ['matroska/pcm-s24le.mkv', 'ffv1'],
  ['matroska/matroska-test-w1-test5-short.mkv', 'h264'],
  ['avi/video-only.avi', 'mjpeg'],
  ['video/theora-vorbis-v3-a2.ogv', 'theora'],
  ['asf/elephant.asf', 'msmpeg4v3'],
  ['video/windows-media-v2-a3.wmv', 'wmv2']
];

describe('codec', () => {
  it.each(audio)('of the audio in %s is %s', async (file, codec) => {
    const { format, tracks } = await mm.parseFile(path.join(samplePath, file));
    expect(format.codec).toBe(codec);
    expect(tracks.find(track => track.type === TrackType.audio)?.codec).toBe(codec);
  });

  it.each([
    ['Mr. Pickles S02E07 My Dear Boy.mp4', ['aac', 'ac3']],
    ['usac-pcm-v2.mov', ['aac', 'pcm_f64le']]
  ])('of the file is that of the first audio track of %s', async (file, codecs) => {
    const { format, tracks } = await mm.parseFile(path.join(samplePath, 'mp4', file));
    expect(tracks.filter(track => track.type === TrackType.audio).map(track => track.codec)).toEqual(codecs);
    expect(format.codec).toBe(codecs[0]);
  });

  it.each(video)('of the video in %s is %s', async (file, codec) => {
    const { tracks } = await mm.parseFile(path.join(samplePath, file));
    expect(tracks.find(track => track.type === TrackType.video)?.codec).toBe(codec);
  });

  it('is a type which only accepts known codecs', () => {
    const codec: mm.Codec = 'pcm_s16be';
    // @ts-expect-error: not a codec
    const unknown: mm.Codec = 'MPEG 1 Layer 3';
    expect(codec).not.toBe(unknown);
  });

  it.each([
    [8, {}, 'pcm_s8'],
    [8, { unsigned: true }, 'pcm_u8'],
    [16, { unsigned: true }, 'pcm_s16le'],
    [20, { bigEndian: true }, 'pcm_s24be'],
    [32, { float: true }, 'pcm_f32le'],
    [64, { float: true, bigEndian: true }, 'pcm_f64be'],
    [16, { float: true }, undefined],
    [40, {}, undefined],
    [0, {}, undefined],
    [undefined, {}, undefined]
  ])('of PCM with %s bits and layout %j is %s', (bits, layout, codec) => {
    expect(getPcmCodec(bits, layout)).toBe(codec);
  });
});

describe('getCodecDisplayName', () => {
  it.each<[mm.Codec | undefined, string | undefined]>([
    ['hevc', 'H.265/HEVC'],
    ['mp3', 'MP3'],
    ['pcm_s16le', 'PCM'],
    ['pcm_f32be', 'PCM'],
    ['pcm_alaw', 'G.711 A-law'],
    ['pcm_mulaw', 'G.711 µ-law'],
    [undefined, undefined]
  ])('of %s is %s', (codec, name) => {
    expect(mm.getCodecDisplayName(codec)).toBe(name);
  });

  it('has a name for the codec of each sample', () => {
    for (const [file, codec] of [...audio, ...video]) {
      expect(mm.getCodecDisplayName(codec), file).toBeTruthy();
    }
  });
});
