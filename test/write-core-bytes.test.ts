import {
  concatBytes,
  decodeAscii,
  decodeUtf8,
  encodeUtf8,
  ensureAvailable,
  readBytes,
  readUInt8,
  readUInt16BE,
  readUInt24BE,
  readUInt32BE,
  readUInt32LE,
  readUInt64BE
} from '../lib/write/core/bytes.js';

describe('write/core/bytes', () => {
  describe('readUInt*', () => {
    const data = new Uint8Array([0x12, 0x34, 0x56, 0x78, 0x9a, 0xbc, 0xde, 0xf0]);

    it('reads UInt8', () => {
      expect(readUInt8(data, 0)).toBe(0x12);
      expect(readUInt8(data, 3)).toBe(0x78);
    });

    it('reads UInt16BE', () => {
      expect(readUInt16BE(data, 0)).toBe(0x1234);
      expect(readUInt16BE(data, 2)).toBe(0x5678);
    });

    it('reads UInt24BE', () => {
      expect(readUInt24BE(data, 0)).toBe(0x123456);
      expect(readUInt24BE(data, 3)).toBe(0x789abc);
    });

    it('reads UInt32BE', () => {
      expect(readUInt32BE(data, 0)).toBe(0x12345678);
      expect(readUInt32BE(data, 4)).toBe(0x9abcdef0);
    });

    it('reads UInt32LE', () => {
      expect(readUInt32LE(data, 0)).toBe(0x78563412);
      expect(readUInt32LE(data, 4)).toBe(0xf0debc9a);
    });

    it('reads UInt64BE', () => {
      expect(readUInt64BE(data, 0)).toBe(0x123456789abcdef0n);
    });
  });

  describe('readBytes', () => {
    const data = new Uint8Array([1, 2, 3, 4, 5]);

    it('reads a slice', () => {
      const result = readBytes(data, 1, 3);
      expect(result).toStrictEqual(new Uint8Array([2, 3, 4]));
    });

    it('reads to end', () => {
      const result = readBytes(data, 2, 3);
      expect(result).toStrictEqual(new Uint8Array([3, 4, 5]));
    });
  });

  describe('decodeUtf8', () => {
    it('decodes ASCII', () => {
      const data = new Uint8Array([72, 101, 108, 108, 111]);
      expect(decodeUtf8(data)).toBe('Hello');
    });

    it('decodes UTF-8', () => {
      const data = new Uint8Array([0xe2, 0x9c, 0x93]); // ✓
      expect(decodeUtf8(data)).toBe('✓');
    });
  });

  describe('decodeAscii', () => {
    it('decodes Latin-1', () => {
      const data = new Uint8Array([0xc0, 0xc1, 0xc2]); // ÀÁÂ
      expect(decodeAscii(data)).toBe('\u00c0\u00c1\u00c2');
    });
  });

  describe('encodeUtf8', () => {
    it('encodes ASCII', () => {
      expect(encodeUtf8('Hello')).toStrictEqual(new Uint8Array([72, 101, 108, 108, 111]));
    });

    it('encodes UTF-8', () => {
      expect(encodeUtf8('✓')).toStrictEqual(new Uint8Array([0xe2, 0x9c, 0x93]));
    });
  });

  describe('concatBytes', () => {
    it('concatenates multiple arrays', () => {
      const a = new Uint8Array([1, 2]);
      const b = new Uint8Array([3, 4]);
      const c = new Uint8Array([5]);
      expect(concatBytes(a, b, c)).toStrictEqual(new Uint8Array([1, 2, 3, 4, 5]));
    });

    it('handles empty arrays', () => {
      const a = new Uint8Array([1, 2]);
      const b = new Uint8Array([]);
      expect(concatBytes(a, b)).toStrictEqual(new Uint8Array([1, 2]));
    });

    it('returns empty for no args', () => {
      expect(concatBytes()).toStrictEqual(new Uint8Array([]));
    });
  });

  describe('ensureAvailable', () => {
    const data = new Uint8Array(10);

    it('passes for valid range', () => {
      ensureAvailable(data, 0, 10);
      ensureAvailable(data, 5, 5);
    });

    it('throws for negative offset', () => {
      expect(() => ensureAvailable(data, -1, 5)).toThrow('Invalid read range');
    });

    it('throws for negative length', () => {
      expect(() => ensureAvailable(data, 0, -1)).toThrow('Invalid read range');
    });

    it('throws for offset + length exceeding data', () => {
      expect(() => ensureAvailable(data, 5, 6)).toThrow('Unexpected end of data');
    });

    it('throws for non-safe integers', () => {
      expect(() => ensureAvailable(data, 1.5, 5)).toThrow('Invalid read range');
      expect(() => ensureAvailable(data, 0, 1.5)).toThrow('Invalid read range');
    });
  });
});
