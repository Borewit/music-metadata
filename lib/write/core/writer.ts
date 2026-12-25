import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { WriteChunk } from './chunks.js';
import { WriteError } from './errors.js';
import type { ByteSource } from './source.shared.js';

export type { WriteChunk } from './chunks.js';

const COPY_CHUNK_SIZE = 1024 * 1024;

export interface AtomicWriteOptions {
  atomic: boolean;
  backup: boolean;
  dryRun: boolean;
  /** Stage source ranges on disk even when replacement is non-atomic. */
  stageToFile?: boolean;
  /** Release caller-owned input handles after disk staging, before replacement. */
  beforeReplace?: () => Promise<void>;
}

export interface AtomicWriteResult {
  bytesWritten: number;
  atomic: boolean;
}

/**
 * Write chunks to `filePath`.
 *
 * The default path writes to a temporary file in the same directory, flushes
 * it, and renames it over the destination. The source ranges are read lazily,
 * so large audio payloads are copied in chunks rather than loaded into memory.
 * A file with more than one hard link is overwritten with the temporary file instead, so each link keeps the content.
 */
export async function writeChunks(
  filePath: string,
  source: ByteSource,
  chunks: readonly WriteChunk[],
  options: AtomicWriteOptions
): Promise<AtomicWriteResult> {
  const totalBytes = chunks.reduce((sum, chunk) => sum + chunk.length, 0);

  if (totalBytes === source.size && (await matchesSource(source, chunks))) {
    return { bytesWritten: 0, atomic: false };
  }

  // Renaming a new file into place would leave the other hard links of the file with the old content:
  // such a file is overwritten, staged on disk as its content is not held in memory by default.
  let destination: Awaited<ReturnType<typeof statFile>>;
  try {
    destination = await statFile(filePath);
  } catch (error) {
    throw toWriteError(filePath, error);
  }
  const replace = options.atomic && destination.nlink <= 1n;

  if (options.dryRun) {
    return { bytesWritten: totalBytes, atomic: replace };
  }

  // Resolve links before replacing a directory entry.
  filePath = await fs.realpath(filePath);
  if (!options.atomic && !options.stageToFile) {
    // Stage before opening the destination: source ranges may reference it.
    const parts: Uint8Array[] = [];
    for (const chunk of chunks) {
      parts.push(chunk instanceof Uint8Array ? chunk : await chunk.source.read(chunk.offset, chunk.length));
    }
    try {
      if (options.backup) {
        await backupFile(filePath);
      }
      const target = await fs.open(filePath, 'r+');
      try {
        for (const part of parts) {
          await writeAll(target, part);
        }
        await target.truncate(totalBytes);
        await target.sync();
      } finally {
        await target.close();
      }
    } catch (error) {
      throw toWriteError(filePath, error);
    }
    return { bytesWritten: totalBytes, atomic: false };
  }

  const temporaryPath = stagedPath(filePath);

  let mode: number | undefined;
  let uid: number | undefined;
  let gid: number | undefined;
  try {
    const stat = await fs.stat(filePath);
    mode = stat.mode;
    uid = stat.uid;
    gid = stat.gid;
  } catch {
    // Destination does not exist yet; use the process default.
  }

  const overwrite: OverwriteGuard = { dev: destination.dev, ino: destination.ino };
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    // Renaming over a file needs write access to its directory only: fail as writing the file itself would.
    // Opening it for writing, without truncating it, also applies an access list, which fs.access ignores on Windows.
    const opened = await fs.open(filePath, 'r+');
    try {
      // On Windows, some versions of Node.js give no device for a path, only for a handle
      if (overwrite.dev === 0n) {
        overwrite.dev = (await opened.stat({ bigint: true })).dev;
      }
    } finally {
      await opened.close();
    }
    // Keep staged data private until the ownership check has passed.
    handle = await fs.open(temporaryPath, 'wx', mode === undefined ? 0o666 : mode & 0o600);
    for (const chunk of chunks) {
      if (chunk instanceof Uint8Array) {
        await writeAll(handle, chunk);
        continue;
      }
      let remaining = chunk.length;
      let offset = chunk.offset;
      while (remaining > 0) {
        const length = Math.min(remaining, COPY_CHUNK_SIZE);
        const data = await chunk.source.read(offset, length);
        await writeAll(handle, data);
        offset += data.length;
        remaining -= data.length;
      }
    }
    await handle.sync();
    const staged = await handle.stat();
    await handle.close();
    handle = undefined;

    // Shared folders and NAS mounts may allow writing but not changing ownership.
    // Group mode bits can represent an ACL mask. Require that mask and other access to be clear.
    if (uid !== undefined && gid !== undefined && (staged.uid !== uid || staged.gid !== gid)) {
      try {
        await fs.chown(temporaryPath, uid, gid);
      } catch (error) {
        const savedMode = mode ?? 0;
        const hasGroupOrOtherAccess = (savedMode & 0o2077) !== 0;
        if (
          staged.uid !== uid ||
          hasGroupOrOtherAccess ||
          !['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].some(code => isErrorCode(error, code))
        ) {
          throw error;
        }
      }
    }

    // Apply the saved mode after ownership changes so its permission bits
    // remain intact.
    // Volumes without permissions, such as exFAT and FAT, refuse chmod by a process other than the owner set at
    // mount time, even when the mode does not change.
    if (mode !== undefined && (staged.mode & 0o7777) !== (mode & 0o7777)) {
      await fs.chmod(temporaryPath, mode & 0o7777);
    }

    if (options.backup) {
      await backupFile(filePath);
    }

    // Release inputs before replacing or overwriting the staged destination.
    await options.beforeReplace?.();
    if (replace) {
      await fs.rename(temporaryPath, filePath);
    } else {
      await copyContents(temporaryPath, filePath, undefined, overwrite);
      // The destination is complete: a staged file which cannot be removed does not fail the write
      await fs.unlink(temporaryPath).catch(() => undefined);
    }

    return { bytesWritten: totalBytes, atomic: replace };
  } catch (error) {
    if (handle !== undefined) {
      await handle.close().catch(() => undefined);
    }
    if (overwrite.started) {
      // The destination is overwritten in part: the staged file is the only complete copy of the new content
      throw new WriteError(`Failed to write '${filePath}': its new content is kept in '${temporaryPath}'`, {
        cause: error
      });
    }
    await fs.unlink(temporaryPath).catch(() => undefined);
    throw toWriteError(filePath, error);
  }
}

/** The path of a temporary file next to the given file */
function stagedPath(filePath: string): string {
  // Keep the staged name within common 255-byte name limits.
  const baseName = Buffer.from(path.basename(filePath))
    .subarray(0, 160)
    .toString('utf8')
    .replace(/\uFFFD+$/, '');
  return path.join(
    path.dirname(filePath),
    `.${baseName}.${process.pid}.${Date.now().toString(36)}.${Math.random().toString(36).slice(2, 8)}.tmp`
  );
}

/** The file to overwrite; another file at its path is left as it is */
interface OverwriteGuard {
  dev: bigint;
  ino: bigint;
  /** Set once the content of the file is changed */
  started?: boolean;
}

/** The links and the identity of a file */
function statFile(filePath: string) {
  return fs.stat(filePath, { bigint: true });
}

function toWriteError(filePath: string, error: unknown): WriteError {
  return error instanceof WriteError ? error : new WriteError(`Failed to write '${filePath}'`, { cause: error });
}

async function matchesSource(source: ByteSource, chunks: readonly WriteChunk[]): Promise<boolean> {
  let offset = 0;
  for (const chunk of chunks) {
    // An unchanged source range is already at its output position, including the usual audio payload.
    if (chunk instanceof Uint8Array || chunk.source !== source || chunk.offset !== offset) {
      for (let start = 0; start < chunk.length; start += COPY_CHUNK_SIZE) {
        const length = Math.min(COPY_CHUNK_SIZE, chunk.length - start);
        const planned =
          chunk instanceof Uint8Array
            ? chunk.subarray(start, start + length)
            : await chunk.source.read(chunk.offset + start, length);
        if (Buffer.compare(planned, await source.read(offset + start, length)) !== 0) {
          return false;
        }
      }
    }
    offset += chunk.length;
  }
  return true;
}

async function backupFile(filePath: string): Promise<void> {
  let stat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    stat = await fs.stat(filePath);
  } catch (error) {
    if (isErrorCode(error, 'ENOENT')) {
      return;
    }
    throw error;
  }
  if (stat.isFile()) {
    // Once a source exists, every copy failure must prevent replacement.
    // The copy takes the place of an existing backup: written into it, a link would pass the content on to the
    // file it refers to.
    const backupPath = `${filePath}.bak`;
    const temporaryPath = stagedPath(backupPath);
    try {
      await copyContents(filePath, temporaryPath, stat.mode & 0o7777);
      await fs.rename(temporaryPath, backupPath);
    } catch (error) {
      await fs.unlink(temporaryPath).catch(() => undefined);
      throw error;
    }
  }
}

/**
 * Copy the content of a file, and give the copy the given mode.
 * fs.copyFile always sets the mode of the copy, which volumes without permissions, such as exFAT and FAT, refuse
 * from a process other than the owner set at mount time.
 * @param expected - The file to overwrite; another file at its path is left as it is
 */
async function copyContents(from: string, to: string, mode?: number, expected?: OverwriteGuard): Promise<void> {
  const source = await fs.open(from, 'r');
  try {
    // Without blocking: a pipe which took the place of the file would wait for a reader.
    // A file to overwrite is not created: it is gone when another process removed it.
    // Any other copy is a new file: an existing file or link at its path is not written to.
    const create = expected ? 0 : fsConstants.O_CREAT | fsConstants.O_EXCL;
    const target = await fs.open(to, fsConstants.O_WRONLY | create | (fsConstants.O_NONBLOCK ?? 0), mode);
    try {
      const targetStat = await target.stat({ bigint: true });
      if (expected && (targetStat.dev !== expected.dev || targetStat.ino !== expected.ino)) {
        // Another file took the place of the file to overwrite: leave it as it is
        throw new WriteError(`'${to}' was replaced while it was written`);
      }
      // The mode given on opening applies to a new file only, and less the umask.
      // Set it before copying, so that an existing copy with a wider mode does not expose the content.
      if (mode !== undefined && (Number(targetStat.mode) & 0o7777) !== mode) {
        await target.chmod(mode);
      }
      if (expected) {
        expected.started = true;
        await target.truncate(0);
      }
      const buffer = new Uint8Array(COPY_CHUNK_SIZE);
      for (;;) {
        const { bytesRead } = await source.read(buffer, 0, buffer.length);
        if (bytesRead === 0) {
          break;
        }
        await writeAll(target, buffer.subarray(0, bytesRead));
      }
      await target.sync();
    } finally {
      await target.close();
    }
  } finally {
    await source.close();
  }
}

async function writeAll(handle: Awaited<ReturnType<typeof fs.open>>, data: Uint8Array): Promise<void> {
  let offset = 0;
  while (offset < data.length) {
    const result = await handle.write(data, offset, data.length - offset);
    if (result.bytesWritten === 0) {
      throw new WriteError('Failed to write chunk: zero bytes written');
    }
    offset += result.bytesWritten;
  }
}

function isErrorCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}
