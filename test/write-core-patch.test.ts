import { InvalidPatchError } from '../lib/write/core/errors.js';
import {
  normalizeComments,
  normalizeNumberPair,
  numberValue,
  requireNonNegativeIntegerOrNull,
  textValues,
  validatePictures
} from '../lib/write/core/patch.js';
import type { Comment } from '../lib/write/core/types.js';

describe('write/core/patch', () => {
  describe('textValues', () => {
    it('returns undefined for undefined', () => {
      expect(textValues(undefined)).toBe(undefined);
    });

    it('returns null for null', () => {
      expect(textValues(null)).toBe(null);
    });

    it('wraps string in array', () => {
      expect(textValues('hello')).toStrictEqual(['hello']);
    });

    it('returns array as-is', () => {
      expect(textValues(['a', 'b'])).toStrictEqual(['a', 'b']);
    });

    it('throws for invalid type', () => {
      expect(() => textValues(123 as never)).toThrow(InvalidPatchError);
    });

    it('throws for array with non-string', () => {
      expect(() => textValues(['a', 123 as never])).toThrow(InvalidPatchError);
    });
  });

  describe('numberValue', () => {
    it('returns undefined for undefined', () => {
      expect(numberValue(undefined)).toBe(undefined);
    });

    it('returns null for null', () => {
      expect(numberValue(null)).toBe(null);
    });

    it('returns number as-is', () => {
      expect(numberValue(42)).toBe(42);
    });

    it('parses numeric string', () => {
      expect(numberValue('42')).toBe(42);
    });

    it('throws for non-finite number', () => {
      expect(() => numberValue(Number.NaN)).toThrow(InvalidPatchError);
      expect(() => numberValue(Number.POSITIVE_INFINITY)).toThrow(InvalidPatchError);
    });

    it('throws for non-numeric string', () => {
      expect(() => numberValue('abc')).toThrow(InvalidPatchError);
    });
  });

  describe('normalizeComments', () => {
    it('returns undefined for undefined', () => {
      expect(normalizeComments(undefined)).toBe(undefined);
    });

    it('returns null for null', () => {
      expect(normalizeComments(null)).toBe(null);
    });

    it('wraps string in comment object', () => {
      expect(normalizeComments('hello')).toStrictEqual([{ text: 'hello' }]);
    });

    it('normalizes single comment object', () => {
      expect(normalizeComments({ text: 'hello', language: 'eng' })).toStrictEqual([{ text: 'hello', language: 'eng' }]);
    });

    it('normalizes array of strings', () => {
      expect(normalizeComments(['a', 'b'] as unknown as readonly Comment[])).toStrictEqual([
        { text: 'a' },
        { text: 'b' }
      ]);
    });

    it('normalizes array of comment objects', () => {
      expect(normalizeComments([{ text: 'a' }, { text: 'b', language: 'eng' }])).toStrictEqual([
        { text: 'a' },
        { text: 'b', language: 'eng' }
      ]);
    });

    it('defaults text to empty string', () => {
      expect(normalizeComments([{}])).toStrictEqual([{ text: '' }]);
    });

    it('throws for invalid comment', () => {
      expect(() => normalizeComments(123 as never)).toThrow(InvalidPatchError);
    });
  });

  describe('validatePictures', () => {
    it('returns undefined for undefined', () => {
      expect(validatePictures(undefined)).toBe(undefined);
    });

    it('returns null for null', () => {
      expect(validatePictures(null)).toBe(null);
    });

    it('validates picture array', () => {
      const pics = [{ format: 'image/jpeg', data: new Uint8Array([1, 2, 3]) }];
      expect(validatePictures(pics)).toStrictEqual(pics);
    });

    it('retains format and data provided by accessors of a class', () => {
      class Cover {
        get format() {
          return 'image/jpeg';
        }
        get data() {
          return new Uint8Array([1, 2, 3]);
        }
      }
      expect(validatePictures([new Cover()])).toStrictEqual([
        { format: 'image/jpeg', data: new Uint8Array([1, 2, 3]) }
      ]);
    });

    it('throws for non-array', () => {
      expect(() => validatePictures({} as never)).toThrow(InvalidPatchError);
    });

    it('returns the validated format and data if an accessor returns another value the next time', () => {
      const data = new Uint8Array([1, 2, 3]);
      const reads = { format: 0, data: 0 };
      class Cover {
        get format() {
          return reads.format++ === 0 ? 'image/jpeg' : '';
        }
        get data() {
          return reads.data++ === 0 ? data : (undefined as unknown as Uint8Array);
        }
      }
      expect(validatePictures([new Cover()])).toStrictEqual([{ format: 'image/jpeg', data }]);
      expect(reads).toStrictEqual({ format: 1, data: 1 });
    });

    it('validates the format before reading the data', () => {
      let dataRead = false;
      class Cover {
        get format() {
          return '';
        }
        get data(): Uint8Array {
          dataRead = true;
          throw new Error('data should not be read');
        }
      }
      expect(() => validatePictures([new Cover()])).to.throw(InvalidPatchError, 'picture[0].format');
      expect(dataRead, 'data read').toBe(false);
    });

    it('throws for a hole in a sparse array', () => {
      const pics = [{ format: 'image/jpeg', data: new Uint8Array([1, 2, 3]) }];
      pics[2] = pics[0];
      expect(() => validatePictures(pics)).to.throw(InvalidPatchError, 'picture[1] must be an object');
    });

    it('throws for missing format', () => {
      expect(() => validatePictures([{ data: new Uint8Array(), format: '' } as never])).toThrow(InvalidPatchError);
    });

    it('throws for empty format', () => {
      expect(() => validatePictures([{ format: '', data: new Uint8Array() } as never])).toThrow(InvalidPatchError);
    });

    it('throws for non-Uint8Array data', () => {
      expect(() => validatePictures([{ format: 'image/jpeg', data: 'abc' } as never])).toThrow(InvalidPatchError);
    });
  });

  describe('normalizeNumberPair', () => {
    it('returns undefined for undefined', () => {
      expect(normalizeNumberPair(undefined, 'test')).toBe(undefined);
    });

    it('returns null for null', () => {
      expect(normalizeNumberPair(null, 'test')).toBe(null);
    });

    it('normalizes valid object', () => {
      expect(normalizeNumberPair({ no: 5, of: 10 }, 'test')).toStrictEqual({ no: 5, of: 10 });
    });

    it('handles null no', () => {
      expect(normalizeNumberPair({ no: null, of: 10 }, 'test')).toStrictEqual({ no: null, of: 10 });
    });

    it('handles null of', () => {
      expect(normalizeNumberPair({ no: 5, of: null }, 'test')).toStrictEqual({ no: 5, of: null });
    });

    it('throws for non-object', () => {
      expect(() => normalizeNumberPair('abc' as never, 'test')).toThrow(InvalidPatchError);
    });
  });

  describe('requireNonNegativeIntegerOrNull', () => {
    it('returns null for null', () => {
      expect(requireNonNegativeIntegerOrNull(null, 'test')).toBe(null);
    });

    it('returns number for valid integer', () => {
      expect(requireNonNegativeIntegerOrNull(0, 'test')).toBe(0);
      expect(requireNonNegativeIntegerOrNull(42, 'test')).toBe(42);
    });

    it('throws for negative number', () => {
      expect(() => requireNonNegativeIntegerOrNull(-1, 'test')).toThrow(InvalidPatchError);
    });

    it('throws for non-integer', () => {
      expect(() => requireNonNegativeIntegerOrNull(1.5, 'test')).toThrow(InvalidPatchError);
    });

    it('throws for non-number', () => {
      expect(() => requireNonNegativeIntegerOrNull('abc' as never, 'test')).toThrow(InvalidPatchError);
    });
  });
});
