import type { IParserLoader } from '../ParserFactory.js';

// Reused after the first import: a dynamic import resolves the module again on every call.
let oggParser: typeof import('./OggParser.js').OggParser | undefined;

export const oggParserLoader: IParserLoader = {
  parserType: 'ogg',
  extensions: ['.ogg', '.ogv', '.oga', '.ogm', '.ogx', '.opus', '.spx'],
  mimeTypes: ['application/ogg', 'audio/ogg', 'audio/opus', 'audio/speex', 'video/ogg'], // RFC 5334, RFC 7845, RFC 6716, RFC 5574
  async load() {
    oggParser ??= (await import('./OggParser.js')).OggParser;
    return oggParser;
  }
};
