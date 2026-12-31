import { createParser, flacParserLoader, mp4ParserLoader, mpegParserLoader } from '../lib/parsers.js';

export const parser = createParser([mpegParserLoader, flacParserLoader, mp4ParserLoader]);
