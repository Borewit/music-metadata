/**
 * Entry point `music-metadata/parsers`: read metadata with only the parsers you select.
 * A bundler leaves out the parsers which are not imported.
 */
import { type AnyWebByteStream, fromBlob, fromBuffer, fromWebStream, type IFileInfo, type ITokenizer } from 'strtok3';
import { apeTagLoader } from './apev2/Apev2Loader.js';
import { getTokenizerOptions } from './common/Allocation.js';
import { id3v2TagLoader } from './id3v2/ID3v2Loader.js';
import { type IParserLoader, ParserFactory } from './ParserFactory.js';
import type { IAudioMetadata, IOptions } from './type.js';

export { aiffParserLoader } from './aiff/AiffLoader.js';
export { amrParserLoader } from './amr/AmrLoader.js';
export { apeParserLoader } from './apev2/Apev2Loader.js';
export { asfParserLoader } from './asf/AsfLoader.js';
export { cafParserLoader } from './caf/CafLoader.js';
export { dsdiffParserLoader } from './dsdiff/DsdiffLoader.js';
export { dsfParserLoader } from './dsf/DsfLoader.js';
export { flacParserLoader } from './flac/FlacLoader.js';
export { matroskaParserLoader } from './matroska/MatroskaLoader.js';
export { mp4ParserLoader } from './mp4/Mp4Loader.js';
export { mpegParserLoader } from './mpeg/MpegLoader.js';
export { musepackParserLoader } from './musepack/MusepackLoader.js';
export { oggParserLoader } from './ogg/OggLoader.js';
export type { IParserLoader } from './ParserFactory.js';
export { riffParserLoader } from './wav/WaveLoader.js';
export { wavpackParserLoader } from './wavpack/WavPackLoader.js';

/** Functions to read metadata, equal to those of the main entry point */
export interface IParser {
  parseBlob(blob: Blob, options?: IOptions): Promise<IAudioMetadata>;
  parseBuffer(uint8Array: Uint8Array, fileInfo?: IFileInfo | string, options?: IOptions): Promise<IAudioMetadata>;
  parseFromTokenizer(tokenizer: ITokenizer, options?: IOptions): Promise<IAudioMetadata>;
  parseWebStream(
    webStream: AnyWebByteStream,
    fileInfo?: IFileInfo | string,
    options?: IOptions
  ): Promise<IAudioMetadata>;
}

/**
 * Create functions which read metadata with only the given parsers.
 * ID3v2 and APEv2 tags at the start of a file are always supported, as they can precede several formats.
 * @param parsers - Parsers of the formats to support, e.g. `[mpegParserLoader, flacParserLoader]`
 */
export function createParser(parsers: readonly IParserLoader[]): IParser {
  const factory = new ParserFactory([id3v2TagLoader, apeTagLoader, ...parsers]);
  const toFileInfo = (fileInfo?: IFileInfo | string) =>
    typeof fileInfo === 'string' ? { mimeType: fileInfo } : fileInfo;

  const parseAndClose = async (tokenizer: ITokenizer, options: IOptions) => {
    try {
      return await factory.parse(tokenizer, options);
    } finally {
      await tokenizer.close();
    }
  };

  return {
    parseBlob: async (blob, options = {}) => parseAndClose(fromBlob(blob, getTokenizerOptions(options)), options),
    parseBuffer: async (uint8Array, fileInfo, options = {}) =>
      factory.parse(fromBuffer(uint8Array, getTokenizerOptions(options, toFileInfo(fileInfo))), options),
    parseFromTokenizer: async (tokenizer, options) => factory.parse(tokenizer, options),
    parseWebStream: async (webStream, fileInfo, options = {}) =>
      parseAndClose(fromWebStream(webStream, getTokenizerOptions(options, toFileInfo(fileInfo))), options)
  };
}
