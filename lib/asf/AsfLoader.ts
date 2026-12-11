import type { IParserLoader } from '../ParserFactory.js';

// Reused after the first import: a dynamic import resolves the module again on every call.
let asfParser: typeof import('./AsfParser.js').AsfParser | undefined;

export const asfParserLoader: IParserLoader = {
  parserType: 'asf',
  extensions: ['.asf', '.wma', '.wmv'],
  mimeTypes: ['audio/ms-wma', 'video/ms-wmv', 'audio/ms-asf', 'video/ms-asf', 'application/vnd.ms-asf'],
  async load() {
    asfParser ??= (await import('./AsfParser.js')).AsfParser;
    return asfParser;
  }
};
