import path from 'node:path';
import { expect } from 'vitest';
import { CouldNotDetermineFileTypeError, parseFile, UnsupportedFileTypeError } from '../lib/index.js';
import { samplePath } from './helpers/util.js';

describe('Errors in case a file cannot be parsed', () => {
  it('should throw CouldNotDetermineFileTypeError if the file type is not known', async () => {
    const filePath = path.join(samplePath, 'not-an-audio-file.txt');
    await expect(parseFile(filePath)).rejects.toThrowError({
      asymmetricMatch: (error: Error) =>
        error instanceof CouldNotDetermineFileTypeError &&
        expect.stringContaining('Failed to determine audio format: ').asymmetricMatch(error.message)
    });
  });

  it('should throw UnsupportedFileTypeError if the file type is not supported', async () => {
    const filePath = path.join(samplePath, 'tinytrans.gif');
    await expect(parseFile(filePath)).rejects.toThrowError({
      asymmetricMatch: (error: Error) =>
        error instanceof UnsupportedFileTypeError &&
        expect.stringContaining('Guessed MIME-type not supported: image/gif: ').asymmetricMatch(error.message)
    });
  });
});
