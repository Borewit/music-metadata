import path from 'node:path';

import * as mm from '../lib/index.js';
import { Parsers } from './helpers/metadata-parsers.js';
import { samplePath } from './helpers/util.js';

describe('Parsing MPEG / ID3v1', () => {
  const fileBloodSugar = path.join(samplePath, 'mp3/id3v1_Blood_Sugar.mp3');

  describe('should be able to read an ID3v1 tag', () => {
    function checkFormat(format: mm.IFormat) {
      expect(format.tagTypes, 'format.tagTypes').toStrictEqual(['ID3v1']);
      expect(format.container, 'format.container').toBe('MPEG');
      expect(format.codec, 'format.codec').toBe('MPEG 1 Layer 3');
      expect(format.lossless, 'format.lossless').toBe(false);
      expect(format.sampleRate, 'format.sampleRate = 44.1 kHz').toBe(44100);
      expect(format.bitrate, 'format.bitrate = 160 kbit/sec').toBe(160000);
      expect(format.numberOfChannels, 'format.numberOfChannels 2 (stereo)').toBe(2);
      expect(format.duration, 'format.duration').toBe(241920 / format.sampleRate);
    }

    function checkCommon(common: mm.ICommonTagsResult) {
      expect(common.title, 'common.title').toBe('Blood Sugar');
      expect(common.artist, 'common.artist').toBe('Pendulum');
      expect(common.album, 'common.album').toBe('Blood Sugar (Single)');
      expect(common.albumArtist, 'common.albumartist').toBeUndefined();
      expect(common.year, 'common.year').toBe(2007);
      expect(common.trackNumber, 'common.track.no = 1 (ID3v1 tag)').toBe(1);
      expect(common.genres, 'common.genre').toStrictEqual(['Electronic']);
      expect(common.comments, 'common.comment').toStrictEqual([{ text: 'abcdefg' }]);
    }

    /**
     * 241920 samples
     */
    for (const parser of Parsers) {
      it(parser.description, async () => {
        const { format, common } = await parser.parse(fileBloodSugar, 'audio/mpeg');
        checkFormat(format);
        checkCommon(common);
      });
    }
  });

  describe('it should skip id3v1 header if options.skipPostHeaders is set', () => {
    const filePath = path.join(samplePath, "mp3/07 - I'm Cool.mp3");
    for (const parser of Parsers) {
      it(parser.description, async () => {
        const { format } = await parser.parse(filePath, 'audio/mpeg', { skipPostHeaders: true });
        expect(format.tagTypes, 'format.tagTypes').toStrictEqual(['ID3v2.3']);
      });
    }
  });

  describe('should handle MP3 without any tags', () => {
    const filePath = path.join(samplePath, 'mp3/silence-2s-16000 [no-tags].CBR-128.mp3');

    function checkFormat(format: mm.IFormat) {
      expect(format.tagTypes, 'format.tagTypes').toStrictEqual([]);
      expect(format.duration, 'format.duration').toBe(2.088);
      expect(format.container, 'format.container').toBe('MPEG');
      expect(format.codec, 'format.codec').toBe('MPEG 2 Layer 3');
      expect(format.lossless, 'format.lossless').toBe(false);
      expect(format.sampleRate, 'format.sampleRate = 44.1 kHz').toBe(16000);
      expect(format.bitrate, 'format.bitrate = 128 kbit/sec').toBe(128000);
      expect(format.numberOfChannels, 'format.numberOfChannels 2 (stereo)').toBe(2);
    }

    for (const parser of Parsers) {
      it(parser.description, async () => {
        const { format } = await parser.parse(filePath, 'audio/mpeg');
        checkFormat(format);
      });
    }
  });

  describe('should decode ID3v1.0 with undefined tags', () => {
    /**
     * Kept 25 frames from original MP3; concatenated copied last 128 bytes to restore ID3v1.0 header
     */
    const filePath = path.join(samplePath, 'mp3/Luomo - Tessio (Spektre Remix) ID3v10.mp3');

    function checkFormat(format: mm.IFormat) {
      expect(format.duration, 'format.duration (checked with foobar)').toBe(33.38448979591837);
      expect(format.tagTypes, 'format.tagTypes').toStrictEqual(['ID3v1']);
      expect(format.container, 'format.container').toStrictEqual('MPEG');
      expect(format.codec, 'format.codec').toStrictEqual('MPEG 1 Layer 3');
      expect(format.lossless, 'format.lossless').toBe(false);
      expect(format.sampleRate, 'format.sampleRate = 44.1 kHz').toBe(44100);
      // t.strictEqual(format.bitrate, 128000, 'format.bitrate = 128 bit/sec');
      expect(format.numberOfChannels, 'format.numberOfChannels 2 (stereo)').toBe(2);
    }

    function checkCommon(common: mm.ICommonTagsResult) {
      expect(common.title, 'common.title').toBe('Luomo - Tessio (Spektre Remix)');
      expect(common.artist, 'common.artist').toBeUndefined();
      expect(common.album, 'common.album').toBeUndefined();
      expect(common.albumArtist, 'common.albumartist').toBe(undefined);
      expect(common.year, 'common.year').toBeUndefined();
      expect(common.trackNumber, 'common.track.no = null').toBeUndefined();
      expect(common.genres, 'common.genre').toBeUndefined();
      expect(common.comments, 'common.comment').toBeUndefined();
    }

    for (const parser of Parsers) {
      it(parser.description, async () => {
        const { format, common } = await parser.parse(filePath, 'audio/mpeg');
        checkFormat(format);
        checkCommon(common);
      });
    }
  });

  /**
   * Related issue: https://github.com/Borewit/music-metadata/issues/69
   */
  describe('should respect null terminated tag values correctly', () => {
    const filePath = path.join(samplePath, 'mp3/issue_69.mp3');

    for (const parser of Parsers) {
      it(parser.description, async () => {
        const { native } = await parser.parse(filePath, 'audio/mpeg', { duration: true });
        const id3v1 = mm.orderTags(native.ID3v1);
        expect(id3v1.title, 'id3v1.title').toStrictEqual(['Skupinove foto']);
        expect(id3v1.artist, 'id3v1.artist').toStrictEqual(['Pavel Dobes']);
        expect(id3v1.album, 'id3v1.album').toStrictEqual(['Skupinove foto']);
        expect(id3v1.year, 'id3v1.year').toStrictEqual(['1988']);
      });
    }
  });

  // Regression for https://github.com/Borewit/music-metadata/issues/2717
  it('should not interpret the last byte of a full ID3v1.0 comment as a track number', async () => {
    // Untagged silence sample with an ID3v1.0 tag appended: comments
    // "abcdefghijklmnopqrstuvwxyzABrs", genres Rock. The trailing 's' is not track 115.
    const filePath = path.join(samplePath, 'mp3/issue-2717-id3v1-full-comment.mp3');
    const { format, common, native } = await mm.parseFile(filePath);

    expect(format.tagTypes).toStrictEqual(['ID3v1']);
    expect(common.trackNumber).toBeUndefined();
    expect(common.trackNumber).toBeUndefined();
    expect(native.ID3v1.some(tag => tag.id === 'track')).toBe(false);
    expect(common.genres).toStrictEqual(['Rock']);
    expect(common.comments).toStrictEqual([{ text: 'abcdefghijklmnopqrstuvwxyzABrs' }]);
  });
});
