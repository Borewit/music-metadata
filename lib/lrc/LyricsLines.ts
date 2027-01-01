import type { ILyricsLine, ILyricsText, ILyricsWord } from '../type.js';

/**
 * Take the line breaks off both ends of the text of a `SYLT` entry, where these mark the lines
 * @returns The text, and the number of line breaks before and after it; the ones of a text of only line breaks are before it
 */
function splitLineBreaks(text: string): { before: number; text: string; after: number } {
  const isLineBreak = (index: number) => text[index] === '\n' || text[index] === '\r';
  let start = 0;
  let end = text.length;
  while (start < end && isLineBreak(start)) {
    ++start;
  }
  while (end > start && isLineBreak(end - 1)) {
    --end;
  }
  const count = (lineBreaks: string) => lineBreaks.match(/\r\n?|\n/g)?.length ?? 0;
  return { before: count(text.slice(0, start)), text: text.slice(start, end), after: count(text.slice(end)) };
}

/**
 * Trim the words of a line as its text: no whitespace at both ends of the line, and no whitespace twice between two words.
 * Words without text are left out.
 */
export function trimWords<T extends { text: string }>(words: readonly T[]): T[] {
  const trimmed: T[] = [];
  for (const word of words) {
    const last = trimmed[trimmed.length - 1];
    const text = !last || /\s$/.test(last.text) ? word.text.trimStart() : word.text;
    if (text !== '') {
      trimmed.push({ ...word, text });
    }
  }
  while (trimmed.length > 0) {
    const last = trimmed[trimmed.length - 1];
    last.text = last.text.trimEnd();
    if (last.text !== '') {
      break;
    }
    trimmed.pop();
  }
  return trimmed;
}

/**
 * @param timestamp - Time of the line
 * @param words - Words of the line; a single word which starts with the line says no more than the line
 */
export function lineOfWords(timestamp: number, words: ILyricsWord[]): ILyricsLine {
  const text = words.map(word => word.text).join('');
  return words.length === 0 || (words.length === 1 && words[0].timestamp === timestamp)
    ? { timestamp, text }
    : { timestamp, text, words };
}

/**
 * Tell whether the entries are words or syllables, to be joined to lines, or whole lines.
 *
 * ID3 `SYLT` leaves the size of an entry to the encoder, "typically a syllable".
 * A line break, at the start or the end of an entry, tells the lines apart, and whitespace the words:
 * "whitespace separating words should mark the beginning of a new word".
 * When most entries hold several words, but no whitespace separates one entry from the next, the entries are lines.
 * Unless most of them have a line break: then an entry of a single word without one is a part of a line.
 */
function entriesArePartsOfLines(syncText: readonly ILyricsText[]): boolean {
  // Not a line break: also the ideographic space of Japanese lyrics
  const severalWords = (text: string) => /\S[^\S\r\n]+\S/.test(text);
  const texts: { text: string; startsLine: boolean }[] = [];
  let lineBreaks = 0;
  let startsLine = true;
  for (const entry of syncText) {
    const { before, text, after } = splitLineBreaks(entry.text);
    lineBreaks += before + after > 0 ? 1 : 0;
    startsLine ||= before > 0;
    if (text.trim() !== '') {
      texts.push({ text, startsLine });
      startsLine = false;
    } else if (texts.length > 0) {
      texts[texts.length - 1].text += text; // May be the space between two words
    }
    startsLine ||= after > 0;
  }
  if (lineBreaks === 0) {
    return false;
  }
  // The places where an entry would be joined to the one before it
  const joints = texts.flatMap(({ text, startsLine }, i) => (startsLine ? [] : [[texts[i - 1].text, text]]));
  return (
    joints.length === 0 ||
    texts.filter(({ text }) => severalWords(text)).length * 2 <= texts.length ||
    joints.some(([left, right]) => /\s$/.test(left) || /^\s/.test(right)) ||
    (lineBreaks * 2 > texts.length && joints.every(joint => !joint.every(severalWords)))
  );
}

/**
 * The lines of synchronized lyrics as ID3 `SYLT` holds these, with the words of a line when the entries are parts of lines.
 * A line starts at its first entry, which can be a line break of its own. An empty line, as between two verses, is kept.
 */
export function syncTextToLines(syncText: readonly ILyricsText[]): ILyricsLine[] {
  if (!entriesArePartsOfLines(syncText)) {
    return syncText.map(entry => ({ ...entry, text: splitLineBreaks(entry.text).text }));
  }
  const lines: { timestamp: number; words: ILyricsWord[] }[] = [];
  // Line breaks after the last entry, of which the first one ends its line
  let ended = 0;
  for (const { text: source, timestamp = 0 } of syncText) {
    const { before, text, after } = splitLineBreaks(source);
    const lineBreaks = ended + before;
    if (lineBreaks > 1) {
      lines.push({ timestamp, words: [] });
    }
    if (ended > 0 && text === '' && lineBreaks > 1) {
      // The line before was ended already: an empty line, which has ended as well
      ended = 1;
      continue;
    }
    if (lineBreaks > 0 || lines.length === 0) {
      lines.push({ timestamp, words: [] });
    }
    lines[lines.length - 1].words.push({ timestamp, text });
    ended = after;
  }
  return lines.map(({ timestamp, words }) => lineOfWords(timestamp, trimWords(words)));
}

/**
 * The entries of ID3 `SYLT` for lines of lyrics: an entry for each line, or for each word when a line has words.
 * With words, a line break marks the start of each following line, as the ID3v2 specification has it.
 */
export function linesToSyncText(lines: readonly ILyricsLine[]): ILyricsText[] {
  if (!lines.some(line => line.words?.length)) {
    return lines.map(({ text, timestamp }) => ({ text, timestamp }) as ILyricsText);
  }
  const syncText: ILyricsText[] = [];
  lines.forEach(({ text, timestamp, words }, index) => {
    let lineBreak = index > 0 ? '\n' : '';
    const entries = words?.length ? words : [{ text, timestamp } as ILyricsWord];
    if (entries[0].timestamp !== timestamp) {
      // The line starts before its first word: the line break has the time of the line
      syncText.push({ text: '\n', timestamp } as ILyricsText);
      lineBreak = '';
    }
    for (const word of entries) {
      syncText.push({ text: lineBreak + word.text, timestamp: word.timestamp });
      lineBreak = '';
    }
  });
  if (lines.length === 1 && syncText[0].text !== '\n') {
    // A single line: the line break which ends it tells its words from lines
    syncText[syncText.length - 1].text += '\n';
  }
  return syncText;
}

/** Whether two lists of lines hold the same text and times */
export function sameLines(a: readonly ILyricsLine[], b: readonly ILyricsLine[]): boolean {
  const same = (x: readonly ILyricsLine[], y: readonly ILyricsLine[]): boolean =>
    x.length === y.length &&
    x.every(
      (line, i) =>
        line.text === y[i]?.text && line.timestamp === y[i].timestamp && same(line.words ?? [], y[i].words ?? [])
    );
  return same(a, b);
}
