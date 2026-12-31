import { resolve } from 'node:path';
import { getMaxMemoryAllocation } from '../common/Allocation.js';
import type { InflateBudget } from '../common/Inflate.js';
import { parseFile } from '../parseFile.js';
import type { IAudioMetadata, IOptions, IPrivateOptions } from '../type.js';
import type { WriteOptions, WriteResult } from './core/types.js';
import { FileTagSnapshot, writeFileTags } from './file.js';

/** A local audio file and its parsed metadata. Edit metadata.common before saving. */
export class MediaFile {
  private readonly snapshot: FileTagSnapshot;
  private pendingSave: Promise<void> = Promise.resolve();

  private constructor(
    private readonly filePath: string,
    public readonly metadata: IAudioMetadata,
    framesSkipped: boolean,
    inflateLimit: number
  ) {
    this.snapshot = new FileTagSnapshot(
      metadata.common,
      metadata.native,
      metadata.format.container,
      // The warning that chapters are omitted, can be omitted itself
      metadata.quality.warnings.some(({ message }) =>
        /^(Chapter count exceeds the \d+ chapter limit|Warning limit of \d+ exceeded, further warnings are omitted)$/.test(
          message
        )
      ),
      framesSkipped,
      inflateLimit
    );
  }

  static async open(filePath: string, options: IOptions = {}): Promise<MediaFile> {
    const path = resolve(filePath);
    const maxMemoryAllocation = getMaxMemoryAllocation(options);
    // Tells whether frames were skipped, also when the warning on it is omitted
    const inflateBudget: InflateBudget = { left: maxMemoryAllocation };
    // The options which `parseFile` uses itself are read by name, as an object can give these through accessors
    const parseOptions: IPrivateOptions = {
      ...options,
      maxMemoryAllocation,
      signal: options.signal,
      // All tags of the file are to be edited, also those at its end
      includePostHeaders: options.includePostHeaders ?? true,
      inflateBudget
    };
    const metadata = await parseFile(path, parseOptions);
    return new MediaFile(path, metadata, !!inflateBudget.exceeded, maxMemoryAllocation);
  }

  /** Apply the current common tags as a patch, in save-call order. */
  save(options?: WriteOptions): Promise<WriteResult> {
    const result = writeFileTags(this.filePath, this.metadata.common, options, this.snapshot, this.pendingSave);
    // A failed save must not prevent later submissions from being written.
    this.pendingSave = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }
}
