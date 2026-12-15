import { fileURLToPath } from 'node:url';
import { assert, describe, expect, it } from 'vitest';
import { MetadataCollector } from '../lib/common/MetadataCollector.js';
import { LyricsContentType, lrcToLyrics, lyricsToLrc, parseFile, TimestampFormat } from '../lib/index.js';
import { isLrc, LyricsContentError, parseLrc, parseLyrics } from '../lib/lrc/LyricsParser.js';

describe('LRC lyrics parser', () => {
  describe('time tag formats', () => {
    it('decodes hundredths and milliseconds', () => {
      const { syncText } = parseLrc('[00:12.34]Hundredths\n[01:02.345]Milliseconds');
      assert.deepEqual(syncText, [
        { timestamp: 12340, text: 'Hundredths' },
        { timestamp: 62345, text: 'Milliseconds' }
      ]);
    });

    it('decodes minutes of one to three digits', () => {
      const { syncText } = parseLrc('[1:02.50]One\n[12:00.00]Two\n[100:01.00]Three');
      assert.deepEqual(syncText, [
        { timestamp: 62500, text: 'One' },
        { timestamp: 720000, text: 'Two' },
        { timestamp: 6001000, text: 'Three' }
      ]);
    });

    it('decodes a time tag without fraction', () => {
      assert.deepEqual(parseLrc('[02:03]No fraction').syncText, [{ timestamp: 123000, text: 'No fraction' }]);
    });

    it('decodes a single digit fraction as tenths', () => {
      assert.deepEqual(parseLrc('[00:01.5]Tenths').syncText, [{ timestamp: 1500, text: 'Tenths' }]);
    });

    it('decodes a colon separated fraction', () => {
      assert.deepEqual(parseLrc('[00:01:25]Colon').syncText, [{ timestamp: 1250, text: 'Colon' }]);
    });
  });

  describe('lines', () => {
    it('repeats a line for each of its time tags, ordered by timestamp', () => {
      const lyrics = parseLrc('[00:10.00][01:10.00]Chorus\n[00:20.00]Verse\n[01:20.00] [02:20.00] Outro');
      assert.deepEqual(lyrics.syncText, [
        { timestamp: 10000, text: 'Chorus' },
        { timestamp: 20000, text: 'Verse' },
        { timestamp: 70000, text: 'Chorus' },
        { timestamp: 80000, text: 'Outro' },
        { timestamp: 140000, text: 'Outro' }
      ]);
      assert.strictEqual(lyrics.text, 'Chorus\nVerse\nChorus\nOutro\nOutro');
    });

    it('keeps source order when no line is repeated', () => {
      const { syncText } = parseLrc('[00:20.00]Second\n[00:10.00]First');
      assert.deepEqual(
        syncText.map(line => line.text),
        ['Second', 'First']
      );
    });

    it('keeps lines without a time tag in the text, after the timed line they follow', () => {
      const lyrics = parseLrc('[ti:Title]\nIntro\n[00:01.00]First\nUntimed\n[Verse 2: Name]\n\n[00:02.00]Second');
      assert.deepEqual(lyrics.syncText, [
        { timestamp: 1000, text: 'First' },
        { timestamp: 2000, text: 'Second' }
      ]);
      assert.strictEqual(lyrics.text, 'Intro\nFirst\nUntimed\n[Verse 2: Name]\nSecond');
    });

    it('keeps an untimed line with its timed line when repeated lines are reordered', () => {
      const lyrics = parseLrc('[00:10.00][00:30.00]Chorus\n[00:20.00]Verse\n(spoken)');
      assert.strictEqual(lyrics.text, 'Chorus\nVerse\n(spoken)\nChorus');
    });

    for (const [name, lineBreak] of [
      ['LF', '\n'],
      ['CRLF', '\r\n'],
      ['CR', '\r']
    ]) {
      it(`decodes lines separated by ${name}`, () => {
        const input = ['Intro', '[1:02]Line', '[1:03]Next'].join(lineBreak);
        assert.isTrue(isLrc(input));
        const lyrics = parseLyrics(input);
        assert.deepEqual(lyrics.syncText, [
          { timestamp: 62000, text: 'Line' },
          { timestamp: 63000, text: 'Next' }
        ]);
        assert.strictEqual(lyrics.text, 'Intro\nLine\nNext');
      });
    }

    it('counts CR separated lines towards the entry limit', () => {
      expect(() => parseLrc('[00:00.00]First\r[00:01.00]Second', 1)).to.throw(
        LyricsContentError,
        'Line count 2 exceeds entry limit 1'
      );
    });

    it('decodes a first line which starts with a byte order mark', () => {
      assert.deepEqual(parseLyrics('\uFEFF[00:01.00]Line').syncText, [{ timestamp: 1000, text: 'Line' }]);
    });

    it('skips ID tags and blank lines, and handles CRLF', () => {
      const lyrics = parseLrc(
        '[ar:Artist]\r\n[ti:Title]\r\n[offset:+100]\r\nPlain\r\n[00:01.00]Line\r\n[00:02.00]\r\n'
      );
      assert.deepEqual(lyrics.syncText, [
        { timestamp: 1000, text: 'Line' },
        { timestamp: 2000, text: '' }
      ]);
      assert.strictEqual(lyrics.text, 'Plain\nLine\n');
      assert.strictEqual(lyrics.timeStampFormat, TimestampFormat.milliseconds);
      assert.strictEqual(lyrics.contentType, LyricsContentType.lyrics);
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
      assert.strictEqual(parseLrc('[00:01.00][00:02.00]Chorus', 10, 13).text, 'Chorus\nChorus');
      assert.strictEqual(parseLrc('[00:01.00][00:02.00]Chorus', 10, 14).text, 'Chorus\nChorus');
      assert.strictEqual(parseLrc('[00:01.00]A', 10, 1).text, 'A');
      // Lines without a time tag count as well, before and after a timed line
      for (const input of ['Intro\n[00:01.00]A', '[00:01.00]A\nOutro']) {
        expect(() => parseLrc(input, 10, 6)).to.throw(
          LyricsContentError,
          'Lyrics text length exceeds allocation limit 6'
        );
        assert.strictEqual(parseLrc(input, 10, 7).text.length, 7);
      }
    });

    it('rejects a line with excessive time tags without decoding all of them', () => {
      const input = `${'[00:01.00]'.repeat(200000)}Repeated`;
      const start = performance.now();
      expect(() => parseLrc(input, 2)).to.throw(LyricsContentError, 'Line count 3 exceeds entry limit 2');
      assert.isBelow(performance.now() - start, 500);
    });
  });

  describe('detection', () => {
    it('recognizes time tagged lines', () => {
      assert.isTrue(isLrc('[ti:Title]\n  [1:02]Line'));
      assert.isTrue(isLrc('[00:01.00]Line'));
    });

    it('scans text with many carriage returns in linear time', () => {
      const input = `${'\r'.repeat(200000)}x`;
      const start = performance.now();
      assert.isFalse(isLrc(input));
      assert.isBelow(performance.now() - start, 500);
    });

    it('treats text without a leading time tag as plain lyrics', () => {
      for (const text of ['Plain lyrics', '[Chorus]\nLa la la', 'Recorded at [12:30] sharp', '[ar:Artist]']) {
        assert.isFalse(isLrc(text), text);
        const lyrics = parseLyrics(text);
        assert.strictEqual(lyrics.timeStampFormat, TimestampFormat.notSynchronized, text);
        assert.strictEqual(lyrics.text, text);
        assert.deepEqual(lyrics.syncText, []);
      }
    });
  });

  describe('LRC text in ID3 un-synchronized lyrics', () => {
    it('decodes LRC text in USLT, preserving language and descriptor', async () => {
      const collector = new MetadataCollector();
      const uslt = { language: 'eng', descriptor: 'desc', text: '[00:01.00][00:03.00]Chorus\n[00:02.00]Verse' };
      await collector.addTag('ID3v2.4', 'USLT', uslt);
      assert.deepEqual(collector.common.lyrics, [
        {
          language: 'eng',
          descriptor: 'desc',
          contentType: LyricsContentType.lyrics,
          timeStampFormat: TimestampFormat.milliseconds,
          text: 'Chorus\nVerse\nChorus',
          syncText: [
            { timestamp: 1000, text: 'Chorus' },
            { timestamp: 2000, text: 'Verse' },
            { timestamp: 3000, text: 'Chorus' }
          ]
        }
      ]);
      assert.strictEqual(uslt.text, '[00:01.00][00:03.00]Chorus\n[00:02.00]Verse', 'native value is left untouched');
    });

    it('keeps untimed lines of a mixed USLT frame in the text', async () => {
      const collector = new MetadataCollector();
      await collector.addTag('ID3v2.4', 'USLT', { language: 'eng', descriptor: '', text: '[00:01.00]First\nUntimed' });
      const lyrics = collector.common.lyrics?.[0];
      assert.strictEqual(lyrics?.text, 'First\nUntimed');
      assert.deepEqual(lyrics?.syncText, [{ timestamp: 1000, text: 'First' }]);
    });

    it('decodes LRC text in ID3v2.2 ULT', async () => {
      const collector = new MetadataCollector();
      await collector.addTag('ID3v2.2', 'ULT', { language: 'eng', descriptor: '', text: '[00:01.00]Line' });
      assert.deepEqual(collector.common.lyrics?.[0].syncText, [{ timestamp: 1000, text: 'Line' }]);
    });

    it('keeps plain USLT text un-synchronized', async () => {
      const collector = new MetadataCollector();
      await collector.addTag('ID3v2.3', 'USLT', { language: 'eng', descriptor: '', text: 'Plain\nlyrics' });
      assert.deepEqual(collector.common.lyrics, [
        {
          language: 'eng',
          descriptor: '',
          text: 'Plain\nlyrics',
          contentType: LyricsContentType.lyrics,
          timeStampFormat: TimestampFormat.notSynchronized,
          syncText: []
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
  const synced = (
    syncText: { text: string; timestamp?: number }[],
    timeStampFormat = TimestampFormat.milliseconds
  ) => ({
    contentType: LyricsContentType.lyrics,
    timeStampFormat,
    syncText
  });

  it('gives the LRC text of the lyrics of a file, which reads back as the same lyrics', async () => {
    const { common } = await parseFile(
      fileURLToPath(new URL('./samples/flac/Dance In The Game - ZAQ - LRC.flac', import.meta.url))
    );
    const [lyrics] = common.lyrics ?? [];
    if (lyrics === undefined) {
      throw new Error('Expected lyrics in common.lyrics');
    }
    const lrc = lyricsToLrc(lyrics);
    if (lrc === undefined) {
      throw new Error('Expected LRC text');
    }
    const back = lrcToLyrics(lrc);
    assert.deepEqual(back?.syncText, lyrics.syncText, 'syncText');
    assert.strictEqual(back?.text, lyrics.text, 'text');
  });

  it('keeps the lines without a time of a text which was stored as LRC', () => {
    const lrc = 'Intro\n[00:01.000]First\nAside\n[01:01.500]Second';
    const lyrics = lrcToLyrics(lrc);
    if (lyrics === undefined) {
      throw new Error('Expected a lyrics entry');
    }
    assert.strictEqual(lyrics.timeStampFormat, TimestampFormat.milliseconds);
    assert.strictEqual(lyricsToLrc(lyrics), lrc);
    // LRC ID tags are no lyrics
    assert.strictEqual(lyricsToLrc(lrcToLyrics(`[ar:Artist]\n${lrc}`)!), lrc);
  });

  it('writes the time tags in milliseconds', () => {
    assert.strictEqual(lyricsToLrc(lrcToLyrics('[0:01.5]One\n[12:00]Two')!), '[00:01.500]One\n[12:00.000]Two');
  });

  it('writes the latest time LRC holds, and bracketed text in a line', () => {
    const lrc = lyricsToLrc(synced([{ text: '[Verse 1] Words', timestamp: 59_999_999 }]));
    assert.strictEqual(lrc, '[999:59.999][Verse 1] Words');
    assert.deepEqual(lrcToLyrics(lrc!)?.syncText, [{ text: '[Verse 1] Words', timestamp: 59_999_999 }]);
  });

  describe('entries of words or syllables, as in ID3 SYLT', () => {
    // The example of the ID3v2 specification
    const timed = (words: string[]) => synced(words.map((text, index) => ({ text, timestamp: 1000 + index * 300 })));
    const expected = '[00:01.000]Strangers in the night\n[00:02.500]Exchanging glances';

    it('joins the words of a line which starts with a line break', () => {
      const words = ['Strang', 'ers', ' in', ' the', ' night', '\nEx', 'chang', 'ing', ' glan', 'ces'];
      assert.strictEqual(lyricsToLrc(timed(words)), expected);
    });

    it('joins the words of a line which ends with a line break', () => {
      const words = ['Strang', 'ers', ' in', ' the', ' night\r\n', 'Ex', 'chang', 'ing', ' glan', 'ces\r\n'];
      assert.strictEqual(lyricsToLrc(timed(words)), expected);
    });

    it('gives no LRC text when the joined words start with a time tag', () => {
      assert.isUndefined(lyricsToLrc(timed(['[00:', '02.000]Words\n'])));
    });

    it('does not join words without a line break to tell the lines apart', () => {
      assert.strictEqual(lyricsToLrc(timed(['Hello', ' world'])), '[00:01.000]Hello\n[00:01.300] world');
    });

    it('keeps a line per entry when every entry is a line', () => {
      const lrc = '[00:01.000]Strangers in the night\n[00:01.300]Exchanging glances';
      assert.strictEqual(lyricsToLrc(timed(['Strangers in the night', '\nExchanging glances'])), lrc);
      assert.strictEqual(lyricsToLrc(timed(['Strangers in the night\n', 'Exchanging glances\n'])), lrc);
      assert.strictEqual(lyricsToLrc(timed(['Strangers in the night', 'Exchanging glances'])), lrc);
    });

    it.each([
      ['the last line', ['Line one', 'Line two', 'Line three\n']],
      ['the first line', ['\nLine one', 'Line two', 'Line three']],
      ['some line', ['Line one', 'Line two\n', 'Line three']]
    ])('keeps a line per entry when only %s has a line break', (_, lines) => {
      const lrc = '[00:01.000]Line one\n[00:01.300]Line two\n[00:01.600]Line three';
      assert.strictEqual(lyricsToLrc(timed(lines)), lrc);
      assert.strictEqual(lyricsToLrc(timed(lines), { wordTimes: true }), lrc);
    });

    it('joins entries of several words when whitespace separates them', () => {
      assert.strictEqual(
        lyricsToLrc(timed(['Strangers in', ' the night', '\nExchanging', ' glances'])),
        '[00:01.000]Strangers in the night\n[00:01.600]Exchanging glances'
      );
    });

    it('joins entries of several words when an entry of its own holds the space', () => {
      assert.strictEqual(
        lyricsToLrc(timed(['Strangers in', ' ', 'the night\n', 'Exchanging', ' ', 'glances'])),
        '[00:01.000]Strangers in the night\n[00:01.900]Exchanging glances'
      );
    });

    it('keeps a line per entry when an ideographic space separates the words', () => {
      assert.strictEqual(
        lyricsToLrc(timed(['夢を\u3000見た', '君の\u3000名は\n'])),
        '[00:01.000]夢を\u3000見た\n[00:01.300]君の\u3000名は'
      );
    });

    it('joins entries when half of them hold several words', () => {
      assert.strictEqual(lyricsToLrc(timed(['Strang', 'ers in the night\n'])), '[00:01.000]Strangers in the night');
    });

    it('keeps the lines of LRC with a time for several words', () => {
      const lrc = '[00:01.000]<00:01.000>One two<00:02.000>three four\n[00:03.000]<00:03.000>Five six<00:04.000>seven';
      const lyrics = lrcToLyrics(`[ar:Artist]\n${lrc}`, { wordTimes: true });
      assert.isDefined(lyrics);
      assert.strictEqual(lyricsToLrc(lyrics, { wordTimes: true }), lrc);
      assert.strictEqual(lyricsToLrc(lyrics), '[00:01.000]One twothree four\n[00:03.000]Five sixseven');
    });

    it('joins syllables when an occasional entry holds a space', () => {
      assert.strictEqual(
        lyricsToLrc(timed(['我', '爱', '你 baby\n', '再', '见'])),
        '[00:01.000]我爱你 baby\n[00:01.900]再见'
      );
    });

    it('skips an entry without text which has no usable time, such as an end marker', () => {
      const end = { text: '', timestamp: 0xffffffff };
      const lines = [
        { text: 'One', timestamp: 1000 },
        { text: '\nTwo', timestamp: 2000 }
      ];
      assert.strictEqual(lyricsToLrc(synced([...lines, end])), '[00:01.000]One\n[00:02.000]Two');
      assert.isUndefined(lyricsToLrc(synced([end])));
    });

    it('keeps the space of a skipped entry between two words', () => {
      const words = [
        { text: 'Strangers in', timestamp: 1000 },
        { text: ' ' },
        { text: 'the night\n', timestamp: 1300 }
      ];
      assert.strictEqual(lyricsToLrc(synced(words)), '[00:01.000]Strangers in the night');
      assert.strictEqual(
        lyricsToLrc(synced(words), { wordTimes: true }),
        '[00:01.000]<00:01.000>Strangers in <00:01.300>the night'
      );
    });

    it('starts a line after a skipped line break', () => {
      const words = [{ text: 'One', timestamp: 1000 }, { text: '\n' }, { text: 'Two', timestamp: 2000 }];
      assert.strictEqual(lyricsToLrc(synced(words)), '[00:01.000]One\n[00:02.000]Two');
    });
  });

  describe('word times, as in enhanced LRC', () => {
    const words = (...entries: [string, number][]) => synced(entries.map(([text, timestamp]) => ({ text, timestamp })));
    const enhanced =
      'Intro\n[00:01.000]<00:01.000>Strang<00:01.300>ers<00:01.600> in\n(spoken)\n[00:04.000]<00:04.000>Ex<00:04.500>chang\n[00:06.000]Plain line';

    it('reads the words of a line as entries, a line break marks each following line', () => {
      const lyrics = lrcToLyrics(enhanced, { wordTimes: true });
      assert.strictEqual(lyrics?.text, 'Intro\nStrangers in\n(spoken)\nExchang\nPlain line');
      assert.deepEqual(lyrics?.syncText, [
        { timestamp: 1000, text: 'Strang' },
        { timestamp: 1300, text: 'ers' },
        { timestamp: 1600, text: ' in' },
        { timestamp: 4000, text: '\nEx' },
        { timestamp: 4500, text: 'chang' },
        { timestamp: 6000, text: '\nPlain line' }
      ]);
    });

    it('writes the words back with their time, which reads back as the same lyrics', () => {
      const lyrics = lrcToLyrics(enhanced, { wordTimes: true });
      const lrc = lyrics && lyricsToLrc(lyrics, { wordTimes: true });
      assert.strictEqual(lrc, enhanced);
      assert.deepEqual(lrc === undefined ? undefined : lrcToLyrics(lrc, { wordTimes: true }), lyrics);
    });

    it('joins the words to lines without the option, keeping the lines without a time', () => {
      const lyrics = lrcToLyrics(enhanced, { wordTimes: true });
      assert.strictEqual(
        lyrics && lyricsToLrc(lyrics),
        'Intro\n[00:01.000]Strangers in\n(spoken)\n[00:04.000]Exchang\n[00:06.000]Plain line'
      );
    });

    it('keeps the word time tags as text without the option', () => {
      const lyrics = lrcToLyrics(enhanced);
      assert.strictEqual(lyrics?.syncText[0].text, '<00:01.000>Strang<00:01.300>ers<00:01.600> in');
      assert.strictEqual(lyrics && lyricsToLrc(lyrics), enhanced);
      // With word times, the text of the line would read back as words
      assert.isUndefined(lyrics && lyricsToLrc(lyrics, { wordTimes: true }));
    });

    it('ends a single line of words with a line break, so it reads back as one line', () => {
      const lyrics = lrcToLyrics('[00:01.000]One<00:01.300>two', { wordTimes: true });
      assert.deepEqual(lyrics?.syncText, [
        { timestamp: 1000, text: 'One' },
        { timestamp: 1300, text: 'two\n' }
      ]);
      assert.strictEqual(lyrics && lyricsToLrc(lyrics, { wordTimes: true }), '[00:01.000]<00:01.000>One<00:01.300>two');
    });

    it('keeps the lines without a time next to lines of a single word', () => {
      const lrc = 'Intro\n[00:01.200]One\n(spoken)\n[00:03.000]Two';
      const lyrics = lrcToLyrics('Intro\n[00:01.000]<00:01.200>One\n(spoken)\n[00:03.000]Two', { wordTimes: true });
      assert.strictEqual(lyrics && lyricsToLrc(lyrics, { wordTimes: true }), lrc);
    });

    it('starts a line at its first word, and skips the time tag which ends a line', () => {
      const lyrics = lrcToLyrics('[00:01.00]<00:01.20>One <00:01.5>two<00:02.00>\n[00:03.00]<00:03.50>', {
        wordTimes: true
      });
      assert.deepEqual(lyrics?.syncText, [
        { timestamp: 1200, text: 'One ' },
        { timestamp: 1500, text: 'two' },
        { timestamp: 3000, text: '\n' }
      ]);
    });

    it('gives plain lines for LRC text without word time tags', () => {
      assert.deepEqual(
        lrcToLyrics('[00:01.00]One\n[00:02.00]Two', { wordTimes: true }),
        lrcToLyrics('[00:01.00]One\n[00:02.00]Two')
      );
    });

    it('trims the words at both ends of a line, as the text of a line', () => {
      const lyrics = lrcToLyrics('[00:01.000]<00:01.200> One<00:02.000> two <00:03.000>\n[00:04.000]Three', {
        wordTimes: true
      });
      assert.deepEqual(lyrics?.syncText, [
        { timestamp: 1200, text: 'One' },
        { timestamp: 2000, text: ' two' },
        { timestamp: 4000, text: '\nThree' }
      ]);
      const lrc = lyrics && lyricsToLrc(lyrics, { wordTimes: true });
      assert.strictEqual(lrc, '[00:01.200]<00:01.200>One<00:02.000> two\n[00:04.000]Three');
      assert.deepEqual(lrc === undefined ? undefined : lrcToLyrics(lrc, { wordTimes: true }), lyrics);
    });

    it('skips words of only spaces at both ends of a line', () => {
      const lyrics = lrcToLyrics('[00:01.000]<00:01.100> <00:01.200>One<00:02.000> two<00:03.000> <00:03.500>', {
        wordTimes: true
      });
      assert.deepEqual(lyrics?.syncText, [
        { timestamp: 1200, text: 'One' },
        { timestamp: 2000, text: ' two\n' }
      ]);
    });

    it('reads the words of a line once, whatever the number of time tags which repeat it', () => {
      const count = 20_000;
      const start = performance.now();
      const lyrics = lrcToLyrics('[00:01.000]'.repeat(count) + '<00:01.000>'.repeat(count), { wordTimes: true });
      assert.lengthOf(lyrics?.syncText ?? [], count);
      assert.isBelow(performance.now() - start, 2000);
    });

    it('repeats the words of a line with several time tags', () => {
      const lyrics = lrcToLyrics('[00:01.00][00:05.00]One<00:01.50> two', { wordTimes: true });
      assert.deepEqual(lyrics?.syncText, [
        { timestamp: 1000, text: 'One' },
        { timestamp: 1500, text: ' two' },
        { timestamp: 5000, text: '\nOne' },
        { timestamp: 1500, text: ' two' }
      ]);
    });

    it('counts the words towards the entry limit', () => {
      assert.throws(() => parseLrc('[00:01.00]a<00:01.10>b<00:01.20>c', 2, undefined, true), LyricsContentError);
      assert.throws(() => parseLrc('[00:01.00]a\n[00:02.00]b<00:02.10>c', 2, undefined, true), LyricsContentError);
      assert.lengthOf(parseLrc('[00:01.00]a<00:01.10>b<00:01.20>c', 3, undefined, true).syncText, 3);
    });

    it('writes the word times of ID3 SYLT entries', () => {
      assert.strictEqual(
        lyricsToLrc(words(['Strang', 1000], ['ers', 1300], ['\nEx', 4000], ['chang', 4500]), { wordTimes: true }),
        '[00:01.000]<00:01.000>Strang<00:01.300>ers\n[00:04.000]<00:04.000>Ex<00:04.500>chang'
      );
    });

    it('reads a first word with and without a time tag the same', () => {
      assert.deepEqual(
        lrcToLyrics('[00:01.000]Strang<00:01.300>ers\n[00:04.000]Plain', { wordTimes: true }),
        lrcToLyrics('[00:01.000]<00:01.000>Strang<00:01.300>ers\n[00:04.000]Plain', { wordTimes: true })
      );
    });

    it('gives no LRC text for a word which reads as a word time tag', () => {
      const entry = words(['One', 1000], ['<00:02.00>two', 1300], ['\nThree', 4000]);
      assert.isUndefined(lyricsToLrc(entry, { wordTimes: true }));
      assert.strictEqual(lyricsToLrc(entry), '[00:01.000]One<00:02.00>two\n[00:04.000]Three');
    });

    it('gives only the lines when the text does not hold them', () => {
      const entry = { ...words(['One', 1000], [' two', 1300], ['\nThree', 4000]), text: 'Other text' };
      assert.strictEqual(lyricsToLrc(entry), '[00:01.000]One two\n[00:04.000]Three');
    });
  });

  it('gives no LRC text for a line without a time which reads as a time tag after a carriage return', () => {
    const entry = { ...synced([{ text: 'First', timestamp: 1000 }]), text: 'First\nAside\r[00:02.000]Extra' };
    assert.isUndefined(lyricsToLrc(entry));
  });

  it('gives no LRC text for a line without a time which reads as a time tag', () => {
    // A no-break space before the time tag makes it text
    const lyrics = lrcToLyrics('[00:01.000]First\n\u00A0[00:02.000]Aside');
    assert.strictEqual(lyrics?.text, 'First\n[00:02.000]Aside');
    assert.isUndefined(lyrics && lyricsToLrc(lyrics));
  });

  it('writes a time of zero', () => {
    assert.strictEqual(lyricsToLrc(synced([{ text: 'Line', timestamp: 0 }])), '[00:00.000]Line');
  });

  it('writes a line break in the text of a line as a space', () => {
    // ID3 SYLT starts a new line with a line feed
    const lyrics = synced([
      { text: 'First', timestamp: 1000 },
      { text: '\nSecond\r\nline', timestamp: 2000 }
    ]);
    assert.strictEqual(lyricsToLrc(lyrics), '[00:01.000]First\n[00:02.000]Second line');
  });

  it.each([
    ['un-synchronized lyrics', { ...synced([]), timeStampFormat: TimestampFormat.notSynchronized, text: 'Words' }],
    ['MPEG frame timestamps', synced([{ text: 'Line', timestamp: 10 }], TimestampFormat.mpegFrameNumber)],
    ['a line without a time', synced([{ text: 'Line', timestamp: 10 }, { text: 'Other' }])],
    ['no lines', synced([])],
    ['a time beyond 999:59.999', synced([{ text: 'Line', timestamp: 60_000_000 }])],
    ['a negative time', synced([{ text: 'Line', timestamp: -1 }])],
    ['a time which is no number', synced([{ text: 'Line', timestamp: Number.NaN }])],
    ['a time with a fraction of a millisecond', synced([{ text: 'Line', timestamp: 1.5 }])],
    ['a line which starts with a time tag', synced([{ text: '[00:02.000]Words', timestamp: 1000 }])]
  ])('gives no LRC text for %s', (_, lyrics) => {
    assert.isUndefined(lyricsToLrc(lyrics));
  });

  it('gives no lyrics entry for text without time tags', () => {
    assert.isUndefined(lrcToLyrics('Plain words\n[Verse 1]'));
    assert.isUndefined(lrcToLyrics(''));
  });
});
