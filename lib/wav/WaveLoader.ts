import type { IParserLoader } from '../ParserFactory.js';

// Reused after the first import: a dynamic import resolves the module again on every call.
let waveParser: typeof import('./WaveParser.js').WaveParser | undefined;

export const riffParserLoader: IParserLoader = {
  parserType: 'riff',
  extensions: ['.wav', '.wave', '.bwf', '.avi'],
  mimeTypes: ['audio/vnd.wave', 'audio/wav', 'audio/wave', 'video/vnd.avi', 'video/avi', 'video/msvideo'],
  async load() {
    waveParser ??= (await import('./WaveParser.js')).WaveParser;
    return waveParser;
  }
};
