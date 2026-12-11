import type { ITokenizer } from 'strtok3';
import type { INativeMetadataCollector } from '../common/MetadataCollector.js';
import type { IParserLoader } from '../ParserFactory.js';
import type { IOptions } from '../type.js';

// Reused after the first import: a dynamic import resolves the module again on every call.
let id3v2Parser: typeof import('./ID3v2Parser.js').ID3v2Parser | undefined;

export const id3v2TagLoader = {
  parserType: 'id3v2',
  leadingHeader: true,
  extensions: [],
  mimeTypes: [],
  async load() {
    id3v2Parser ??= (await import('./ID3v2Parser.js')).ID3v2Parser;
    return id3v2Parser;
  }
} satisfies IParserLoader;

export async function parseID3v2(metadata: INativeMetadataCollector, tokenizer: ITokenizer, options: IOptions) {
  const Parser = await id3v2TagLoader.load();
  await new Parser(metadata, tokenizer, options).parse();
}
