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
      expect(result).toStrictEqual([{ text: 'Hello world', syncText: [] }]);
    });

    it('returns null for empty array', () => {
      expect(normalizeLyrics([])).toBe(null);
    });

    it('normalizes array of strings', () => {
      const result = normalizeLyrics(['line1', 'line2']);
      expect(result).toStrictEqual([
        { text: 'line1', syncText: [] },
        { text: 'line2', syncText: [] }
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
          syncText: []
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
          syncText: []
        },
        {
          text: 'line2',
          language: 'fra',
          descriptor: undefined,
          contentType: undefined,
          timeStampFormat: undefined,
          syncText: []
        }
      ]);
    });

    it('handles entry with syncText', () => {
      const result = normalizeLyrics({
        text: 'full text',
        syncText: [
          { text: 'line1', timestamp: 1000 },
          { text: 'line2', timestamp: 2000 }
        ]
      });
      expect(result).toStrictEqual([
        {
          text: 'full text',
          language: undefined,
          descriptor: undefined,
          contentType: undefined,
          timeStampFormat: undefined,
          syncText: [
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
          syncText: []
        }
      ]);
    });

    it('throws for non-integer contentType', () => {
      expect(() => normalizeLyrics([{ contentType: 1.5 }])).toThrow(InvalidPatchError);
    });

    it('throws for non-integer timeStampFormat', () => {
      expect(() => normalizeLyrics([{ timeStampFormat: 1.5 }])).toThrow(InvalidPatchError);
    });

    it('throws for invalid syncText', () => {
      expect(() => normalizeLyrics([{ syncText: 'not an array' } as never])).toThrow(InvalidPatchError);
    });

    it('throws for syncText line without text', () => {
      expect(() => normalizeLyrics([{ syncText: [{ timestamp: 1000 }] } as never])).toThrow(InvalidPatchError);
    });

    it('throws for negative timestamp', () => {
      expect(() => normalizeLyrics([{ syncText: [{ text: 'line', timestamp: -1 }] }])).toThrow(InvalidPatchError);
    });

    it('throws for non-integer timestamp', () => {
      expect(() => normalizeLyrics([{ syncText: [{ text: 'line', timestamp: 1.5 }] }])).toThrow(InvalidPatchError);
    });
  });

  describe('lyricsText', () => {
    it('returns text when present', () => {
      expect(lyricsText({ text: 'Hello', syncText: [] })).toBe('Hello');
    });

    it('joins syncText when text is absent', () => {
      expect(lyricsText({ syncText: [{ text: 'line1' }, { text: 'line2' }] })).toBe('line1\nline2');
    });

    it('returns empty string for empty syncText', () => {
      expect(lyricsText({ syncText: [] })).toBe('');
    });

    it('joins words to lines, as line breaks mark them', () => {
      const syncText = [{ text: 'One ' }, { text: 'two' }, { text: '\nThree ' }, { text: 'four\n' }];
      expect(lyricsText({ syncText })).toBe('One two\nThree four');
    });

    it('gives no empty lines for lines which end with a line break', () => {
      const syncText = [{ text: 'First whole line\n' }, { text: 'Second whole line\n' }];
      expect(lyricsText({ syncText })).toBe('First whole line\nSecond whole line');
    });
  });

  describe('combinedLrc', () => {
    const entry = {
      text: 'Intro\nFirst\nAside\nSecond',
      timeStampFormat: 2,
      syncText: [
        { text: 'First', timestamp: 1000 },
        { text: 'Second', timestamp: 61500 }
      ]
    };

    it('places each line without a time where the text has it', () => {
      expect(combinedLrc(entry)).toBe('Intro\n[00:01.000]First\nAside\n[01:01.500]Second');
      expect(vorbisLrc(entry)).toBe('Intro\n[00:01.000]First\nAside\n[01:01.500]Second');
    });

    it.each([
      ['no text', { ...entry, text: undefined }],
      ['no synchronized lines', { ...entry, syncText: [] }],
      ['a text without the synchronized lines', { ...entry, text: 'Other' }],
      ['timestamps which are no milliseconds', { ...entry, timeStampFormat: 1 }],
      ['a content type other than lyrics', { ...entry, contentType: 3 }],
      ['a line without a time', { ...entry, syncText: [{ text: 'First' }, { text: 'Second', timestamp: 2 }] }],
      ['a line which reads as an LRC tag', { ...entry, text: '[ar:Artist]\nFirst\nSecond' }],
      ['a time beyond what LRC holds', { ...entry, syncText: [entry.syncText[0], { text: 'Second', timestamp: 6e7 }] }]
    ])('gives no LRC text for %s', (_, value) => {
      expect(combinedLrc(value)).toBeUndefined();
    });

    it('takes timestamps in milliseconds when the entry gives no format', () => {
      expect(combinedLrc({ ...entry, timeStampFormat: undefined })).toBe(
        'Intro\n[00:01.000]First\nAside\n[01:01.500]Second'
      );
    });

    it('gives no LRC text which the parser rejects', () => {
      // More lines than the parser reads
      const text = `${'\n'.repeat(100_000)}First`;
      expect(combinedLrc({ text, timeStampFormat: 2, syncText: [{ text: 'First', timestamp: 1000 }] })).toBeUndefined();
    });

    it('leaves the synchronized lines alone when the text does not hold them', () => {
      expect(vorbisLrc({ ...entry, text: 'Other' })).toBe('[00:01.000]First\n[01:01.500]Second');
    });
  });

  describe('vorbisLrc', () => {
    it('formats LRC with millisecond timestamps', () => {
      const entry = {
        timeStampFormat: 2,
        syncText: [
          { text: 'First line', timestamp: 61234 },
          { text: 'Second line', timestamp: 123456 }
        ]
      };
      const result = vorbisLrc(entry);
      expect(result).toBe('[01:01.234]First line\n[02:03.456]Second line');
    });

    it('writes lines which end with a line break', () => {
      const syncText = [
        { text: 'First whole line\n', timestamp: 1000 },
        { text: 'Second whole line\n', timestamp: 2000 }
      ];
      expect(vorbisLrc({ timeStampFormat: 2, syncText })).toBe(
        '[00:01.000]First whole line\n[00:02.000]Second whole line'
      );
    });

    it('throws for words with a time which LRC cannot hold', () => {
      const syncText = [
        { text: 'One ', timestamp: 1000 },
        { text: 'two\n', timestamp: 60_000_000 }
      ];
      expect(() => vorbisLrc({ timeStampFormat: 2, syncText })).toThrow(InvalidPatchError);
    });

    it('throws for non-millisecond format', () => {
      expect(() => vorbisLrc({ timeStampFormat: 1, syncText: [] })).toThrow(InvalidPatchError);
    });

    it('throws for missing timestamp', () => {
      expect(() => vorbisLrc({ timeStampFormat: 2, syncText: [{ text: 'line' }] })).toThrow(InvalidPatchError);
    });

    it('throws for CR in line text', () => {
      expect(() => vorbisLrc({ timeStampFormat: 2, syncText: [{ text: 'line\rtext', timestamp: 1000 }] })).toThrow(
        InvalidPatchError
      );
    });

    it('throws for LF in line text', () => {
      expect(() => vorbisLrc({ timeStampFormat: 2, syncText: [{ text: 'line\ntext', timestamp: 1000 }] })).toThrow(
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
      syncText: [
        { timestamp: 1000, text: 'First' },
        { timestamp: 2500, text: 'Second' }
      ]
    };

    it('finds the stored text which reads as the entry', () => {
      expect(storedLrc(entry, ['Other', source])).toBe(source);
    });

    it('finds none for lines with another time', () => {
      const moved = { ...entry, syncText: [entry.syncText[0], { timestamp: 2600, text: 'Second' }] };
      expect(storedLrc(moved, [source])).toBe(undefined);
    });

    it.each([
      ['a string', 'First'],
      ['null', null],
      ['an array', [entry]],
      ['an entry without lines', { ...entry, syncText: [] }],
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
