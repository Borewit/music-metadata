import { isDeepStrictEqual } from 'node:util';
import { CombinedTagMapper } from '../common/CombinedTagMapper.js';
import type { TagType } from '../common/GenericTagTypes.js';
import type { INativeMetadataCollector } from '../common/MetadataCollector.js';
import { isLrc } from '../lrc/LyricsParser.js';
import type { IChapter, INativeTags, ITag } from '../type.js';
import { detectFormat } from './core/detect.js';
import { UnsupportedFeatureError } from './core/errors.js';
import { type LrcSource, matchSources } from './core/lyrics.js';
import { assertPatch, buildUpdate } from './core/shared.js';
import { openSource } from './core/source.js';
import type { CommonTags, LyricsEntry, TagPatch, WriteOptions, WriteResult } from './core/types.js';
import { writeChunks } from './core/writer.js';
import { normalizeCommonPatch } from './mapping/common.js';

interface DateReconciliation {
  readonly input: TagPatch;
  // Queued write values advance independently of guards protecting later live edits.
  date: TagPatch['date'];
  year: TagPatch['year'];
  expectedDate: TagPatch['date'];
  expectedYear: TagPatch['year'];
}

const tagMapper = new CombinedTagMapper();
const ignoreWarnings = { addWarning: () => undefined } as unknown as INativeMetadataCollector;

/** Whether the reader reads a native tag as lyrics */
function isLyricsTag(tagType: string, tag: ITag): boolean {
  try {
    return tagMapper.mapTag(tagType as TagType, tag, ignoreWarnings)?.id === 'lyrics';
  } catch {
    return false;
  }
}

/** Key to recognize a loaded chapter by */
const chapterTimes = ({ start, timeScale, end }: IChapter): string => `${start}/${timeScale}/${end}`;

/** Fields which are written to the same tag: if one of these changes, all are written anew */
const sharedFields: readonly (readonly string[])[] = [
  ['artist', 'artists'],
  ['albumArtist', 'albumArtists'],
  ['date', 'year']
];

export class FileTagSnapshot {
  /** The common tags as these were loaded, without pictures and chapters */
  private readonly loaded: Record<string, unknown>;
  private chapters: TagPatch['chapters'];
  /** The file holds more chapters than `maxChapterCount` */
  private chaptersIncomplete: boolean;
  /** The chapters of the model as these were loaded, which the caller can edit */
  private readonly loadedChapters: ReadonlySet<unknown>;
  private customTags: TagPatch['customTags'];
  private urls: TagPatch['urls'];
  private lyrics: TagPatch['lyrics'];
  /** LRC texts as these are stored in the lyrics tags of the file */
  private lrcSources: LrcSource[] = [];
  /** The file is FLAC, of which a leading ID3 tag can be stripped */
  private readonly flac: boolean;
  /** The Vorbis comments hold lyrics, which stay when a leading ID3 tag is stripped */
  private vorbisLyrics: boolean;
  private year: number | undefined;
  private date: string | undefined;
  private readonly pendingDateReconciliations = new Set<DateReconciliation>();
  private movementNumber: TagPatch['movementNumber'];
  private movementTotal: TagPatch['movementTotal'];

  /**
   * @param common - Common tags as these were read
   * @param native - Native tags as these were read, to keep the time tags of stored LRC text
   * @param container - Container of the file, as the parser reports it
   * @param chaptersIncomplete - Whether the chapters were cut at `maxChapterCount`
   * @param framesSkipped - Whether compressed ID3v2 frames were skipped, as these exceed `maxMemoryAllocation`
   * @param inflateLimit - The `maxMemoryAllocation` with which the file was read
   */
  constructor(
    common: CommonTags,
    native: INativeTags = {},
    container?: string,
    chaptersIncomplete = false,
    readonly framesSkipped = false,
    readonly inflateLimit?: number
  ) {
    this.loaded = structuredClone({ ...common, picture: undefined, chapters: undefined });
    this.chaptersIncomplete = chaptersIncomplete;
    this.loadedChapters = new Set(common.chapters);
    this.flac = container === 'FLAC';
    this.chapters = structuredClone(common.chapters);
    this.lyrics = structuredClone(common.lyrics);
    for (const [tagType, tags] of Object.entries(native)) {
      for (const tag of tags) {
        const { value } = tag;
        const text = typeof value === 'object' && value !== null ? (value as { text?: unknown }).text : value;
        if (typeof text === 'string' && isLrc(text) && isLyricsTag(tagType, tag)) {
          const { language, descriptor } = (typeof value === 'object' ? value : {}) as Partial<LrcSource>;
          this.lrcSources.push({ text, tagType, language, descriptor });
        }
      }
    }
    this.vorbisLyrics = (native.vorbis ?? []).some(tag => isLyricsTag('vorbis', tag));
    this.customTags = structuredClone(common.customTags);
    this.urls = structuredClone(common.urls);
    const { movementNumber, movementTotal } = common;
    this.year = common.year;
    this.date = common.date;
    this.movementNumber = movementNumber;
    this.movementTotal = movementTotal;
  }

  /**
   * @param patch The common tags to save, without what did not change
   * @param options The options of the save. With `replaceId3` the tag holds only what is written; with `stripFlacId3`
   * a leading ID3 tag of FLAC is removed, and what was read from it is written to the Vorbis comments
   */
  normalize(patch: TagPatch, options: WriteOptions = {}): void {
    const replaced = !!options.replaceId3;
    const stripped = !!options.stripFlacId3 && this.flac;
    // An unrelated metadata save must not regenerate chapters (or change their format).
    // A tag which is replaced holds only what is written: its chapters are kept by writing them.
    // An explicit chapter format does write the loaded chapters.
    if (!replaced && options.mp4ChapterFormat === undefined && isDeepStrictEqual(patch.chapters, this.chapters)) {
      delete patch.chapters;
    }
    // Custom tags which did not change keep their frames, unless the tag which holds them is replaced.
    if (!replaced && isDeepStrictEqual(patch.customTags, this.customTags)) {
      delete patch.customTags;
    }
    if (!replaced && isDeepStrictEqual(patch.urls, this.urls)) {
      delete patch.urls;
    }
    if (!replaced && !stripped && isDeepStrictEqual(patch.lyrics, this.lyrics)) {
      delete patch.lyrics;
    } else if (Array.isArray(patch.lyrics) && this.lrcSources.length > 0) {
      // Lyrics read from LRC text are written as that text, with its own time tags and spacing
      const matched = matchSources(patch.lyrics, this.lrcSources);
      patch.lyrics = patch.lyrics.map((entry, index) => {
        const source = matched.get(index);
        return source && typeof entry === 'object'
          ? { ...entry, text: source.text, syncText: [], timeStampFormat: undefined }
          : entry;
      });
    }
    if (
      this.movementNumber == null &&
      this.movementTotal == null &&
      patch.movementNumber === undefined &&
      patch.movementTotal === undefined &&
      patch.movementIndex?.no === null &&
      patch.movementIndex.of === null
    ) {
      delete patch.movementIndex;
    }
  }

  /**
   * The fields of a patch which differ from what was loaded. That is not updated by a save: a field which is set back
   * to what was loaded has already replaced its former text.
   */
  changes(patch: TagPatch): TagPatch {
    const values = patch as Record<string, unknown>;
    const changed = new Set(Object.keys(values).filter(field => !isDeepStrictEqual(values[field], this.loaded[field])));
    for (const fields of sharedFields) {
      if (fields.some(field => changed.has(field))) {
        for (const field of fields) {
          changed.add(field);
        }
      }
    }
    return Object.fromEntries(Object.entries(values).filter(([field]) => changed.has(field)));
  }

  normalizeDate(patch: TagPatch, reconciliation?: DateReconciliation): void {
    const year = reconciliation ? reconciliation.year : patch.year;
    const date = reconciliation ? reconciliation.date : patch.date;
    if (reconciliation) {
      patch.year = year;
      // Keep a captured year-only edit date-free; otherwise use its reconciled date.
      if (patch.date !== undefined) {
        patch.date = date;
      }
    }
    if (year !== this.year && date === this.date) {
      delete patch.date;
    }
  }

  trackDateReconciliation(input: TagPatch, date: TagPatch['date']): DateReconciliation {
    const reconciliation = { input, date, year: input.year, expectedDate: date, expectedYear: input.year };
    this.pendingDateReconciliations.add(reconciliation);
    return reconciliation;
  }

  untrackDateReconciliation(reconciliation: DateReconciliation): void {
    this.pendingDateReconciliations.delete(reconciliation);
  }

  recordSave(movement: TagPatch['movementIndex']): void {
    if (movement === null || movement?.no !== undefined) {
      this.movementNumber = movement === null ? null : movement.no;
    }
    if (movement === null || movement?.of !== undefined) {
      this.movementTotal = movement === null ? null : movement.of;
    }
  }

  /**
   * Whether the chapters of the model hold some of a list which was loaded in part, rather than replace it.
   * A loaded chapter is recognized also when it was edited.
   */
  isPartial(chapters: unknown): boolean {
    if (!this.chaptersIncomplete || !Array.isArray(chapters)) {
      return false;
    }
    const loadedTimes = new Set(this.chapters?.map(chapterTimes));
    return chapters.some(
      chapter =>
        this.loadedChapters.has(chapter) ||
        (typeof chapter === 'object' && chapter !== null && loadedTimes.has(chapterTimes(chapter as IChapter)))
    );
  }

  /**
   * The chapters for MP4 without the ends as these were loaded: a chapter ends where the next one starts.
   * Such an end is not a request of the caller, so it is not held against that rule; a changed end is validated.
   * @param keepLast Keep the end of the last chapter which was loaded, as it can end before the movie does
   */
  withoutLoadedEnds(chapters: TagPatch['chapters'], keepLast: boolean): TagPatch['chapters'] {
    if (!Array.isArray(chapters) || !Array.isArray(this.chapters)) {
      return chapters;
    }
    // Matched by time, not by position: chapters may have been inserted or deleted
    const loadedTimes = new Set(this.chapters.map(chapterTimes));
    const lastTimes = this.chapters.length > 0 ? chapterTimes(this.chapters[this.chapters.length - 1]) : undefined;
    return chapters.map((chapter, index) => {
      if (
        typeof chapter !== 'object' ||
        chapter === null ||
        chapter.end === undefined ||
        !loadedTimes.has(chapterTimes(chapter)) ||
        // The reader gives a last chapter of which the end is not known its start as end
        (keepLast &&
          index === chapters.length - 1 &&
          chapterTimes(chapter) === lastTimes &&
          chapter.end !== chapter.start)
      ) {
        return chapter;
      }
      const { end: _end, ...withoutEnd } = chapter;
      return withoutEnd;
    });
  }

  /**
   * @param chapters Chapters which were written, undefined if these were left out
   * @param replaced The tag was replaced: what was left out, is no longer in the file
   */
  recordChapters(chapters: TagPatch['chapters'], replaced = false): void {
    if (chapters !== undefined || replaced) {
      this.chapters = structuredClone(chapters);
      this.chaptersIncomplete = false;
    }
  }

  /**
   * @param customTags Custom tags which were written, undefined if these were left out
   * @param replaced The tag was replaced: what was left out, is no longer in the file
   */
  recordCustomTags(customTags: TagPatch['customTags'], replaced = false): void {
    if (customTags !== undefined || replaced) {
      this.customTags = structuredClone(customTags);
    }
  }

  /**
   * @param urls Links which were written, undefined if these were left out
   * @param replaced The tag was replaced: what was left out, is no longer in the file
   */
  recordUrls(urls: TagPatch['urls'], replaced = false): void {
    if (urls !== undefined || replaced) {
      this.urls = structuredClone(urls);
    }
  }

  /**
   * @param lyrics Lyrics which were written, undefined if these were left out
   * @param replaced The tag was replaced: what was left out, is no longer in the file
   * @param stripFlacId3 A leading ID3 tag was removed, if the file is FLAC: what was left out, is no longer in the file
   */
  recordLyrics(lyrics: TagPatch['lyrics'], replaced = false, stripFlacId3 = false): void {
    // Lyrics read from a stripped ID3 tag are gone, lyrics of the Vorbis comments stay
    if (lyrics !== undefined || replaced || (stripFlacId3 && this.flac && !this.vorbisLyrics)) {
      this.lyrics = structuredClone(lyrics);
    }
  }

  /**
   * @param written Lyrics as these were written, with a stored LRC text in place of the lines it holds;
   *   undefined if these were left out
   * @param replaced The tag was replaced
   * @param stripFlacId3 A leading ID3 tag was removed, if the file is FLAC
   */
  recordWrittenLyrics(written: TagPatch['lyrics'], replaced = false, stripFlacId3 = false): void {
    if (written === undefined) {
      if (replaced) {
        this.lrcSources = [];
      } else if (stripFlacId3 && this.flac) {
        this.lrcSources = this.lrcSources.filter(source => !source.tagType?.startsWith('ID3'));
      }
      return;
    }
    // FLAC holds the written lyrics in the Vorbis comments; an empty string or list removes them
    this.vorbisLyrics = this.flac && [written ?? []].flat().some(entry => entry !== '');
    // The LRC texts which are now stored as they are
    this.lrcSources = [];
    for (const entry of [written ?? []].flat()) {
      const { text, language, descriptor, syncText } =
        typeof entry === 'string' ? { text: entry } : (entry as LyricsEntry);
      if (typeof text === 'string' && isLrc(text) && !syncText?.length) {
        this.lrcSources.push({ text, language, descriptor });
      }
    }
  }

  recordDate(input: TagPatch, submitted: TagPatch, date: TagPatch['date'], reconciliation?: DateReconciliation): void {
    if (typeof date === 'string' || date === null) {
      this.date = typeof date === 'string' ? date : undefined;
      // Match the reader's year derived from the saved date.
      const year = Number.parseInt(this.date?.slice(0, 4) ?? '', 10);
      this.year = Number.isNaN(year) ? undefined : year;
      const submittedDate = reconciliation ? reconciliation.date : submitted.date;
      const submittedYear = reconciliation ? reconciliation.year : submitted.year;
      for (const pending of this.pendingDateReconciliations) {
        if (pending.input === input) {
          if (pending.date === submittedDate) {
            pending.date = this.date;
          }
          if (pending.year === submittedYear) {
            pending.year = this.year;
          }
        }
      }
      const expectedDate = reconciliation ? reconciliation.expectedDate : submitted.date;
      const liveDate = input.date;
      // Accept only the submitted value or its latest automatic reconciliation.
      if (liveDate === expectedDate) {
        input.date = this.date;
        for (const pending of this.pendingDateReconciliations) {
          if (pending.input === input && pending.expectedDate === liveDate) {
            pending.expectedDate = this.date;
          }
        }
      }
      const expectedYear = reconciliation ? reconciliation.expectedYear : submitted.year;
      const liveYear = input.year;
      if (liveYear === expectedYear) {
        input.year = this.year;
        for (const pending of this.pendingDateReconciliations) {
          if (pending.input === input && pending.expectedYear === liveYear) {
            pending.expectedYear = this.year;
          }
        }
      }
    }
  }
}

export async function writeFileTags(
  filePath: string,
  input: TagPatch,
  options: WriteOptions = {},
  snapshot?: FileTagSnapshot,
  previousSave?: Promise<void>
): Promise<WriteResult> {
  assertPatch(input);
  if (snapshot?.framesSkipped) {
    // The model lacks their values, or holds those of an earlier tag, which would be written over them
    throw new UnsupportedFeatureError(
      'Cannot save a file of which compressed ID3v2 frames were skipped: open the file with a higher maxMemoryAllocation'
    );
  }
  // The options of this save: the caller may change its object while the save is pending.
  // Each option is read by name, as an options object can give its values through accessors.
  options = {
    replaceId3: options.replaceId3,
    id3TextEncoding: options.id3TextEncoding,
    id3Version: options.id3Version,
    id3v23Separator: options.id3v23Separator,
    stripFlacId3: options.stripFlacId3,
    mp4ChapterFormat: options.mp4ChapterFormat,
    padding: options.padding,
    atomic: options.atomic,
    backup: options.backup,
    dryRun: options.dryRun
  } satisfies Record<keyof WriteOptions, unknown>;
  const submitted = snapshot ? { ...input } : input;
  // As the model is when the save is submitted: an earlier save in the queue can replace the chapters
  const partialChapters = snapshot?.isPartial(input.chapters) ?? false;
  if (snapshot) {
    if (submitted.chapters !== undefined) {
      submitted.chapters = structuredClone(submitted.chapters);
    }
    if (submitted.lyrics !== undefined) {
      submitted.lyrics = structuredClone(submitted.lyrics);
    }
    if (Array.isArray(submitted.customTags)) {
      // The name and value as these are now, also of a tag which gives them through accessors
      submitted.customTags = submitted.customTags.map(tag =>
        tag && typeof tag === 'object' ? { name: tag.name, value: tag.value } : tag
      );
    }
    if (Array.isArray(submitted.urls)) {
      // The links as these are now, also of a link which gives its fields through accessors
      submitted.urls = submitted.urls.map(link => {
        if (!link || typeof link !== 'object') {
          return link;
        }
        const { type, url, description } = link;
        return description === undefined ? { type, url } : { type, url, description };
      });
    }
    for (const field of ['track', 'disk', 'movementIndex'] as const) {
      const pair = submitted[field];
      if (pair && typeof pair === 'object' && !Array.isArray(pair)) {
        submitted[field] = { ...pair };
      }
    }
    // Capture list contents before asynchronous I/O without mutating the caller's model.
    for (const field of ['artists', 'albumArtists'] as const) {
      const list = submitted[field];
      if (Array.isArray(list)) {
        submitted[field] = list.slice();
      }
    }
    if (Array.isArray(submitted.picture)) {
      submitted.picture = submitted.picture.map(picture =>
        picture && typeof picture === 'object'
          ? { ...picture, data: picture.data instanceof Uint8Array ? new Uint8Array(picture.data) : picture.data }
          : picture
      );
    }
    for (const field of [
      'replayGainTrackGain',
      'replayGainTrackPeak',
      'replayGainAlbumGain',
      'replayGainAlbumPeak'
    ] as const) {
      const gain = submitted[field];
      if (gain && typeof gain === 'object' && !Array.isArray(gain)) {
        submitted[field] = { ...gain };
      }
    }
  }
  const patch = snapshot ? { ...submitted } : input;
  // Preserve year-only edit intent against the date baseline at submission time.
  snapshot?.normalizeDate(patch);
  const dateReconciliation = snapshot?.trackDateReconciliation(input, submitted.date);
  try {
    // Chapter comparison must use the last completed save, not the submission-time baseline.
    if (previousSave) {
      await previousSave;
    }
    // Earlier date saves can establish the baseline for a queued year-only edit.
    snapshot?.normalizeDate(patch, dateReconciliation);
    snapshot?.normalize(patch, options);
    const normalized = normalizeCommonPatch(patch);
    const changed = snapshot && normalizeCommonPatch(snapshot.changes(patch));
    const source = await openSource(filePath);
    try {
      if (snapshot && normalized.chapters && (await detectFormat(source)) === 'mp4') {
        const explicitFormat = options.mp4ChapterFormat !== undefined;
        if (explicitFormat && partialChapters) {
          throw new UnsupportedFeatureError(
            'Cannot convert chapters which were loaded in part: open the file with a higher maxChapterCount'
          );
        }
        normalized.chapters = snapshot.withoutLoadedEnds(normalized.chapters, explicitFormat);
      }
      const update = await buildUpdate(source, normalized, options, snapshot?.inflateLimit, changed);
      const result = await writeChunks(filePath, source, update.chunks, {
        atomic: options.atomic ?? true,
        stageToFile: update.stageToFile,
        backup: options.backup ?? false,
        dryRun: options.dryRun ?? false,
        beforeReplace: () => source.close()
      });
      if (!options.dryRun) {
        snapshot?.recordSave(normalized.movementIndex);
        // Record the chapters as submitted: ends left out for a Nero list remain part of the loaded model
        snapshot?.recordChapters(
          normalized.chapters === undefined ? undefined : submitted.chapters,
          options.replaceId3
        );
        snapshot?.recordCustomTags(normalized.customTags, options.replaceId3);
        snapshot?.recordUrls(normalized.urls, options.replaceId3);
        snapshot?.recordLyrics(
          patch.lyrics === undefined ? undefined : submitted.lyrics,
          options.replaceId3,
          options.stripFlacId3
        );
        snapshot?.recordWrittenLyrics(patch.lyrics, options.replaceId3, options.stripFlacId3);
        snapshot?.recordDate(input, submitted, normalized.date, dateReconciliation);
      }
      return { format: update.format, ...result, paddingBytes: update.paddingBytes };
    } finally {
      await source.close();
    }
  } finally {
    if (dateReconciliation) {
      snapshot?.untrackDateReconciliation(dateReconciliation);
    }
  }
}
