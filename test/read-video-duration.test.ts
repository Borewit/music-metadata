import path from 'node:path';
import * as mm from '../lib/index.js';
import { Parsers } from './helpers/metadata-parsers.js';
import { samplePath } from './helpers/util.js';

const { TrackType } = mm;
const videoSamples = path.join(samplePath, 'video');

/** Seconds of AAC audio at 22050 Hz, including the 1024 samples the encoder adds at the start */
const aac = (seconds: number) => (seconds * 22050 + 1024) / 22050;

interface IVideoSample {
  file: string;
  mimeType: string;
  /**
   * - `always`: the header holds no duration, it is only known with the `duration` option
   * - `large files`: as `always`, but a file as small as these fixtures is read to the end anyway
   */
  scan?: 'always' | 'large files';
  /** `format.duration`: how long the file plays, which is the longest track */
  duration: number;
  /** `format.containerDuration` */
  containerDuration: number;
  /** Duration of the video track, where the container gives one per track */
  video?: number;
  /** Duration of the first audio track, where the container gives one per track */
  audio?: number;
  /** Duration of the second audio track, if there is one */
  secondAudio?: number;
  /** Duration of the track which is neither video nor audio, if there is one */
  other?: number;
  /** Number of tracks */
  tracks: number;
  /** Number of audio tracks, by default all tracks but the video track */
  audioTracks?: number;
  /** Width and height of the video, by default 32x24 */
  size?: [width: number, height: number];
  /** Rotation for display, clockwise */
  rotation?: number;
}

/** 3 seconds of video and 2 seconds of AAC audio: the audio track leaves out the samples the encoder adds at the start */
const mp4V3A2 = { duration: 3, containerDuration: 3, video: 3, audio: 2, tracks: 2 };
/** 3 seconds of video and 2 seconds of Opus audio in WebM: `format.duration` is the duration of the segment */
const webmV3A2 = { duration: 3, containerDuration: 3, video: 3, audio: 2.008, tracks: 2 };

/**
 * Fixtures of `test/samples/video/README.md`: 32x24 video at 10 frames per second.
 * Named `v<seconds of video>-a<seconds of audio>`.
 * The durations of the container and the video track are those of `ffprobe`.
 */
const samples: IVideoSample[] = [
  // MP4, QuickTime and 3GPP
  { file: 'moov-at-end-v3-a2.mp4', mimeType: 'video/mp4', ...mp4V3A2 },
  {
    file: 'moov-at-start-v2-a3.mp4',
    mimeType: 'video/mp4',
    duration: 3,
    containerDuration: 3,
    video: 2,
    audio: 3,
    tracks: 2
  },
  {
    // The video starts 1 second after the audio
    file: 'video-starts-at-1-v2-a3.mp4',
    mimeType: 'video/mp4',
    duration: 3,
    containerDuration: 3,
    video: 2,
    audio: 3,
    tracks: 2
  },
  {
    // The audio starts 1.5 seconds after the video, and ends after it: the file plays until the audio ends
    file: 'audio-starts-at-1.5-v2-a1.mp4',
    mimeType: 'video/mp4',
    duration: 2.5,
    containerDuration: 2.5,
    video: 2,
    audio: aac(1),
    tracks: 2
  },
  {
    // The first second is cut off by an edit list, which the durations of the tracks follow
    file: 'trimmed-start-v2-a1.mp4',
    mimeType: 'video/mp4',
    duration: 2,
    containerDuration: 2,
    video: 2,
    audio: 1,
    tracks: 2
  },
  { file: 'video-only-v3.mp4', mimeType: 'video/mp4', duration: 3, containerDuration: 3, video: 3, tracks: 1 },
  { file: 'rotated-90-v3-a2.mp4', mimeType: 'video/mp4', ...mp4V3A2, rotation: 270 },
  { file: 'b-frames-v3-a2.mp4', mimeType: 'video/mp4', ...mp4V3A2 },
  { file: 'h264-v3-a2.mp4', mimeType: 'video/mp4', ...mp4V3A2 },
  { file: 'av1-v3-a2.mp4', mimeType: 'video/mp4', ...mp4V3A2, size: [64, 64] },
  { file: 'two-audio-tracks-v3-a2-a3.mp4', mimeType: 'video/mp4', ...mp4V3A2, secondAudio: 3, tracks: 3 },
  { file: 'quicktime-v3-a2.mov', mimeType: 'video/quicktime', ...mp4V3A2 },
  { file: 'motion-jpeg-v3-a2.mov', mimeType: 'video/quicktime', ...mp4V3A2 },
  { file: 'timecode-v3-a2.mov', mimeType: 'video/quicktime', ...mp4V3A2, other: 3, tracks: 3, audioTracks: 1 },
  { file: '3gpp-v3-a2.3gp', mimeType: 'video/3gpp', ...mp4V3A2 },
  // Fragmented MP4: the edit list is not applied to the track durations
  ...['fragmented-v3-a2.mp4', 'dash-sidx-v3-a2.mp4'].map(file => ({
    file,
    mimeType: 'video/mp4',
    ...mp4V3A2,
    duration: 3.046484,
    containerDuration: 3.046484,
    video: 3.046484,
    audio: aac(2)
  })),
  {
    file: 'chrome-vp9-opus.mp4',
    mimeType: 'video/mp4',
    duration: 2.933,
    containerDuration: 2.933,
    video: 2.932833,
    audio: 2.885667,
    tracks: 2
  },
  // Matroska and WebM with a duration in the header
  { file: 'webm-v3-a2.webm', mimeType: 'video/webm', ...webmV3A2 },
  { file: 'index-at-start-v3-a2.webm', mimeType: 'video/webm', ...webmV3A2 },
  { file: 'vp9-v3-a2.webm', mimeType: 'video/webm', ...webmV3A2 },
  { file: 'av1-v3-a2.webm', mimeType: 'video/webm', ...webmV3A2, size: [64, 64] },
  {
    file: 'webm-v2-a3.webm',
    mimeType: 'video/webm',
    duration: 3.008,
    containerDuration: 3.008,
    video: 2,
    audio: 3.008,
    tracks: 2
  },
  {
    file: 'two-audio-tracks-v3-a2-a3.webm',
    mimeType: 'video/webm',
    duration: 3.008,
    containerDuration: 3.008,
    video: 3,
    audio: 2.008,
    secondAudio: 3.008,
    tracks: 3
  },
  { file: 'matroska-v3-a2.mkv', mimeType: 'video/x-matroska', ...webmV3A2, audio: 2.046 },
  { file: 'mpeg2-v3-a2.mkv', mimeType: 'video/x-matroska', ...webmV3A2, audio: 2.022 },
  {
    // The subtitle ends after 4 seconds
    file: 'subtitles-v3-a2-s4.mkv',
    mimeType: 'video/x-matroska',
    duration: 4,
    containerDuration: 4,
    video: 3,
    audio: 2.046,
    other: 4,
    tracks: 3,
    audioTracks: 1
  },
  // Recorded by Chrome: a duration in the header, none per track
  { file: 'chrome-vp8-opus.webm', mimeType: 'video/webm', duration: 2.867257, containerDuration: 2.867257, tracks: 2 },
  {
    file: 'chrome-vp9-video-only.webm',
    mimeType: 'video/webm',
    duration: 2.80018,
    containerDuration: 2.80018,
    tracks: 1
  },
  // WebM without a duration in the header, as Firefox records it
  {
    file: 'webm-live-v3-a2.webm',
    mimeType: 'video/webm',
    scan: 'always',
    duration: 3,
    containerDuration: 3,
    video: 3,
    audio: 1.9945,
    tracks: 2
  },
  {
    file: 'webm-live-video-only-v3.webm',
    mimeType: 'video/webm',
    scan: 'always',
    duration: 3,
    containerDuration: 3,
    video: 3,
    tracks: 1
  },
  {
    file: 'firefox-vp8-opus.webm',
    mimeType: 'video/webm',
    scan: 'always',
    duration: 3.0195,
    containerDuration: 3.0195,
    video: 2.993,
    audio: 3.0195,
    tracks: 2
  },
  {
    file: 'firefox-video-only.webm',
    mimeType: 'video/webm',
    scan: 'always',
    duration: 2.973,
    containerDuration: 2.973,
    video: 2.973,
    tracks: 1
  },
  // ASF has one duration, for the file
  { file: 'windows-media-v3-a2.wmv', mimeType: 'video/x-ms-wmv', duration: 3.046, containerDuration: 3.046, tracks: 2 },
  { file: 'windows-media-v2-a3.wmv', mimeType: 'video/x-ms-wmv', duration: 3.018, containerDuration: 3.018, tracks: 2 },
  { file: 'windows-media-video-only-v3.wmv', mimeType: 'video/x-ms-wmv', duration: 3, containerDuration: 3, tracks: 1 },
  // Ogg
  {
    file: 'theora-vorbis-v3-a2.ogv',
    mimeType: 'video/ogg',
    scan: 'large files',
    duration: 3,
    containerDuration: 3,
    video: 3,
    audio: 2,
    tracks: 2
  },
  {
    file: 'theora-video-only-v3.ogv',
    mimeType: 'video/ogg',
    scan: 'large files',
    duration: 3,
    containerDuration: 3,
    video: 3,
    tracks: 1
  },
  // AVI
  {
    file: 'avi-v2-a3.avi',
    mimeType: 'video/x-msvideo',
    duration: 3.056327,
    containerDuration: 3.056327,
    video: 2.1,
    audio: 3.056327,
    tracks: 2
  }
];

const tolerance = 0.0005;

function checkDuration(actual: number | undefined, expected: number | undefined, message: string): void {
  if (expected === undefined) {
    expect(actual, message).toBeUndefined();
  } else {
    expect(actual, message).toBeTypeOf('number');
    expect(actual as number, message).closeTo(expected, tolerance);
  }
}

function checkFormat(format: mm.IFormat, sample: IVideoSample, withDuration: boolean): void {
  const video = format.trackInfo.filter(track => track.type === TrackType.video);
  const audio = format.trackInfo.filter(track => track.type === TrackType.audio);
  const other = format.trackInfo.filter(track => track.type !== TrackType.video && track.type !== TrackType.audio);

  const audioTracks = sample.audioTracks ?? sample.tracks - 1;
  const [width, height] = sample.size ?? [32, 24];

  expect(format.hasVideo, 'format.hasVideo').toBe(true);
  expect(format.hasAudio, 'format.hasAudio').toBe(audioTracks > 0);
  expect(format.trackInfo, 'format.trackInfo').toHaveLength(sample.tracks);
  expect(video, 'video tracks').toHaveLength(1);
  expect(audio, 'audio tracks').toHaveLength(audioTracks);
  expect(video[0].video?.pixelWidth, 'width of the video').toBe(width);
  expect(video[0].video?.pixelHeight, 'height of the video').toBe(height);
  expect(video[0].video?.rotation, 'rotation of the video').toBe(sample.rotation);

  checkDuration(format.duration, withDuration ? sample.duration : undefined, 'format.duration');
  checkDuration(
    format.containerDuration,
    withDuration ? sample.containerDuration : undefined,
    'format.containerDuration'
  );
  checkDuration(video[0].duration, withDuration ? sample.video : undefined, 'duration of the video track');
  checkDuration(audio[0]?.duration, withDuration ? sample.audio : undefined, 'duration of the audio track');
  checkDuration(
    audio[1]?.duration,
    withDuration ? sample.secondAudio : undefined,
    'duration of the second audio track'
  );
  checkDuration(other[0]?.duration, withDuration ? sample.other : undefined, 'duration of the other track');
}

describe('Duration of video files', () => {
  describe.each(samples)('$file', sample => {
    const filePath = path.join(videoSamples, sample.file);

    for (const parser of Parsers) {
      it(`${parser.description}, with the duration option`, async () => {
        const { format } = await parser.parse(filePath, sample.mimeType, { duration: true });
        checkFormat(format, sample, true);
      });
    }

    it.skipIf(sample.scan === 'large files')(
      sample.scan ? 'gives no duration without the duration option' : 'gives the same without the duration option',
      async () => {
        const { format } = await mm.parseFile(filePath);
        checkFormat(format, sample, !sample.scan);
      }
    );
  });
});
