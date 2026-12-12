import { getMaxChapterCount } from '../../common/Allocation.js';
import type { INativeMetadataCollector } from '../../common/MetadataCollector.js';
import type { IChapter, IOptions } from '../../type.js';

/** Matches the number and the property of a chapter comment, e.g. `CHAPTER001NAME` */
export const chapterKey = /^CHAPTER(\d{2,})(NAME|URL)?$/i;

/** @return Time in seconds, or undefined if it is not formatted as `HH:MM:SS.mmm` */
function parseTime(value: string): number | undefined {
  const match = /^(\d{1,6}):([0-5]?\d):([0-5]?\d)(?:\.(\d+))?$/.exec(value.trim());
  if (!match) {
    return undefined;
  }
  const [, hours, minutes, seconds, fraction = '0'] = match;
  return Number(`${Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds)}.${fraction}`);
}

/**
 * Convert the chapter comments, which are in the native Vorbis tags, to common chapters.
 * Call it when the duration is determined: the comments hold no ends, so a chapter ends
 * where the next one starts, and the last one with the audio.
 * Ref: https://wiki.xiph.org/Chapter_Extension
 */
export function mapVorbisChapters(metadata: INativeMetadataCollector, options: IOptions): void {
  const entries = new Map<number, { time?: string; name?: string; url?: string }>();
  for (const { id, value } of metadata.native.vorbis ?? []) {
    const match = chapterKey.exec(id);
    if (!match || typeof value !== 'string') {
      continue;
    }
    const number = Number(match[1]);
    const entry = entries.get(number) ?? {};
    entries.set(number, entry);
    entry[(match[2]?.toLowerCase() ?? 'time') as 'time' | 'name' | 'url'] = value;
  }

  let chapters: IChapter[] = [];
  for (const [number, { time, name, url }] of entries) {
    const start = time === undefined ? undefined : parseTime(time);
    if (start === undefined) {
      metadata.addWarning(`Vorbis chapter ${number} has no valid start time`);
      continue;
    }
    chapters.push({ title: name ?? '', start, ...(url ? { url: { url, description: '' } } : {}) });
  }
  if (chapters.length === 0) {
    return;
  }
  chapters.sort((left, right) => left.start - right.start);

  chapters.forEach((chapter, index) => {
    const end = index + 1 < chapters.length ? chapters[index + 1].start : metadata.format.duration;
    if (end !== undefined && end > chapter.start) {
      chapter.end = end;
    }
  });

  const maxChapterCount = getMaxChapterCount(options);
  if (chapters.length > maxChapterCount) {
    metadata.addWarning(`Chapter count exceeds the ${maxChapterCount} chapter limit`);
    chapters = chapters.slice(0, maxChapterCount);
  }
  metadata.setFormat('chapters', chapters);
}
