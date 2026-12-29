/**
 * Metadata writing errors, types and constants exported through the package root, for Node.js and browsers.
 */

export {
  InvalidFileError,
  InvalidPatchError,
  MetadataEditorError,
  UnsupportedFeatureError,
  UnsupportedFormatError,
  WriteError
} from './core/errors.js';
export type {
  Comment,
  CommonTags,
  LyricsEntry,
  LyricsPatch,
  NumberPair,
  NumberPairPatch,
  Picture,
  PlanOptions,
  SynchronizedLyricsText,
  TagPatch,
  TextPatch,
  UpdateBytes,
  UpdatePart,
  UpdatePlan,
  UpdateRange,
  WriteOptions,
  WriteResult
} from './core/types.js';
export { PICTURE_TYPES } from './flac/picture.js';
