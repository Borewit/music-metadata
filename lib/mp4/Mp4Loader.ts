import type { IParserLoader } from '../ParserFactory.js';

// Reused after the first import: a dynamic import resolves the module again on every call.
let mp4Parser: typeof import('./MP4Parser.js').MP4Parser | undefined;

export const mp4ParserLoader: IParserLoader = {
  parserType: 'mp4',
  extensions: ['.mp4', '.m4a', '.m4b', '.m4pa', '.m4v', '.m4r', '.3gp', '.mov', '.movie', '.qt'],
  mimeTypes: ['audio/mp4', 'audio/m4a', 'video/m4v', 'video/mp4', 'video/quicktime'],
  async load() {
    mp4Parser ??= (await import('./MP4Parser.js')).MP4Parser;
    return mp4Parser;
  }
};
