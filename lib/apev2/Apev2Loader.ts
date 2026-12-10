import type { IParserLoader } from '../ParserFactory.js';

// Reused after the first import: a dynamic import resolves the module again on every call.
let apeParser: typeof import('./APEv2Parser.js').APEv2Parser | undefined;
let apeTagParser: typeof import('./APEv2Parser.js').APEv2TagParser | undefined;

export const apeParserLoader: IParserLoader = {
  parserType: 'apev2',
  extensions: ['.ape'],
  mimeTypes: ['audio/ape', 'audio/monkeys-audio'],
  async load() {
    apeParser ??= (await import('./APEv2Parser.js')).APEv2Parser;
    return apeParser;
  }
};

export const apeTagLoader: IParserLoader = {
  parserType: 'ape-tag',
  leadingHeader: true,
  extensions: [],
  mimeTypes: [],
  async load() {
    apeTagParser ??= (await import('./APEv2Parser.js')).APEv2TagParser;
    return apeTagParser;
  }
};
