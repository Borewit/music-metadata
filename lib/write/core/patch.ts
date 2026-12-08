import type { IUrlTag } from '../../type.js';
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

/** URL types of which a tag holds one link at most */
const singleUrlTypes = new Set(['audioFile', 'audioSource', 'radioStation', 'payment', 'publisher']);
const urlTypeNames = new Set([
  'commercial',
  'audioFile',
  'audioSource',
  'radioStation',
  'payment',
  'publisher',
  'user'
]);

/**
 * Validate the links of a patch, as ID3v2 can hold them.
 * @return Copies of the links, of the fields as these were validated; null to remove them, or undefined to leave them
 */
export function validateUrls(value: TagPatch['urls']): readonly IUrlTag[] | null | undefined {
  if (value === undefined || value === null) {
    return value;
  }
  if (!Array.isArray(value)) {
    throw new InvalidPatchError('urls must be an array or null');
  }
  const seen = new Set<string>();
  const links: IUrlTag[] = [];
  for (const entry of value as readonly IUrlTag[]) {
    if (typeof entry !== 'object' || entry === null) {
      throw new InvalidPatchError(`Each URL requires a type of ${[...urlTypeNames].join(', ')}`);
    }
    // Each field is read once: a field given through an accessor is validated and written with the same value
    const link: IUrlTag = { type: entry.type, url: entry.url, description: entry.description };
    if (!urlTypeNames.has(link.type)) {
      throw new InvalidPatchError(`Each URL requires a type of ${[...urlTypeNames].join(', ')}`);
    }
    if (typeof link.url !== 'string' || link.url.includes('\0') || /[^\u0000-\u00ff]/.test(link.url)) {
      throw new InvalidPatchError('A URL must be a string of Latin-1 characters without a null character');
    }
    const { description } = link;
    if (description !== undefined && (typeof description !== 'string' || description.includes('\0'))) {
      throw new InvalidPatchError('A URL description must be a string without a null character');
    }
    if (link.type !== 'user' && description) {
      throw new InvalidPatchError('Only a URL of type user has a description');
    }
    // A frame of an empty URL would have no body, which ID3v2 does not allow
    if (link.type !== 'user' && link.url === '') {
      throw new InvalidPatchError(`A URL of type ${link.type} cannot be empty`);
    }
    // ID3v2: one frame per type, one per description, and no two equal frames
    const key = singleUrlTypes.has(link.type)
      ? link.type
      : link.type === 'user'
        ? `user:${description ?? ''}`
        : `${link.type}:${link.url}`;
    if (seen.has(key)) {
      throw new InvalidPatchError(
        link.type === 'user'
          ? 'Each URL of type user requires a different description'
          : `Duplicate URL of type ${link.type}`
      );
    }
    seen.add(key);
    links.push(link);
  }
  return links;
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
