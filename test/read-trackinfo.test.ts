import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fromFile } from 'strtok3';
import { CombinedTagMapper } from '../lib/common/CombinedTagMapper.js';
import { MetadataCollector } from '../lib/common/MetadataCollector.js';
import { createAudioTrackInfo } from '../lib/common/TrackInfo.js';
import * as mm from '../lib/index.js';
import { IdentificationHeader } from '../lib/ogg/vorbis/Vorbis.js';
import { samplePath } from './helpers/util.js';

const { TrackType } = mm;

describe('metadata.tracks', () => {
  it('maps the tags of a track separately from those of the file', async () => {
    const events: unknown[] = [];
    const metadata = new MetadataCollector({ observer: ({ tag }) => events.push(tag.id) });
    const track: mm.ITrackInfo = { id: 1, type: TrackType.audio };
    const tags = [
      { id: '©ART', value: 'Singer' },
      { id: 'covr', value: { format: 'image/png', data: new Uint8Array() } }
    ];
    await metadata.addTag('iTunes', '©nam', 'Title of the file');
    await metadata.addTag('iTunes', tags[1].id, tags[1].value);
    metadata.addTrackTags(track, 'iTunes', tags);
    metadata.addStreamInfo(track);
    track.duration = 2;

    const { common, tracks, quality, format } = metadata.toCommonMetadata();
    expect(common).toEqual({ title: 'Title of the file' });
    expect(tracks).toEqual([
      { id: 1, type: TrackType.audio, duration: 2, common: { artist: 'Singer' }, native: { iTunes: tags } }
    ]);
    expect(format.trackInfo, 'without the tags').toStrictEqual([{ id: 1, type: TrackType.audio, duration: 2 }]);
    expect(quality.warnings, 'one warning for a tag of both').toStrictEqual([{ message: 'Empty picture tag found' }]);
    expect(events, 'only the tags of the file are reported').toStrictEqual(['title']);
  });

  it('keeps a tag about the release or the file as a native tag only', () => {
    const metadata = new MetadataCollector();
    const track: mm.ITrackInfo = {};
    const tags = [
      { id: '©nam', value: 'Title' },
      { id: '©alb', value: 'Album' },
      { id: 'aART', value: 'Band' },
      { id: 'trkn', value: '1/9' },
      { id: 'pgap', value: 1 }
    ];
    metadata.addTrackTags(track, 'iTunes', tags);
    metadata.addStreamInfo(track);
    expect(metadata.tracks).toEqual([{ common: { title: 'Title' }, native: { iTunes: tags } }]);
  });

  it('keeps a value of an unexpected type as a native tag only', async () => {
    const { tagMappers } = new CombinedTagMapper();
    for (const tagType of ['iTunes', 'matroska'] as const) {
      for (const id of Object.keys(tagMappers[tagType].tagMap)) {
        for (const value of [20240101, true, Uint8Array.of(1, 2)]) {
          const metadata = new MetadataCollector();
          expect(() => metadata.addTrackTags({}, tagType, [{ id, value }]), `${id}: ${value}`).not.toThrow();
        }
      }
    }
    const metadata = new MetadataCollector();
    const tags = [
      { id: 'mdta:date', value: 20240101 },
      { id: '----:com.apple.iTunes:replaygain_track_gain', value: 1 }
    ];
    const track: mm.ITrackInfo = {};
    metadata.addTrackTags(track, 'iTunes', tags);
    metadata.addStreamInfo(track);
    for (const { id, value } of tags) {
      await metadata.addTag('iTunes', id, value);
    }
    expect(metadata.tracks).toEqual([{ common: {}, native: { iTunes: tags } }]);
    expect(metadata.common, 'the same for a tag of the file').toEqual({});
    expect(metadata.native.iTunes).toStrictEqual(tags);
  });

  it('reports a warning about a tag of the track only', () => {
    const metadata = new MetadataCollector();
    metadata.addTrackTags({}, 'iTunes', [{ id: 'covr', value: { format: 'image/png', data: new Uint8Array() } }]);
    expect(metadata.quality.warnings).toStrictEqual([{ message: 'Empty picture tag found' }]);
  });

  it('holds the single track of an audio file, of which the tags are those of the file', async () => {
    const { common, format, tracks } = await mm.parseFile(path.join(samplePath, 'flac', '04 Long Drive.flac'));
    expect(common.title).toBeTypeOf('string');
    expect(tracks).toEqual([{ ...format.trackInfo[0], common: {}, native: {} }]);
    expect(tracks[0].common.getArtist()).toBeUndefined();
  });

  it('shares its types with the metadata of the file', () => {
    expectTypeOf<mm.IAudioMetadata>().toExtend<mm.ITagContainer>();
    expectTypeOf<mm.ITrack>().toExtend<mm.ITagContainer<mm.ITrackCommon>>();
    expectTypeOf<mm.ICommonMetadata>().toExtend<mm.ITrackCommon>();
    expectTypeOf<mm.ITrackCommon>().not.toHaveProperty('album');
    expectTypeOf<mm.IFormat>().toExtend<mm.IStreamFormat>();
    expectTypeOf<mm.ITrack>().toExtend<mm.IStreamFormat>();
  });
});

describe('format.trackInfo', () => {
  describe('Bitrate normalization', () => {
    for (const bitrate of [
      undefined,
      0,
      -1,
      -128000,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      0.5,
      128000
    ]) {
      it(`normalizes ${bitrate} for explicit tracks and single-stream fallback`, () => {
        const metadata = new MetadataCollector();
        if (bitrate !== undefined) {
          metadata.setFormat('bitrate', bitrate);
        }
        metadata.addStreamInfo({ type: TrackType.audio, bitrate });
        const fallback = createAudioTrackInfo(metadata.format);
        for (const track of [metadata.format.trackInfo[0], fallback]) {
          if (bitrate !== undefined && Number.isFinite(bitrate) && bitrate > 0) {
            expect(track.bitrate).toBe(bitrate);
          } else {
            expect(track).not.toHaveProperty('bitrate');
          }
        }
        expect(Object.is(metadata.format.bitrate, bitrate)).toBe(true);
      });
    }

    it('decodes signed Vorbis bitrate hints before mapping them to tracks', () => {
      const data = new Uint8Array(IdentificationHeader.len);
      const view = new DataView(data.buffer);
      view.setInt32(9, -1, true);
      view.setInt32(13, -128000, true);
      view.setInt32(17, 64000, true);
      const header = IdentificationHeader.get(data, 0);
      expect(header).toMatchObject({ bitrateMax: -1, bitrateNominal: -128000, bitrateMin: 64000 });
      const metadata = new MetadataCollector();
      metadata.setFormat('bitrate', header.bitrateNominal);
      expect(createAudioTrackInfo(metadata.format)).not.toHaveProperty('bitrate');
    });
  });

  describe('Single audio streams', () => {
    const samples = [
      'mp3/id3v2.4.mp3',
      "flac/MusicBrainz - Beth Hart - Sinner's Prayer.flac",
      "ape/MusicBrainz - Beth Hart - Sinner's Prayer.ape",
      'wav/alaw.wav',
      'aiff/M1F1-int8-AFsp.aif',
      "wavpack/MusicBrainz - Beth Hart - Sinner's Prayer.wv",
      'mpc/apev2.sv7.mpc',
      'mpc/bach-goldberg-variatians-05.sv8.mpc',
      'dsf/2L-110_stereo-5644k-1b_04_0.1-sec.dsf',
      'dsdiff/DSD64.dff'
    ];
    for (const sample of samples) {
      it(sample, async () => {
        const { format } = await mm.parseFile(path.join(samplePath, sample), { duration: true });
        expect(format.trackInfo).toHaveLength(1);
        const [track] = format.trackInfo;
        expect(track.type).toBe(TrackType.audio);
        expect(track.video).toBeUndefined();
        expect(track.codecName).toBe(format.codec);
        expect(track.codecProfile).toBe(format.codecProfile);
        expect(track.duration).toBe(format.duration);
        expect(track.bitrate).toBe(format.bitrate);
        expect(track.lossless).toBe(format.lossless);
        expect(track.audio.samplingFrequency).toBe(format.sampleRate);
        expect(track.audio.channels).toBe(format.numberOfChannels);
        expect(track.audio.bitDepth).toBe(format.bitsPerSample);
        expect(track.audio.numberOfSamples).toBe(format.numberOfSamples);
      });
    }

    it('returns identical tracks from file, buffer and stream APIs', async () => {
      const file = path.join(samplePath, 'mp3/id3v2.4.mp3');
      const buffer = await readFile(file);
      const options = { duration: true };
      const fileMetadata = await mm.parseFile(file, options);
      const bufferMetadata = await mm.parseBuffer(buffer, { path: file }, options);
      const streamMetadata = await mm.parseStream(
        Readable.from([buffer], { objectMode: false }),
        { path: file, size: buffer.length },
        options
      );
      expect(bufferMetadata.format.trackInfo).toStrictEqual(fileMetadata.format.trackInfo);
      expect(streamMetadata.format.trackInfo).toStrictEqual(fileMetadata.format.trackInfo);
    });
  });

  describe('ASF', () => {
    it('describes audio stream properties', async () => {
      const { format } = await mm.parseFile(path.join(samplePath, 'asf', 'issue_57.wma'));
      expect(format.trackInfo).toStrictEqual([
        {
          id: 1,
          type: TrackType.audio,
          codecId: '0x0161',
          codecName: 'Windows Media Audio 9.2',
          bitrate: 128639,
          lossless: false,
          audio: { bitDepth: 16, channels: 2, samplingFrequency: 44100 }
        }
      ]);
    });

    it('describes audio and video streams', async () => {
      const { format } = await mm.parseFile(path.join(samplePath, 'asf', 'elephant.asf'));
      expect(format.trackInfo).toHaveLength(2);
      const [audio, video] = format.trackInfo;
      expect(audio).toMatchObject({ id: 1, type: TrackType.audio, codecName: 'Windows Media Audio V2' });
      expect(audio.audio).toStrictEqual({ bitDepth: 16, channels: 1, samplingFrequency: 8000 });
      expect(video).toMatchObject({
        id: 2,
        type: TrackType.video,
        codecId: 'MP43',
        codecName: 'Microsoft MPEG-4 Video Codec V3'
      });
      expect(video.video).toStrictEqual({ pixelWidth: 160, pixelHeight: 120 });
      expect(video.audio).toBeUndefined();
    });
  });

  describe('Matroska', () => {
    it('describes WebM tracks and applies container defaults', async () => {
      const { format } = await mm.parseFile(path.join(samplePath, 'matroska', 'big-buck-bunny_trailer-short.vp8.webm'));
      expect(format.trackInfo).toHaveLength(2);
      const [video, audio] = format.trackInfo;
      expect(video).toMatchObject({ id: 1, type: TrackType.video, codecId: 'V_VP8', codecName: 'VP8' });
      expect(video.video).toStrictEqual({
        displayHeight: 360,
        displayWidth: 640,
        pixelHeight: 360,
        pixelWidth: 640,
        frameRate: 25
      });
      expect(audio).toMatchObject({ id: 2, type: TrackType.audio, codecId: 'A_VORBIS', codecName: 'Vorbis' });
      expect(audio.audio).toStrictEqual({ channels: 1, samplingFrequency: 44100 });
      for (const track of format.trackInfo) {
        expect(track).toMatchObject({
          flagDefault: true,
          flagEnabled: true,
          flagLacing: true,
          flagForced: false,
          language: 'eng'
        });
      }
    });

    it.each([
      ['h264-v3-a2.mp4', 'avc1', 'H.264/AVC'],
      ['av1-v3-a2.mp4', 'av01', 'AV1'],
      ['av1-v3-a2.webm', 'V_AV1', 'AV1'],
      ['chrome-vp9-opus.mp4', 'vp09', 'VP9'],
      ['vp9-v3-a2.webm', 'V_VP9', 'VP9'],
      ['3gpp-v3-a2.3gp', 'mp4v', 'MPEG-4 Visual'],
      ['matroska-v3-a2.mkv', 'V_MPEG4/ISO/ASP', 'MPEG-4 Visual'],
      ['mpeg2-v3-a2.mkv', 'V_MPEG2', 'MPEG-2 Video']
    ])('names the video codec of %s', async (file, codecId, codecName) => {
      const { format } = await mm.parseFile(path.join(samplePath, 'video', file));
      expect(format.trackInfo.find(track => track.type === TrackType.video)).toMatchObject({ codecId, codecName });
    });

    it('keeps commentary, subtitles and their languages separate', async () => {
      const { format } = await mm.parseFile(path.join(samplePath, 'matroska', 'matroska-test-w1-test5-short.mkv'));
      expect(format.trackInfo).toHaveLength(11);
      const [video, audio, ...others] = format.trackInfo;
      expect(video).toMatchObject({
        id: 1,
        type: TrackType.video,
        codecId: 'V_MPEG4/ISO/AVC',
        codecName: 'H.264/AVC',
        flagLacing: false,
        duration: 2,
        bitrate: 8008580
      });
      expect(video.video).toMatchObject({ pixelWidth: 1024, pixelHeight: 576 });
      expect(audio.audio).toStrictEqual({ channels: 2, samplingFrequency: 48000 });
      const subtitles = others.filter(track => track.type === TrackType.subtitle);
      expect(subtitles).toHaveLength(8);
      expect(subtitles.map(track => track.language)).toStrictEqual([
        'eng',
        'hun',
        'ger',
        'fre',
        'spa',
        'ita',
        'jpn',
        'und'
      ]);
      expect(subtitles.every(track => track.codecId === 'S_TEXT/UTF8' && !track.audio && !track.video)).toBe(true);
      const commentary = others.find(track => track.type === TrackType.audio);
      expect(commentary).toMatchObject({ id: 9, name: 'Commentary', flagDefault: false });
      expect(commentary.audio).toStrictEqual({ channels: 1, outputSamplingFrequency: 44100, samplingFrequency: 22050 });
    });
  });

  describe('MPEG-4', () => {
    it('describes audio, video and caption tracks independently', async () => {
      const { format } = await mm.parseFile(path.join(samplePath, 'mp4', 'Mr. Pickles S02E07 My Dear Boy.mp4'));
      expect(format.trackInfo).toHaveLength(4);
      const [audio, video, alternateAudio, captions] = format.trackInfo;
      expect(audio).toMatchObject({
        id: 1,
        type: TrackType.audio,
        codecId: 'mp4a',
        codecName: 'MPEG-4/AAC',
        language: 'eng',
        flagEnabled: true,
        lossless: false
      });
      expect(audio.audio).toStrictEqual({ bitDepth: 16, channels: 2, samplingFrequency: 48000 });
      expect(audio.duration).closeTo(679.4, 0.001);
      expect(audio.bitrate).closeTo(124766.37, 0.01);
      expect(video).toMatchObject({ id: 2, type: TrackType.video, codecId: 'avc1', codecName: 'H.264/AVC' });
      expect(video.video).toMatchObject({
        pixelWidth: 1916,
        pixelHeight: 1076,
        displayWidth: 1916,
        displayHeight: 1076
      });
      expect(video.video.frameRate).closeTo(23.97603721, 0.000001);
      expect(video.duration).closeTo(679.3867, 0.001);
      expect(video.bitrate).closeTo(5105810.91, 0.01);
      expect(video.audio).toBeUndefined();
      expect(alternateAudio).toMatchObject({ id: 3, type: TrackType.audio, codecName: 'AC-3', flagEnabled: false });
      expect(alternateAudio.audio).toStrictEqual({ bitDepth: 16, channels: 2, samplingFrequency: 48000 });
      expect(captions).toMatchObject({ id: 4, type: TrackType.subtitle, codecName: 'CEA-608' });
      expect(captions.audio).toBeUndefined();
    });
  });

  describe('Kinds of tracks, known to an observer before the media data', () => {
    for (const { file, hasAudio, hasVideo } of [
      { file: 'mp4/frag_bunny.mp4', hasAudio: true, hasVideo: true },
      { file: 'mp4/fragmented-duration.mp4', hasAudio: true, hasVideo: true },
      { file: 'matroska/matroska-test-w1-test5-short.mkv', hasAudio: true, hasVideo: true },
      { file: 'matroska/fixture-null.webm', hasAudio: false, hasVideo: true },
      { file: 'matroska/alac-in-matroska-short.mka', hasAudio: true, hasVideo: false },
      { file: 'ogg/audio.vorbis.ogg', hasAudio: true, hasVideo: false },
      { file: 'ogg/ogg-theora-skeleton-v3.ogg', hasAudio: false, hasVideo: true }
    ]) {
      it(file, async () => {
        const tokenizer = await fromFile(path.join(samplePath, file));
        const known = new Error('The kinds of tracks are known');
        let kinds: { hasAudio?: boolean; hasVideo?: boolean } | undefined;
        try {
          const parsing = mm.parseFromTokenizer(tokenizer, {
            observer: ({ metadata }) => {
              const { hasAudio, hasVideo } = metadata.format;
              if (hasAudio !== undefined && hasVideo !== undefined) {
                kinds = { hasAudio, hasVideo };
                // Cancels the parsing
                throw known;
              }
            }
          });
          await expect(parsing).rejects.toBe(known);
          expect(kinds).toStrictEqual({ hasAudio, hasVideo });
          expect(tokenizer.position, 'position in the file').toBeLessThan((tokenizer.fileInfo.size as number) / 10);
          // The same as a complete parse gives
          const { format } = await mm.parseFile(path.join(samplePath, file));
          expect({ hasAudio: format.hasAudio, hasVideo: format.hasVideo }).toStrictEqual(kinds);
        } finally {
          await tokenizer.close();
        }
      });
    }
  });
});
