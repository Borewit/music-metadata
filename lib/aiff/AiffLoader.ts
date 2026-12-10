import type { IParserLoader } from '../ParserFactory.js';

// Reused after the first import: a dynamic import resolves the module again on every call.
let aiffParser: typeof import('./AiffParser.js').AIFFParser | undefined;

export const aiffParserLoader: IParserLoader = {
  parserType: 'aiff',
  extensions: ['.aif', '.aiff', '.aifc'],
  mimeTypes: ['audio/aiff', 'audio/aif', 'audio/aifc', 'application/aiff'],

  async load() {
    aiffParser ??= (await import('./AiffParser.js')).AIFFParser;
    return aiffParser;
  }
};
