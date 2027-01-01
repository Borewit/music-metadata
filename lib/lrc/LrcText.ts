import { TimestampFormat } from '../id3v2/ID3v2Token.js';
import type { ILyricsLine, ILyricsTag } from '../type.js';
import { sameLines } from './LyricsLines.js';
import { ID_TAG_REGEX, isLrc, parseLrc } from './LyricsParser.js';

/** The latest time of an LRC time tag, 999:59.999, in milliseconds */
const maxLrcTime = 999 * 60000 + 59999;

/** A time tag at the start of a line, as the parser reads it */
const LEADING_TIME_TAG = /^\uFEFF?[ \t]*\[\d{1,3}:\d{2}(?:[.:]\d{1,3})?]/;

/** A time tag of a word, as the parser reads it */
const WORD_TIME_TAG = /<\d{1,3}:\d{2}(?:[.:]\d{1,3})?>/;

/** The fields of a lyrics entry which give its LRC text */
interface ILrcEntry {
  text?: string | undefined;
  contentType?: number | undefined;
  timeStampFormat?: number | undefined;
  lines: readonly ILyricsLine[];
}

/**
 * @param ms - Time in milliseconds
 * @returns The time as `mm:ss.xxx`
 */
function lrcTime(ms: number): string {
  const seconds = ((ms % 60000) / 1000).toFixed(3).padStart(6, '0');
  return `${String(Math.floor(ms / 60000)).padStart(2, '0')}:${seconds}`;
}

/** LRC holds whole milliseconds, up to 999:59.999 */
function isLrcTime(ms: number | undefined): ms is number {
  return ms !== undefined && Number.isInteger(ms) && ms >= 0 && ms <= maxLrcTime;
}

/** Options of `lyricsToLrc` */
export interface ILrcOptions {
  /**
   * Write the time of each word, as enhanced LRC has it: `[00:01.000]<00:01.000>Strang<00:01.300>ers`.
   * Not every player reads these word time tags; default: `true`.
   */
  wordTimes?: boolean;
}

/**
 * The LRC text of lines with a time in milliseconds
 * @returns The LRC text, or undefined when LRC cannot hold the lines
 */
export function linesToLrc(lines: readonly ILyricsLine[], wordTimes = true): string | undefined {
  const oneLine = (text: string) => text.replace(/\r\n?|\n/g, ' ').trim();
  const output: string[] = [];
  let timed = false;
  for (const line of lines) {
    const text = oneLine(line.text);
    if (LEADING_TIME_TAG.test(text)) {
      // Would read back as the time of the line
      return;
    }
    if (line.timestamp === undefined) {
      if (ID_TAG_REGEX.test(text)) {
        // Would read back as a tag, such as the offset of the lyrics
        return;
      }
      output.push(text);
      continue;
    }
    if (!isLrcTime(line.timestamp)) {
      if (text === '') {
        // A line without text, such as an end marker, is no reason to give up the lyrics
        continue;
      }
      return;
    }
    if (wordTimes && WORD_TIME_TAG.test(text)) {
      // Would read back as the time of a word
      return;
    }
    let content = text;
    if (wordTimes && line.words?.length) {
      if (!line.words.every(word => isLrcTime(word.timestamp))) {
        return;
      }
      // Some players read only words which follow a time tag, so the first word gets one as well
      content = line.words.map(word => `<${lrcTime(word.timestamp)}>${word.text.replace(/\r\n?|\n/g, ' ')}`).join('');
    }
    output.push(`[${lrcTime(line.timestamp)}]${content}`);
    timed = true;
  }
  return timed ? output.join('\n') : undefined;
}

/**
 * The LRC text of an entry as the parser gives it for lyrics which are stored as LRC: `text` holds the text of `lines`.
 * Lines of which only some have a time can be stored as LRC only, also without `text`.
 * Stored as LRC again, the entry reads back as it is.
 *
 * @param entry - Lyrics entry
 * @returns The LRC text, or undefined when the entry is not of this form
 */
export function combinedLrc(entry: ILrcEntry): string | undefined {
  const { lines } = entry;
  const text = lines.map(line => line.text).join('\n');
  if (
    (entry.text === undefined ? lines.every(line => line.timestamp !== undefined) : entry.text !== text) ||
    (entry.timeStampFormat ?? 2) !== 2 ||
    (entry.contentType ?? 1) !== 1
  ) {
    return;
  }
  const lrc = linesToLrc(lines);
  if (lrc === undefined) {
    return;
  }
  // Only when the parser reads the same lines from it
  try {
    return sameLines(parseLrc(lrc).lines, lines) ? lrc : undefined;
  } catch {
    return;
  }
}

/**
 * Lyrics as LRC text, such as an entry of `common.lyrics`, with the time tags written as `[mm:ss.xxx]`.
 * The words of a line are written with their time, as enhanced LRC, unless `wordTimes` is `false`.
 * A line without text is skipped when LRC cannot hold its time.
 * A line break within the text of a line is written as a space, as LRC has one line per time tag.
 *
 * @param lyrics - Lyrics entry
 * @param options - Options
 * @returns The LRC text, or undefined when the entry has no lines with a time in milliseconds, or LRC cannot hold these
 */
export function lyricsToLrc(lyrics: ILyricsTag, options: ILrcOptions = {}): string | undefined {
  return lyrics.timeStampFormat === TimestampFormat.milliseconds
    ? linesToLrc(lyrics.lines, options.wordTimes)
    : undefined;
}

/**
 * Lyrics entry of LRC text, as the parser gives it for lyrics which are stored as LRC.
 * The entry can be written with `updateFile`, and gives the same lines with `lyricsToLrc`.
 *
 * @param lrc - LRC text, which can hold a time for each word, as enhanced LRC
 * @returns The lyrics entry, or undefined when the text has no line with a time tag
 */
export function lrcToLyrics(lrc: string): ILyricsTag | undefined {
  return isLrc(lrc) ? parseLrc(lrc) : undefined;
}
