import type { IParserLoader } from '../ParserFactory.js';

export const mpegParserLoader: IParserLoader = {
  parserType: 'mpeg',
  extensions: ['.mp1', '.mp2', '.mp3', '.m2a', '.aac', '.aacp'],
  mimeTypes: ['audio/mpeg', 'audio/mp3', 'audio/aac', 'audio/aacs', 'audio/aacp'],
  async load() {
    return (await import('./MpegParser.js')).MpegParser;
  }
};
