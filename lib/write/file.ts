import { isDeepStrictEqual } from 'node:util';
import { assertPatch, buildUpdate } from './core/shared.js';
import { openSource } from './core/source.js';
import type { CommonTags, TagPatch, WriteOptions, WriteResult } from './core/types.js';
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

export class FileTagSnapshot {
  private chapters: TagPatch['chapters'];
  private customTags: TagPatch['customTags'];
  private urls: TagPatch['urls'];
  private year: number | undefined;
  private date: string | undefined;
  private readonly pendingDateReconciliations = new Set<DateReconciliation>();
  private movementNumber: TagPatch['movementNumber'];
  private movementTotal: TagPatch['movementTotal'];

  constructor(common: CommonTags) {
    this.chapters = structuredClone(common.chapters);
    this.customTags = structuredClone(common.customTags);
    this.urls = structuredClone(common.urls);
    const { movementNumber, movementTotal } = common;
    this.year = common.year;
    this.date = common.date;
    this.movementNumber = movementNumber;
    this.movementTotal = movementTotal;
  }

  normalize(patch: TagPatch, replaced = false): void {
    // An unrelated metadata save must not regenerate chapters (or change their format).
    // A tag which is replaced holds only what is written: its chapters are kept by writing them.
    if (!replaced && isDeepStrictEqual(patch.chapters, this.chapters)) {
      delete patch.chapters;
    }
    // Custom tags which did not change keep their frames, unless the tag which holds them is replaced.
    if (!replaced && isDeepStrictEqual(patch.customTags, this.customTags)) {
      delete patch.customTags;
    }
    if (!replaced && isDeepStrictEqual(patch.urls, this.urls)) {
      delete patch.urls;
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
   * @param chapters Chapters which were written, undefined if these were left out
   * @param replaced The tag was replaced: what was left out, is no longer in the file
   */
  recordChapters(chapters: TagPatch['chapters'], replaced = false): void {
    if (chapters !== undefined || replaced) {
      this.chapters = structuredClone(chapters);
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
  // The options of this save: the caller may change its object while the save is pending.
  // Each option is read by name, as an options object can give its values through accessors.
  options = {
    replaceId3: options.replaceId3,
    stripFlacId3: options.stripFlacId3,
    padding: options.padding,
    atomic: options.atomic,
    backup: options.backup,
    dryRun: options.dryRun
  } satisfies Record<keyof WriteOptions, unknown>;
  const submitted = snapshot ? { ...input } : input;
  if (snapshot) {
    if (submitted.chapters !== undefined) {
      submitted.chapters = structuredClone(submitted.chapters);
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
    snapshot?.normalize(patch, options.replaceId3);
    const normalized = normalizeCommonPatch(patch);
    const source = await openSource(filePath);
    try {
      const update = await buildUpdate(source, normalized, options);
      const result = await writeChunks(filePath, source, update.chunks, {
        atomic: options.atomic ?? true,
        stageToFile: update.stageToFile,
        backup: options.backup ?? false,
        dryRun: options.dryRun ?? false,
        beforeReplace: () => source.close()
      });
      if (!options.dryRun) {
        snapshot?.recordSave(normalized.movementIndex);
        snapshot?.recordChapters(normalized.chapters, options.replaceId3);
        snapshot?.recordCustomTags(normalized.customTags, options.replaceId3);
        snapshot?.recordUrls(normalized.urls, options.replaceId3);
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
