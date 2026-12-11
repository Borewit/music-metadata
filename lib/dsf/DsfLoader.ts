import type { IParserLoader } from '../ParserFactory.js';

// Reused after the first import: a dynamic import resolves the module again on every call.
let dsfParser: typeof import('./DsfParser.js').DsfParser | undefined;

export const dsfParserLoader: IParserLoader = {
  parserType: 'dsf',
  extensions: ['.dsf'],
  mimeTypes: ['audio/dsf'],
  async load() {
    dsfParser ??= (await import('./DsfParser.js')).DsfParser;
    return dsfParser;
  }
};
