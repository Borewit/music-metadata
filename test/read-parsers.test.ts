import fs from 'node:fs/promises';
import path from 'node:path';
import { fromBuffer, fromFile } from 'strtok3';

import { allParsers } from '../lib/AllParsers.js';
import { type IOptions, parseFile, UnsupportedFileTypeError } from '../lib/index.js';
import * as parsers from '../lib/parsers.js';
import { samplePath } from './helpers/util.js';

const { createParser, flacParserLoader, mpegParserLoader } = parsers;

describe('Entry point music-metadata/parsers', () => {
  const mp3 = path.join(samplePath, 'mp3', 'id3v2.3.mp3');
  const flac = path.join(samplePath, 'flac', 'flac.flac');
  const wavPack = path.join(samplePath, 'wavpack', 'unknown-count-zero.wv');

  it('is exported by the package', async () => {
    const { exports } = JSON.parse(await fs.readFile(path.join(samplePath, '..', '..', 'package.json'), 'utf-8'));
    expect(exports['./parsers']).toBe('./lib/parsers.js');
  });

  it('exports the loader of every format', () => {
    const exported = Object.entries(parsers)
      .filter(([name]) => name.endsWith('Loader'))
      .map(([, loader]) => (loader as parsers.IParserLoader).parserType);
    // Tags which can precede several formats are always included
    const formats = allParsers.filter(loader => !loader.leadingHeader).map(loader => loader.parserType);
    expect(exported.sort()).toEqual(formats.sort());
  });

  describe.each([
    ['MP3', mp3],
    ['FLAC', flac]
  ])('reads %s like the main entry point', (_format, filePath) => {
    const parser = createParser([mpegParserLoader, flacParserLoader]);
    const options: IOptions = { duration: true };

    it('parseBuffer', async () => {
      const expected = await parseFile(filePath, options);
      const actual = await parser.parseBuffer(await fs.readFile(filePath), undefined, options);
      expect(actual.common).toEqual(expected.common);
      expect(actual.format).toEqual(expected.format);
    });

    it('parseBlob', async () => {
      const expected = await parseFile(filePath);
      const { common } = await parser.parseBlob(new Blob([await fs.readFile(filePath)]));
      expect(common).toEqual(expected.common);
    });

    it('parseWebStream', async () => {
      const expected = await parseFile(filePath);
      const { common } = await parser.parseWebStream(new Blob([await fs.readFile(filePath)]).stream());
      expect(common).toEqual(expected.common);
    });

    it('parseFromTokenizer', async () => {
      const expected = await parseFile(filePath);
      const tokenizer = await fromFile(filePath);
      try {
        const { common } = await parser.parseFromTokenizer(tokenizer);
        expect(common).toEqual(expected.common);
      } finally {
        await tokenizer.close();
      }
    });
  });

  it('rejects a detected format of which the parser is not included', async () => {
    const { parseFromTokenizer } = createParser([mpegParserLoader]);
    const parsing = parseFromTokenizer(fromBuffer(await fs.readFile(wavPack)));
    await expect(parsing).rejects.toBeInstanceOf(UnsupportedFileTypeError);
    await expect(parsing).rejects.toThrow('No parser included for detected format: wavpack');
  });

  it('rejects MPEG audio after leading junk when the MPEG parser is not included', async () => {
    const { parseBuffer } = createParser([flacParserLoader]);
    const parsing = parseBuffer(await fs.readFile(path.join(samplePath, 'mp3', 'leading-junk-1024.mp3')));
    await expect(parsing).rejects.toBeInstanceOf(UnsupportedFileTypeError);
    await expect(parsing).rejects.toThrow('No parser included for detected format: mpeg');
  });
});
