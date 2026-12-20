import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { InvalidFileError, parseBuffer, updateBuffer, updateFile, WriteError } from 'music-metadata';
import { fromBlob, fromBuffer, fromFile } from 'strtok3';
import { describe, expect, it, vi } from 'vitest';
import { updateBuffer as updateBrowserBuffer } from '../lib/core.js';
import { writeBuffer } from '../lib/write/core/chunks.js';
import * as browserSources from '../lib/write/core/source.browser.js';
import * as sources from '../lib/write/core/source.js';
import { type ByteSource, TokenizerSource } from '../lib/write/core/source.shared.js';

const original = Buffer.from([255, 251, 144, 196, ...new Uint8Array(413)]);

function mockDestinationOwnership(target: string, ownership: { uid?: number; gid?: number; mode?: number }) {
  const stat = fs.stat.bind(fs);
  vi.spyOn(fs, 'stat').mockImplementation(async (...args) => {
    const result = await stat(...args);
    return args[0] === target ? Object.assign(result, ownership) : result;
  });
}

// Real files and real partial writes: only the selected operation is substituted.
describe('atomic write failure safety', () => {
  for (const failure of [
    'read',
    'write',
    'zero write',
    'sync',
    'staged stat',
    'close',
    'chmod',
    'chown',
    'backup',
    'backup ENOENT',
    'release',
    'rename'
  ] as const) {
    it(`preserves the destination and releases resources after ${failure} fails`, async () => {
      const directory = await fs.mkdtemp(path.join(tmpdir(), 'atomic-failure-'));
      const target = path.join(directory, 'audio.mp3');
      await fs.writeFile(target, original);
      const injected = Object.assign(new Error(`Injected ${failure}`), {
        code: failure === 'backup ENOENT' ? 'ENOENT' : 'EIO'
      });
      const live = new Set<unknown>();
      const openSource = sources.openSource;
      const open = fs.open.bind(fs);
      let readCalls = 0;
      let writes = 0;
      let caught: unknown;
      vi.spyOn(sources, 'openSource').mockImplementation(async input => {
        const source = await openSource(input);
        live.add(source);
        const read = source.read.bind(source);
        const close = source.close.bind(source);
        source.read = async (offset, length) => {
          // Parsing happens before staging; fail only the payload read.
          readCalls++;
          if (failure === 'read' && length === original.length) {
            throw injected;
          }
          return read(offset, length);
        };
        source.close = async () => {
          await close();
          live.delete(source);
          if (failure === 'release') {
            throw injected;
          }
        };
        return source;
      });
      vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
        if (failure.startsWith('backup') && path.basename(String(args[0])).startsWith('.audio.mp3.bak.')) {
          throw injected;
        }
        const handle = await open(...args);
        live.add(handle);
        const write = handle.write.bind(handle);
        const close = handle.close.bind(handle);
        vi.spyOn(handle, 'write').mockImplementation((async (buffer: Uint8Array, offset: number, length: number) => {
          writes++;
          if (writes === 1) {
            return write(buffer, offset, Math.min(7, length));
          }
          if (failure === 'write') {
            throw injected;
          }
          if (failure === 'zero write') {
            return { bytesWritten: 0, buffer };
          }
          return write(buffer, offset, length);
        }) as typeof handle.write);
        if (failure === 'sync') {
          vi.spyOn(handle, 'sync').mockRejectedValue(injected);
        }
        if (failure === 'staged stat' && args[1] === 'wx') {
          vi.spyOn(handle, 'stat').mockRejectedValue(injected);
        }
        let handleCloses = 0;
        vi.spyOn(handle, 'close').mockImplementation(async () => {
          // Fail the first close of the staged file, not the close of the write access check of the destination
          if (failure === 'close' && args[1] === 'wx' && ++handleCloses === 1) {
            throw injected;
          }
          await close();
          live.delete(handle);
        });
        return handle;
      });
      if (failure === 'chown') {
        const { uid } = await fs.stat(target);
        mockDestinationOwnership(await fs.realpath(target), { uid: uid + 1 });
        vi.spyOn(fs, 'chown').mockRejectedValue(injected);
      }
      if (failure === 'chmod') {
        // Differ from the staged mode on every platform, so chmod is required.
        const { mode } = await fs.stat(target);
        mockDestinationOwnership(await fs.realpath(target), { mode: (mode & ~0o7777) | 0o644 });
        vi.spyOn(fs, 'chmod').mockRejectedValue(injected);
      }
      const fsRename = fs.rename.bind(fs);
      const rename = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
        // The backup takes its place by a rename as well
        if (failure === 'rename' && !String(to).endsWith('.bak')) {
          throw injected;
        }
        return fsRename(from, to);
      });
      try {
        try {
          await updateFile(target, { title: 'Replacement title' }, { backup: true });
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(Error);
        if (failure !== 'release') {
          expect(caught).toBeInstanceOf(WriteError);
        }
        if (failure !== 'release' && failure !== 'zero write') {
          expect((caught as Error).cause).toBe(injected);
        }
        expect(await fs.readFile(target)).toEqual(original);
        expect(live.size).toBe(0);
        expect((await fs.readdir(directory)).filter(name => name.endsWith('.tmp'))).toEqual([]);
        expect(readCalls).toBeGreaterThan(0);
        if (failure !== 'read') {
          expect(writes).toBeGreaterThan(1);
        }
        const renamed = rename.mock.calls.map(([, to]) => path.basename(String(to)));
        if (failure === 'rename' || failure === 'release') {
          expect(renamed).toEqual(failure === 'rename' ? ['audio.mp3.bak', 'audio.mp3'] : ['audio.mp3.bak']);
          expect(await fs.readFile(`${target}.bak`)).toEqual(original);
        } else {
          // A backup which failed is not left behind in part
          expect(renamed).toEqual([]);
          expect(await fs.readdir(directory)).toEqual(['audio.mp3']);
        }
      } finally {
        vi.restoreAllMocks();
        await fs.rm(directory, { recursive: true, force: true });
      }
    });
  }

  it.each(['matching', 'uid', 'gid', 'uid and gid'] as const)(
    'only changes staged ownership when needed: %s',
    async difference => {
      const directory = await fs.mkdtemp(path.join(tmpdir(), 'atomic-ownership-check-'));
      const target = path.join(directory, 'audio.mp3');
      await fs.writeFile(target, original);
      const { uid, gid } = await fs.stat(target);
      const wanted = {
        uid: uid + (difference.includes('uid') ? 1 : 0),
        gid: gid + (difference.includes('gid') ? 1 : 0)
      };
      mockDestinationOwnership(await fs.realpath(target), wanted);
      const chown = vi.spyOn(fs, 'chown').mockResolvedValue(undefined);
      try {
        await updateFile(target, { title: 'Ownership check' });
        expect(chown).toHaveBeenCalledTimes(difference === 'matching' ? 0 : 1);
        if (difference !== 'matching') {
          expect(chown).toHaveBeenCalledWith(expect.any(String), wanted.uid, wanted.gid);
        }
        const output = await fs.readFile(target);
        expect((await parseBuffer(output)).common.title).toBe('Ownership check');
        expect(output.subarray(-original.length)).toEqual(original);
        expect(await fs.readdir(directory)).toEqual(['audio.mp3']);
      } finally {
        vi.restoreAllMocks();
        await fs.rm(directory, { recursive: true, force: true });
      }
    }
  );

  it.each([
    { field: 'uid', mode: 0o600 },
    { field: 'gid', mode: 0o640 },
    { field: 'gid', mode: 0o644 }
  ] as const)(
    'keeps the original file when denied chown cannot safely restore $field at mode $mode',
    async ({ field, mode }) => {
      const directory = await fs.mkdtemp(path.join(tmpdir(), 'atomic-ownership-denied-'));
      const target = path.join(directory, 'audio.mp3');
      try {
        await fs.writeFile(target, original);
        const before = await fs.stat(target);
        mockDestinationOwnership(await fs.realpath(target), {
          [field]: before[field] + 1,
          mode: (before.mode & ~0o7777) | mode
        });
        const denied = Object.assign(new Error('Ownership denied'), { code: 'EPERM' });
        const chown = vi.spyOn(fs, 'chown').mockRejectedValue(denied);

        await expect(updateFile(target, { title: 'Denied ownership' }, { backup: true })).rejects.toMatchObject({
          cause: denied
        });
        expect(chown).toHaveBeenCalledTimes(1);
        vi.restoreAllMocks();
        expect(await fs.readFile(target)).toEqual(original);
        const after = await fs.stat(target);
        expect({ ino: after.ino, uid: after.uid, gid: after.gid, mode: after.mode }).toEqual({
          ino: before.ino,
          uid: before.uid,
          gid: before.gid,
          mode: before.mode
        });
        expect(await fs.readdir(directory)).toEqual(['audio.mp3']);
      } finally {
        vi.restoreAllMocks();
        await fs.rm(directory, { recursive: true, force: true });
      }
    }
  );

  it.each(['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'])(
    'commits with the staged ownership when chown reports %s',
    async code => {
      const directory = await fs.mkdtemp(path.join(tmpdir(), 'atomic-ownership-'));
      const target = path.join(directory, 'audio.mp3');
      await fs.writeFile(target, original);
      await fs.chmod(target, 0o600);
      const { gid, mode } = await fs.stat(target);
      mockDestinationOwnership(await fs.realpath(target), { gid: gid + 1, mode: (mode & ~0o7777) | 0o600 });
      const chown = vi
        .spyOn(fs, 'chown')
        .mockRejectedValue(Object.assign(new Error('Ownership unavailable'), { code }));
      try {
        await updateFile(target, { title: 'Shared folder' }, { backup: true });
        expect(chown).toHaveBeenCalledTimes(1);
        const output = await fs.readFile(target);
        expect(output.subarray(-original.length)).toEqual(original);
        expect((await parseBuffer(output)).common.title).toBe('Shared folder');
        vi.restoreAllMocks();
        expect((await fs.stat(target)).mode & 0o7777).toBe(mode & 0o7777);
        expect(await fs.readFile(`${target}.bak`)).toEqual(original);
        expect((await fs.readdir(directory)).sort()).toEqual(['audio.mp3', 'audio.mp3.bak']);
      } finally {
        vi.restoreAllMocks();
        await fs.rm(directory, { recursive: true, force: true });
      }
    }
  );

  it('commits without chmod when the staged file already has the original mode', async () => {
    const directory = await fs.mkdtemp(path.join(tmpdir(), 'atomic-mode-'));
    const target = path.join(directory, 'audio.mp3');
    await fs.writeFile(target, original);
    // The staged file is created with the owner bits of the original only.
    await fs.chmod(target, 0o600);
    const { mode } = await fs.stat(target);
    // Volumes without permissions, such as exFAT and FAT, refuse chmod by a process other than the owner set at
    // mount time.
    const chmod = vi.spyOn(fs, 'chmod').mockRejectedValue(Object.assign(new Error('Not permitted'), { code: 'EPERM' }));
    try {
      await updateFile(target, { title: 'Fixed mode' });
      expect(chmod).not.toHaveBeenCalled();
      const output = await fs.readFile(target);
      expect(output.subarray(-original.length)).toEqual(original);
      expect((await parseBuffer(output)).common.title).toBe('Fixed mode');
      vi.restoreAllMocks();
      expect((await fs.stat(target)).mode & 0o7777).toBe(mode & 0o7777);
      expect(await fs.readdir(directory)).toEqual(['audio.mp3']);
    } finally {
      vi.restoreAllMocks();
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it.each([true, false])('keeps a backup without setting a mode it already has (atomic=%s)', async atomic => {
    const directory = await fs.mkdtemp(path.join(tmpdir(), 'backup-mode-'));
    const target = path.join(directory, 'audio.mp3');
    await fs.writeFile(target, original);
    await fs.chmod(target, 0o600);
    const { mode } = await fs.stat(target);
    // Volumes without permissions, such as exFAT and FAT, refuse to set a mode, which fs.copyFile always does.
    const denied = Object.assign(new Error('Not permitted'), { code: 'EPERM' });
    const open = fs.open.bind(fs);
    vi.spyOn(fs, 'copyFile').mockRejectedValue(denied);
    vi.spyOn(fs, 'chmod').mockRejectedValue(denied);
    vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args);
      vi.spyOn(handle, 'chmod').mockRejectedValue(denied);
      return handle;
    });
    try {
      await updateFile(target, { title: 'With backup' }, { atomic, backup: true });
      vi.restoreAllMocks();
      expect((await parseBuffer(await fs.readFile(target))).common.title).toBe('With backup');
      expect(await fs.readFile(`${target}.bak`)).toEqual(original);
      expect((await fs.stat(`${target}.bak`)).mode & 0o7777).toBe(mode & 0o7777);
      expect((await fs.readdir(directory)).sort()).toEqual(['audio.mp3', 'audio.mp3.bak']);
    } finally {
      vi.restoreAllMocks();
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  // Windows has no mode other than read-only
  it.skipIf(process.platform === 'win32')('gives an existing backup the mode of the original', async () => {
    const directory = await fs.mkdtemp(path.join(tmpdir(), 'backup-mode-existing-'));
    const target = path.join(directory, 'audio.mp3');
    try {
      await fs.writeFile(target, original);
      await fs.chmod(target, 0o640);
      await fs.writeFile(`${target}.bak`, 'older backup', { mode: 0o600 });
      await updateFile(target, { title: 'With backup' }, { backup: true });
      expect(await fs.readFile(`${target}.bak`)).toEqual(original);
      expect((await fs.stat(`${target}.bak`)).mode & 0o7777).toBe(0o640);
      expect((await fs.stat(target)).mode & 0o7777).toBe(0o640);
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it.each([true, false])('replaces a backup which is a link to the original (atomic=%s)', async atomic => {
    const directory = await fs.mkdtemp(path.join(tmpdir(), 'backup-link-'));
    const target = path.join(directory, 'audio.mp3');
    try {
      await fs.writeFile(target, original);
      await fs.link(target, `${target}.bak`);
      await updateFile(target, { title: 'Linked' }, { atomic, backup: true });
      expect((await parseBuffer(await fs.readFile(target))).common.title).toBe('Linked');
      // A write in place would have changed a link as well
      expect(await fs.readFile(`${target}.bak`)).toEqual(original);
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  // Creating a symbolic link needs a privilege on Windows
  describe.each(['symbolic link', 'hard link'] as const)('a backup which is a %s to another file', link => {
    it.skipIf(link === 'symbolic link' && process.platform === 'win32').each([true, false])(
      'is replaced, leaving the other file as it is (atomic=%s)',
      async atomic => {
        const directory = await fs.mkdtemp(path.join(tmpdir(), 'backup-other-link-'));
        const target = path.join(directory, 'audio.mp3');
        const other = path.join(directory, 'other.txt');
        try {
          await fs.writeFile(target, original);
          await fs.writeFile(other, 'other file');
          await (link === 'hard link' ? fs.link(other, `${target}.bak`) : fs.symlink(other, `${target}.bak`));
          await updateFile(target, { title: 'Linked' }, { atomic, backup: true });
          expect((await parseBuffer(await fs.readFile(target))).common.title).toBe('Linked');
          expect(await fs.readFile(other, 'utf8')).toBe('other file');
          const backup = await fs.lstat(`${target}.bak`);
          expect(backup.isFile()).toBe(true);
          expect(backup.nlink).toBe(1);
          expect(await fs.readFile(`${target}.bak`)).toEqual(original);
          expect((await fs.readdir(directory)).sort()).toEqual(['audio.mp3', 'audio.mp3.bak', 'other.txt']);
        } finally {
          await fs.rm(directory, { recursive: true, force: true });
        }
      }
    );
  });

  it('keeps the original file when chmod is denied and the staged mode differs', async () => {
    const directory = await fs.mkdtemp(path.join(tmpdir(), 'atomic-mode-denied-'));
    const target = path.join(directory, 'audio.mp3');
    try {
      await fs.writeFile(target, original);
      const before = await fs.stat(target);
      mockDestinationOwnership(await fs.realpath(target), { mode: (before.mode & ~0o7777) | 0o644 });
      const denied = Object.assign(new Error('Not permitted'), { code: 'EPERM' });
      const chmod = vi.spyOn(fs, 'chmod').mockRejectedValue(denied);

      const error = await updateFile(target, { title: 'Denied mode' }).catch(caught => caught);
      expect(error).toBeInstanceOf(WriteError);
      expect(error.cause).toBe(denied);
      expect(chmod).toHaveBeenCalledTimes(1);
      vi.restoreAllMocks();
      expect(await fs.readFile(target)).toEqual(original);
      expect((await fs.stat(target)).mode).toBe(before.mode);
      expect(await fs.readdir(directory)).toEqual(['audio.mp3']);
    } finally {
      vi.restoreAllMocks();
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  // A privileged process may write any file, as it may with a write in place
  it.skipIf(process.getuid?.() === 0)('refuses to replace a file which is not writable', async () => {
    const directory = await fs.mkdtemp(path.join(tmpdir(), 'atomic-read-only-'));
    const target = path.join(directory, 'audio.mp3');
    await fs.writeFile(target, original);
    await fs.chmod(target, 0o444);
    const { mode } = await fs.stat(target);
    try {
      await expect(updateFile(target, { title: 'Read-only' })).rejects.toBeInstanceOf(WriteError);
      expect(await fs.readFile(target)).toEqual(original);
      expect((await fs.stat(target)).mode).toBe(mode);
      expect(await fs.readdir(directory)).toEqual(['audio.mp3']);
    } finally {
      await fs.chmod(target, 0o644);
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('commits without a backup when only the backup source stat reports ENOENT', async () => {
    const directory = await fs.mkdtemp(path.join(tmpdir(), 'atomic-backup-stat-'));
    const inputPath = path.join(directory, 'audio.mp3');
    await fs.writeFile(inputPath, original);
    // Match the writer's resolved path (Windows expands short temp-directory names).
    const target = await fs.realpath(inputPath);
    const stat = fs.stat.bind(fs);
    let destinationStats = 0;
    vi.spyOn(fs, 'stat').mockImplementation(async (...args) => {
      // The stats of the destination: its links, its mode and owner, and the source of the backup
      if (args[0] === target && ++destinationStats === 3) {
        throw Object.assign(new Error('Backup source disappeared'), { code: 'ENOENT' });
      }
      return stat(...args);
    });
    try {
      await updateFile(target, { title: 'No backup available' }, { backup: true });
      expect(destinationStats).toBe(3);
      expect(await fs.readdir(directory)).toEqual(['audio.mp3']);
      const result = await fs.readFile(target);
      expect(result.includes(Buffer.from('No backup available'))).toBe(true);
      expect(result.subarray(-original.length)).toEqual(original);
      expect(await fs.readdir(directory)).toEqual(['audio.mp3']);
    } finally {
      vi.restoreAllMocks();
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('preserves the destination when a non-atomic backup copy fails', async () => {
    const directory = await fs.mkdtemp(path.join(tmpdir(), 'non-atomic-backup-'));
    const inputPath = path.join(directory, 'audio.mp3');
    await fs.writeFile(inputPath, original);
    // Match the writer's resolved path (Windows expands short temp-directory names).
    const target = await fs.realpath(inputPath);
    const injected = Object.assign(new Error('Backup copy failed'), { code: 'ENOENT' });
    const fsOpen = fs.open.bind(fs);
    await fs.writeFile(`${target}.bak`, 'older backup');
    const staged = (file: unknown) => path.basename(String(file)).startsWith('.audio.mp3.bak.');
    const open = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      if (staged(args[0])) {
        throw injected;
      }
      return fsOpen(...args);
    });
    try {
      const error = await updateFile(target, { title: 'Replacement' }, { atomic: false, backup: true }).catch(
        caught => caught
      );
      expect(error).toBeInstanceOf(WriteError);
      expect(error.cause).toBe(injected);
      expect(open.mock.calls.some(([file]) => staged(file))).toBe(true);
      expect(open).not.toHaveBeenCalledWith(target, 'r+');
      expect(await fs.readFile(target)).toEqual(original);
      // The backup which was there is kept as it is
      expect(await fs.readFile(`${target}.bak`, 'utf8')).toBe('older backup');
      expect((await fs.readdir(directory)).sort()).toEqual(['audio.mp3', 'audio.mp3.bak']);
    } finally {
      vi.restoreAllMocks();
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it.each([
    { options: {}, name: 'by default' },
    { options: { backup: true }, name: 'with a backup' },
    { options: { atomic: false }, name: 'without atomic replacement' }
  ])('keeps the hard links of a file $name', async ({ options }) => {
    const directory = await fs.mkdtemp(path.join(tmpdir(), 'hard-link-'));
    const target = path.join(directory, 'audio.mp3');
    const link = path.join(directory, 'link.mp3');
    try {
      await fs.writeFile(target, original);
      await fs.link(target, link);
      const before = await fs.stat(target, { bigint: true });

      const dryRun = await updateFile(target, { title: 'Linked' }, { ...options, dryRun: true });
      expect(dryRun.atomic).toBe(false);
      const result = await updateFile(target, { title: 'Linked' }, options);

      expect(result.atomic).toBe(false);
      const after = await fs.stat(target, { bigint: true });
      expect(after.ino).toBe(before.ino);
      expect(after.nlink).toBe(2n);
      expect(await fs.readFile(link)).toEqual(await fs.readFile(target));
      expect((await parseBuffer(await fs.readFile(link))).common.title).toBe('Linked');
      if ('backup' in options) {
        expect(await fs.readFile(`${target}.bak`)).toEqual(original);
      }
      expect((await fs.readdir(directory)).filter(name => name.endsWith('.tmp'))).toEqual([]);
    } finally {
      await fs.rm(directory, { recursive: true });
    }
  });

  it('does not write a hard-linked file of which the links cannot be read', async () => {
    const directory = await fs.mkdtemp(path.join(tmpdir(), 'hard-link-'));
    const target = path.join(directory, 'audio.mp3');
    const link = path.join(directory, 'link.mp3');
    await fs.writeFile(target, original);
    await fs.link(target, link);
    const stat = fs.stat.bind(fs);
    let destinationStats = 0;
    vi.spyOn(fs, 'stat').mockImplementation(async (...args: Parameters<typeof fs.stat>) => {
      if (args[0] === target && ++destinationStats === 1) {
        throw Object.assign(new Error('Injected stat'), { code: 'EIO' });
      }
      return stat(...args);
    });
    try {
      await expect(updateFile(target, { title: 'Unknown links' })).rejects.toBeInstanceOf(WriteError);
      expect(await fs.readFile(target)).toEqual(original);
      expect(await fs.readFile(link)).toEqual(original);
      expect((await stat(target)).nlink).toBe(2);
    } finally {
      vi.restoreAllMocks();
      await fs.rm(directory, { recursive: true });
    }
  });

  it('leaves a file which took the place of a hard-linked file while it was written', async () => {
    const directory = await fs.mkdtemp(path.join(tmpdir(), 'hard-link-'));
    const target = path.join(directory, 'audio.mp3');
    const link = path.join(directory, 'link.mp3');
    const unrelated = Buffer.from('unrelated');
    await fs.writeFile(target, original);
    await fs.link(target, link);
    const open = fs.open.bind(fs);
    vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const handle = await open(...args);
      if (String(args[0]).endsWith('.tmp') && args[1] === 'wx') {
        // The output is being staged: another file takes the place of the destination
        await fs.unlink(target);
        await fs.writeFile(target, unrelated);
      }
      return handle;
    });
    try {
      await expect(updateFile(target, { title: 'Replaced' })).rejects.toBeInstanceOf(WriteError);
      expect(await fs.readFile(target)).toEqual(unrelated);
      expect(await fs.readFile(link)).toEqual(original);
      expect((await fs.readdir(directory)).sort()).toEqual(['audio.mp3', 'link.mp3']);
    } finally {
      vi.restoreAllMocks();
      await fs.rm(directory, { recursive: true });
    }
  });

  it('keeps the staged file when overwriting a hard-linked file fails', async () => {
    const directory = await fs.mkdtemp(path.join(tmpdir(), 'hard-link-'));
    const target = await fs.realpath(directory).then(resolved => path.join(resolved, 'audio.mp3'));
    await fs.writeFile(target, original);
    await fs.link(target, path.join(path.dirname(target), 'link.mp3'));
    const open = fs.open.bind(fs);
    vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const handle = await open(...args);
      if (args[0] === target && typeof args[1] === 'number') {
        // The overwrite of the destination, which is opened with numeric flags
        handle.write = (async () => {
          throw Object.assign(new Error('Injected write'), { code: 'ENOSPC' });
        }) as typeof handle.write;
      }
      return handle;
    });
    try {
      const error = await updateFile(target, { title: 'Staged' }).catch(caught => caught);
      vi.restoreAllMocks();
      expect(error).toBeInstanceOf(WriteError);
      const [staged] = (await fs.readdir(path.dirname(target))).filter(name => name.endsWith('.tmp'));
      expect(error.message).toContain(staged);
      expect((await parseBuffer(await fs.readFile(path.join(path.dirname(target), staged)))).common.title).toBe(
        'Staged'
      );
    } finally {
      vi.restoreAllMocks();
      await fs.rm(directory, { recursive: true });
    }
  });

  it('renames a file without other hard links into place', async () => {
    const directory = await fs.mkdtemp(path.join(tmpdir(), 'hard-link-'));
    const target = path.join(directory, 'audio.mp3');
    try {
      await fs.writeFile(target, original);
      const before = await fs.stat(target, { bigint: true });

      const result = await updateFile(target, { title: 'Single' });

      expect(result.atomic).toBe(true);
      // The inode number of a replaced file is not compared: a file system may reuse it
      expect(before.nlink).toBe(1n);
    } finally {
      await fs.rm(directory, { recursive: true });
    }
  });

  it('retries partial writes and commits the complete staged file', async () => {
    const directory = await fs.mkdtemp(path.join(tmpdir(), 'atomic-partial-'));
    const target = path.join(directory, 'audio.mp3');
    await fs.writeFile(target, original);
    const open = fs.open.bind(fs);
    let writes = 0;
    vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args);
      const write = handle.write.bind(handle);
      vi.spyOn(handle, 'write').mockImplementation((async (buffer: Uint8Array, offset: number, length: number) => {
        writes++;
        return write(buffer, offset, Math.min(7, length));
      }) as typeof handle.write);
      return handle;
    });
    try {
      await updateFile(target, { title: 'Complete title' }, { backup: true });
      expect(writes).toBeGreaterThan(2);
      const result = await fs.readFile(target);
      expect(result.subarray(-original.length)).toEqual(original);
      expect(result.includes(Buffer.from('Complete title'))).toBe(true);
      expect(await fs.readFile(`${target}.bak`)).toEqual(original);
      expect((await fs.readdir(directory)).sort()).toEqual(['audio.mp3', 'audio.mp3.bak']);
    } finally {
      vi.restoreAllMocks();
      await fs.rm(directory, { recursive: true, force: true });
    }
  });
});

// Delay lazy payload reads so early finally/close is observable even for buffers.
describe('buffer source lifetime', () => {
  for (const [platform, update, module] of [
    ['Node', updateBuffer, browserSources],
    ['browser', updateBrowserBuffer, browserSources]
  ] as const) {
    it.each([false, true])(`${platform} closes only after assembly settles (failure=%s)`, async fail => {
      const open = module.openSource;
      let closed = false;
      let closes = 0;
      const failure = new Error('Payload read failed');
      const spy = vi.spyOn(module, 'openSource').mockImplementation(async input => {
        const source = await open(input as Uint8Array);
        const read = source.read.bind(source);
        const close = source.close.bind(source);
        source.read = async (offset, length) => {
          if (offset === 0 && length === original.length) {
            await new Promise(resolve => setTimeout(resolve, 0));
            expect(closed).toBe(false);
            if (fail) {
              throw failure;
            }
          }
          return read(offset, length);
        };
        source.close = async () => {
          closed = true;
          closes++;
          await close();
        };
        return source;
      });
      try {
        const result = update(original, { title: 'Lifetime' });
        if (fail) {
          await expect(result).rejects.toBe(failure);
        } else {
          expect((await result).length).toBeGreaterThan(original.length);
        }
        expect(closed).toBe(true);
        expect(closes).toBe(1);
      } finally {
        spy.mockRestore();
      }
    });
  }
});

describe('shared byte plumbing', () => {
  it('rejects invalid patches consistently before opening a source', async () => {
    for (const update of [updateBuffer, updateBrowserBuffer]) {
      await expect(update(original, null)).rejects.toThrow('patch must be an object');
    }
  });

  describe.each([
    ['Node', updateBuffer],
    ['browser', updateBrowserBuffer]
  ] as const)('%s buffer input', (_platform, update) => {
    const module = browserSources;
    const message = 'data must be a Uint8Array or a Blob';
    // A string is not accepted as input in memory: it is the path of a file elsewhere
    it.each([
      ['a string', 'audio.mp3'],
      ['a number', 5],
      ['null', null],
      ['undefined', undefined],
      ['an array', [255, 251, 144, 196]],
      ['an ArrayBuffer', new ArrayBuffer(8)],
      ['another typed array', new Uint16Array(8)],
      ['an object with a size only', { size: 8 }]
    ])('rejects %s without opening a source', async (_label, data) => {
      const open = vi.spyOn(module, 'openSource');
      try {
        // biome-ignore lint/suspicious/noExplicitAny: deliberately invalid input
        const result = update(data as any, { title: 'Title' });
        await expect(result).rejects.toThrow(TypeError);
        await expect(result).rejects.toThrow(message);
        const opened = await Promise.allSettled(open.mock.results.map(call => call.value));
        expect(opened.every(call => call.status === 'rejected')).toBe(true);
      } finally {
        open.mockRestore();
      }
    });

    it('validates the patch before the input', async () => {
      // biome-ignore lint/suspicious/noExplicitAny: deliberately invalid input
      await expect(update('audio.mp3' as any, null as any)).rejects.toThrow('patch must be an object');
    });

    it('accepts a Buffer and a Uint8Array of another realm', async () => {
      const foreign = runInNewContext('new Uint8Array(length)', { length: original.length }) as Uint8Array;
      foreign.set(original);
      expect(foreign instanceof Uint8Array).toBe(false);
      const expected = await update(Uint8Array.from(original), { title: 'Title' });
      expect(await update(Buffer.from(original), { title: 'Title' })).toEqual(expected);
      expect(await update(foreign, { title: 'Title' })).toEqual(expected);
    });

    it('accepts a Blob, and an object exposing the size and slice of a Blob', async () => {
      const blob = new Blob([original]);
      const foreign = { size: blob.size, type: blob.type, slice: blob.slice.bind(blob) } as unknown as Blob;
      const expected = await update(Uint8Array.from(original), { title: 'Title' });
      expect(await update(blob, { title: 'Title' })).toEqual(expected);
      expect(await update(foreign, { title: 'Title' })).toEqual(expected);
    });
  });

  it('keeps internal buffer dry runs from reading source ranges', async () => {
    const source = new TokenizerSource(fromBuffer(original));
    const read = vi.spyOn(source, 'read');
    try {
      const output = await writeBuffer([Uint8Array.of(1), { source, offset: 0, length: 3 }], { dryRun: true });
      expect(output).toEqual(new Uint8Array(4));
      expect(read).not.toHaveBeenCalled();
    } finally {
      await source.close();
    }
  });

  describe('source ranges of a buffer write', () => {
    const data = Uint8Array.from({ length: 64 }, (_, index) => index + 1);
    const plan = (source: ByteSource) => [
      Uint8Array.of(200, 201),
      { source, offset: 8, length: 16 },
      Uint8Array.of(202),
      { source, offset: 40, length: 24 },
      { source, offset: 0, length: 0 }
    ];
    const expected = Uint8Array.of(200, 201, ...data.subarray(8, 24), 202, ...data.subarray(40, 64));

    it.each([
      ['buffer', async () => fromBuffer(Uint8Array.from(data))],
      ['Blob', async () => fromBlob(new Blob([Uint8Array.from(data)]))],
      [
        'file',
        async () => {
          const directory = await fs.mkdtemp(path.join(tmpdir(), 'source-into-'));
          const target = path.join(directory, 'data.bin');
          await fs.writeFile(target, data);
          const tokenizer = await fromFile(target);
          const close = tokenizer.close.bind(tokenizer);
          tokenizer.close = async () => {
            await close();
            await fs.rm(directory, { recursive: true, force: true });
          };
          return tokenizer;
        }
      ]
    ])('reads the ranges of a %s source into the output, without a buffer of their own', async (_kind, open) => {
      const source = new TokenizerSource(await open());
      const readBuffer = vi.spyOn(source.tokenizer, 'readBuffer');
      try {
        const output = await writeBuffer(plan(source));
        expect(output).toEqual(expected);
        expect(readBuffer).toHaveBeenCalledTimes(2);
        const targets = readBuffer.mock.calls.map(([target]) => target);
        expect(targets.every(target => target.buffer === output.buffer)).toBe(true);
        expect(targets.map(target => [target.byteOffset - output.byteOffset, target.length])).toEqual([
          [2, 16],
          [19, 24]
        ]);
      } finally {
        readBuffer.mockRestore();
        await source.close();
      }
    });

    it('returns output which shares no memory with a buffer source', async () => {
      const input = Uint8Array.from(data);
      const source = new TokenizerSource(fromBuffer(input));
      try {
        const output = await writeBuffer(plan(source));
        expect(output.buffer).not.toBe(input.buffer);
        output.fill(0);
        expect(input).toEqual(data);
      } finally {
        await source.close();
      }
    });

    it('copies the bytes of a source which does not read into the output', async () => {
      const source: ByteSource = {
        tokenizer: fromBuffer(data),
        size: data.length,
        read: async (offset, length) => data.subarray(offset, offset + length),
        close: async () => {
          /* Nothing to release */
        }
      };
      const output = await writeBuffer(plan(source));
      expect(output).toEqual(expected);
      expect(output.buffer).not.toBe(data.buffer);
    });

    it('rejects a source range which is read incompletely', async () => {
      const source: ByteSource = {
        tokenizer: fromBuffer(data),
        size: data.length,
        read: async (offset, length) => data.subarray(offset, offset + length - 1),
        close: async () => {
          /* Nothing to release */
        }
      };
      await expect(writeBuffer(plan(source))).rejects.toThrow('Unexpected end of file');
    });

    it('reads into the start of a target, and rejects a target which is too small', async () => {
      const source = new TokenizerSource(fromBuffer(Uint8Array.from(data)));
      try {
        const target = new Uint8Array(8);
        const bytes = await source.read(4, 6, target);
        expect(bytes.buffer).toBe(target.buffer);
        expect(bytes).toEqual(data.subarray(4, 10));
        expect(target).toEqual(Uint8Array.of(...data.subarray(4, 10), 0, 0));
        expect((await source.read(4, 0, target)).length).toBe(0);
        await expect(source.read(0, 9, target)).rejects.toThrow(RangeError);
      } finally {
        await source.close();
      }
    });
  });

  it('rejects invalid and unavailable ranges without reading the tokenizer', async () => {
    const source = new TokenizerSource(fromBuffer(original));
    const read = vi.spyOn(source.tokenizer, 'readBuffer');
    try {
      for (const [offset, length] of [
        [-1, 1],
        [0, -1],
        [0.5, 1],
        [0, Number.MAX_SAFE_INTEGER + 1]
      ]) {
        await expect(source.read(offset, length)).rejects.toThrow('Invalid read range');
      }
      await expect(source.read(original.length, 1)).rejects.toThrow('Unexpected end of file');
      expect(await source.read(original.length, 0)).toEqual(new Uint8Array(0));
      expect(read).not.toHaveBeenCalled();
    } finally {
      await source.close();
    }
  });

  it('delegates fragmented file reads to one tokenizer request per source range', async () => {
    const input = await fs.readFile(new URL('./samples/wav/cest_id3-before-data.wav', import.meta.url));
    const directory = await fs.mkdtemp(path.join(tmpdir(), 'source-partial-'));
    const target = path.join(directory, 'audio.wav');
    await fs.writeFile(target, input);
    const open = fs.open.bind(fs);
    let reads = 0;
    vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args);
      const read = handle.read.bind(handle);
      vi.spyOn(handle, 'read').mockImplementation((async (
        buffer: Uint8Array,
        offset: number,
        length: number,
        position: number
      ) => {
        reads++;
        return read(buffer, offset, Math.min(3, length), position);
      }) as typeof handle.read);
      return handle;
    });
    let source: TokenizerSource | undefined;
    try {
      source = new TokenizerSource(await fromFile(target));
      const read = vi.spyOn(source.tokenizer, 'readBuffer');
      expect(await source.read(7, 19)).toEqual(new Uint8Array(input.subarray(7, 26)));
      expect(source.tokenizer.position).toBe(26);
      expect(read).toHaveBeenCalledTimes(1);
      expect(await source.read(2, 3)).toEqual(new Uint8Array(input.subarray(2, 5)));
      expect(source.tokenizer.position).toBe(5);
      expect(read).toHaveBeenCalledTimes(2);
      expect(reads).toBe(8);
      expect(await fs.readFile(target)).toEqual(input);
    } finally {
      await source?.close();
      vi.restoreAllMocks();
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  for (const available of [0, 5]) {
    it(`rejects physical EOF with ${available} bytes available despite the declared file size`, async () => {
      const input = await fs.readFile(new URL('./samples/wav/cest_id3-before-data.wav', import.meta.url));
      const directory = await fs.mkdtemp(path.join(tmpdir(), 'source-truncated-'));
      const target = path.join(directory, 'audio.wav');
      await fs.writeFile(target, input);
      const source = await sources.openSource(target);
      const offset = input.length - 15;
      try {
        await fs.truncate(target, offset + available);
        expect(source.size).toBe(input.length);
        const reading = source.read(offset, 15);
        await expect(reading).rejects.toThrow(InvalidFileError);
        await expect(reading).rejects.toThrow(`Unexpected end of file while reading at offset ${offset + available}`);
        expect(source.tokenizer.position).toBe(offset + available);
      } finally {
        await source.close();
        await fs.rm(directory, { recursive: true, force: true });
      }
    });
  }

  for (const sample of [
    'mp3/discogs-album-artists-v24-primary-first.mp3',
    'aac/short-final-frame.aac',
    'flac/date-precedence-year.flac',
    'wav/pcm16-fact.wav',
    'mp4/aac-faststart.m4a',
    'ogg/generated-vorbis.ogg',
    'ogg/generated-opus.opus',
    'ape/monkeysaudio-date.ape',
    'wavpack/unknown-count-multichannel.wv',
    'mpc/bach-goldberg-variatians-05.sv8.mpc'
  ]) {
    for (const atomic of [true, false]) {
      it(`writes ${sample} with fragmented filesystem reads, atomic=${atomic}`, async () => {
        const input = await fs.readFile(new URL(`./samples/${sample}`, import.meta.url));
        const patch = { title: 'Fragmented read update' };
        const expected = await updateBuffer(input, patch);
        const directory = await fs.mkdtemp(path.join(tmpdir(), 'write-partial-read-'));
        const target = path.join(directory, path.basename(sample));
        await fs.writeFile(target, input);
        const open = fs.open.bind(fs);
        const live = new Set<Awaited<ReturnType<typeof fs.open>>>();
        let reads = 0;
        vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
          const handle = await open(...args);
          live.add(handle);
          const read = handle.read.bind(handle);
          const close = handle.close.bind(handle);
          vi.spyOn(handle, 'read').mockImplementation((async (
            buffer: Uint8Array,
            offset: number,
            length: number,
            position: number
          ) => {
            reads++;
            return read(buffer, offset, Math.min(sample.endsWith('.ape') ? 127 : 3, length), position);
          }) as typeof handle.read);
          vi.spyOn(handle, 'close').mockImplementation(async () => {
            await close();
            live.delete(handle);
          });
          return handle;
        });
        try {
          const result = await updateFile(target, patch, { atomic });
          const output = await fs.readFile(target);
          expect(output).toEqual(Buffer.from(expected));
          expect((await parseBuffer(output)).common.title).toBe(patch.title);
          expect(result.bytesWritten).toBe(output.length);
          expect(result.atomic).toBe(atomic);
          expect(reads).toBeGreaterThan(1);
          expect(live.size).toBe(0);
          expect(await fs.readdir(directory)).toEqual([path.basename(target)]);
          expect(input).toEqual(await fs.readFile(new URL(`./samples/${sample}`, import.meta.url)));
        } finally {
          vi.restoreAllMocks();
          await fs.rm(directory, { recursive: true, force: true });
        }
      });
    }
  }

  it('rejects a tokenizer that ends before its declared range', async () => {
    const source = new TokenizerSource(fromBuffer(original));
    vi.spyOn(source.tokenizer, 'readBuffer').mockResolvedValue(0);
    try {
      await expect(source.read(0, 1)).rejects.toThrow('Unexpected end of file while reading');
    } finally {
      await source.close();
    }
  });
});
