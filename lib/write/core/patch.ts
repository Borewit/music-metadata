import { InvalidPatchError } from './errors.js';
import type { Comment, NumberPairPatch, Picture, TagPatch, TextPatch } from './types.js';

export function textValues(value: TextPatch | undefined): string[] | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === null) {
    return null;
  }
  if (typeof value === 'string') {
    return [value];
  }
  if (!Array.isArray(value)) {
    throw new InvalidPatchError(`Expected a string, an array of strings, or null; got ${typeof value}`);
  }
  for (const entry of value) {
    if (typeof entry !== 'string') {
      throw new InvalidPatchError(`Expected an array of strings; got ${typeof entry}`);
    }
  }
  return [...value];
}

export function numberValue(value: number | string | null | undefined): number | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === null) {
    return null;
  }
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed)) {
    throw new InvalidPatchError(`Expected a finite number; got '${String(value)}'`);
  }
  return parsed;
}

export function normalizeComments(
  value: Comment | readonly Comment[] | string | null | undefined
): Comment[] | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === null) {
    return null;
  }
  if (typeof value === 'string') {
    return [{ text: value }];
  }
  const entries = Array.isArray(value) ? value : [value];
  return entries.map(entry => {
    if (typeof entry === 'string') {
      return { text: entry };
    }
    if (typeof entry !== 'object' || entry === null || (entry.text !== undefined && typeof entry.text !== 'string')) {
      throw new InvalidPatchError('Each comment must be a string or an object with a text property');
    }
    return { ...entry, text: entry.text ?? '' };
  });
}

/**
 * @return The values of the custom tags by name, in the order in which the names first occur
 */
export function groupCustomTags(value: TagPatch['customTags']): Map<string, string[]> | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value !== null && !Array.isArray(value)) {
    throw new InvalidPatchError('customTags must be an array or null');
  }
  const tags = new Map<string, string[]>();
  for (const tag of value ?? []) {
    if (typeof tag?.name !== 'string' || typeof tag.value !== 'string') {
      throw new InvalidPatchError('Each custom tag requires a name and a value of type string');
    }
    if (tag.name.includes('\0') || tag.value.includes('\0')) {
      throw new InvalidPatchError('A custom tag cannot contain a null character');
    }
    const values = tags.get(tag.name);
    if (values) {
      values.push(tag.value);
    } else {
      tags.set(tag.name, [tag.value]);
    }
  }
  return tags;
}

export function validatePictures(value: readonly Picture[] | null | undefined): Picture[] | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === null) {
    return null;
  }
  if (!Array.isArray(value)) {
    throw new InvalidPatchError('picture must be an array of pictures or null');
  }
  // Array.from also visits the holes of a sparse array
  return Array.from(value, (picture, index) => {
    if (typeof picture !== 'object' || picture === null) {
      throw new InvalidPatchError(`picture[${index}] must be an object`);
    }
    // Read each property once: an accessor may return another value the next time
    const format = picture.format;
    if (typeof format !== 'string' || format.length === 0) {
      throw new InvalidPatchError(`picture[${index}].format must be a non-empty string`);
    }
    const data = picture.data;
    if (!(data instanceof Uint8Array)) {
      throw new InvalidPatchError(`picture[${index}].data must be a Uint8Array`);
    }
    // Not copied by the spread when inherited, such as an accessor of a class
    return { ...picture, format, data };
  });
}

export function normalizeNumberPair(
  value: NumberPairPatch | null | undefined,
  label: string
): NumberPairPatch | null | undefined {
  if (value === undefined || value === null) {
    return value;
  }
  if (typeof value !== 'object') {
    throw new InvalidPatchError(`${label} must be an object with no/of properties, or null`);
  }
  const result: NumberPairPatch = {};
  if (value.no !== undefined) {
    result.no = requireNonNegativeIntegerOrNull(value.no, `${label}.no`);
  }
  if (value.of !== undefined) {
    result.of = requireNonNegativeIntegerOrNull(value.of, `${label}.of`);
  }
  return result;
}

export function requireNonNegativeIntegerOrNull(value: number | null, label: string): number | null {
  if (value === null) {
    return null;
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new InvalidPatchError(`${label} must be a non-negative integer or null`);
  }
  return value;
}
