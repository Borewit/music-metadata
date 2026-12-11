import type { IParserLoader } from '../ParserFactory.js';

export const amrParserLoader: IParserLoader = {
  parserType: 'amr',
  extensions: ['.amr'],
  mimeTypes: ['audio/amr'],
  async load() {
    return (await import('./AmrParser.js')).AmrParser;
  }
};
