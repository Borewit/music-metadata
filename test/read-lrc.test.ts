import { assert, describe, expect, it } from 'vitest';
import { MetadataCollector } from '../lib/common/MetadataCollector.js';
import { LyricsContentType, TimestampFormat } from '../lib/index.js';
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

    it('skips ID tags and lines without a time tag, and handles CRLF', () => {
      const lyrics = parseLrc(
        '[ar:Artist]\r\n[ti:Title]\r\n[offset:+100]\r\nPlain\r\n[00:01.00]Line\r\n[00:02.00]\r\n'
      );
      assert.deepEqual(lyrics.syncText, [
        { timestamp: 1000, text: 'Line' },
        { timestamp: 2000, text: '' }
      ]);
      assert.strictEqual(lyrics.timeStampFormat, TimestampFormat.milliseconds);
      assert.strictEqual(lyrics.contentType, LyricsContentType.lyrics);
    });

    it('limits the number of decoded entries, counting repeated lines', () => {
      expect(() => parseLrc('[00:01.00][00:02.00][00:03.00]Repeated', 2)).to.throw(
        LyricsContentError,
        'Line count 3 exceeds entry limit 2'
      );
    });
  });

  describe('detection', () => {
    it('recognizes time tagged lines', () => {
      assert.isTrue(isLrc('[ti:Title]\n  [1:02]Line'));
      assert.isTrue(isLrc('[00:01.00]Line'));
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

    it('applies the entry limit to LRC text in USLT', async () => {
      const collector = new MetadataCollector({ maxMetadataEntries: 1 });
      await expect(
        collector.addTag('ID3v2.4', 'USLT', { language: 'eng', descriptor: '', text: '[00:01.00]A\n[00:02.00]B' })
      ).rejects.toThrowError(LyricsContentError);
    });
  });
});
