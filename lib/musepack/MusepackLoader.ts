import type { IParserLoader } from '../ParserFactory.js';

// Reused after the first import: a dynamic import resolves the module again on every call.
let musepackParser: typeof import('./MusepackParser.js').MusepackParser | undefined;

export const musepackParserLoader: IParserLoader = {
  parserType: 'musepack',
  extensions: ['.mpc'],
  mimeTypes: ['audio/musepack'],
  async load() {
    musepackParser ??= (await import('./MusepackParser.js')).MusepackParser;
    return musepackParser;
  }
};
