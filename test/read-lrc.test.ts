import { MetadataCollector } from '../lib/common/MetadataCollector.js';
import {
  type ILyricsLine,
  type ILyricsTag,
  type ILyricsText,
  type ILyricsWord,
  LyricsContentType,
  lrcToLyrics,
  lyricsToLrc,
  parseFile,
  TimestampFormat
} from '../lib/index.js';
import { linesToSyncText, syncTextToLines } from '../lib/lrc/LyricsLines.js';
import { isLrc, LyricsContentError, parseLrc, parseLyrics } from '../lib/lrc/LyricsParser.js';
import { sampleFile } from './helpers/util.js';

describe('LRC lyrics parser', () => {
  describe('time tag formats', () => {
    it('decodes hundredths and milliseconds', () => {
      const { lines } = parseLrc('[00:12.34]Hundredths\n[01:02.345]Milliseconds');
      expect(lines).toStrictEqual([
        { timestamp: 12340, text: 'Hundredths' },
        { timestamp: 62345, text: 'Milliseconds' }
      ]);
    });

    it('decodes minutes of one to three digits', () => {
      const { lines } = parseLrc('[1:02.50]One\n[12:00.00]Two\n[100:01.00]Three');
      expect(lines).toStrictEqual([
        { timestamp: 62500, text: 'One' },
        { timestamp: 720000, text: 'Two' },
        { timestamp: 6001000, text: 'Three' }
      ]);
    });

    it('decodes a time tag without fraction', () => {
      expect(parseLrc('[02:03]No fraction').lines).toStrictEqual([{ timestamp: 123000, text: 'No fraction' }]);
    });

    it('decodes a single digit fraction as tenths', () => {
      expect(parseLrc('[00:01.5]Tenths').lines).toStrictEqual([{ timestamp: 1500, text: 'Tenths' }]);
    });

    it('decodes a colon separated fraction', () => {
      expect(parseLrc('[00:01:25]Colon').lines).toStrictEqual([{ timestamp: 1250, text: 'Colon' }]);
    });
  });

  describe('lines', () => {
    it('repeats a line for each of its time tags, ordered by timestamp', () => {
      const lyrics = parseLrc('[00:10.00][01:10.00]Chorus\n[00:20.00]Verse\n[01:20.00] [02:20.00] Outro');
      expect(lyrics.lines).toStrictEqual([
        { timestamp: 10000, text: 'Chorus' },
        { timestamp: 20000, text: 'Verse' },
        { timestamp: 70000, text: 'Chorus' },
        { timestamp: 80000, text: 'Outro' },
        { timestamp: 140000, text: 'Outro' }
      ]);
      expect(lyrics.text).toBe('Chorus\nVerse\nChorus\nOutro\nOutro');
    });

    it('keeps source order when no line is repeated', () => {
      const { lines } = parseLrc('[00:20.00]Second\n[00:10.00]First');
      expect(lines.map(line => line.text)).toStrictEqual(['Second', 'First']);
    });

    it('keeps lines without a time tag in the text, after the timed line they follow', () => {
      const lyrics = parseLrc('[ti:Title]\nIntro\n[00:01.00]First\nUntimed\n[Verse 2: Name]\n\n[00:02.00]Second');
      expect(lyrics.lines).toStrictEqual([
        { text: 'Intro' },
        { timestamp: 1000, text: 'First' },
        { text: 'Untimed' },
        { text: '[Verse 2: Name]' },
        { timestamp: 2000, text: 'Second' }
      ]);
      expect(lyrics.text).toBe('Intro\nFirst\nUntimed\n[Verse 2: Name]\nSecond');
    });

    it('keeps an untimed line with its timed line when repeated lines are reordered', () => {
      const lyrics = parseLrc('[00:10.00][00:30.00]Chorus\n[00:20.00]Verse\n(spoken)');
      expect(lyrics.text).toBe('Chorus\nVerse\n(spoken)\nChorus');
    });

    for (const [name, lineBreak] of [
      ['LF', '\n'],
      ['CRLF', '\r\n'],
      ['CR', '\r']
    ]) {
      it(`decodes lines separated by ${name}`, () => {
        const input = ['Intro', '[1:02]Line', '[1:03]Next'].join(lineBreak);
        expect(isLrc(input)).toBe(true);
        const lyrics = parseLyrics(input);
        expect(lyrics.lines).toStrictEqual([
          { text: 'Intro' },
          { timestamp: 62000, text: 'Line' },
          { timestamp: 63000, text: 'Next' }
        ]);
        expect(lyrics.text).toBe('Intro\nLine\nNext');
      });
    }

    it('counts CR separated lines towards the entry limit', () => {
      expect(() => parseLrc('[00:00.00]First\r[00:01.00]Second', 1)).to.throw(
        LyricsContentError,
        'Line count 2 exceeds entry limit 1'
      );
    });

    it('decodes a first line which starts with a byte order mark', () => {
      expect(parseLyrics('\uFEFF[00:01.00]Line').lines).toStrictEqual([{ timestamp: 1000, text: 'Line' }]);
    });

    it('skips ID tags and blank lines, and handles CRLF', () => {
      const lyrics = parseLrc(
        '[ar:Artist]\r\n[ti:Title]\r\n[offset:+100]\r\nPlain\r\n[00:01.00]Line\r\n[00:02.00]\r\n'
      );
      // The +100 offset makes the lines appear 100 ms sooner
      expect(lyrics.lines).toStrictEqual([
        { text: 'Plain' },
        { timestamp: 900, text: 'Line' },
        { timestamp: 1900, text: '' }
      ]);
      expect(lyrics.text).toBe('Plain\nLine\n');
      expect(lyrics.timeStampFormat).toBe(TimestampFormat.milliseconds);
      expect(lyrics.contentType).toBe(LyricsContentType.lyrics);
    });

    it('applies a negative offset, and does not shift a line before zero', () => {
      expect(parseLrc('[offset:-250]\n[00:01.00]Later').lines).toStrictEqual([{ timestamp: 1250, text: 'Later' }]);
      expect(parseLrc('[offset:+2000]\n[00:01.00]Early\n[00:03.00]Next').lines).toStrictEqual([
        { timestamp: 0, text: 'Early' },
        { timestamp: 1000, text: 'Next' }
      ]);
    });

    it('applies the offset to the words of enhanced LRC', () => {
      const lyrics = parseLrc('[offset:+500]\n[00:10.00]<00:10.00>Hello <00:10.80>world');
      expect(lyrics.lines).toStrictEqual([
        {
          timestamp: 9500,
          text: 'Hello world',
          words: [
            { timestamp: 9500, text: 'Hello ' },
            { timestamp: 10300, text: 'world' }
          ]
        }
      ]);
    });

    it('ignores an offset which is not a safe integer', () => {
      expect(parseLrc('[offset:99999999999999999999]\n[00:01.00]Line').lines).toStrictEqual([
        { timestamp: 1000, text: 'Line' }
      ]);
    });

    it('keeps the order of repeated lines when the offset shifts them to zero', () => {
      const lyrics = parseLrc('[offset:+4000]\n[00:01.00][00:03.00]Chorus\n[00:02.00]Verse\n(spoken)');
      expect(lyrics.lines).toStrictEqual([
        { timestamp: 0, text: 'Chorus' },
        { timestamp: 0, text: 'Verse' },
        { text: '(spoken)' },
        { timestamp: 0, text: 'Chorus' }
      ]);
      expect(lyrics.text).toBe('Chorus\nVerse\n(spoken)\nChorus');
    });

    it('limits the number of decoded entries, counting repeated lines', () => {
      expect(() => parseLrc('[00:01.00][00:02.00][00:03.00]Repeated', 2)).to.throw(
        LyricsContentError,
        'Line count 3 exceeds entry limit 2'
      );
    });

    it('rejects repeated lines which expand the text beyond the allocation limit', () => {
      const input = `${'[00:01.00]'.repeat(90000)}${'x'.repeat(10000)}`;
      expect(() => parseLrc(input)).to.throw(LyricsContentError, 'Lyrics text length exceeds allocation limit');
      // The text 'Chorus\nChorus' is 13 characters long
      expect(() => parseLrc('[00:01.00][00:02.00]Chorus', 10, 12)).to.throw(
        LyricsContentError,
        'Lyrics text length exceeds allocation limit 12'
      );
      expect(parseLrc('[00:01.00][00:02.00]Chorus', 10, 13).text).toBe('Chorus\nChorus');
      expect(parseLrc('[00:01.00][00:02.00]Chorus', 10, 14).text).toBe('Chorus\nChorus');
      expect(parseLrc('[00:01.00]A', 10, 1).text).toBe('A');
      // Lines without a time tag count as well, before and after a timed line
      for (const input of ['Intro\n[00:01.00]A', '[00:01.00]A\nOutro']) {
        expect(() => parseLrc(input, 10, 6)).to.throw(
          LyricsContentError,
          'Lyrics text length exceeds allocation limit 6'
        );
        expect(parseLrc(input, 10, 7).text.length).toBe(7);
      }
    });

    it('rejects a line with excessive time tags without decoding all of them', () => {
      const input = `${'[00:01.00]'.repeat(200000)}Repeated`;
      const start = performance.now();
      expect(() => parseLrc(input, 2)).to.throw(LyricsContentError, 'Line count 3 exceeds entry limit 2');
      expect(performance.now() - start).toBeLessThan(500);
    });
  });

  describe('detection', () => {
    it('recognizes time tagged lines', () => {
      expect(isLrc('[ti:Title]\n  [1:02]Line')).toBe(true);
      expect(isLrc('[00:01.00]Line')).toBe(true);
    });

    it('scans text with many carriage returns in linear time', () => {
      const input = `${'\r'.repeat(200000)}x`;
      const start = performance.now();
      expect(isLrc(input)).toBe(false);
      expect(performance.now() - start).toBeLessThan(500);
    });

    it('treats text without a leading time tag as plain lyrics', () => {
      for (const text of ['Plain lyrics', '[Chorus]\nLa la la', 'Recorded at [12:30] sharp', '[ar:Artist]']) {
        expect(isLrc(text), text).toBe(false);
        const lyrics = parseLyrics(text);
        expect(lyrics.timeStampFormat, text).toBe(TimestampFormat.notSynchronized);
        expect(lyrics.text).toBe(text);
        expect(lyrics.lines).toStrictEqual([]);
      }
    });
  });

  describe('LRC text in ID3 un-synchronized lyrics', () => {
    it('decodes LRC text in USLT, preserving language and descriptor', async () => {
      const collector = new MetadataCollector();
      const uslt = { language: 'eng', descriptor: 'desc', text: '[00:01.00][00:03.00]Chorus\n[00:02.00]Verse' };
      await collector.addTag('ID3v2.4', 'USLT', uslt);
      expect(collector.common.lyrics).toStrictEqual([
        {
          language: 'eng',
          descriptor: 'desc',
          contentType: LyricsContentType.lyrics,
          timeStampFormat: TimestampFormat.milliseconds,
          text: 'Chorus\nVerse\nChorus',
          lines: [
            { timestamp: 1000, text: 'Chorus' },
            { timestamp: 2000, text: 'Verse' },
            { timestamp: 3000, text: 'Chorus' }
          ]
        }
      ]);
      expect(uslt.text, 'native value is left untouched').toBe('[00:01.00][00:03.00]Chorus\n[00:02.00]Verse');
    });

    it('keeps untimed lines of a mixed USLT frame in the text', async () => {
      const collector = new MetadataCollector();
      await collector.addTag('ID3v2.4', 'USLT', { language: 'eng', descriptor: '', text: '[00:01.00]First\nUntimed' });
      const lyrics = collector.common.lyrics?.[0];
      expect(lyrics?.text).toBe('First\nUntimed');
      expect(lyrics?.lines).toStrictEqual([{ timestamp: 1000, text: 'First' }, { text: 'Untimed' }]);
    });

    it('decodes LRC text in ID3v2.2 ULT', async () => {
      const collector = new MetadataCollector();
      await collector.addTag('ID3v2.2', 'ULT', { language: 'eng', descriptor: '', text: '[00:01.00]Line' });
      expect(collector.common.lyrics?.[0].lines).toStrictEqual([{ timestamp: 1000, text: 'Line' }]);
    });

    it('keeps plain USLT text un-synchronized', async () => {
      const collector = new MetadataCollector();
      await collector.addTag('ID3v2.3', 'USLT', { language: 'eng', descriptor: '', text: 'Plain\nlyrics' });
      expect(collector.common.lyrics).toStrictEqual([
        {
          language: 'eng',
          descriptor: '',
          text: 'Plain\nlyrics',
          contentType: LyricsContentType.lyrics,
          timeStampFormat: TimestampFormat.notSynchronized,
          lines: []
        }
      ]);
    });

    it('applies the allocation limit to repeated LRC lines in USLT', async () => {
      const collector = new MetadataCollector({ maxMemoryAllocation: 12 });
      await expect(
        collector.addTag('ID3v2.4', 'USLT', { language: 'eng', descriptor: '', text: '[00:01.00][00:02.00]Chorus' })
      ).rejects.toThrowError(LyricsContentError);
    });

    it('applies the entry limit to LRC text in USLT', async () => {
      const collector = new MetadataCollector({ maxMetadataEntries: 1 });
      await expect(
        collector.addTag('ID3v2.4', 'USLT', { language: 'eng', descriptor: '', text: '[00:01.00]A\n[00:02.00]B' })
      ).rejects.toThrowError(LyricsContentError);
    });
  });
});

describe('lyricsToLrc and lrcToLyrics', () => {
  const wordsOf = (...words: [string, number][]): ILyricsWord[] =>
    words.map(([text, timestamp]) => ({ text, timestamp }));
  const synced = (
    lines: ILyricsLine[],
    timeStampFormat: TimestampFormat = TimestampFormat.milliseconds
  ): ILyricsTag => ({
    contentType: LyricsContentType.lyrics,
    timeStampFormat,
    lines
  });

  it('gives the LRC text of the lyrics of a file, which reads back as the same lyrics', async () => {
    const { common } = await parseFile(sampleFile('flac/Dance In The Game - ZAQ - LRC.flac'));
    const [lyrics] = common.lyrics ?? [];
    if (lyrics === undefined) {
      throw new Error('Expected lyrics in common.lyrics');
    }
    const lrc = lyricsToLrc(lyrics);
    if (lrc === undefined) {
      throw new Error('Expected LRC text');
    }
    const back = lrcToLyrics(lrc);
    expect(back?.lines, 'lines').toStrictEqual(lyrics.lines);
    expect(back?.text, 'text').toBe(lyrics.text);
  });

  it('keeps the lines without a time of a text which was stored as LRC', () => {
    const lrc = 'Intro\n[00:01.000]First\nAside\n[01:01.500]Second';
    const lyrics = lrcToLyrics(lrc);
    if (lyrics === undefined) {
      throw new Error('Expected a lyrics entry');
    }
    expect(lyrics.timeStampFormat).toBe(TimestampFormat.milliseconds);
    expect(lyricsToLrc(lyrics)).toBe(lrc);
    // LRC ID tags are no lyrics
    expect(lyricsToLrc(lrcToLyrics(`[ar:Artist]\n${lrc}`)!)).toBe(lrc);
  });

  it('writes the time tags in milliseconds', () => {
    expect(lyricsToLrc(lrcToLyrics('[0:01.5]One\n[12:00]Two')!)).toBe('[00:01.500]One\n[12:00.000]Two');
  });

  it('writes the latest time LRC holds, and bracketed text in a line', () => {
    const lrc = lyricsToLrc(synced([{ text: '[Verse 1] Words', timestamp: 59_999_999 }]));
    expect(lrc).toBe('[999:59.999][Verse 1] Words');
    expect(lrcToLyrics(lrc!)?.lines).toStrictEqual([{ text: '[Verse 1] Words', timestamp: 59_999_999 }]);
  });

  describe('entries of words or syllables, as in ID3 SYLT', () => {
    // The example of the ID3v2 specification
    const timed = (words: string[]) =>
      synced(syncTextToLines(words.map((text, index) => ({ text, timestamp: 1000 + index * 300 }))));
    const lineLrc = (words: string[]) => lyricsToLrc(timed(words), { wordTimes: false });
    const expected = '[00:01.000]Strangers in the night\n[00:02.500]Exchanging glances';

    it('joins the words of a line which starts with a line break', () => {
      const words = ['Strang', 'ers', ' in', ' the', ' night', '\nEx', 'chang', 'ing', ' glan', 'ces'];
      expect(lineLrc(words)).toBe(expected);
    });

    it('joins the words of a line which ends with a line break', () => {
      const words = ['Strang', 'ers', ' in', ' the', ' night\r\n', 'Ex', 'chang', 'ing', ' glan', 'ces\r\n'];
      expect(lineLrc(words)).toBe(expected);
    });

    it('gives no LRC text when the joined words start with a time tag', () => {
      expect(lineLrc(['[00:', '02.000]Words\n'])).toBeUndefined();
    });

    it('does not join words without a line break to tell the lines apart', () => {
      expect(lineLrc(['Hello', ' world'])).toBe('[00:01.000]Hello\n[00:01.300]world');
    });

    it('keeps a line per entry when every entry is a line', () => {
      const lrc = '[00:01.000]Strangers in the night\n[00:01.300]Exchanging glances';
      expect(lineLrc(['Strangers in the night', '\nExchanging glances'])).toBe(lrc);
      expect(lineLrc(['Strangers in the night\n', 'Exchanging glances\n'])).toBe(lrc);
      expect(lineLrc(['Strangers in the night', 'Exchanging glances'])).toBe(lrc);
    });

    it.each([
      ['the last line', ['Line one', 'Line two', 'Line three\n']],
      ['the first line', ['\nLine one', 'Line two', 'Line three']],
      ['some line', ['Line one', 'Line two\n', 'Line three']]
    ])('keeps a line per entry when only %s has a line break', (_, lines) => {
      const lrc = '[00:01.000]Line one\n[00:01.300]Line two\n[00:01.600]Line three';
      expect(lineLrc(lines)).toBe(lrc);
      expect(lyricsToLrc(timed(lines))).toBe(lrc);
    });

    it('joins entries of several words when whitespace separates them', () => {
      expect(lineLrc(['Strangers in', ' the night', '\nExchanging', ' glances'])).toBe(
        '[00:01.000]Strangers in the night\n[00:01.600]Exchanging glances'
      );
    });

    it('joins entries of several words when an entry of its own holds the space', () => {
      expect(lineLrc(['Strangers in', ' ', 'the night\n', 'Exchanging', ' ', 'glances'])).toBe(
        '[00:01.000]Strangers in the night\n[00:01.900]Exchanging glances'
      );
    });

    it('keeps a line per entry when an ideographic space separates the words', () => {
      expect(lineLrc(['夢を\u3000見た', '君の\u3000名は\n'])).toBe(
        '[00:01.000]夢を\u3000見た\n[00:01.300]君の\u3000名は'
      );
    });

    it('joins entries when half of them hold several words', () => {
      expect(lineLrc(['Strang', 'ers in the night\n'])).toBe('[00:01.000]Strangers in the night');
    });

    it('joins syllables when an occasional entry holds a space', () => {
      expect(lineLrc(['我', '爱', '你 baby\n', '再', '见'])).toBe('[00:01.000]我爱你 baby\n[00:01.900]再见');
    });

    it('keeps the line of an end marker, which LRC text leaves out', () => {
      const lines = syncTextToLines([
        { text: 'One', timestamp: 1000 },
        { text: 'Two', timestamp: 2000 },
        { text: '', timestamp: 0xffffffff }
      ]);
      expect(lines).toHaveLength(3);
      expect(lyricsToLrc(synced(lines))).toBe('[00:01.000]One\n[00:02.000]Two');
      expect(lyricsToLrc(synced(lines.slice(2)))).toBeUndefined();
    });

    it('starts a line at a line break of its own', () => {
      const entries = [
        { text: 'One', timestamp: 1000 },
        { text: '\n', timestamp: 2000 },
        { text: 'Two', timestamp: 2500 },
        { text: ' three', timestamp: 3000 }
      ];
      expect(syncTextToLines(entries)).toStrictEqual([
        { timestamp: 1000, text: 'One' },
        {
          timestamp: 2000,
          text: 'Two three',
          words: [
            { timestamp: 2500, text: 'Two' },
            { timestamp: 3000, text: ' three' }
          ]
        }
      ]);
    });

    it('joins an entry without a space or line break to its line when the other lines have a line break', () => {
      const words = ['First whole line', '\nSecond whole line', '\na', 'b', '\nThird whole line'];
      expect(lineLrc(words)).toBe(
        '[00:01.000]First whole line\n[00:01.300]Second whole line\n[00:01.600]ab\n[00:02.200]Third whole line'
      );
    });
  });

  describe('empty lines and whole lines in ID3 SYLT', () => {
    const linesOf = (...entries: [string, number][]) => syncTextToLines(wordsOf(...entries));
    const verses = [
      { text: 'Strangers', timestamp: 1000, words: wordsOf(['Strang', 1000], ['ers', 1300]) },
      { text: '', timestamp: 4000 },
      { text: 'Exchange', timestamp: 4000, words: wordsOf(['Ex', 4000], ['change', 4300]) }
    ];

    it('keeps the empty line of a double line break', () => {
      expect(linesOf(['Strang', 1000], ['ers', 1300], ['\n\nEx', 4000], ['change', 4300])).toStrictEqual(verses);
      expect(linesOf(['Strang', 1000], ['ers\r\n\r\n', 1300], ['Ex', 4000], ['change', 4300])).toStrictEqual(verses);
    });

    it('keeps the empty line of a line break between lines which end with a line break', () => {
      expect(linesOf(['First line\n', 0], ['\n', 5000], ['Second line\n', 10000])).toStrictEqual([
        { text: 'First line', timestamp: 0 },
        { text: '', timestamp: 5000 },
        { text: 'Second line', timestamp: 10000 }
      ]);
    });

    it('keeps whole lines apart when one of them lacks its line break', () => {
      const entries: [string, number][] = [
        ['One two three\n', 0],
        ['Four five six', 1000],
        ['Seven eight nine\n', 2000],
        ['Ten eleven\n', 3000]
      ];
      expect(linesOf(...entries).map(line => line.text)).toStrictEqual([
        'One two three',
        'Four five six',
        'Seven eight nine',
        'Ten eleven'
      ]);
    });
  });

  describe('lines as entries of ID3 SYLT', () => {
    it.each<[string, ILyricsLine[], ILyricsText[]]>([
      [
        'lines without words',
        [
          { text: 'First line', timestamp: 1000 },
          { text: 'Second line', timestamp: 2000 }
        ],
        [
          { text: 'First line', timestamp: 1000 },
          { text: 'Second line', timestamp: 2000 }
        ]
      ],
      [
        'a single line of words',
        [{ text: 'One two', timestamp: 1000, words: wordsOf(['One ', 1000], ['two', 1500]) }],
        [
          { text: 'One ', timestamp: 1000 },
          { text: 'two\n', timestamp: 1500 }
        ]
      ],
      [
        'a line of words next to lines without',
        [
          { text: 'First whole line', timestamp: 1000 },
          { text: 'ab', timestamp: 2000, words: wordsOf(['a', 2000], ['b', 2500]) },
          { text: '', timestamp: 3000 },
          { text: 'Last whole line', timestamp: 4000 }
        ],
        [
          { text: 'First whole line', timestamp: 1000 },
          { text: '\na', timestamp: 2000 },
          { text: 'b', timestamp: 2500 },
          { text: '\n', timestamp: 3000 },
          { text: '\nLast whole line', timestamp: 4000 }
        ]
      ],
      [
        'a line which starts before its only entry, after a whole line',
        [
          { text: 'Hello big world', timestamp: 0 },
          { text: 'Good night all', timestamp: 5000, words: wordsOf(['Good night all', 5200]) }
        ],
        [
          { text: 'Hello big world', timestamp: 0 },
          { text: '\n', timestamp: 5000 },
          { text: 'Good night all', timestamp: 5200 }
        ]
      ],
      [
        'lines which start before their first word',
        [
          { text: 'Hello world', timestamp: 3000, words: wordsOf(['Hello world', 4000]) },
          { text: 'One two', timestamp: 6000, words: wordsOf(['One ', 6500], ['two', 7000]) }
        ],
        [
          { text: '\n', timestamp: 3000 },
          { text: 'Hello world', timestamp: 4000 },
          { text: '\n', timestamp: 6000 },
          { text: 'One ', timestamp: 6500 },
          { text: 'two', timestamp: 7000 }
        ]
      ]
    ])('writes %s, and reads the same back', (_, lines, entries) => {
      expect(linesToSyncText(lines)).toStrictEqual(entries);
      expect(syncTextToLines(entries)).toStrictEqual(lines);
    });
  });

  describe('word times, as in enhanced LRC', () => {
    const enhanced =
      'Intro\n[00:01.000]<00:01.000>Strang<00:01.300>ers<00:01.600> in\n(spoken)\n[00:04.000]<00:04.200>Ex<00:04.500>chang\n[00:06.000]Plain line';

    it('reads the words of a line, and the line with its own time', () => {
      const lyrics = lrcToLyrics(enhanced);
      expect(lyrics?.text).toBe('Intro\nStrangers in\n(spoken)\nExchang\nPlain line');
      expect(lyrics?.lines).toStrictEqual([
        { text: 'Intro' },
        { text: 'Strangers in', timestamp: 1000, words: wordsOf(['Strang', 1000], ['ers', 1300], [' in', 1600]) },
        { text: '(spoken)' },
        { text: 'Exchang', timestamp: 4000, words: wordsOf(['Ex', 4200], ['chang', 4500]) },
        { text: 'Plain line', timestamp: 6000 }
      ]);
    });

    it('reads the words of lyrics which are stored as LRC', async () => {
      const collector = new MetadataCollector();
      await collector.addTag('vorbis', 'LYRICS', enhanced);
      expect(collector.common.lyrics).toStrictEqual([lrcToLyrics(enhanced)]);
    });

    it('writes the words back with their time', () => {
      expect(lyricsToLrc(lrcToLyrics(enhanced)!)).toBe(enhanced);
    });

    it('leaves the word times out on request', () => {
      expect(lyricsToLrc(lrcToLyrics(enhanced)!, { wordTimes: false })).toBe(
        'Intro\n[00:01.000]Strangers in\n(spoken)\n[00:04.000]Exchang\n[00:06.000]Plain line'
      );
    });

    it.each<[string, string, ILyricsLine[]]>([
      [
        'skips the time tag which ends a line',
        '[00:01.00]<00:01.20>One <00:01.5>two<00:02.00>\n[00:03.00]<00:03.50>',
        [
          { text: 'One two', timestamp: 1000, words: wordsOf(['One ', 1200], ['two', 1500]) },
          { text: '', timestamp: 3000 }
        ]
      ],
      [
        'keeps a single word which starts after its line',
        '[00:03.00]<00:04.00>Hello world',
        [{ text: 'Hello world', timestamp: 3000, words: wordsOf(['Hello world', 4000]) }]
      ],
      [
        'gives no words for a single word which starts with its line',
        '[00:03.00]<00:03.00>Hello',
        [{ text: 'Hello', timestamp: 3000 }]
      ],
      [
        'trims the words at both ends of a line',
        '[00:01.00]<00:01.10> <00:01.20> One<00:02.00> two <00:03.00> <00:03.50>',
        [{ text: 'One two', timestamp: 1000, words: wordsOf(['One', 1200], [' two', 2000]) }]
      ],
      [
        'takes spaces at both sides of a time tag as one',
        '[00:00.00] <00:00.04> When <00:00.16> the <00:00.82> truth',
        [{ text: 'When the truth', timestamp: 0, words: wordsOf(['When ', 40], ['the ', 160], ['truth', 820]) }]
      ],
      [
        'gives text before the first word time tag the time of the line',
        '[00:01.00]Strang<00:01.30>ers',
        [{ text: 'Strangers', timestamp: 1000, words: wordsOf(['Strang', 1000], ['ers', 1300]) }]
      ],
      [
        'moves the words to each time of a repeated line',
        '[00:12.00][01:15.00]<00:12.00>One <00:12.50>two\n[00:20.00]Next',
        [
          { text: 'One two', timestamp: 12000, words: wordsOf(['One ', 12000], ['two', 12500]) },
          { text: 'Next', timestamp: 20000 },
          { text: 'One two', timestamp: 75000, words: wordsOf(['One ', 75000], ['two', 75500]) }
        ]
      ],
      [
        'takes the word times as those of the earliest time tag, also when that is not the first',
        '[01:15.00][00:12.00]<00:12.30>One <00:12.50>two',
        [
          { text: 'One two', timestamp: 12000, words: wordsOf(['One ', 12300], ['two', 12500]) },
          { text: 'One two', timestamp: 75000, words: wordsOf(['One ', 75300], ['two', 75500]) }
        ]
      ],
      [
        'applies the offset after the words are moved',
        '[offset:+1000]\n[00:00.50][00:05.00]<00:00.50>One <00:01.50>two',
        [
          { text: 'One two', timestamp: 0, words: wordsOf(['One ', 0], ['two', 500]) },
          { text: 'One two', timestamp: 4000, words: wordsOf(['One ', 4000], ['two', 5000]) }
        ]
      ]
    ])('%s', (_, lrc, lines) => {
      expect(lrcToLyrics(lrc)?.lines).toStrictEqual(lines);
    });

    it('reads the words of a line once, whatever the number of time tags which repeat it', () => {
      const count = 20_000;
      const start = performance.now();
      const lyrics = lrcToLyrics('[00:01.000]'.repeat(count) + '<00:01.000>'.repeat(count));
      expect(lyrics?.lines ?? []).toHaveLength(count);
      expect(performance.now() - start).toBeLessThan(2000);
    });

    it('counts the words towards the entry limit', () => {
      expect(() => parseLrc('[00:01.00]a<00:01.10>b<00:01.20>c', 2)).toThrow(LyricsContentError);
      expect(() => parseLrc('[00:01.00]a\n[00:02.00]b<00:02.10>c', 2)).toThrow(LyricsContentError);
      expect(parseLrc('[00:01.00]a<00:01.10>b<00:01.20>c', 3).lines[0].words).toHaveLength(3);
    });

    it('gives no LRC text for a line which reads as a word time tag', () => {
      const lyrics = synced([{ text: 'One<00:02.00>two', timestamp: 1000 }]);
      expect(lyricsToLrc(lyrics)).toBeUndefined();
      expect(lyricsToLrc(lyrics, { wordTimes: false })).toBe('[00:01.000]One<00:02.00>two');
    });

    it('gives no LRC text for a word with a time which LRC cannot hold', () => {
      const words = wordsOf(['One ', 1000], ['two', 60_000_000]);
      expect(lyricsToLrc(synced([{ text: 'One two', timestamp: 1000, words }]))).toBeUndefined();
    });
  });

  it('gives no LRC text for a line without a time which reads as a time tag', () => {
    // A no-break space before the time tag makes it text
    const lyrics = lrcToLyrics('[00:01.000]First\n\u00A0[00:02.000]Aside');
    expect(lyrics?.text).toBe('First\n[00:02.000]Aside');
    expect(lyrics && lyricsToLrc(lyrics)).toBeUndefined();
  });

  it('writes a time of zero', () => {
    expect(lyricsToLrc(synced([{ text: 'Line', timestamp: 0 }]))).toBe('[00:00.000]Line');
  });

  it('writes a line break in the text of a line as a space', () => {
    // ID3 SYLT starts a new line with a line feed
    const lyrics = synced(
      syncTextToLines([
        { text: 'First', timestamp: 1000 },
        { text: '\nSecond\r\nline', timestamp: 2000 }
      ])
    );
    expect(lyricsToLrc(lyrics)).toBe('[00:01.000]First\n[00:02.000]Second line');
  });

  it.each([
    ['un-synchronized lyrics', { ...synced([]), timeStampFormat: TimestampFormat.notSynchronized, text: 'Words' }],
    ['MPEG frame timestamps', synced([{ text: 'Line', timestamp: 10 }], TimestampFormat.mpegFrameNumber)],
    [
      'a line without a time which reads as an ID tag',
      synced([{ text: '[offset:+500]' }, { text: 'Line', timestamp: 1000 }])
    ],
    ['lines without a time', synced([{ text: 'Line' }, { text: 'Other' }])],
    ['no lines', synced([])],
    ['a time beyond 999:59.999', synced([{ text: 'Line', timestamp: 60_000_000 }])],
    ['a negative time', synced([{ text: 'Line', timestamp: -1 }])],
    ['a time which is no number', synced([{ text: 'Line', timestamp: Number.NaN }])],
    ['a time with a fraction of a millisecond', synced([{ text: 'Line', timestamp: 1.5 }])],
    ['a line which starts with a time tag', synced([{ text: '[00:02.000]Words', timestamp: 1000 }])]
  ])('gives no LRC text for %s', (_, lyrics) => {
    expect(lyricsToLrc(lyrics)).toBeUndefined();
  });

  it('gives no lyrics entry for text without time tags', () => {
    expect(lrcToLyrics('Plain words\n[Verse 1]')).toBeUndefined();
    expect(lrcToLyrics('')).toBeUndefined();
  });
});
