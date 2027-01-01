import { InvalidPatchError } from '../lib/write/core/errors.js';
import { combinedLrc, lyricsText, normalizeLyrics, storedLrc, vorbisLrc } from '../lib/write/core/lyrics.js';

describe('write/core/lyrics', () => {
  describe('normalizeLyrics', () => {
    it('returns undefined for undefined', () => {
      expect(normalizeLyrics(undefined)).toBe(undefined);
    });

    it('returns null for null', () => {
      expect(normalizeLyrics(null)).toBe(null);
    });

    it('returns null for empty string', () => {
      expect(normalizeLyrics('')).toBe(null);
    });

    it('returns entry for non-empty string', () => {
      const result = normalizeLyrics('Hello world');
      expect(result).toStrictEqual([{ text: 'Hello world', lines: [] }]);
    });

    it('returns null for empty array', () => {
      expect(normalizeLyrics([])).toBe(null);
    });

    it('normalizes array of strings', () => {
      const result = normalizeLyrics(['line1', 'line2']);
      expect(result).toStrictEqual([
        { text: 'line1', lines: [] },
        { text: 'line2', lines: [] }
      ]);
    });

    it('normalizes single entry object', () => {
      const result = normalizeLyrics({ text: 'Hello', language: 'eng' });
      expect(result).toStrictEqual([
        {
          text: 'Hello',
          language: 'eng',
          descriptor: undefined,
          contentType: undefined,
          timeStampFormat: undefined,
          lines: []
        }
      ]);
    });

    it('normalizes array of entry objects', () => {
      const result = normalizeLyrics([
        { text: 'line1', language: 'eng' },
        { text: 'line2', language: 'fra' }
      ]);
      expect(result).toStrictEqual([
        {
          text: 'line1',
          language: 'eng',
          descriptor: undefined,
          contentType: undefined,
          timeStampFormat: undefined,
          lines: []
        },
        {
          text: 'line2',
          language: 'fra',
          descriptor: undefined,
          contentType: undefined,
          timeStampFormat: undefined,
          lines: []
        }
      ]);
    });

    it('takes the text of an entry with lines from the lines', () => {
      const result = normalizeLyrics({
        text: 'full text',
        lines: [
          { text: 'line1', timestamp: 1000 },
          { text: 'line2', timestamp: 2000 }
        ]
      });
      expect(result).toStrictEqual([
        {
          text: 'line1\nline2',
          language: undefined,
          descriptor: undefined,
          contentType: undefined,
          timeStampFormat: undefined,
          lines: [
            { text: 'line1', timestamp: 1000 },
            { text: 'line2', timestamp: 2000 }
          ]
        }
      ]);
    });

    it('throws for invalid type', () => {
      expect(() => normalizeLyrics(123 as never)).toThrow(InvalidPatchError);
    });

    it('throws for invalid entry', () => {
      expect(() => normalizeLyrics([123 as never])).toThrow(InvalidPatchError);
    });

    it('allows empty entry object (results in entry with no text)', () => {
      const result = normalizeLyrics([{}]);
      expect(result).toStrictEqual([
        {
          text: undefined,
          language: undefined,
          descriptor: undefined,
          contentType: undefined,
          timeStampFormat: undefined,
          lines: []
        }
      ]);
    });

    it('throws for non-integer contentType', () => {
      expect(() => normalizeLyrics([{ contentType: 1.5 }])).toThrow(InvalidPatchError);
    });

    it('throws for non-integer timeStampFormat', () => {
      expect(() => normalizeLyrics([{ timeStampFormat: 1.5 }])).toThrow(InvalidPatchError);
    });

    it('throws for invalid lines', () => {
      expect(() => normalizeLyrics([{ lines: 'not an array' } as never])).toThrow(InvalidPatchError);
    });

    it('throws for lines line without text', () => {
      expect(() => normalizeLyrics([{ lines: [{ timestamp: 1000 }] } as never])).toThrow(InvalidPatchError);
    });

    it('takes lines without any time as plain text', () => {
      expect(normalizeLyrics([{ lines: [{ text: 'One' }, { text: 'Two' }] }])).toMatchObject([
        { text: 'One\nTwo', lines: [] }
      ]);
    });

    it('starts a line without a time at its first word', () => {
      const words = [
        { text: 'One ', timestamp: 1000 },
        { text: 'two', timestamp: 1500 }
      ];
      expect(normalizeLyrics([{ lines: [{ text: 'One two', words }] }])).toMatchObject([
        { lines: [{ text: 'One two', timestamp: 1000, words }] }
      ]);
    });

    it.each([
      [
        'a text which differs from its words',
        [{ text: 'One', timestamp: 1000, words: [{ text: 'Two', timestamp: 1000 }] }]
      ],
      ['words which are no list', [{ text: 'One', timestamp: 1000, words: 'One' }]],
      ['a word without text', [{ text: 'One', timestamp: 1000, words: [{ timestamp: 1000 }] }]],
      ['a word without a time', [{ text: 'One', timestamp: 1000, words: [{ text: 'One' }] }]]
    ])('throws for a line with %s', (_, lines) => {
      expect(() => normalizeLyrics([{ lines } as never])).toThrow(InvalidPatchError);
    });

    it('throws for syncText, which lines replaced', () => {
      expect(() => normalizeLyrics([{ syncText: [{ text: 'One', timestamp: 1000 }] } as never])).toThrow(
        'lyrics[0].syncText is replaced by lines'
      );
    });

    it('throws for negative timestamp', () => {
      expect(() => normalizeLyrics([{ lines: [{ text: 'line', timestamp: -1 }] }])).toThrow(InvalidPatchError);
    });

    it('throws for non-integer timestamp', () => {
      expect(() => normalizeLyrics([{ lines: [{ text: 'line', timestamp: 1.5 }] }])).toThrow(InvalidPatchError);
    });
  });

  describe('lyricsText', () => {
    it('returns text when present', () => {
      expect(lyricsText({ text: 'Hello', lines: [] })).toBe('Hello');
    });

    it('joins lines when text is absent', () => {
      expect(lyricsText({ lines: [{ text: 'line1' }, { text: 'line2' }] })).toBe('line1\nline2');
    });

    it('returns empty string for empty lines', () => {
      expect(lyricsText({ lines: [] })).toBe('');
    });
  });

  describe('combinedLrc', () => {
    const entry = {
      text: 'Intro\nFirst\nAside\nSecond',
      timeStampFormat: 2,
      lines: [
        { text: 'Intro' },
        { text: 'First', timestamp: 1000 },
        { text: 'Aside' },
        { text: 'Second', timestamp: 61500 }
      ]
    };
    const timed = entry.lines.filter(line => line.timestamp !== undefined);

    it('places each line without a time where the text has it', () => {
      expect(combinedLrc(entry)).toBe('Intro\n[00:01.000]First\nAside\n[01:01.500]Second');
      expect(vorbisLrc(entry)).toBe('Intro\n[00:01.000]First\nAside\n[01:01.500]Second');
    });

    it.each([
      ['no text, when each line has a time', { ...entry, text: undefined, lines: timed }],
      ['no synchronized lines', { ...entry, lines: [] }],
      ['a text without the synchronized lines', { ...entry, text: 'Other' }],
      ['timestamps which are no milliseconds', { ...entry, timeStampFormat: 1 }],
      ['a content type other than lyrics', { ...entry, contentType: 3 }],
      ['no line with a time', { ...entry, text: 'First', lines: [{ text: 'First' }] }],
      [
        'a line which reads as an LRC tag',
        { ...entry, text: '[ar:Artist]\nFirst', lines: [{ text: '[ar:Artist]' }, { text: 'First', timestamp: 1000 }] }
      ],
      [
        'a time beyond what LRC holds',
        { ...entry, text: 'First\nSecond', lines: [timed[0], { text: 'Second', timestamp: 6e7 }] }
      ]
    ])('gives no LRC text for %s', (_, value) => {
      expect(combinedLrc(value)).toBeUndefined();
    });

    it('gives LRC text without a text when only some lines have a time, as only LRC can hold these', () => {
      expect(combinedLrc({ ...entry, text: undefined })).toBe('Intro\n[00:01.000]First\nAside\n[01:01.500]Second');
    });

    it('takes timestamps in milliseconds when the entry gives no format', () => {
      expect(combinedLrc({ ...entry, timeStampFormat: undefined })).toBe(
        'Intro\n[00:01.000]First\nAside\n[01:01.500]Second'
      );
    });

    it('gives no LRC text which the parser rejects', () => {
      // More lines than the parser reads
      const lines = [...Array.from({ length: 100_000 }, () => ({ text: 'x' })), { text: 'First', timestamp: 1000 }];
      const text = lines.map(line => line.text).join('\n');
      expect(combinedLrc({ text, timeStampFormat: 2, lines })).toBeUndefined();
    });

    it('leaves the synchronized lines alone when the text does not hold them', () => {
      expect(vorbisLrc({ ...entry, text: 'Other', lines: timed })).toBe('[00:01.000]First\n[01:01.500]Second');
    });
  });

  describe('vorbisLrc', () => {
    it('formats LRC with millisecond timestamps', () => {
      const entry = {
        timeStampFormat: 2,
        lines: [
          { text: 'First line', timestamp: 61234 },
          { text: 'Second line', timestamp: 123456 }
        ]
      };
      const result = vorbisLrc(entry);
      expect(result).toBe('[01:01.234]First line\n[02:03.456]Second line');
    });

    it('writes the words of a line as enhanced LRC', () => {
      const words = [
        { text: 'One ', timestamp: 1200 },
        { text: 'two', timestamp: 1500 }
      ];
      expect(vorbisLrc({ timeStampFormat: 2, lines: [{ text: 'One two', timestamp: 1000, words }] })).toBe(
        '[00:01.000]<00:01.200>One <00:01.500>two'
      );
    });

    it('throws for lines which LRC cannot hold', () => {
      const lines = [{ text: 'line', timestamp: 60_000_000 }];
      expect(() => vorbisLrc({ timeStampFormat: 2, lines })).toThrow(InvalidPatchError);
    });

    it('throws for non-millisecond format', () => {
      expect(() => vorbisLrc({ timeStampFormat: 1, lines: [] })).toThrow(InvalidPatchError);
    });

    it('throws for missing timestamp', () => {
      expect(() => vorbisLrc({ timeStampFormat: 2, lines: [{ text: 'line' }] })).toThrow(InvalidPatchError);
    });

    it('throws for CR in line text', () => {
      expect(() => vorbisLrc({ timeStampFormat: 2, lines: [{ text: 'line\rtext', timestamp: 1000 }] })).toThrow(
        InvalidPatchError
      );
    });

    it('throws for LF in line text', () => {
      expect(() => vorbisLrc({ timeStampFormat: 2, lines: [{ text: 'line\ntext', timestamp: 1000 }] })).toThrow(
        InvalidPatchError
      );
    });
  });

  describe('storedLrc', () => {
    const source = '[ar:Artist]\n[00:01.00] First\n[00:02.5]Second';
    const entry = {
      text: 'First\nSecond',
      timeStampFormat: 2,
      contentType: 1,
      lines: [
        { timestamp: 1000, text: 'First' },
        { timestamp: 2500, text: 'Second' }
      ]
    };

    it('finds the stored text which reads as the entry', () => {
      expect(storedLrc(entry, ['Other', source])).toBe(source);
    });

    it('finds none for lines with another time', () => {
      const moved = { ...entry, lines: [entry.lines[0], { timestamp: 2600, text: 'Second' }] };
      expect(storedLrc(moved, [source])).toBe(undefined);
    });

    it.each([
      ['a string', 'First'],
      ['null', null],
      ['an array', [entry]],
      ['an entry without lines', { ...entry, lines: [] }],
      ['an entry without text', { ...entry, text: undefined }],
      ['an entry with seconds as time', { ...entry, timeStampFormat: 1 }],
      ['an entry of other content', { ...entry, contentType: 2 }]
    ])('finds none for %s', (_case, value) => {
      expect(storedLrc(value, [source])).toBe(undefined);
    });

    it('skips a stored text which the parser rejects, as it has more lines than the entry limit', () => {
      const lines = Array.from({ length: 100_001 }, () => '').join('\n');
      expect(storedLrc(entry, [lines, source])).toBe(source);
    });
  });
});
