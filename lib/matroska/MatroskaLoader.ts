import type { IParserLoader } from '../ParserFactory.js';

// Reused after the first import: a dynamic import resolves the module again on every call.
let matroskaParser: typeof import('./MatroskaParser.js').MatroskaParser | undefined;

export const matroskaParserLoader: IParserLoader = {
  parserType: 'matroska',
  extensions: ['.mka', '.mkv', '.mk3d', '.mks', '.webm'],
  mimeTypes: ['audio/matroska', 'video/matroska', 'audio/webm', 'video/webm'],
  async load() {
    matroskaParser ??= (await import('./MatroskaParser.js')).MatroskaParser;
    return matroskaParser;
  }
};
