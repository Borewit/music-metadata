import { parseLrc } from '../../lrc/LyricsParser.js';
import { InvalidPatchError } from './errors.js';
import type { LyricsEntry, LyricsPatch, SynchronizedLyricsText } from './types.js';

/** Validated lyrics entry used by the format writers. */
export interface NormalizedLyricsEntry {
  text?: string | undefined;
  language?: string | undefined;
  descriptor?: string | undefined;
  contentType?: number | undefined;
  timeStampFormat?: number | undefined;
  syncText: readonly SynchronizedLyricsText[];
}

/**
 * Normalize every supported lyrics shape to the same entry list.
 *
 * A bare empty string, an empty array and `null` all mean "remove lyrics".
 * Explicit entries keep empty text, which allows round-tripping an empty
 * `USLT`/`LYRICS` value that carries a language or descriptor.
 */
export function normalizeLyrics(value: LyricsPatch | undefined): NormalizedLyricsEntry[] | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === null) {
    return null;
  }
  if (typeof value === 'string') {
    return value.length === 0 ? null : [{ text: value, syncText: [] }];
  }
  if (Array.isArray(value)) {
    return value.length === 0 ? null : value.map((entry, index) => normalizeEntry(entry, index));
  }
  if (typeof value === 'object') {
    return [normalizeEntry(value as LyricsEntry, 0)];
  }
  throw new InvalidPatchError('lyrics must be a string, a lyrics entry, an array of lyrics entries, or null');
}

/** Text representation for formats that store only un-synchronized lyrics. */
export function lyricsText(entry: NormalizedLyricsEntry): string {
  if (entry.text !== undefined) {
    return entry.text;
  }
  return entry.syncText.map(line => line.text).join('\n');
}

function lrcLine(ms: number, text: string): string {
  const seconds = ((ms % 60000) / 1000).toFixed(3).padStart(6, '0');
  return `[${String(Math.floor(ms / 60000)).padStart(2, '0')}:${seconds}]${text}`;
}

/** Serialize synchronized lyrics as LRC with millisecond timestamps. */
export function lyricsToLrc(entry: NormalizedLyricsEntry): string {
  if (entry.timeStampFormat !== 2) {
    throw new InvalidPatchError('Vorbis synchronized lyrics require millisecond timestamps');
  }
  const lines = entry.syncText.map(line => {
    if (line.timestamp === undefined) {
      throw new InvalidPatchError('Vorbis synchronized lyrics require millisecond timestamps');
    }
    if (/[\r\n]/.test(line.text)) {
      throw new InvalidPatchError('Vorbis synchronized lyrics line text must not contain CR or LF');
    }
    return lrcLine(line.timestamp, line.text);
  });
  return combinedLrc(entry) ?? lines.join('\n');
}

/**
 * The LRC text of an entry as the parser gives it for lyrics which are stored as LRC:
 * `text` holds the lines of `syncText` in order, next to the lines which have no time.
 * Stored as LRC again, the entry reads back as it is.
 *
 * @param entry - Lyrics entry
 * @returns The LRC text, or undefined when the entry is not of this form
 */
export function combinedLrc(entry: NormalizedLyricsEntry): string | undefined {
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
 * The stored LRC text from which an entry was read, so it is written back with its own time tags and spacing.
 *
 * @param entry - Lyrics entry, as the parser gives it for LRC text
 * @param sources - LRC texts as these are stored in the file
 * @returns The stored text, or undefined when none of the sources reads as this entry
 */
export function storedLrc(entry: unknown, sources: readonly string[]): string | undefined {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
    return;
  }
  const { text, syncText, timeStampFormat, contentType } = entry as LyricsEntry;
  if (
    typeof text !== 'string' ||
    !Array.isArray(syncText) ||
    syncText.length === 0 ||
    (timeStampFormat ?? 2) !== 2 ||
    (contentType ?? 1) !== 1
  ) {
    return;
  }
  return sources.find(source => {
    let parsed: ReturnType<typeof parseLrc>;
    try {
      parsed = parseLrc(source);
    } catch {
      return false;
    }
    return (
      parsed.text === text &&
      parsed.syncText.length === syncText.length &&
      parsed.syncText.every((line, i) => line.text === syncText[i]?.text && line.timestamp === syncText[i]?.timestamp)
    );
  });
}

function normalizeEntry(entry: string | LyricsEntry, index: number): NormalizedLyricsEntry {
  if (typeof entry === 'string') {
    return { text: entry, syncText: [] };
  }
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
    throw new InvalidPatchError(`lyrics[${index}] must be a string or a lyrics entry`);
  }
  const text = optionalString(entry.text, `lyrics[${index}].text`);
  const language = optionalString(entry.language, `lyrics[${index}].language`);
  const descriptor = optionalString(entry.descriptor, `lyrics[${index}].descriptor`);
  if (entry.contentType !== undefined && !Number.isInteger(entry.contentType)) {
    throw new InvalidPatchError(`lyrics[${index}].contentType must be an integer`);
  }
  if (entry.timeStampFormat !== undefined && !Number.isInteger(entry.timeStampFormat)) {
    throw new InvalidPatchError(`lyrics[${index}].timeStampFormat must be an integer`);
  }
  return {
    text,
    language,
    descriptor,
    contentType: entry.contentType,
    timeStampFormat: entry.timeStampFormat,
    syncText: normalizeSyncText(entry.syncText, index)
  };
}

function normalizeSyncText(
  value: readonly SynchronizedLyricsText[] | undefined,
  index: number
): readonly SynchronizedLyricsText[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new InvalidPatchError(`lyrics[${index}].syncText must be an array`);
  }
  return value.map((line, lineIndex) => {
    if (typeof line !== 'object' || line === null || Array.isArray(line) || typeof line.text !== 'string') {
      throw new InvalidPatchError(`lyrics[${index}].syncText[${lineIndex}] must have a text property`);
    }
    if (line.timestamp !== undefined && (!Number.isInteger(line.timestamp) || line.timestamp < 0)) {
      throw new InvalidPatchError(`lyrics[${index}].syncText[${lineIndex}].timestamp must be a non-negative integer`);
    }
    return { text: line.text, timestamp: line.timestamp ?? undefined };
  });
}

function optionalString(value: unknown, label: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new InvalidPatchError(`${label} must be a string`);
  }
  return value;
}
