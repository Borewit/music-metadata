import { combinedLrc, entriesArePartsOfLines, lrcLine, lyricsToLrc, trimLineBreaks } from '../../lrc/LrcText.js';
import { parseLrc } from '../../lrc/LyricsParser.js';
import { type ILyricsText, LyricsContentType, TimestampFormat } from '../../type.js';
import { InvalidPatchError } from './errors.js';
import type { LyricsEntry, LyricsPatch, SynchronizedLyricsText } from './types.js';

export { combinedLrc };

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
  const { syncText } = entry;
  // ID3 SYLT can hold words, in which line breaks mark the lines
  return entriesArePartsOfLines(entry)
    ? trimLineBreaks(syncText.map(word => word.text).join(''))
    : syncText.map(line => trimLineBreaks(line.text)).join('\n');
}

/**
 * Serialize synchronized lyrics as LRC with millisecond timestamps, for Vorbis comments.
 * Words, in which line breaks mark the lines, are written as enhanced LRC.
 */
export function vorbisLrc(entry: NormalizedLyricsEntry): string {
  if (entry.timeStampFormat !== 2) {
    throw new InvalidPatchError('Vorbis synchronized lyrics require millisecond timestamps');
  }
  for (const line of entry.syncText) {
    if (line.timestamp === undefined) {
      throw new InvalidPatchError('Vorbis synchronized lyrics require millisecond timestamps');
    }
    if (/[\r\n]/.test(trimLineBreaks(line.text))) {
      throw new InvalidPatchError('Vorbis synchronized lyrics line text must not contain CR or LF');
    }
  }
  const combined = combinedLrc(entry);
  if (combined !== undefined) {
    return combined;
  }
  if (!entry.syncText.some(line => /[\r\n]/.test(line.text))) {
    return entry.syncText.map(line => lrcLine(line.timestamp as number, line.text)).join('\n');
  }
  const lrc = lyricsToLrc(
    {
      contentType: LyricsContentType.lyrics,
      timeStampFormat: TimestampFormat.milliseconds,
      syncText: entry.syncText as ILyricsText[],
      ...(entry.text === undefined ? {} : { text: entry.text })
    },
    { wordTimes: true }
  );
  if (lrc === undefined) {
    throw new InvalidPatchError('Vorbis synchronized lyrics cannot be written as LRC');
  }
  return lrc;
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

/** LRC text as it is stored in a lyrics tag */
export interface LrcSource {
  text: string;
  /** Tag type which holds the text, undefined for a text this snapshot saw written */
  tagType?: string;
  language?: string;
  descriptor?: string;
}

/**
 * The stored LRC text of each entry, each used once: first of the lyrics tag with the same language and descriptor,
 * then, for an entry left without, the only stored text left which reads as the entry
 * @return The stored text by entry index
 */
export function matchSources(entries: readonly unknown[], lrcSources: readonly LrcSource[]): Map<number, LrcSource> {
  const sources = [...lrcSources];
  const matched = new Map<number, LrcSource>();
  const claim = (index: number, source: LrcSource | undefined) => {
    if (source) {
      matched.set(index, source);
      sources.splice(sources.indexOf(source), 1);
    }
  };
  const lyricsEntries = entries.map(entry =>
    typeof entry === 'object' && entry !== null && !Array.isArray(entry) ? (entry as LyricsEntry) : undefined
  );
  lyricsEntries.forEach((entry, index) => {
    if (entry && !matched.has(index)) {
      const same = sources.filter(
        source =>
          (source.language ?? '') === (entry.language ?? '') && (source.descriptor ?? '') === (entry.descriptor ?? '')
      );
      const text = storedLrc(
        entry,
        same.map(source => source.text)
      );
      claim(
        index,
        same.find(source => text !== undefined && source.text === text)
      );
    }
  });
  // A stored text which an entry holds as it is, is not taken for another entry
  for (const entry of lyricsEntries) {
    const index = entry?.syncText?.length ? -1 : sources.findIndex(source => source.text === entry?.text);
    if (index >= 0) {
      sources.splice(index, 1);
    }
  }
  lyricsEntries.forEach((entry, index) => {
    if (entry && !matched.has(index)) {
      const matches = sources.filter(source => storedLrc(entry, [source.text]) !== undefined);
      claim(index, matches.length === 1 ? matches[0] : undefined);
    }
  });
  return matched;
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
