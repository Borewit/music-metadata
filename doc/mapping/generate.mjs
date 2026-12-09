/**
 * Writes mapping.json for the tag mapping viewer, from the tag mappers of the compiled library.
 * Run `yarn compile-src:dev` first. The output is not committed: the Pages workflow generates it from master.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CombinedTagMapper } from '../../lib/common/CombinedTagMapper.js';
import { commonTagsKeys, isSingleton } from '../../lib/common/GenericTagTypes.js';
import { id3v24TagMap } from '../../lib/id3v2/ID3v24TagMapper.js';

/** Where each tag type is found, shown under its column header */
const formatUsage = {
  ID3v1: 'MP3',
  'ID3v2.2': 'MP3, AAC, WAV, AIFF, DSF',
  'ID3v2.3': 'MP3, AAC, WAV, AIFF, DSF',
  'ID3v2.4': 'MP3, AAC, WAV, AIFF, DSF',
  iTunes: 'MP4, M4A, M4B',
  vorbis: 'FLAC, Ogg Vorbis, Opus, Speex',
  APEv2: "Monkey's Audio, WavPack, Musepack, MP3",
  asf: 'WMA, WMV',
  exif: 'RIFF INFO in WAV',
  matroska: 'MKA, MKV, WebM',
  AIFF: 'AIFF text chunks',
  CAF: 'Core Audio Format'
};

/** Structured fields, described in common_metadata.md rather than in the mapping */
const structuredFields = new Set(['chapters', 'customTags', 'urls']);

const combinedTagMapper = new CombinedTagMapper();
// PRIV owners are case-sensitive, unlike the mapper's normalized lookup keys.
const privateTagNames = new Map(
  Object.keys(id3v24TagMap)
    .filter(tag => tag.startsWith('PRIV:'))
    .map(tag => [tag.toUpperCase(), tag])
);
const dirname = path.dirname(fileURLToPath(import.meta.url));

function getNativeSourceTags(nativeType, commonTag) {
  const result = [];

  const tagMapper = combinedTagMapper.tagMappers[nativeType];
  Object.keys(tagMapper.tagMap).forEach(nativeTag => {
    if (commonTag === tagMapper.tagMap[nativeTag]) {
      result.push(privateTagNames.get(nativeTag) ?? nativeTag);
    }
  });
  // MOVEMENT is contextual: canonical indexes and legacy names share the key.
  if (nativeType === 'vorbis' && commonTag === 'movementNumber') {
    result.unshift('MOVEMENT');
  }
  return result;
}

function getCommit() {
  if (process.env.GITHUB_SHA) {
    return process.env.GITHUB_SHA;
  }
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dirname, encoding: 'utf-8' }).trim();
  } catch {
    return undefined;
  }
}

const descriptions = JSON.parse(fs.readFileSync(path.join(dirname, 'descriptions.json'), 'utf-8'));
const formatIds = Object.keys(combinedTagMapper.tagMappers);

// In alphabetical order, as the mapping is used to look a tag up
const tags = [...commonTagsKeys]
  .filter(name => !structuredFields.has(name))
  .sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }))
  .map(name => {
    const tagInfo = descriptions[name];
    if (!tagInfo) {
      throw new Error(`${name} not found in descriptions.json`);
    }
    const native = {};
    for (const formatId of formatIds) {
      const sources = getNativeSourceTags(formatId, name);
      if (sources.length > 0) {
        native[formatId] = sources;
      }
    }
    return { name, multiple: !isSingleton(name), description: tagInfo.description, native };
  });

const packageJson = JSON.parse(fs.readFileSync(path.join(dirname, '..', '..', 'package.json'), 'utf-8'));
const mapping = {
  version: packageJson.version,
  commit: getCommit(),
  formats: formatIds.map(id => ({ id, usage: formatUsage[id] ?? '' })),
  tags
};

const outputPath = path.join(dirname, 'mapping.json');
fs.writeFileSync(outputPath, `${JSON.stringify(mapping, null, 2)}\n`);
