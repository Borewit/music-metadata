import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CombinedTagMapper } from '../lib/common/CombinedTagMapper.js';
import { commonTagsKeys, isSingleton } from '../lib/common/GenericTagTypes.js';
import { id3v24TagMap } from '../lib/id3v2/ID3v24TagMapper.js';

import * as markDown from './MarkDown.js';

interface ITagInfoDict {
  [key: string]: { description: string };
}

const combinedTagMapper = new CombinedTagMapper();
// PRIV owners are case-sensitive, unlike the mapper's normalized lookup keys.
const privateTagNames = new Map(
  Object.keys(id3v24TagMap)
    .filter(tag => tag.startsWith('PRIV:'))
    .map(tag => [tag.toUpperCase(), tag])
);
const filename = fileURLToPath(import.meta.url);
const dirname = path.dirname(filename);

function getNativeSourceTags(nativeType: string, commonTag: string): string[] {
  const result: string[] = [];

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

function generateTable(previous: string): string {
  const json = fs.readFileSync(path.join(dirname, 'common.json'), { encoding: 'utf-8' });
  const commonDescriptionDict: ITagInfoDict = JSON.parse(json);

  const table = new markDown.Table();

  table.header = new markDown.Row(['Common tag', 'n', 'Description']);

  for (const nativeType in combinedTagMapper.tagMappers) {
    table.header.values.push(nativeType);
  }

  // In alphabetical order, as the table is used to look a tag up
  const sortedKeys = [...commonTagsKeys].sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }));
  for (const commonTagKey of sortedKeys) {
    // Chapters are structured metadata, documented separately from text-tag mappings.
    if (commonTagKey === 'chapters' || commonTagKey === 'customTags' || commonTagKey === 'urls') {
      continue;
    }
    const tagInfo = commonDescriptionDict[commonTagKey];
    if (!tagInfo) {
      throw new Error(`${commonTagKey} not found`);
    }
    // console.log('common-tag: key=%s, description=%s', commonTagKey, tagInfo.description)
    const multiplicity = isSingleton(commonTagKey) ? '1' : '*';

    const row = new markDown.Row([commonTagKey, multiplicity, tagInfo.description]);
    for (const nativeType in combinedTagMapper.tagMappers) {
      row.values.push(getNativeSourceTags(nativeType, commonTagKey).join(', '));
    }
    table.rows.push(row);
  }

  return table.toString(previous);
}

const outputPath = path.join(dirname, '..', 'doc', 'common_metadata.md');
const previous = fs.existsSync(outputPath) ? fs.readFileSync(outputPath, 'utf-8') : '';
const content =
  '# Common Metadata\n\n' +
  'Common tags, and _native_ to _common_ tag mappings. _n_ indicates the multiplicity.\n\n' +
  '## Chapters\n\n' +
  '`common.chapters` contains chapter titles and timestamps (`IChapter[]`), normalized from ID3v2 chapter frames and MP4 QuickTime tracks or Nero lists. MP4 reading requires `includeChapters: true`; `format.chapters` remains available for compatibility. Chapters are structured metadata rather than ordinary text-tag mappings, so they are not listed in the mapping table below.\n\n' +
  '### Fields and timestamps\n\n' +
  '- `title`: chapter title, possibly empty when the source supplies no title.\n' +
  '- `start`: chapter start timestamp, in units of `timeScale`.\n' +
  "- `end`: optional chapter end timestamp, in the same units as `start`. ID3v2 preserves explicit ends, including gaps and overlaps; QuickTime uses the chapter sample's end. Nero derives an end from the following start when strictly later, or from the known file duration for the final chapter of a complete list. Unknown, unsafe or non-increasing Nero ends are omitted. If `end` is absent, derive it in your application if needed.\n" +
  '- `timeScale`: timestamp units per second for `start` and `end`. Divide timestamps by `timeScale ?? 1` to get seconds. Omitted `timeScale` means **1** (seconds), not milliseconds or the audio sample rate.\n' +
  '- `sampleOffset`: optional zero-based audio sample position. Convert it to seconds with `sampleOffset / format.sampleRate`; it is not a timestamp scale.\n' +
  '- `id`: optional internal chapter reference.\n' +
  '- `url`: optional chapter URL (`IUrl`).\n' +
  '- `image`: optional embedded chapter picture (`IPicture`).\n\n' +
  '| Chapter source | Timestamp units | `timeScale` |\n' +
  '| --- | --- | --- |\n' +
  '| ID3v2 CHAP | Seconds | Omitted (equivalent to `1`) |\n' +
  "| MP4 QuickTime chapter track | Chapter track time units | Chapter track's timescale |\n" +
  '| MP4 Nero `chpl` | 100-nanosecond units | `10000000` |\n\n' +
  '### Source selection and fallbacks\n\n' +
  'MP4 prefers a usable QuickTime chapter track with at least one non-empty title. If the track is absent, all titles are empty, or the track is malformed, an available Nero list is used instead. QuickTime tracks with a missing or zero timescale are rejected, falling back to Nero if available. Without a Nero fallback, malformed QuickTime tracks cause a parsing error.\n\n' +
  '`maxChapterCount` limits returned ID3v2 and MP4 chapters (default **1000**); excess chapters are omitted with a warning. This limit does not enable MP4 chapter parsing: `includeChapters: true` is still required. Forward-only MP4 streams require the `moov` box to precede chapter data.\n\n' +
  '### Writing\n\n' +
  'Write the same `common.chapters` values to MP4/M4A/M4B files as Nero chapter lists. See [MP4 chapters](../README.md#mp4-chapters) for timing and limits. MP3, ADTS AAC and WAV files get them as ID3v2 chapter frames, see [ID3v2 chapters](../README.md#id3v2-chapters). Unchanged loaded chapters are preserved by `MediaFile.save()`; chapter writing in other containers is not supported.\n\n' +
  '## Custom tags\n\n' +
  '`common.customTags` lists the text tags which a user or an application defined (`ICustomTag[]`), each with a `name` and a `value`. It holds the ID3v2 user defined text frames (`TXXX`) which map to no common tag in the table below, and is written back to such frames. See [common.customTags](../README.md#metadatacommoncustomtags).\n\n' +
  '## Links\n\n' +
  '`common.urls` lists links to web pages (`IUrlTag[]`), each with a `type`, a `url`, and a `description` for a link of type `user`. It holds the ID3v2 URL link frames other than `WOAR` (`website`), `WCOP` (`license`) and `WFED` (`podcastUrl`), and is written back to such frames. See [common.urls](../README.md#metadatacommonurls).\n\n' +
  '## Tag mappings\n\n' +
  'The tag mapping is strongly inspired on the [MusicBrainz Picard tag-mapping](https://picard.musicbrainz.org/docs/mappings/).\n\n' +
  generateTable(previous);

if (content !== previous) {
  fs.writeFileSync(outputPath, content);
}
