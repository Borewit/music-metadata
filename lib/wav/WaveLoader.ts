import type { IParserLoader } from '../ParserFactory.js';

export const riffParserLoader: IParserLoader = {
  parserType: 'riff',
  extensions: ['.wav', '.wave', '.bwf', '.avi'],
  mimeTypes: ['audio/vnd.wave', 'audio/wav', 'audio/wave', 'video/vnd.avi', 'video/avi', 'video/msvideo'],
  async load() {
    return (await import('./WaveParser.js')).WaveParser;
  }
};
