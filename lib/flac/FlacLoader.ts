import type { IParserLoader } from '../ParserFactory.js';

// Reused after the first import: a dynamic import resolves the module again on every call.
let flacParser: typeof import('./FlacParser.js').FlacParser | undefined;

export const flacParserLoader: IParserLoader = {
  parserType: 'flac',
  extensions: ['.flac'],
  mimeTypes: ['audio/flac'],
  async load() {
    flacParser ??= (await import('./FlacParser.js')).FlacParser;
    return flacParser;
  }
};
