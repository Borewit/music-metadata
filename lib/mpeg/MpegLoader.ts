import type { IParserLoader } from '../ParserFactory.js';

// Reused after the first import: a dynamic import resolves the module again on every call.
let mpegParser: typeof import('./MpegParser.js').MpegParser | undefined;

export const mpegParserLoader: IParserLoader = {
  parserType: 'mpeg',
  extensions: ['.mp1', '.mp2', '.mp3', '.m2a', '.aac', '.aacp'],
  mimeTypes: ['audio/mpeg', 'audio/mp3', 'audio/aac', 'audio/aacs', 'audio/aacp'],
  async load() {
    mpegParser ??= (await import('./MpegParser.js')).MpegParser;
    return mpegParser;
  }
};
