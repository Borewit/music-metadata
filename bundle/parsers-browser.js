import {
  aiffParserLoader,
  createParser,
  flacParserLoader,
  matroskaParserLoader,
  mp4ParserLoader,
  mpegParserLoader,
  oggParserLoader,
  riffParserLoader
} from '../lib/parsers.js';

// The formats a browser can play
export const parser = createParser([
  mpegParserLoader,
  mp4ParserLoader,
  flacParserLoader,
  riffParserLoader,
  oggParserLoader,
  matroskaParserLoader,
  aiffParserLoader
]);
