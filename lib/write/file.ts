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
  private year: number | undefined;
  private date: string | undefined;
  private readonly pendingDateReconciliations = new Set<DateReconciliation>();
  private movementNumber: TagPatch['movementNumber'];
  private movementTotal: TagPatch['movementTotal'];

  constructor(common: CommonTags) {
    this.chapters = structuredClone(common.chapters);
    const { movementNumber, movementTotal } = common;
    this.year = common.year;
    this.date = common.date;
    this.movementNumber = movementNumber;
    this.movementTotal = movementTotal;
  }

  normalize(patch: TagPatch, options: WriteOptions = {}): void {
    // An unrelated metadata save must not regenerate chapters (or change their format).
    // An explicit representation selection does write the loaded chapter metadata.
    if (options.mp4ChapterFormat === undefined && isDeepStrictEqual(patch.chapters, this.chapters)) {
      delete patch.chapters;
    }
    // Without a selected representation the chapters are written as a Nero list, which stores no ends.
    // An end as it was loaded is not a request of the caller: leave it out, so it is not held against the Nero rule.
    // An end the caller changed, or any end with an explicitly selected representation, is still validated.
    const loaded = this.chapters;
    if (options.mp4ChapterFormat === undefined && Array.isArray(patch.chapters) && Array.isArray(loaded)) {
      // Matched by time, not by position: chapters may have been inserted or deleted
      const loadedTimes = new Set(loaded.map(chapter => `${chapter.start}/${chapter.timeScale}/${chapter.end}`));
      patch.chapters = patch.chapters.map(chapter => {
        if (
          typeof chapter !== 'object' ||
          chapter === null ||
          chapter.end === undefined ||
          !loadedTimes.has(`${chapter.start}/${chapter.timeScale}/${chapter.end}`)
        ) {
          return chapter;
        }
        const { end: _end, ...withoutEnd } = chapter;
        return withoutEnd;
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

  recordChapters(chapters: TagPatch['chapters']): void {
    if (chapters !== undefined) {
      this.chapters = structuredClone(chapters);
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
  const submitted = snapshot ? { ...input } : input;
  if (snapshot) {
    if (submitted.chapters !== undefined) {
      submitted.chapters = structuredClone(submitted.chapters);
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
  // The options as they are at submission: normalization and writing use the same chapter format
  options = { ...options };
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
        // Record the chapters as submitted: ends left out for a Nero list remain part of the loaded model
        snapshot?.recordChapters(normalized.chapters === undefined ? undefined : submitted.chapters);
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
