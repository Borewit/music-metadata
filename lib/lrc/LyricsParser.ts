import { defaultMaxMetadataEntries } from '../common/Allocation.js';
import { makeUnexpectedFileContentError } from '../ParseError.js';
import { type IComment, type ILyricsTag, type ILyricsText, LyricsContentType, TimestampFormat } from '../type.js';

// LRC time tag: `[mm:ss.xx]`, also accepting `[m:ss]`, `[mmm:ss.xxx]` and `[mm:ss:xx]`
const TIME_TAG = '\\[\\d{1,3}:\\d{2}(?:[.:]\\d{1,3})?]';
// A line counts as LRC when it starts with a time tag
const LRC_LINE_REGEX = new RegExp(`^[^\\S\\n]*${TIME_TAG}`, 'm');
// One or more leading time tags; several tags repeat the line at each timestamp
const LEADING_TIME_TAGS_REGEX = new RegExp(`^\\s*((?:${TIME_TAG}\\s*)+)`);
const TIME_TAG_REGEX = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?]/g;

export class LyricsContentError extends makeUnexpectedFileContentError('lyrics') {}

/**
 * @param input Lyrics text
 * @returns true if the text contains at least one LRC time-tagged line
 */
export function isLrc(input: string): boolean {
  return LRC_LINE_REGEX.test(input);
}

export function parseLyrics(input: string, maxLines = defaultMaxMetadataEntries): ILyricsTag {
  if (isLrc(input)) {
    return parseLrc(input, maxLines);
  }
  return toUnsyncedLyrics(input);
}

/**
 * Complete a reader-produced lyrics value with the fields required by
 * `ILyricsTag`. ID3 USLT/ULT values are plain comments before this step.
 */
export function normalizeLyricsTag(lyrics: IComment & Partial<ILyricsTag>): ILyricsTag {
  return {
    ...lyrics,
    contentType: lyrics.contentType ?? LyricsContentType.lyrics,
    timeStampFormat: lyrics.timeStampFormat ?? TimestampFormat.notSynchronized,
    syncText: lyrics.syncText ?? []
  };
}

export function toUnsyncedLyrics(lyrics: string): ILyricsTag {
  return {
    contentType: LyricsContentType.lyrics,
    timeStampFormat: TimestampFormat.notSynchronized,
    text: lyrics.trim(),
    syncText: []
  };
}

/**
 * Parse LRC (Lyrics) formatted text
 * Ref: https://en.wikipedia.org/wiki/LRC_(file_format)
 *
 * A line carrying several time tags, like `[00:12.00][01:15.30]Chorus`, yields one entry per tag;
 * in that case the entries are ordered by timestamp, otherwise source order is kept.
 * @param lrcString
 * @param maxLines Maximum number of input lines, and of decoded entries
 */
export function parseLrc(lrcString: string, maxLines = defaultMaxMetadataEntries): ILyricsTag {
  let lineCount = 1;
  for (let offset = lrcString.indexOf('\n'); offset >= 0; offset = lrcString.indexOf('\n', offset + 1)) {
    ++lineCount;
  }
  if (lineCount > maxLines) {
    throw new LyricsContentError(`Line count ${lineCount} exceeds entry limit ${maxLines}`);
  }
  const lines = lrcString.split('\n');
  const syncText: ILyricsText[] = [];
  let repeatedLines = false;

  for (const line of lines) {
    const match = line.match(LEADING_TIME_TAGS_REGEX);
    if (match) {
      const text = line.slice(match[0].length).trim();
      const timeTags = [...match[1].matchAll(TIME_TAG_REGEX)];
      if (syncText.length + timeTags.length > maxLines) {
        throw new LyricsContentError(`Line count ${syncText.length + timeTags.length} exceeds entry limit ${maxLines}`);
      }
      repeatedLines ||= timeTags.length > 1;
      for (const [, minutes, seconds, fraction] of timeTags) {
        // The fraction is a decimal fraction of a second: `.5`, `.50` and `.500` are all 500 ms
        const ms = fraction ? Number.parseInt(fraction.padEnd(3, '0'), 10) : 0;
        const timestamp = (Number.parseInt(minutes, 10) * 60 + Number.parseInt(seconds, 10)) * 1000 + ms;
        syncText.push({ timestamp, text });
      }
    }
  }

  if (repeatedLines) {
    // Array.prototype.sort is stable: equal timestamps keep source order
    syncText.sort((a, b) => (a.timestamp as number) - (b.timestamp as number));
  }

  return {
    contentType: LyricsContentType.lyrics,
    timeStampFormat: TimestampFormat.milliseconds,
    text: syncText.map(line => line.text).join('\n'),
    syncText
  };
}
