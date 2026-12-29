import type { AnyTagValue } from '../type.js';

interface IFrame {
  id: string;
  /** Decoded body, undefined if the reader does not know the frame */
  value?: AnyTagValue;
  /** The reader skips the frame: it is kept, and does not replace another frame */
  skipped?: boolean;
}

/** The fields of a frame value which tell frames with the same ID apart */
const identifiers: Record<string, string[]> = {
  APIC: ['type', 'description'],
  CHAP: ['label'],
  COMM: ['language', 'descriptor'],
  CTOC: ['label'],
  GEOB: ['description'],
  POPM: ['email'],
  PRIV: ['owner_identifier'],
  SYLT: ['language', 'descriptor'],
  TXXX: ['description'],
  UFID: ['owner_identifier'],
  USLT: ['language', 'descriptor'],
  WXXX: ['description'],
  // ID3v2.2
  COM: ['language', 'descriptor'],
  PIC: ['type', 'description'],
  SLT: ['language', 'descriptor'],
  TXX: ['description'],
  ULT: ['language', 'descriptor'],
  WXX: ['description']
};

/** Frames which can repeat, of which the reader does not decode what tells them apart: all are kept */
const repeatable = new Set(['AENC', 'COMR', 'ENCR', 'EQU2', 'GRID', 'LINK', 'RVA2', 'SIGN', 'USER']);

/** @returns What identifies the frame in its tag, undefined if that is not known */
function frameKey({ id, value, skipped }: IFrame): string | undefined {
  if (skipped || repeatable.has(id)) {
    return;
  }
  if (!Object.hasOwn(identifiers, id)) {
    return id;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return;
  }
  const fields = value as unknown as Record<string, unknown>;
  const values = identifiers[id].map(name => {
    const field = String(fields[name] ?? '');
    // Descriptions are compared as the tag mapper and the writer do
    return name === 'description' || name === 'descriptor' ? field.toLowerCase() : field;
  });
  return JSON.stringify([id, ...values]);
}

/** Whether a frame holds only empty text, an empty URL, or no credits or synchronised lyrics */
function isEmpty({ id, value }: IFrame): boolean {
  let text: unknown = value;
  if (typeof value === 'object' && value !== null) {
    if (['IPL', 'IPLS', 'TIPL', 'TMCL'].includes(id)) {
      return Object.keys(value).length === 0;
    }
    if ('syncText' in value) {
      text = value.syncText;
    } else if ('text' in value) {
      text = value.text;
    } else if ('url' in value) {
      text = value.url;
    }
  }
  return text === '' || (Array.isArray(text) && text.every(item => item === ''));
}

/**
 * Merge the frames of successive tags of the same version: a frame of a later tag replaces
 * the same frame of the earlier tags, unless it is empty.
 */
export function mergeChainedTags<T extends IFrame>(tags: T[][]): T[] {
  if (tags.length === 1) {
    return tags[0];
  }
  const keys = tags.map(frames => frames.map(frameKey));
  // The tag from which a frame is used: the last one where it is not empty, or else the first one
  const selected = new Map<string, { tag: number; empty: boolean }>();
  tags.forEach((frames, tag) => {
    frames.forEach((frame, index) => {
      const key = keys[tag][index];
      if (key !== undefined) {
        const empty = isEmpty(frame);
        if (!empty || !selected.has(key)) {
          selected.set(key, { tag, empty });
        }
      }
    });
  });
  const year = selected.get('TYER');
  return tags.flatMap((frames, tag) =>
    frames.filter((_frame, index) => {
      const key = keys[tag][index];
      if ((key === 'TDAT' || key === 'TIME') && year && !year.empty && tag < year.tag) {
        return false; // The other parts of the ID3v2.3 recording date belong to the year they were written with
      }
      return key === undefined || selected.get(key)?.tag === tag;
    })
  );
}
