import { TimestampFormat } from '../id3v2/ID3v2Token.js';
import type { ILyricsTag } from '../type.js';
import { isLrc, parseLrc } from './LyricsParser.js';

/** The latest time of an LRC time tag, 999:59.999, in milliseconds */
const maxLrcTime = 999 * 60000 + 59999;

/** A time tag at the start of a line, as the parser reads it */
const LEADING_TIME_TAG = /^\uFEFF?[ \t]*\[\d{1,3}:\d{2}(?:[.:]\d{1,3})?]/;

/** A line break at the start or the end of the text of an entry */
const LINE_BREAK_AT_EDGE = /^[\r\n]|[\r\n]$/;

/** The fields of a lyrics entry which give its LRC text */
interface ILrcEntry {
  text?: string | undefined;
  contentType?: number | undefined;
  timeStampFormat?: number | undefined;
  syncText: readonly { text: string; timestamp?: number | undefined }[];
}

/**
 * LRC line with a time tag of milliseconds, as `[mm:ss.xxx]`.
 * @param ms - Time in milliseconds
 * @param text - Text of the line
 */
export function lrcLine(ms: number, text: string): string {
  const seconds = ((ms % 60000) / 1000).toFixed(3).padStart(6, '0');
  return `[${String(Math.floor(ms / 60000)).padStart(2, '0')}:${seconds}]${text}`;
}

/**
 * The LRC text of an entry as the parser gives it for lyrics which are stored as LRC:
 * `text` holds the lines of `syncText` in order, next to the lines which have no time.
 * Stored as LRC again, the entry reads back as it is.
 *
 * @param entry - Lyrics entry
 * @returns The LRC text, or undefined when the entry is not of this form
 */
export function combinedLrc(entry: ILrcEntry): string | undefined {
  const { text, syncText } = entry;
  if (
    text === undefined ||
    syncText.length === 0 ||
    (entry.timeStampFormat ?? 2) !== 2 ||
    (entry.contentType ?? 1) !== 1
  ) {
    return;
  }
  const lines: string[] = [];
  let index = 0;
  for (const line of text.split('\n')) {
    const timed = syncText[index];
    if (timed?.timestamp !== undefined && timed.text === line) {
      lines.push(lrcLine(timed.timestamp, line));
      index++;
    } else {
      lines.push(line);
    }
  }
  if (index !== syncText.length) {
    return;
  }
  const lrc = lines.join('\n');
  // Only when the parser reads the same text and lines from it
  let parsed: ReturnType<typeof parseLrc>;
  try {
    parsed = parseLrc(lrc);
  } catch {
    return;
  }
  const same =
    parsed.text === text &&
    parsed.syncText.length === syncText.length &&
    parsed.syncText.every((line, i) => line.text === syncText[i].text && line.timestamp === syncText[i].timestamp);
  return same ? lrc : undefined;
}

/**
 * Lyrics as LRC text, such as an entry of `common.lyrics`.
 * A text which was stored as LRC keeps its lines without a time, the time tags are written as `[mm:ss.xxx]`.
 * Entries of words or syllables, as ID3 `SYLT` may hold, are joined to lines when line breaks mark the lines:
 * each line gets the time of its first word.
 * A line break within the text of an entry is written as a space, as LRC has one line per time tag.
 *
 * @param lyrics - Lyrics entry
 * @returns The LRC text, or undefined when the entry has no lines with a time in milliseconds
 */
export function lyricsToLrc(lyrics: ILyricsTag): string | undefined {
  const { syncText } = lyrics;
  if (lyrics.timeStampFormat !== TimestampFormat.milliseconds || syncText.length === 0) {
    return;
  }
  // Lines as a time and a text
  const lines: { time: number; text: string }[] = [];
  // An ID3 SYLT entry can be a word or a syllable: a line break, at the start or the end of an entry, then tells the lines apart
  const hasLineBreaks = syncText.some(line => LINE_BREAK_AT_EDGE.test(line.text));
  let startsLine = true;
  for (const line of syncText) {
    const text = line.text
      .replace(/^(?:\r\n?|\n)/, '')
      .replace(/(?:\r\n?|\n)$/, '')
      .replace(/\r\n?|\n/g, ' ');
    const time = line.timestamp;
    // LRC holds up to 999:59.999
    if (time === undefined || !Number.isInteger(time) || time < 0 || time > maxLrcTime) {
      return;
    }
    if (hasLineBreaks && !startsLine && !/^[\r\n]/.test(line.text)) {
      // Continues the line: the time of the word is not kept
      lines[lines.length - 1].text += text;
    } else {
      lines.push({ time, text });
    }
    startsLine = /[\r\n]$/.test(line.text);
  }
  // A text which starts with a time tag would read back as another line; so would a line without a time in the text
  const untimed = lyrics.text?.split('\n') ?? [];
  if (
    lines.some(line => LEADING_TIME_TAG.test(line.text)) ||
    untimed.some(line => LEADING_TIME_TAG.test(line.trim()))
  ) {
    return;
  }
  return combinedLrc(lyrics) ?? lines.map(line => lrcLine(line.time, line.text)).join('\n');
}

/**
 * Lyrics entry of LRC text, as the parser gives it for lyrics which are stored as LRC.
 * The entry can be written with `updateFile`, and gives the same lines with `lyricsToLrc`.
 *
 * @param lrc - LRC text
 * @returns The lyrics entry, or undefined when the text has no line with a time tag
 */
export function lrcToLyrics(lrc: string): ILyricsTag | undefined {
  return isLrc(lrc) ? parseLrc(lrc) : undefined;
}
