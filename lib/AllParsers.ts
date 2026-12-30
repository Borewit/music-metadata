import { aiffParserLoader } from './aiff/AiffLoader.js';
import { amrParserLoader } from './amr/AmrLoader.js';
import { apeParserLoader, apeTagLoader } from './apev2/Apev2Loader.js';
import { asfParserLoader } from './asf/AsfLoader.js';
import { cafParserLoader } from './caf/CafLoader.js';
import { dsdiffParserLoader } from './dsdiff/DsdiffLoader.js';
import { dsfParserLoader } from './dsf/DsfLoader.js';
import { flacParserLoader } from './flac/FlacLoader.js';
import { id3v2TagLoader } from './id3v2/ID3v2Loader.js';
import { matroskaParserLoader } from './matroska/MatroskaLoader.js';
import { mp4ParserLoader } from './mp4/Mp4Loader.js';
import { mpegParserLoader } from './mpeg/MpegLoader.js';
import { musepackParserLoader } from './musepack/MusepackLoader.js';
import { oggParserLoader } from './ogg/OggLoader.js';
import type { IParserLoader } from './ParserFactory.js';
import { riffParserLoader } from './wav/WaveLoader.js';
import { wavpackParserLoader } from './wavpack/WavPackLoader.js';

/** Every parser, used by the main entry points */
export const allParsers: readonly IParserLoader[] = [
  id3v2TagLoader,
  apeTagLoader,
  flacParserLoader,
  mpegParserLoader,
  apeParserLoader,
  mp4ParserLoader,
  matroskaParserLoader,
  riffParserLoader,
  oggParserLoader,
  asfParserLoader,
  aiffParserLoader,
  wavpackParserLoader,
  musepackParserLoader,
  dsfParserLoader,
  dsdiffParserLoader,
  cafParserLoader,
  amrParserLoader
];
