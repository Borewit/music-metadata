import { assert } from 'vitest';
import { InvalidPatchError } from '../lib/write/core/errors.js';
import { combinedLrc, lyricsText, normalizeLyrics, storedLrc, vorbisLrc } from '../lib/write/core/lyrics.js';

const t = assert;

describe('write/core/lyrics', () => {
  describe('normalizeLyrics', () => {
    it('returns undefined for undefined', () => {
      t.strictEqual(normalizeLyrics(undefined), undefined);
    });

    it('returns null for null', () => {
      t.strictEqual(normalizeLyrics(null), null);
    });

    it('returns null for empty string', () => {
      t.strictEqual(normalizeLyrics(''), null);
    });

    it('returns entry for non-empty string', () => {
      const result = normalizeLyrics('Hello world');
      t.deepEqual(result, [{ text: 'Hello world', syncText: [] }]);
    });

    it('returns null for empty array', () => {
      t.strictEqual(normalizeLyrics([]), null);
    });

    it('normalizes array of strings', () => {
      const result = normalizeLyrics(['line1', 'line2']);
      t.deepEqual(result, [
        { text: 'line1', syncText: [] },
        { text: 'line2', syncText: [] }
      ]);
    });

    it('normalizes single entry object', () => {
      const result = normalizeLyrics({ text: 'Hello', language: 'eng' });
      t.deepEqual(result, [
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
      t.deepEqual(result, [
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
      t.deepEqual(result, [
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
      t.throws(() => normalizeLyrics(123 as never), InvalidPatchError);
    });

    it('throws for invalid entry', () => {
      t.throws(() => normalizeLyrics([123 as never]), InvalidPatchError);
    });

    it('allows empty entry object (results in entry with no text)', () => {
      const result = normalizeLyrics([{}]);
      t.deepEqual(result, [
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
      t.throws(() => normalizeLyrics([{ contentType: 1.5 }]), InvalidPatchError);
    });

    it('throws for non-integer timeStampFormat', () => {
      t.throws(() => normalizeLyrics([{ timeStampFormat: 1.5 }]), InvalidPatchError);
    });

    it('throws for invalid syncText', () => {
      t.throws(() => normalizeLyrics([{ syncText: 'not an array' } as never]), InvalidPatchError);
    });

    it('throws for syncText line without text', () => {
      t.throws(() => normalizeLyrics([{ syncText: [{ timestamp: 1000 }] } as never]), InvalidPatchError);
    });

    it('throws for negative timestamp', () => {
      t.throws(() => normalizeLyrics([{ syncText: [{ text: 'line', timestamp: -1 }] }]), InvalidPatchError);
    });

    it('throws for non-integer timestamp', () => {
      t.throws(() => normalizeLyrics([{ syncText: [{ text: 'line', timestamp: 1.5 }] }]), InvalidPatchError);
    });
  });

  describe('lyricsText', () => {
    it('returns text when present', () => {
      t.strictEqual(lyricsText({ text: 'Hello', syncText: [] }), 'Hello');
    });

    it('joins syncText when text is absent', () => {
      t.strictEqual(lyricsText({ syncText: [{ text: 'line1' }, { text: 'line2' }] }), 'line1\nline2');
    });

    it('returns empty string for empty syncText', () => {
      t.strictEqual(lyricsText({ syncText: [] }), '');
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
      t.strictEqual(result, '[01:01.234]First line\n[02:03.456]Second line');
    });

    it('throws for non-millisecond format', () => {
      t.throws(() => vorbisLrc({ timeStampFormat: 1, syncText: [] }), InvalidPatchError);
    });

    it('throws for missing timestamp', () => {
      t.throws(() => vorbisLrc({ timeStampFormat: 2, syncText: [{ text: 'line' }] }), InvalidPatchError);
    });

    it('throws for CR in line text', () => {
      t.throws(
        () => vorbisLrc({ timeStampFormat: 2, syncText: [{ text: 'line\r', timestamp: 1000 }] }),
        InvalidPatchError
      );
    });

    it('throws for LF in line text', () => {
      t.throws(
        () => vorbisLrc({ timeStampFormat: 2, syncText: [{ text: 'line\n', timestamp: 1000 }] }),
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
      t.strictEqual(storedLrc(entry, ['Other', source]), source);
    });

    it('finds none for lines with another time', () => {
      const moved = { ...entry, syncText: [entry.syncText[0], { timestamp: 2600, text: 'Second' }] };
      t.strictEqual(storedLrc(moved, [source]), undefined);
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
      t.strictEqual(storedLrc(value, [source]), undefined);
    });

    it('skips a stored text which the parser rejects, as it has more lines than the entry limit', () => {
      const lines = Array.from({ length: 100_001 }, () => '').join('\n');
      t.strictEqual(storedLrc(entry, [lines, source]), source);
    });
  });
});
