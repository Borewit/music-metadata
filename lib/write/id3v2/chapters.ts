import { textEncode } from '@borewit/text-codec';
import { TokenWriter } from 'strtok3';
import { UINT32_BE } from 'token-types';
import type { IChapter } from '../../type.js';
import { InvalidPatchError } from '../core/errors.js';
import { normalizeComments } from '../core/patch.js';
import { encodeFrame, type Frame, type Id3TextEncoding, type Id3Version, makeFrames } from './frames.js';

/** The table of contents counts its chapters in one byte */
const maxChapters = 255;
const noOffset = 0xffffffff;

function milliseconds(value: unknown, timeScale: number): number {
  const time = typeof value === 'number' ? Math.round((value * 1000) / timeScale) : Number.NaN;
  if (!Number.isInteger(time) || time < 0 || time > 0xffffffff) {
    throw new InvalidPatchError('ID3 chapter times must be between 0 and 4294967295 milliseconds');
  }
  return time;
}

function elementId(id: string): Uint8Array {
  if (id === '' || id.includes('\0') || [...id].some(char => char.charCodeAt(0) > 255)) {
    throw new InvalidPatchError('An ID3 chapter id must be Latin-1 text without NUL characters');
  }
  return textEncode(`${id}\0`, 'latin1');
}

function body(...parts: Uint8Array[]): Uint8Array {
  const writer = new TokenWriter();
  for (const part of parts) {
    writer.writeBuffer(part);
  }
  return writer.toUint8Array();
}

/**
 * Encode chapters as ID3v2 chapter frames: one top-level, ordered table of contents followed by its chapters.
 * A chapter keeps its id; a chapter without one gets an id which is not in use.
 * https://id3.org/id3v2-chapters-1.0
 */
export function makeChapterFrames(
  chapters: readonly IChapter[],
  textEncoding?: Id3TextEncoding,
  version: Id3Version = 4
): Frame[] {
  if (!Array.isArray(chapters) || chapters.length > maxChapters) {
    throw new InvalidPatchError('ID3 chapters must be an array of at most 255 chapters');
  }
  const used = new Set<string>();
  for (const chapter of chapters) {
    if (chapter === null || typeof chapter !== 'object') {
      throw new InvalidPatchError('Invalid ID3 chapter');
    }
    if (chapter.id !== undefined) {
      if (typeof chapter.id !== 'string' || used.has(chapter.id)) {
        throw new InvalidPatchError('ID3 chapter ids must be unique strings');
      }
      used.add(chapter.id);
    }
  }
  const unusedId = (prefix: string, start: number): string => {
    let id = prefix;
    for (let number = start; used.has(id); ++number) {
      id = `${prefix}${number}`;
    }
    used.add(id);
    return id;
  };
  const ids: string[] = [];
  const frames = chapters.map((chapter, index): Frame => {
    const timeScale = chapter.timeScale ?? 1;
    if (typeof timeScale !== 'number' || !(timeScale > 0) || !Number.isFinite(timeScale)) {
      throw new InvalidPatchError('Invalid chapter time scale');
    }
    const start = milliseconds(chapter.start, timeScale);
    // A chapter without an end lasts until the next chapter
    const next = chapters[index + 1];
    if (chapter.end === undefined && !next) {
      throw new InvalidPatchError('The last ID3 chapter requires an end');
    }
    const end =
      chapter.end === undefined ? milliseconds(next.start, next.timeScale ?? 1) : milliseconds(chapter.end, timeScale);
    if (end < start) {
      throw new InvalidPatchError('An ID3 chapter cannot end before it starts');
    }
    if (typeof chapter.title !== 'string') {
      throw new InvalidPatchError('An ID3 chapter title must be a string');
    }
    if (chapter.subtitle !== undefined && typeof chapter.subtitle !== 'string') {
      throw new InvalidPatchError('An ID3 chapter subtitle must be a string');
    }
    const id = chapter.id ?? unusedId(`chp${index}`, 1);
    ids.push(id);
    const times = new Uint8Array(16);
    UINT32_BE.put(times, 0, start);
    UINT32_BE.put(times, 4, end);
    UINT32_BE.put(times, 8, noOffset);
    UINT32_BE.put(times, 12, noOffset);
    const embedded = [
      // The reader returns several values of a title or subtitle as one text, separated by NUL characters
      ...(chapter.title === '' ? [] : makeFrames('TIT2', chapter.title.split('\0'), textEncoding, version)),
      ...(chapter.subtitle === undefined
        ? []
        : makeFrames('TIT3', chapter.subtitle.split('\0'), textEncoding, version)),
      ...makeFrames('COMM', normalizeComments(chapter.comments) ?? null, textEncoding, version),
      ...(chapter.url
        ? makeFrames(`WXXX:${chapter.url.description ?? ''}`, chapter.url.url, textEncoding, version)
        : []),
      ...(chapter.image ? makeFrames('APIC', chapter.image, textEncoding, version) : [])
    ];
    const encoded = embedded.map(frame => encodeFrame(frame, version));
    return { id: 'CHAP', flags: 0, data: body(elementId(id), times, ...encoded) };
  });
  if (frames.length === 0) {
    return [];
  }
  const contents: Frame = {
    id: 'CTOC',
    flags: 0,
    // Top-level and ordered
    data: body(elementId(unusedId('toc', 1)), Uint8Array.of(3, ids.length), ...ids.map(elementId))
  };
  return [contents, ...frames];
}
