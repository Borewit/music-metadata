import { createParser, mpegParserLoader } from '../lib/parsers.js';

export const parser = createParser([mpegParserLoader]);
