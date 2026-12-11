import initDebug from 'debug';
import { fromFile } from 'strtok3';
import { getMaxMemoryAllocation } from './common/Allocation.js';
import { FileReadAhead } from './common/FileReadAhead.js';
import { CouldNotDetermineFileTypeError, UnsupportedFileTypeError } from './core.js';
import { ParserFactory } from './ParserFactory.js';
import type { IAudioMetadata, IOptions } from './type.js';

const debug = initDebug('music-metadata:parser');

/**
 * Parse audio from Node file
 * Requires a regular file; symlinks to regular files are supported.
 * @param filePath - Media file to read meta-data from
 * @param options - Parsing options
 * @returns Metadata
 * @throws {NotRegularFileError} If the opened filesystem object is not a regular file.
 */
export async function parseFile(filePath: string, options: IOptions = {}): Promise<IAudioMetadata> {
  debug(`parseFile: ${filePath}`);

  const maxBufferSize = getMaxMemoryAllocation(options);
  const fileTokenizer = await fromFile(filePath, {
    maxBufferSize,
    regularFileOnly: true
  });

  const parserFactory = new ParserFactory();
  let readAhead: FileReadAhead | undefined;

  try {
    // MP3 scans revisit the leading tag, audio headers and trailer. Content detection still selects the parser.
    if (/\.mp3$/i.test(filePath)) {
      readAhead = new FileReadAhead(fileTokenizer, maxBufferSize);
      // The trailer scan always reads the end of the file, for ID3v1, Lyrics3 and APEv2 tags.
      readAhead.prefetch(4096);
    }
    return await parserFactory.parse(readAhead ?? fileTokenizer, options);
  } catch (error: unknown) {
    if (error instanceof CouldNotDetermineFileTypeError || error instanceof UnsupportedFileTypeError) {
      error.message += `: ${filePath}`;
    }
    throw error;
  } finally {
    await readAhead?.settle();
    await fileTokenizer.close();
  }
}
