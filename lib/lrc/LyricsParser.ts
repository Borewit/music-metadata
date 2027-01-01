import { defaultMaxMemoryAllocation, defaultMaxMetadataEntries } from '../common/Allocation.js';
import { makeUnexpectedFileContentError } from '../ParseError.js';
import {
  type IComment,
  type ILyricsLine,
  type ILyricsTag,
  type ISynchronizedLyricsFrame,
  LyricsContentType,
  TimestampFormat
} from '../type.js';
import { lineOfWords, syncTextToLines, trimWords } from './LyricsLines.js';

// LRC time tag: `[mm:ss.xx]`, also accepting `[m:ss]`, `[mmm:ss.xxx]` and `[mm:ss:xx]`
const TIME_TAG = '\\[\\d{1,3}:\\d{2}(?:[.:]\\d{1,3})?]';
// A line counts as LRC when it starts with a time tag. Lines end with LF, CRLF or CR.
// Leading whitespace excludes line terminators, to keep the scan linear.
const LRC_LINE_REGEX = new RegExp(`(?:^\\uFEFF?|[\\r\\n])[ \\t]*${TIME_TAG}`);
const LINE_BREAK_REGEX = /\r\n?|\n/;
// One or more leading time tags; several tags repeat the line at each timestamp
const LEADING_TIME_TAGS_REGEX = new RegExp(`^\\uFEFF?[ \\t]*((?:${TIME_TAG}[ \\t]*)+)`);
const TIME_TAG_REGEX = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?]/g;
// Time tag of a word, as enhanced LRC has it within a line: `<mm:ss.xx>`
const WORD_TIME_TAG_REGEX = /<(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?>/g;
// LRC ID tag, like `[ar:Artist]` or `[offset:+100]`. Other bracketed text, like `[Verse 1: Name]`, is lyrics.
export const ID_TAG_REGEX = /^\[(?:al|ar|au|by|id|la|length|lr|offset|re|ti|tool|ve|#):[^\]]*]$/i;
// The offset ID tag, in milliseconds: a positive value makes the lyrics appear sooner
const OFFSET_TAG_REGEX = /^\[offset:\s*([+-]?\d+)\s*]$/i;

export class LyricsContentError extends makeUnexpectedFileContentError('lyrics') {}

/**
 * @param input Lyrics text
 * @returns true if the text contains at least one LRC time-tagged line
 */
export function isLrc(input: string): boolean {
  return LRC_LINE_REGEX.test(input);
}

export function parseLyrics(
  input: string,
  maxLines = defaultMaxMetadataEntries,
  maxTextLength = defaultMaxMemoryAllocation
): ILyricsTag {
  if (isLrc(input)) {
    return parseLrc(input, maxLines, maxTextLength);
  }
  return toUnsyncedLyrics(input);
}

/**
 * Complete a reader-produced lyrics value with the fields required by
 * `ILyricsTag`. ID3 USLT/ULT values are plain comments before this step, SYLT values hold `syncText`.
 */
export function normalizeLyricsTag(lyrics: IComment & Partial<ISynchronizedLyricsFrame>): ILyricsTag {
  const { syncText, ...entry } = lyrics;
  return {
    ...entry,
    contentType: lyrics.contentType ?? LyricsContentType.lyrics,
    timeStampFormat: lyrics.timeStampFormat ?? TimestampFormat.notSynchronized,
    lines: syncTextToLines(syncText ?? [])
  };
}

export function toUnsyncedLyrics(lyrics: string): ILyricsTag {
  return {
    contentType: LyricsContentType.lyrics,
    timeStampFormat: TimestampFormat.notSynchronized,
    text: lyrics.trim(),
    lines: []
  };
}

interface ILrcEntry extends ILyricsLine {
  timestamp: number;
  /** Lines without a time tag which follow this entry */
  untimed: string[];
}

/**
 * @returns The time of an LRC time tag in milliseconds
 */
function tagTime(minutes: string, seconds: string, fraction: string | undefined): number {
  // The fraction is a decimal fraction of a second: `.5`, `.50` and `.500` are all 500 ms
  const ms = fraction ? Number.parseInt(fraction.padEnd(3, '0'), 10) : 0;
  return (Number.parseInt(minutes, 10) * 60 + Number.parseInt(seconds, 10)) * 1000 + ms;
}

/** A word of a line of enhanced LRC; text before the first word time tag has no time of its own */
interface ILrcWord {
  timestamp?: number;
  text: string;
}

/**
 * Split a line of enhanced LRC into its words.
 * A tag without text, as the one which ends a line, is skipped.
 * @param text Text of the line, after its time tag
 * @param maxWords Maximum number of words
 * @returns The words, or undefined when the line has no word time tag
 */
function parseWords(text: string, maxWords: number): ILrcWord[] | undefined {
  const words: ILrcWord[] = [];
  // The limit must hold before more decoded data is retained
  const addWord = (word: ILrcWord) => {
    if (words.length >= maxWords) {
      throw new LyricsContentError('Word count exceeds entry limit');
    }
    words.push(word);
  };
  let timestamp: number | undefined;
  let offset = 0;
  let tagged = false;
  for (const match of text.matchAll(WORD_TIME_TAG_REGEX)) {
    tagged = true;
    if (match.index > offset) {
      addWord({ timestamp, text: text.slice(offset, match.index) });
    }
    timestamp = tagTime(match[1], match[2], match[3]);
    offset = match.index + match[0].length;
  }
  if (!tagged) {
    return;
  }
  if (offset < text.length) {
    addWord({ timestamp, text: text.slice(offset) });
  }
  return trimWords(words);
}

/**
 * Parse LRC (Lyrics) formatted text
 * Ref: https://en.wikipedia.org/wiki/LRC_(file_format)
 *
 * Lines end with LF, CRLF or CR.
 * A line carrying several time tags, like `[00:12.00][01:15.30]Chorus`, yields one entry per tag;
 * in that case the entries are ordered by timestamp, otherwise source order is kept.
 *
 * The `[offset:]` ID tag shifts every timestamp: a positive value, in milliseconds, makes the
 * lyrics appear sooner, and no timestamp goes below zero.
 * The word time tags of enhanced LRC, like `<00:12.50>`, give the words of a line.
 * In a line with several time tags, the word times are those of the earliest one, and are moved for the others.
 * A line without a time tag is kept without a time, after the timed line it follows.
 * ID tags, like `[ar:Artist]`, and blank lines are skipped.
 * @param lrcString
 * @param maxLines Maximum number of input lines, and of decoded lines and words
 * @param maxTextLength Maximum length of the decoded text; a line with several time tags is repeated in it
 */
export function parseLrc(
  lrcString: string,
  maxLines = defaultMaxMetadataEntries,
  maxTextLength = defaultMaxMemoryAllocation
): ILyricsTag {
  // Count the lines before splitting, to reject excessive input without allocating it
  let lineCount = 1;
  for (let offset = 0; offset < lrcString.length; ++offset) {
    const char = lrcString.charCodeAt(offset);
    if (char === 0x0a || (char === 0x0d && lrcString.charCodeAt(offset + 1) !== 0x0a)) {
      ++lineCount;
    }
  }
  if (lineCount > maxLines) {
    throw new LyricsContentError(`Line count ${lineCount} exceeds entry limit ${maxLines}`);
  }
  const entries: ILrcEntry[] = [];
  const leading: string[] = [];
  let offsetMs = 0;
  let repeatedLines = false;
  // The number of lines with a time, of which the words count instead of the line
  let entryCount = 0;
  // The length of the decoded text: its lines, with a line break between two of them
  let textLength = 0;
  let textLineCount = 0;
  // A repeated line expands the text: bound it before it is built
  const addLine = (text: string) => {
    textLength += text.length + (textLineCount++ > 0 ? 1 : 0);
    if (textLength > maxTextLength) {
      throw new LyricsContentError(`Lyrics text length exceeds allocation limit ${maxTextLength}`);
    }
  };

  for (const line of lrcString.split(LINE_BREAK_REGEX)) {
    const match = line.match(LEADING_TIME_TAGS_REGEX);
    if (!match) {
      const text = line.trim();
      const offsetMatch = OFFSET_TAG_REGEX.exec(text);
      if (offsetMatch) {
        const offset = Number.parseInt(offsetMatch[1], 10);
        if (Number.isSafeInteger(offset)) {
          offsetMs = offset;
        }
      } else if (text.length > 0 && !ID_TAG_REGEX.test(text)) {
        addLine(text);
        (entries.length > 0 ? entries[entries.length - 1].untimed : leading).push(text);
      }
      continue;
    }
    const source = line.slice(match[0].length).trim();
    let tagCount = 0;
    // The words are read once per line, whatever the number of time tags which repeat it
    const lineWords = parseWords(source, maxLines - entryCount);
    // The word times are those of the earliest time of the line: a repetition moves them
    let firstTime = Number.POSITIVE_INFINITY;
    if (lineWords) {
      for (const [, minutes, seconds, fraction] of match[1].matchAll(TIME_TAG_REGEX)) {
        firstTime = Math.min(firstTime, tagTime(minutes, seconds, fraction));
      }
    }
    // Iterate lazily: the entry limit must hold before more decoded data is retained
    for (const [, minutes, seconds, fraction] of match[1].matchAll(TIME_TAG_REGEX)) {
      const lineTime = tagTime(minutes, seconds, fraction);
      entryCount += lineWords?.length || 1;
      if (entryCount > maxLines) {
        throw new LyricsContentError(`Line count ${entryCount} exceeds entry limit ${maxLines}`);
      }
      // Text before the first word time tag has the time of the line
      const line = lineWords
        ? lineOfWords(
            lineTime,
            lineWords.map(({ timestamp, text }) => ({
              timestamp: timestamp === undefined ? lineTime : timestamp + lineTime - firstTime,
              text
            }))
          )
        : { timestamp: lineTime, text: source };
      addLine(line.text);
      entries.push({ ...line, timestamp: lineTime, untimed: [] });
      ++tagCount;
    }
    repeatedLines ||= tagCount > 1;
  }

  if (repeatedLines) {
    // Array.prototype.sort is stable: equal timestamps keep source order
    entries.sort((a, b) => a.timestamp - b.timestamp);
  }

  if (offsetMs !== 0) {
    // A positive offset makes the lyrics appear sooner, so it is subtracted;
    // a line cannot start before the track does. Applied after sorting, to keep the order of the lines.
    for (const entry of entries) {
      entry.timestamp = Math.max(0, entry.timestamp - offsetMs);
      for (const word of entry.words ?? []) {
        word.timestamp = Math.max(0, word.timestamp - offsetMs);
      }
    }
  }

  const lines: ILyricsLine[] = [];
  const addUntimed = (texts: string[]) => {
    for (const text of texts) {
      lines.push({ text });
    }
  };
  addUntimed(leading);
  for (const { untimed, ...line } of entries) {
    // The offset can take a word to the start of its line
    lines.push(line.words ? lineOfWords(line.timestamp, line.words) : line);
    addUntimed(untimed);
  }

  return {
    contentType: LyricsContentType.lyrics,
    timeStampFormat: TimestampFormat.milliseconds,
    text: lines.map(line => line.text).join('\n'),
    lines
  };
}
