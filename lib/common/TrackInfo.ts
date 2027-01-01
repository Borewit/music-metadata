import { type IFormat, type ITag, type ITrackInfo, TrackType } from '../type.js';
import type { INativeMetadataCollector } from './MetadataCollector.js';

/** Return a bitrate only when it conveys a finite, positive value. */
export function normalizeBitrate(bitrate: number | undefined): number | undefined {
  return bitrate !== undefined && Number.isFinite(bitrate) && bitrate > 0 ? bitrate : undefined;
}

/** Map the format of a single audio stream to the shared track abstraction. */
export function createAudioTrackInfo(format: IFormat): ITrackInfo {
  const audio: NonNullable<ITrackInfo['audio']> = {};
  const track: ITrackInfo = { type: TrackType.audio, audio };
  if (format.audioCodec !== undefined) {
    track.codec = { ...format.audioCodec };
  }
  if (format.codec !== undefined) {
    track.codecName = format.codec;
  }
  if (format.codecProfile !== undefined) {
    track.codecProfile = format.codecProfile;
  }
  if (format.duration !== undefined) {
    track.duration = format.duration;
  }
  const bitrate = normalizeBitrate(format.bitrate);
  if (bitrate !== undefined) {
    track.bitrate = bitrate;
  }
  if (format.lossless !== undefined) {
    track.lossless = format.lossless;
  }
  if (format.sampleRate !== undefined) {
    audio.samplingFrequency = format.sampleRate;
  }
  if (format.numberOfChannels !== undefined) {
    audio.channels = format.numberOfChannels;
  }
  if (format.bitsPerSample !== undefined) {
    audio.bitDepth = format.bitsPerSample;
  }
  if (format.numberOfSamples !== undefined) {
    audio.numberOfSamples = format.numberOfSamples;
  }
  return track;
}

/** Derive whole-file statistics without treating an audio bitrate as a video bitrate. */
export function finalizeContainerInfo(metadata: INativeMetadataCollector, fileSize?: number): void {
  const { format } = metadata;
  let duration = format.containerDuration;
  if (duration === undefined) {
    const durations = format.trackInfo
      .filter(track => track.type === TrackType.audio || track.type === TrackType.video)
      .map(track => track.duration);
    if (
      durations.length > 0 &&
      durations.every(
        (duration): duration is number => duration !== undefined && duration > 0 && Number.isFinite(duration)
      )
    ) {
      duration = durations.reduce((maximum, trackDuration) => Math.max(maximum, trackDuration), 0);
    } else if (!format.hasVideo) {
      duration = format.duration;
    }
  }
  if (duration !== undefined && Number.isFinite(duration) && duration > 0) {
    metadata.setFormat('containerDuration', duration);
    // The duration is how long the file plays, not the length of the audio as it is stored
    metadata.setFormat('duration', metadata.playbackDuration ?? duration);
    if (fileSize !== undefined && Number.isSafeInteger(fileSize) && fileSize > 0) {
      const bitrate = (8 * fileSize) / duration;
      if (Number.isFinite(bitrate)) {
        metadata.setFormat('overallBitrate', bitrate);
      }
    }
  }
}

/** Format-neutral property of a track which a tag of that track can provide */
export type TrackTagProperty = 'name' | 'comment' | 'description' | 'language';

/**
 * Fill the format-neutral properties of a track from the tags of that track.
 * A value the container gives itself is kept, except an undetermined language; of several tags the first one counts.
 * @param track Track to complete
 * @param tags Native tags of that track
 * @param toProperty Tells which property a native tag ID provides
 */
export function applyTrackTags(
  track: ITrackInfo,
  tags: ITag[],
  toProperty: (id: string) => TrackTagProperty | undefined
): void {
  const given = new Set<TrackTagProperty>();
  for (const { id, value } of tags) {
    const property = toProperty(id);
    if (!property || typeof value !== 'string' || value === '' || given.has(property)) {
      continue;
    }
    if (!track[property] || (property === 'language' && track.language === 'und')) {
      track[property] = value;
    }
    given.add(property);
  }
}
