import type { VorbisComment } from '../../tokens/vorbis.js';
import type { IChapter } from '../../type.js';
import { InvalidPatchError, UnsupportedFeatureError } from '../core/errors.js';

/** A chapter number has three digits */
const maxChapters = 1000;
/** The hours have two digits */
const maxTime = 100 * 3600 * 1000;

function milliseconds(value: unknown, timeScale: unknown): number {
  if (
    typeof value !== 'number' ||
    typeof timeScale !== 'number' ||
    !(value >= 0 && value < Number.POSITIVE_INFINITY) ||
    !(timeScale > 0 && timeScale < Number.POSITIVE_INFINITY)
  ) {
    throw new InvalidPatchError('Invalid Vorbis chapter time or time scale');
  }
  return Math.round((value * 1000) / timeScale);
}

function formatTime(time: number): string {
  const pad = (value: number, length = 2) => String(Math.floor(value)).padStart(length, '0');
  return `${pad(time / 3_600_000)}:${pad((time / 60_000) % 60)}:${pad((time / 1000) % 60)}.${pad(time % 1000, 3)}`;
}

/**
 * Encode chapters as Vorbis comments.
 * https://wiki.xiph.org/Chapter_Extension
 */
export function makeChapterComments(chapters: readonly IChapter[]): VorbisComment[] {
  if (!Array.isArray(chapters) || chapters.length > maxChapters) {
    throw new InvalidPatchError(`Vorbis chapters must be an array of at most ${maxChapters} chapters`);
  }
  const starts = Array.from(chapters as readonly IChapter[], chapter => {
    if (chapter === null || typeof chapter !== 'object') {
      throw new InvalidPatchError('Invalid Vorbis chapter');
    }
    const start = milliseconds(chapter.start, chapter.timeScale ?? 1);
    if (start >= maxTime) {
      throw new InvalidPatchError('A Vorbis chapter must start before 100 hours');
    }
    return start;
  });
  // The example of the specification counts from 1; only a full list needs number 0
  const first = chapters.length === maxChapters ? 0 : 1;
  return (chapters as readonly IChapter[]).flatMap((chapter, index) => {
    const start = starts[index];
    const next = starts[index + 1];
    if (next < start) {
      throw new InvalidPatchError('Vorbis chapters must be in the order of their start');
    }
    if (chapter.end !== undefined) {
      const end = milliseconds(chapter.end, chapter.timeScale ?? 1);
      if (end < start) {
        throw new InvalidPatchError('A Vorbis chapter cannot end before it starts');
      }
      if (next !== undefined && end !== next) {
        throw new UnsupportedFeatureError('A Vorbis chapter must end where the next one starts');
      }
    }
    if (chapter.image !== undefined || chapter.url?.description) {
      throw new UnsupportedFeatureError('Vorbis chapters do not support pictures or URL descriptions');
    }
    if (chapter.subtitles !== undefined || chapter.comments !== undefined) {
      throw new UnsupportedFeatureError('Vorbis chapters do not support subtitles or comments');
    }
    if (typeof chapter.title !== 'string' || (chapter.url !== undefined && typeof chapter.url?.url !== 'string')) {
      throw new InvalidPatchError('The title and the URL of a Vorbis chapter must be strings');
    }
    const key = `CHAPTER${String(first + index).padStart(3, '0')}`;
    return [
      { key, value: formatTime(start) },
      { key: `${key}NAME`, value: chapter.title },
      ...(chapter.url ? [{ key: `${key}URL`, value: chapter.url.url }] : [])
    ];
  });
}
