import type { IParserLoader } from '../ParserFactory.js';

// Reused after the first import: a dynamic import resolves the module again on every call.
let wavPackParser: typeof import('./WavPackParser.js').WavPackParser | undefined;

export const wavpackParserLoader: IParserLoader = {
  parserType: 'wavpack',
  extensions: ['.wv', '.wvp'],
  mimeTypes: ['audio/wavpack'],
  async load() {
    wavPackParser ??= (await import('./WavPackParser.js')).WavPackParser;
    return wavPackParser;
  }
};
