import { textDecode } from '@borewit/text-codec';
import { FourCcToken } from '../lib/common/FourCC.js';
import * as util from '../lib/common/Util.js';
import { dbToRatio, ratioToDb, toRatio } from '../lib/common/Util.js';
import { FieldDecodingError } from '../lib/ParseError.js';

describe('shared utility functionality', () => {
  describe('isMultiByteUtf8', () => {
    it.each([
      ['two bytes', [0x4d, 0xc3, 0xb6]],
      ['three bytes', [0xe6, 0x9d, 0xb1]],
      ['four bytes', [0xf0, 0x9f, 0x8e, 0xb5]],
      ['the last code point', [0xf4, 0x8f, 0xbf, 0xbf]]
    ])('accepts %s', (_name, bytes) => {
      expect(util.isMultiByteUtf8(Uint8Array.from(bytes))).toBe(true);
    });

    it.each([
      ['no bytes', []],
      ['ASCII only', [0x41, 0x42]],
      ['ISO 8859-1', [0x4d, 0xf6, 0x74]],
      ['a continuation byte without a lead byte', [0xb6]],
      ['a sequence which is cut off', [0x4d, 0xc3]],
      ['an overlong form of two bytes', [0xc0, 0xaf]],
      ['an overlong form of three bytes', [0xe0, 0x80, 0xaf]],
      ['a surrogate', [0xed, 0xa0, 0x80]],
      ['a code point above U+10FFFF', [0xf4, 0x90, 0x80, 0x80]],
      ['a valid sequence followed by an invalid byte', [0xc3, 0xb6, 0xff]]
    ])('rejects %s', (_name, bytes) => {
      expect(util.isMultiByteUtf8(Uint8Array.from(bytes))).toBe(false);
    });
  });

  describe('decodeUintBE', () => {
    for (let length = 1; length <= 6; length++) {
      it(`decodes ${length}-byte unsigned integers`, () => {
        expect(util.decodeUintBE(new Uint8Array(length))).toBe(0);
        expect(util.decodeUintBE(new Uint8Array(length).fill(0xff))).toBe(256 ** length - 1);
        const bytes = Uint8Array.from([1, 2, 3, 4, 5, 6].slice(0, length));
        const expected = Number(BigInt(`0x${'010203040506'.slice(0, length * 2)}`));
        expect(util.decodeUintBE(bytes)).toBe(expected);
      });
    }

    for (const length of [7, 8, 9]) {
      it(`decodes safe ${length}-byte integers with leading zeroes`, () => {
        const bytes = new Uint8Array(length);
        bytes.set([0x1f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff], length - 7);
        expect(util.decodeUintBE(bytes)).toBe(Number.MAX_SAFE_INTEGER);
        expect(util.decodeUintBE(new Uint8Array(length))).toBe(0);
      });

      it(`rejects unsafe ${length}-byte integers`, () => {
        const bytes = new Uint8Array(length);
        bytes[length - 7] = 0x20;
        for (const lowByte of [0, 1]) {
          bytes[length - 1] = lowByte;
          expect(() => util.decodeUintBE(bytes)).to.throw(FieldDecodingError, 'Number.MAX_SAFE_INTEGER');
        }
        expect(() => util.decodeUintBE(new Uint8Array(length).fill(0xff))).toThrow(FieldDecodingError);
      });
    }

    it('rejects empty input', () => {
      expect(() => util.decodeUintBE(new Uint8Array())).to.throw(FieldDecodingError, 'empty Uint8Array');
    });

    it('reads only the subarray without modifying the backing bytes', () => {
      const bytes = Uint8Array.from([0xff, 0x12, 0x34, 0x56, 0xff]);
      expect(util.decodeUintBE(bytes.subarray(1, 4))).toBe(0x123456);
      expect([...bytes]).toStrictEqual([0xff, 0x12, 0x34, 0x56, 0xff]);
    });
  });

  describe('uint8ArrayToHex', () => {
    it('formats empty input as an empty string', () => {
      expect(util.uint8ArrayToHex(new Uint8Array())).toBe('');
    });

    it('formats every byte as two lowercase hexadecimal digits', () => {
      const bytes = Uint8Array.from({ length: 256 }, (_, index) => index);
      const digits = '0123456789abcdef';
      const expected = [...digits].flatMap(high => [...digits].map(low => high + low)).join('');
      expect(util.uint8ArrayToHex(bytes)).toBe(expected);
    });

    it('formats only the subarray without modifying the backing bytes', () => {
      const bytes = Uint8Array.from([0xff, 0, 0x0a, 0x80, 0xff, 0xff]);
      expect(util.uint8ArrayToHex(bytes.subarray(1, 5))).toBe('000a80ff');
      expect([...bytes]).toStrictEqual([0xff, 0, 0x0a, 0x80, 0xff, 0xff]);
    });
  });

  describe('splitText', () => {
    it('counts nonempty values and preserves the context with multi-character separators', () => {
      const reservations: [number, string][] = [];
      const values = util.splitText('||First||||Second||', '||', 'credits', (count, context) => {
        reservations.push([count, context]);
      });
      expect(values).toStrictEqual(['First', 'Second']);
      expect(reservations).toStrictEqual([[2, 'credits']]);
    });

    for (const text of ['', '||', '||First||||Second||']) {
      it(`preserves and counts every segment in ${JSON.stringify(text)}`, () => {
        const expected = text.split('||');
        const reservations: [number, string][] = [];
        const values = util.splitText(
          text,
          '||',
          'credits',
          (count, context) => {
            reservations.push([count, context]);
          },
          { keepEmpty: true }
        );
        expect(values).toStrictEqual(expected);
        expect(reservations).toStrictEqual([[expected.length, 'credits']]);
      });
    }

    for (const text of ['', '||||']) {
      it(`reserves one empty result for ${JSON.stringify(text)} by default`, () => {
        const reservations: number[] = [];
        const values = util.splitText(text, '||', 'credits', count => reservations.push(count));
        expect(values).toStrictEqual(['']);
        expect(reservations).toStrictEqual([1]);
      });
    }

    it('rejects an empty separator instead of looping indefinitely', () => {
      expect(() => util.splitText('value', '', 'test', () => undefined)).toThrow(RangeError);
    });
  });

  describe('find zero', () => {
    const findZero = util.findZero;

    it('finds terminator in ascii encoded string', () => {
      const buf = Uint8Array.from([0xff, 0xff, 0xff, 0x00]);
      expect(findZero(buf, 'ascii')).toBe(3);
    });

    it('find terminator in middle of ascii encoded string', () => {
      const buf = Uint8Array.from([0xff, 0xff, 0x00, 0xff, 0xff]);
      expect(findZero(buf, 'ascii')).toBe(2);
    });

    it('return offset to end if nothing is found', () => {
      const buf = Uint8Array.from([0xff, 0xff, 0xff, 0xff, 0xff]);
      expect(findZero(buf, 'ascii')).toBe(buf.length);
    });

    it('find terminator in utf16le encoded string', () => {
      const buf = Uint8Array.from([0x68, 0x00, 0x65, 0x00, 0x6c, 0x00, 0x6c, 0x00, 0x6f, 0x00, 0x00, 0x00]);
      expect(findZero(buf, 'utf-16le')).toBe(10);
    });

    it('find terminator in utf16be encoded string', () => {
      const buf = Uint8Array.from([0x00, 0x68, 0x00, 0x65, 0x00, 0x6c, 0x00, 0x6c, 0x00, 0x00]);
      expect(findZero(buf, 'utf-16be')).toBe(8);
    });
  });

  describe('getBitAllignedNumber', () => {
    it('reads every field contained in one byte', () => {
      const buf = new Uint8Array(2);
      for (let value = 0; value < 256; ++value) {
        buf[1] = value;
        const bits = value.toString(2).padStart(8, '0');
        for (let offset = 0; offset < 8; ++offset) {
          for (let length = 1; length <= 8 - offset; ++length) {
            const expected = Number.parseInt(bits.slice(offset, offset + length), 2);
            expect(util.getBitAllignedNumber(buf, 1, offset, length)).toBe(expected);
          }
        }
      }
    });

    it('reads fields across bytes and normalizes bit offsets beyond the first byte', () => {
      const buf = Uint8Array.from([0xff, 0xca, 0x75, 0x39, 0xe0, 0xab, 0xcd, 0x12, 0x34]);
      const bits = Array.from(buf, value => value.toString(2).padStart(8, '0')).join('');
      for (const byteOffset of [0, 1]) {
        for (const bitOffset of [0, 3, 7, 8, 15, 28]) {
          for (const length of [1, 7, 8, 9, 11, 16, 20, 24, 32, 36]) {
            const start = byteOffset * 8 + bitOffset;
            const expected = Number.parseInt(bits.slice(start, start + length), 2);
            expect(util.getBitAllignedNumber(buf, byteOffset, bitOffset, length)).toBe(expected);
          }
        }
      }
    });
  });

  describe('stripNulls', () => {
    it('strips nulls', () => {
      const tests = [
        {
          str: 'foo',
          expected: 'foo'
        },
        {
          str: 'derp\x00\x00',
          expected: 'derp'
        },
        {
          str: '\x00\x00harkaaa\x00',
          expected: 'harkaaa'
        },
        {
          str: '\x00joystick',
          expected: 'joystick'
        }
      ];
      tests.forEach(test => {
        expect(util.stripNulls(test.str)).toBe(test.expected);
      });
    });
  });

  describe('FourCC token', () => {
    it('encodes a FourCC token', () => {
      const buffer = new Uint8Array(4);
      FourCcToken.put(buffer, 0, 'abcd');
      expect(textDecode(buffer, 'latin1')).toStrictEqual('abcd');
    });
  });

  it('a2hex', () => {
    expect(util.a2hex('\x00\x01ABC\x02')).toBe('00 01 41 42 43 02');
  });

  describe('ReplayGain ratio conversions', () => {
    it('converts a ratio to dB', () => {
      expect(ratioToDb(0.99914551)).closeTo(-0.00371259, 0.000000005);
    });

    it('converts dB to a ratio', () => {
      expect(dbToRatio(-7.03)).closeTo(0.1981527, 0.000000005);
    });

    it('converts a dB string value to IRatio', () => {
      expect(toRatio('-7.03 dB')).toStrictEqual({
        dB: -7.03,
        ratio: 0.1981527025805098
      });
      expect(toRatio('xxx')).toBeUndefined();
    });

    for (const value of [
      '',
      ' ',
      'NaN',
      'Infinity',
      '-Infinity',
      '1e309',
      '1e309 dB',
      '4000 dB',
      '-1',
      '1garbage',
      '1 dB garbage'
    ]) {
      it(`rejects invalid ReplayGain ${JSON.stringify(value)}`, () => {
        expect(toRatio(value)).toBeUndefined();
      });
    }

    it('preserves zero dB, silent peaks and ratios above one', () => {
      expect(toRatio('0 dB')).toStrictEqual({ dB: 0, ratio: 1 });
      expect(toRatio('0')).toStrictEqual({ dB: Number.NEGATIVE_INFINITY, ratio: 0 });
      expect(toRatio('1.25')).toStrictEqual({ dB: 10 * Math.log10(1.25), ratio: 1.25 });
      expect(toRatio(' \t-3.00\tDB\n')).toStrictEqual({ dB: -3, ratio: 10 ** (-3 / 10) });
      expect(toRatio('+1.e-1')).toStrictEqual({ dB: -10, ratio: 0.1 });
    });
  });

  it('findLast gets the last item which matches', () => {
    const items = [{ id: 1 }, { id: 2 }, { id: 1 }];
    expect(util.findLast(items, item => item.id === 1)).toBe(items[2]);
    expect(util.findLast(items, item => item.id === 2)).toBe(items[1]);
    expect(util.findLast(items, item => item.id === 3)).toBeUndefined();
    expect(util.findLast([], () => true)).toBeUndefined();
  });

  describe('decodeString', () => {
    it('decodes big-endian BOM for utf-16le without mutating the input buffer', () => {
      const bytes = Uint8Array.from([0xfe, 0xff, 0x00, 0x41]);
      expect(util.decodeString(bytes, 'utf-16le')).toBe('A');
      expect([...bytes]).toStrictEqual([0xfe, 0xff, 0x00, 0x41]);
    });

    it('decodes text with a large number of byte order marks', () => {
      const marks = Uint8Array.from({ length: 1_000_000 }, (_, index) => [0xfe, 0xff, 0xff, 0xfe][index % 4]);
      expect(util.decodeString(marks, 'utf-16le')).toBe('');
      expect(util.decodeString(Uint8Array.from([...marks.subarray(0, 100_000), 0x41, 0x00]), 'utf-16le')).toBe('A');
    });

    it('strips the byte order mark for each encoding', () => {
      expect(util.decodeString(Uint8Array.from([0xff, 0xfe, 0x41]), 'latin1')).toBe('A');
      expect(util.decodeString(Uint8Array.from([0xff, 0xfe, 0x41]), 'utf8')).toBe('A');
      expect(util.decodeString(Uint8Array.from([0xff, 0xfe, 0xfe, 0xff, 0x00, 0x41]), 'utf-16le')).toBe('A');
    });
  });
});
