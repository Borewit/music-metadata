import type { IParserLoader } from '../ParserFactory.js';

// Reused after the first import: a dynamic import resolves the module again on every call.
let cafParser: typeof import('./CafParser.js').CafParser | undefined;

export const cafParserLoader: IParserLoader = {
  parserType: 'caf',
  extensions: ['.caf', '.caff'],
  mimeTypes: ['audio/caf', 'application/caf'],

  async load() {
    cafParser ??= (await import('./CafParser.js')).CafParser;
    return cafParser;
  }
};
