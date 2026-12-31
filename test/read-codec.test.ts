import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { getPcmCodec } from '../lib/common/Codec.js';
import * as mm from '../lib/index.js';
import { samplePath } from './helpers/util.js';

const { TrackType } = mm;

/** The codec names are those FFprobe 9.0.3 reports for the same file */
const audio: [file: string, codec: mm.AudioCodec][] = [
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

const video: [file: string, codec: mm.VideoCodec][] = [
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

/** Checked with FFprobe 9.0.3, as are the names of the audio and video codecs */
const subtitles: [file: string, codec: mm.SubtitleCodec, id: string][] = [
  ['video/subtitles-v3-a2-s4.mkv', 'subrip', 'S_TEXT/UTF8'],
  // ffmpeg -bitexact -f lavfi -t 0.1 -i sine=440:sample_rate=8000 -i one-line.srt -c:a aac -b:a 8k -c:s mov_text subtitle-tx3g.mp4
  ['mp4/subtitle-tx3g.mp4', 'mov_text', 'tx3g']
];

describe('codec', () => {
  it.each(audio)('of the audio in %s is %s', async (file, codec) => {
    const { format, tracks } = await mm.parseFile(path.join(samplePath, file));
    expect(format.audioCodec?.name).toBe(codec);
    expect(tracks.find(track => track.type === TrackType.audio)?.codec?.name).toBe(codec);
  });

  it.each([
    ['Mr. Pickles S02E07 My Dear Boy.mp4', ['aac', 'ac3']],
    ['usac-pcm-v2.mov', ['aac', 'pcm_f64le']]
  ])('of the file is that of the first audio track of %s', async (file, codecs) => {
    const { format, tracks } = await mm.parseFile(path.join(samplePath, 'mp4', file));
    const audioTracks = tracks.filter(track => track.type === TrackType.audio);
    expect(audioTracks.map(track => track.codec?.name)).toEqual(codecs);
    expect(format.audioCodec).toEqual(audioTracks[0].codec);
  });

  it('of the file is that of the first audio track, profile included', async () => {
    const { format, tracks } = await mm.parseFile(path.join(samplePath, 'mp4', 'alac-usac.m4a'));
    expect(format.audioCodec).toEqual({ name: 'alac', id: 'alac' });
    expect(tracks.map(track => track.codec)).toEqual([
      { name: 'alac', id: 'alac' },
      { name: 'aac', id: 'mp4a', profile: 'xHE-AAC' }
    ]);
  });

  it.each(video)('of the video in %s is %s', async (file, codec) => {
    const { format, tracks } = await mm.parseFile(path.join(samplePath, file));
    const track = tracks.find(track => track.type === TrackType.video);
    expect(track?.codec?.name).toBe(codec);
    expect(format.videoCodec).toEqual(track?.codec);
  });

  it.each(subtitles)('of the subtitles in %s is %s', async (file, codec, id) => {
    const { tracks } = await mm.parseFile(path.join(samplePath, file));
    expect(tracks.find(track => track.type === TrackType.subtitle)?.codec).toEqual({ name: codec, id });
  });

  it('of closed captions in MP4 is eia_608', async () => {
    const { tracks } = await mm.parseFile(path.join(samplePath, 'mp4', 'Mr. Pickles S02E07 My Dear Boy.mp4'));
    expect(tracks.find(track => track.type === TrackType.subtitle)?.codec).toEqual({ name: 'eia_608', id: 'c608' });
  });

  it('has no name for a QuickTime text track, which holds the chapter titles', async () => {
    const { tracks } = await mm.parseFile(path.join(samplePath, 'mp4', 'chapter-track-comments.m4b'));
    expect(tracks.find(track => track.type === TrackType.subtitle)?.codec).toEqual({ id: 'text' });
  });

  it('of a file with video only is not that of the audio', async () => {
    for (const file of ['video/theora-video-only-v3.ogv', 'video/firefox-video-only.webm', 'avi/video-only.avi']) {
      const { format } = await mm.parseFile(path.join(samplePath, file));
      expect(format.audioCodec, file).toBeUndefined();
      expect(format.videoCodec?.name, file).toBeDefined();
    }
  });

  it('of a file with audio only has no video codec', async () => {
    const { format } = await mm.parseFile(path.join(samplePath, 'mp3', 'id3v2.4.mp3'));
    expect(format.videoCodec).toBeUndefined();
  });

  it('leaves the deprecated properties as they were', async () => {
    const { format, tracks } = await mm.parseFile(path.join(samplePath, 'video/h264-v3-a2.mp4'));
    expect(format.codec).toBe('MPEG-4/AAC');
    expect(format.audioCodec).toEqual({ name: 'aac', id: 'mp4a', profile: 'LC' });
    const audio = tracks.find(track => track.type === TrackType.audio);
    expect(audio).toMatchObject({ codecId: 'mp4a', codecName: 'MPEG-4/AAC', codec: { name: 'aac', id: 'mp4a' } });

    const mp3 = await mm.parseFile(path.join(samplePath, 'mp3', 'id3v2.4.mp3'));
    expect(mp3.format.codec).toBe('MPEG 1 Layer 3');
    expect(mp3.format.codecProfile).toBe('CBR');
    expect(mp3.format.audioCodec).toEqual({ name: 'mp3', profile: 'MPEG-1', bitrateMode: 'CBR' });
  });

  it('is a type which only accepts known codecs', () => {
    const codec: mm.ICodec = { name: 'pcm_s16be' };
    // @ts-expect-error: not a codec
    const unknown: mm.ICodec = { name: 'MPEG 1 Layer 3' };
    expect(codec.name).not.toBe(unknown.name);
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

describe('codec profile', () => {
  it.each([
    ['aac/adts-mpeg4.aac', 'LC'],
    ['mp4/he-aac.m4a', 'HE-AAC'],
    ['mp4/he-aac-v2.m4a', 'HE-AACv2'],
    ['mp4/usac-alac.m4a', 'xHE-AAC'],
    ['mp3/id3v2.4.mp3', 'MPEG-1'],
    ['wavpack/DSD128.wv', 'DSD'],
    ['picard/home.wv', undefined]
  ])('of %s is %s', async (file, profile) => {
    const { format, tracks } = await mm.parseFile(path.join(samplePath, file));
    expect(format.audioCodec?.profile).toBe(profile);
    expect(tracks.find(track => track.type === TrackType.audio)?.codec?.profile).toBe(profile);
  });
});

describe('bitrate mode', () => {
  it.each<[string, mm.ICodec['bitrateMode'], number | undefined]>([
    ['mp3/crc-info.mp3', 'CBR', undefined],
    ['mp3/crc-xing.mp3', 'VBR', 4]
  ])('of %s is %s, with VBR quality %s', async (file, bitrateMode, vbrQuality) => {
    const { format, tracks } = await mm.parseFile(path.join(samplePath, file));
    expect(format.audioCodec?.bitrateMode).toBe(bitrateMode);
    expect(format.audioCodec?.vbrQuality).toBe(vbrQuality);
    expect(tracks[0].codec).toEqual(format.audioCodec);
  });

  it('is VBR for a Xing header without the quality', async () => {
    const data = await readFile(path.join(samplePath, 'mp3', 'crc-xing.mp3'));
    const flags = data.indexOf('Xing') + 7;
    // The quality is the last field: without its flag the header ends before it
    expect(data[flags] & 8).toBe(8);
    data[flags] &= ~8;
    const { format } = await mm.parseBuffer(data, 'audio/mpeg');
    expect(format.audioCodec).toEqual({ name: 'mp3', profile: 'MPEG-1', bitrateMode: 'VBR' });
  });

  it('of DSDIFF has the code of the file as its ID', async () => {
    const { format } = await mm.parseFile(path.join(samplePath, 'dsdiff', 'DSD64.dff'));
    expect(format.audioCodec).toEqual({ name: 'dsd_msbf', id: 'DSD ', description: 'not compressed' });
  });
});

describe('codec description', () => {
  it.each([
    ['asf/issue_57.wma', 'Windows Media Audio 9.2'],
    ['aiff/M1F1-AlawC-AFsp.aif', 'Alaw 2:1'],
    ['dsdiff/DSD64.dff', 'not compressed'],
    ['video/firefox-vp8-opus.webm', 'OPUS'],
    // AIFF, not AIFF-C, names no compression
    ['aiff/sox-comment.aiff', undefined]
  ])('of %s is the text of the file: %s', async (file, description) => {
    const { format } = await mm.parseFile(path.join(samplePath, file));
    expect(format.audioCodec?.description).toBe(description);
  });

  it('of the video of an ASF file', async () => {
    const { format } = await mm.parseFile(path.join(samplePath, 'asf', 'elephant.asf'));
    expect(format.videoCodec).toEqual({
      name: 'msmpeg4v3',
      id: 'MP43',
      description: 'Microsoft MPEG-4 Video Codec V3'
    });
  });
});

describe('version of the encoder', () => {
  it.each([
    ['ogg/speex-with-comments.spx', 'Speex 1.2.1'],
    ['mpc/apev2.sv7.mpc', 'Musepack 1.15']
  ])('of %s is the tool: %s', async (file, tool) => {
    const { format } = await mm.parseFile(path.join(samplePath, file));
    expect(format.tool).toBe(tool);
  });
});

describe('getCodecDisplayName', () => {
  it.each<[mm.ICodec | undefined, string | undefined]>([
    [{ name: 'hevc' }, 'H.265/HEVC'],
    [{ name: 'mp3' }, 'MP3'],
    [{ name: 'pcm_s16le' }, 'PCM'],
    [{ name: 'pcm_f32be' }, 'PCM'],
    [{ name: 'pcm_alaw' }, 'G.711 A-law'],
    [{ name: 'pcm_mulaw' }, 'G.711 µ-law'],
    [{ name: 'subrip' }, 'SubRip'],
    // Profile and bitrate mode
    [{ name: 'aac', profile: 'LC' }, 'AAC LC'],
    [{ name: 'h264', profile: 'High' }, 'H.264/AVC High'],
    [{ name: 'wavpack', profile: 'DSD' }, 'WavPack DSD'],
    [{ name: 'mp3', profile: 'MPEG-1', bitrateMode: 'CBR' }, 'MP3 MPEG-1 CBR'],
    [{ name: 'mp3', profile: 'MPEG-1', bitrateMode: 'VBR' }, 'MP3 MPEG-1 VBR'],
    [{ name: 'mp3', profile: 'MPEG-2', bitrateMode: 'VBR', vbrQuality: 2 }, 'MP3 MPEG-2 V2'],
    [{ name: 'mp3', bitrateMode: 'VBR', vbrQuality: 0 }, 'MP3 V0'],
    // A profile which holds the name replaces it
    [{ name: 'aac', profile: 'HE-AAC' }, 'HE-AAC'],
    [{ name: 'aac', profile: 'xHE-AAC' }, 'xHE-AAC'],
    [{ name: 'dts', profile: 'DTS-HD MA' }, 'DTS-HD MA'],
    // Without a name: the text of the file, or else the code of the container
    [{ id: '0x0162', description: 'Windows Media Audio 10 Professional' }, 'Windows Media Audio 10 Professional'],
    [{ id: 'zzzz' }, 'zzzz'],
    [{ name: 'wmav2', id: '0x0161', description: 'Windows Media Audio 9.2' }, 'Windows Media Audio'],
    [{}, undefined],
    [undefined, undefined]
  ])('of %j is %s', (codec, name) => {
    expect(mm.getCodecDisplayName(codec)).toBe(name);
  });

  it('is not a property which objects inherit', () => {
    expect(mm.getCodecDisplayName({ name: 'toString' as mm.Codec, id: 'x' })).toBe('x');
    expect(mm.getCodecDisplayName({ name: 'pcm_bogus' as mm.Codec })).toBeUndefined();
  });

  it('gives the name of the codec only for an object with only the name', async () => {
    const { format } = await mm.parseFile(path.join(samplePath, 'mp3', 'crc-xing.mp3'));
    expect(mm.getCodecDisplayName(format.audioCodec)).toBe('MP3 MPEG-1 V4');
    expect(mm.getCodecDisplayName({ name: format.audioCodec?.name })).toBe('MP3');
  });

  it('has a name for the codec of each sample', () => {
    for (const [file, name] of [...audio, ...video, ...subtitles]) {
      expect(mm.getCodecDisplayName({ name }), file).toBeTruthy();
    }
  });
});
