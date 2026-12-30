import { ratioToDb } from '../../common/Util.js';
import type { ICommonTagsResult } from '../../type.js';
import { InvalidPatchError } from '../core/errors.js';
import type { TagPatch } from '../core/types.js';

export const canonicalNumberClears = Symbol('canonicalNumberClears');

/** A number in decimal notation, as `String` writes it but without an exponent. */
function decimalText(value: number): string {
  const text = String(value);
  const match = /^(-?)(\d)(?:\.(\d+))?e([+-]\d+)$/.exec(text);
  if (!match) {
    return text;
  }
  const [, sign, integer, fraction = '', exponentText] = match;
  const digits = integer + fraction;
  const exponent = Number(exponentText);
  // String uses an exponent only below 1e-6 and from 1e21, beyond the digits it holds
  return exponent < 0 ? `${sign}0.${'0'.repeat(-exponent - 1)}${digits}` : sign + digits.padEnd(exponent + 1, '0');
}

/** A number with at least `decimals` decimals, as ReplayGain writes it, and without rounding away a more precise value. */
function withDecimals(value: number, decimals: number): string {
  const [integer, fraction = ''] = decimalText(value).split('.');
  return `${integer}.${fraction.padEnd(decimals, '0')}`;
}

// ReplayGain values are text in every tag format: a gain or level with two decimals and its unit, a peak with six
const decibelText = (dB: number) => `${withDecimals(dB, 2)} dB`;
const peakText = (ratio: number) => withDecimals(ratio, 6);

export function normalizeCommonPatch(input: TagPatch): InternalPatch {
  const patch = { ...input } as InternalPatch;
  const text = patch as Record<string, unknown>;
  for (const key of ['replayGainTrackRange', 'replayGainAlbumRange', 'replayGainReferenceLoudness'] as const) {
    const value = patch[key];
    if (
      value != null &&
      (typeof value !== 'number' || !Number.isFinite(value) || (key !== 'replayGainReferenceLoudness' && value < 0))
    ) {
      throw new InvalidPatchError(`Invalid ${key}`);
    }
    if (typeof value === 'number') {
      text[key] = decibelText(value);
    }
  }
  for (const key of [
    'replayGainTrackGain',
    'replayGainTrackPeak',
    'replayGainAlbumGain',
    'replayGainAlbumPeak'
  ] as const) {
    const value = patch[key];
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const ratio = value as NonNullable<ICommonTagsResult[typeof key]>;
      const isGain = /gain$/i.test(key);
      const number = isGain ? ratio.dB : ratio.ratio;
      if (!Number.isFinite(number)) {
        throw new InvalidPatchError(`Invalid ${key}`);
      }
      patch[key] = isGain ? decibelText(number) : peakText(number);
    }
  }
  if (typeof patch.bpm === 'number' && Number.isFinite(patch.bpm)) {
    // A calculated tempo holds many decimals; other software writes two at most
    patch.bpm = Math.round(patch.bpm * 100) / 100;
  }
  if (patch.publishers !== undefined) {
    // Deprecated: a publisher is read as a label, so it is written as one
    if (patch.labels === undefined) {
      patch.labels = patch.publishers as InternalPatch['labels'];
    }
    delete patch.publishers;
  }
  if (patch.year !== undefined && patch.date === undefined) {
    patch.date = patch.year === null ? null : String(patch.year);
  }
  if (
    patch.movement === null &&
    patch.movementIndex === undefined &&
    patch.movementNumber === undefined &&
    patch.movementTotal === undefined
  ) {
    patch.movementIndex = null;
  }
  for (const [number, total, pair] of [
    ['trackNumber', 'trackTotal', 'track'],
    ['discNumber', 'discTotal', 'disk'],
    ['movementNumber', 'movementTotal', 'movementIndex']
  ] as const) {
    const no = patch[number];
    const of = patch[total];
    if (patch[pair] === null) {
      // An explicit null pair removes every component.
      delete patch[number];
      delete patch[total];
      continue;
    }
    if (no === undefined && of === undefined) {
      continue;
    }
    const merged = patch[pair] ?? {};
    const target = { ...merged };
    if (no !== undefined) {
      target.no = no;
    }
    if (of !== undefined) {
      target.of = of;
    }
    // ASF treats a canonical number-only clear as a whole-pair clear.
    if (pair !== 'movementIndex' && no === null && target.of === undefined) {
      (patch[canonicalNumberClears] ??= new Set()).add(pair);
    }
    patch[pair] = target;
    delete patch[number];
    delete patch[total];
  }
  if (patch.replayGainTrackGainRatio !== undefined && patch.replayGainTrackGain === undefined) {
    const ratio = patch.replayGainTrackGainRatio;
    if (ratio !== null && !(typeof ratio === 'number' && Number.isFinite(ratio) && ratio > 0)) {
      throw new InvalidPatchError('Invalid replaygain_track_gain_ratio');
    }
    patch.replayGainTrackGain = ratio === null ? null : decibelText(ratioToDb(ratio));
  }
  if (patch.replayGainTrackPeakRatio !== undefined && patch.replayGainTrackPeak === undefined) {
    const ratio = patch.replayGainTrackPeakRatio;
    if (ratio !== null && !(typeof ratio === 'number' && Number.isFinite(ratio) && ratio >= 0)) {
      throw new InvalidPatchError('Invalid replaygain_track_peak_ratio');
    }
    patch.replayGainTrackPeak = ratio === null ? null : peakText(ratio);
  }
  return patch;
}

export function commonText(value: unknown, field: string): string[] | null {
  if (value === null) {
    return null;
  }
  const values = Array.isArray(value) ? value : [value];
  return values.map(entry => {
    if (typeof entry === 'string') {
      return entry;
    }
    if (typeof entry === 'boolean') {
      return entry ? '1' : '0';
    }
    if (typeof entry === 'number' && Number.isFinite(entry)) {
      return String(entry);
    }
    throw new InvalidPatchError(`Invalid common field ${field}`);
  });
}

export type InternalPatch = TagPatch & {
  [canonicalNumberClears]?: Set<string>;
  track?: { no?: number | null; of?: number | null } | null;
  disk?: { no?: number | null; of?: number | null } | null;
  movementIndex?: { no?: number | null; of?: number | null } | null;
};

/**
 * How the MP3Gain values are written.
 * `mp3gain`: as MP3Gain writes ID3 and APEv2 items, `%+04d,%+04d,%c` and `%03d,%03d`, which it reads back by those widths.
 * `plain`: `%d,%d`, as aacgain writes MP4 items.
 */
export type GainFormat = 'mp3gain' | 'plain';

const signed = (n: number) => `${n < 0 ? '-' : '+'}${String(Math.abs(n)).padStart(3, '0')}`;
const unsigned = (n: number) => (n < 0 ? `-${String(-n).padStart(2, '0')}` : String(n).padStart(3, '0'));

/** Scalar encodings shared with music-metadata's ReplayGain decoders. */
export function structuredText(patch: TagPatch, format: GainFormat): Record<string, string | null> {
  const fields: Record<string, string | null> = {};
  for (const key of ['replayGainTrackMinMax', 'replayGainAlbumMinMax'] as const) {
    const value = patch[key];
    if (value !== undefined) {
      if (value !== null && (value.length !== 2 || value.some(n => !Number.isSafeInteger(n)))) {
        throw new InvalidPatchError(`Invalid ${key}`);
      }
      fields[key] = value === null ? null : value.map(format === 'mp3gain' ? unsigned : String).join(',');
    }
  }
  if (patch.replayGainUndo !== undefined) {
    const value = patch.replayGainUndo;
    if (
      value !== null &&
      (!Number.isSafeInteger(value.leftChannel) ||
        !Number.isSafeInteger(value.rightChannel) ||
        (value.wrap !== undefined && typeof value.wrap !== 'boolean'))
    ) {
      throw new InvalidPatchError('Invalid replaygain_undo');
    }
    fields.replayGainUndo =
      value === null
        ? null
        : format === 'mp3gain'
          ? `${signed(value.leftChannel)},${signed(value.rightChannel)},${value.wrap ? 'W' : 'N'}`
          : `${value.leftChannel},${value.rightChannel}`;
  }
  return fields;
}
