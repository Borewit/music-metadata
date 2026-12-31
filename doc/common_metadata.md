# Common Metadata

The common fields which hold structured metadata rather than a single text tag.
The mapping of native tags to common tags is in the [tag mapping viewer](https://borewit.github.io/music-metadata/doc/mapping/).

## Chapters

`common.chapters` contains chapter titles and timestamps (`IChapter[]`), normalized from ID3v2 chapter frames, Vorbis chapter comments (FLAC and Ogg), FLAC cue sheets and MP4 QuickTime tracks or Nero lists. MP4 and FLAC cue sheet reading requires `includeChapters: true`; `format.chapters` remains available for compatibility. Chapters are structured metadata rather than ordinary text-tag mappings, so they are not listed in the tag mapping.

### Fields and timestamps

- `title`: chapter title, possibly empty when the source supplies no title.
- `start`: chapter start timestamp, in units of `timeScale`.
- `end`: optional chapter end timestamp, in the same units as `start`. ID3v2 preserves explicit ends, including gaps and overlaps; QuickTime uses the chapter sample's end. Nero derives an end from the following start when strictly later, or from the known file duration for the final chapter of a complete list. Unknown, unsafe or non-increasing Nero ends are omitted. Vorbis comments hold no ends; these are derived the same way. If `end` is absent, derive it in your application if needed.
- `timeScale`: timestamp units per second for `start` and `end`. Divide timestamps by `timeScale ?? 1` to get seconds. Omitted `timeScale` means **1** (seconds), not milliseconds or the audio sample rate.
- `sampleOffset`: optional zero-based audio sample position. Convert it to seconds with `sampleOffset / format.sampleRate`; it is not a timestamp scale.
- `id`: optional internal chapter reference.
- `subtitles`: optional chapter subtitles (`string[]`), ID3v2 only.
- `comments`: optional chapter comments (`IComment[]`), ID3v2 only.
- `url`: optional chapter URL (`IUrl`).
- `image`: optional embedded chapter picture (`IPicture`).

| Chapter source              | Timestamp units              | `timeScale`                 |
| --------------------------- | ---------------------------- | --------------------------- |
| ID3v2 CHAP                  | Seconds                      | Omitted (equivalent to `1`) |
| Vorbis comment `CHAPTERxxx` | Seconds                      | Omitted (equivalent to `1`) |
| FLAC `CUESHEET` block       | Seconds, with `sampleOffset` | Omitted (equivalent to `1`) |
| MP4 QuickTime chapter track | Chapter track time units     | Chapter track's timescale   |
| MP4 Nero `chpl`             | 100-nanosecond units         | `10000000`                  |

### Source selection and fallbacks

MP4 prefers a usable QuickTime chapter track with at least one non-empty title. If the track is absent, all titles are empty, or the track is malformed, an available Nero list is used instead. QuickTime tracks with a missing or zero timescale are rejected, falling back to Nero if available. Without a Nero fallback, malformed QuickTime tracks cause a parsing error.

The audio tracks of a FLAC `CUESHEET` block are used when there are no chapter comments. A chapter starts at index 1 of its track, after the pre-gap, and the last one ends at the lead-out. The block holds no titles: these come from a `CUESHEET` comment, and are empty without it.

`maxChapterCount` limits returned ID3v2, Vorbis comment, FLAC cue sheet and MP4 chapters (default **1000**); excess chapters are omitted with a warning. This limit does not enable MP4 chapter parsing: `includeChapters: true` is still required. Forward-only MP4 streams require the `moov` box to precede chapter data.

### Writing

Write the same `common.chapters` values to MP4/M4A/M4B files with `mp4ChapterFormat: 'nero'` or `'quicktime'`. See [MP4 chapters](../README.md#mp4-chapters) for format selection, timing and limits. MP3, ADTS AAC and WAV files get them as ID3v2 chapter frames, see [ID3v2 chapters](../README.md#id3v2-chapters). FLAC and Ogg files get them as [Vorbis chapter comments](../README.md#vorbis-comment-chapters). Unchanged loaded chapters are preserved by `MediaFile.save()` unless an MP4 chapter format is explicitly selected; chapter writing in other containers is not supported.

## Custom tags

`common.customTags` lists the text tags which a user or an application defined (`ICustomTag[]`), each with a `name` and a `value`. It holds the ID3v2 user defined text frames (`TXXX`) which map to no common tag in the tag mapping, and is written back to such frames. See [common.customTags](../README.md#metadatacommoncustomtags).

## Links

`common.urls` lists links to web pages (`IUrlTag[]`), each with a `type`, a `url`, and a `description` for a link of type `user`. It holds the ID3v2 URL link frames other than `WOAR` (`website`), `WCOP` (`license`) and `WFED` (`podcastUrl`), and is written back to such frames. See [common.urls](../README.md#metadatacommonurls).

## Tag mappings

Which native tags of each tag format are read into each common tag is listed in the [tag mapping viewer](https://borewit.github.io/music-metadata/doc/mapping/), generated from the master branch.
The tag mapping is strongly inspired on the [MusicBrainz Picard tag-mapping](https://picard.musicbrainz.org/docs/mappings/).
