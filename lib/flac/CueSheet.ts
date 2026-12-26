import { UINT64_BE } from 'token-types';
import { setChaptersByStart } from '../common/Chapters.js';
import type { INativeMetadataCollector } from '../common/MetadataCollector.js';
import type { IChapter, IOptions } from '../type.js';

export interface ICueSheetTrack {
  number: number;
  isAudio: boolean;
  /** Start in samples: that of index 1, which follows the pre-gap, or else of the first index */
  start: number;
}

export interface ICueSheet {
  /** Tracks, without the lead-out */
  tracks: ICueSheetTrack[];
  /** End of the last track, in samples */
  leadOut: number;
}

const headerLength = 396;
const trackLength = 36;
const indexLength = 12;

/**
 * Decode the CUESHEET metadata block
 * Ref: https://www.rfc-editor.org/rfc/rfc9639.html#section-8.7
 * @returns Cue sheet, or undefined if it is malformed
 */
export function parseCueSheet(data: Uint8Array): ICueSheet | undefined {
  if (data.length < headerLength) {
    return undefined;
  }
  const trackCount = data[headerLength - 1];
  const tracks: ICueSheetTrack[] = [];
  let offset = headerLength;
  let indexCount = 0;
  for (let i = 0; i < trackCount; ++i) {
    if (offset + trackLength > data.length) {
      return undefined;
    }
    const trackOffset = Number(UINT64_BE.get(data, offset));
    const track: ICueSheetTrack = {
      number: data[offset + 8],
      isAudio: (data[offset + 21] & 0x80) === 0,
      start: trackOffset
    };
    indexCount = data[offset + 35];
    offset += trackLength;
    if (offset + indexCount * indexLength > data.length) {
      return undefined;
    }
    for (let j = 0; j < indexCount; ++j, offset += indexLength) {
      if (data[offset + 8] === 1) {
        track.start = trackOffset + Number(UINT64_BE.get(data, offset));
      }
    }
    if (!Number.isSafeInteger(track.start)) {
      return undefined;
    }
    tracks.push(track);
  }
  // The last track is the lead-out, the only one without index points
  const leadOut = indexCount === 0 ? tracks.pop() : undefined;
  return leadOut && { tracks, leadOut: leadOut.start };
}

/** Titles by track number, from a cue sheet in text form: the metadata block holds no titles */
function parseTitles(cueSheet: string): Map<number, string> {
  const titles = new Map<number, string>();
  let track: number | undefined;
  for (const line of cueSheet.split(/[\r\n]+/)) {
    const [, command, value] = /^(TRACK|TITLE)\s+(.*)$/i.exec(line.trim()) ?? [];
    if (command?.toUpperCase() === 'TRACK') {
      track = Number.parseInt(value, 10);
    } else if (command && track !== undefined) {
      titles.set(track, value.replace(/^"|"$/g, ''));
    }
  }
  return titles;
}

/**
 * Convert the audio tracks of the cue sheet to common chapters, titled by the `CUESHEET` comment if there is one
 */
export function mapCueSheetChapters(
  metadata: INativeMetadataCollector,
  options: IOptions,
  { tracks, leadOut }: ICueSheet
): void {
  const { sampleRate } = metadata.format;
  if (!sampleRate) {
    return;
  }
  const comment = metadata.native.vorbis?.find(({ id }) => id.toUpperCase() === 'CUESHEET')?.value;
  const titles = parseTitles(typeof comment === 'string' ? comment : '');
  const chapters = tracks
    .filter(({ isAudio }) => isAudio)
    .map(
      ({ number, start }): IChapter => ({
        title: titles.get(number) ?? '',
        start: start / sampleRate,
        sampleOffset: start
      })
    );
  setChaptersByStart(metadata, options, chapters, leadOut / sampleRate);
}
