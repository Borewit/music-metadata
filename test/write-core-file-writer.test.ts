import { createHash } from 'node:crypto';
import fs, { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseBuffer, updateFile, WriteError } from 'music-metadata';
import * as sources from '../lib/write/core/source.js';
import { makeFlac } from './helpers/flac.js';
import { riffChunk } from './helpers/wav.js';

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

  it('overwrites a hard-linked file when its path gives no device', async () => {
    const directory = await fs.mkdtemp(path.join(tmpdir(), 'hard-link-'));
    const target = path.join(directory, 'audio.mp3');
    const link = path.join(directory, 'link.mp3');
    await fs.writeFile(target, original);
    await fs.link(target, link);
    const stat = fs.stat.bind(fs);
    // On Windows, Node.js 22.12 to 22.16 and 24.0 to 24.1 give 0 as the device of a path
    vi.spyOn(fs, 'stat').mockImplementation(async (...args: Parameters<typeof fs.stat>) => {
      const result = await stat(...args);
      return Object.assign(result, { dev: typeof result.dev === 'bigint' ? 0n : 0 });
    });
    try {
      await updateFile(target, { title: 'Device' });

      expect((await parseBuffer(await fs.readFile(link))).common.title).toBe('Device');
      expect((await fs.readdir(directory)).sort()).toEqual(['audio.mp3', 'link.mp3']);
    } finally {
      vi.restoreAllMocks();
      await fs.rm(directory, { recursive: true });
    }
  });

  it('does not overwrite a file with the same inode on another device', async () => {
    const directory = await fs.mkdtemp(path.join(tmpdir(), 'hard-link-'));
    const target = path.join(directory, 'audio.mp3');
    const link = path.join(directory, 'link.mp3');
    await fs.writeFile(target, original);
    await fs.link(target, link);
    const stat = fs.stat.bind(fs);
    vi.spyOn(fs, 'stat').mockImplementation(async (...args: Parameters<typeof fs.stat>) => {
      const result = await stat(...args);
      return typeof result.dev === 'bigint' ? Object.assign(result, { dev: 1n }) : result;
    });
    try {
      await expect(updateFile(target, { title: 'Device' })).rejects.toBeInstanceOf(WriteError);
      expect(await fs.readFile(link)).toEqual(original);
      expect((await fs.readdir(directory)).sort()).toEqual(['audio.mp3', 'link.mp3']);
    } finally {
      vi.restoreAllMocks();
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

function pcmWave(): Buffer {
  const fmt = Buffer.alloc(16);
  fmt.writeUInt16LE(1);
  fmt.writeUInt16LE(1, 2);
  fmt.writeUInt32LE(8000, 4);
  fmt.writeUInt32LE(16000, 8);
  fmt.writeUInt16LE(2, 12);
  fmt.writeUInt16LE(16, 14);
  const body = Buffer.concat([
    Buffer.from('WAVE'),
    riffChunk('fmt ', fmt),
    riffChunk('JUNK', Buffer.from('unknown'), 127),
    riffChunk('data', Buffer.alloc(2 * 1024 * 1024, 42))
  ]);
  const header = Buffer.alloc(8);
  header.write('RIFF');
  header.writeUInt32LE(body.length, 4);
  return Buffer.concat([header, body, Buffer.from('outside-riff')]);
}

function rawPreservedRegions(data: Uint8Array, format: 'mp3' | 'flac' | 'wav'): Buffer[] {
  const buffer = Buffer.from(data);
  if (format === 'mp3') {
    const offset =
      buffer.subarray(0, 3).toString() === 'ID3' ? 10 + buffer.subarray(6, 10).reduce((n, b) => n * 128 + b, 0) : 0;
    return [buffer.subarray(offset)];
  }
  if (format === 'flac') {
    let offset = 4;
    const regions: Buffer[] = [];
    for (;;) {
      const type = buffer[offset]! & 127;
      const last = buffer[offset]! & 128;
      const length = buffer.readUIntBE(offset + 1, 3);
      if (![1, 4, 6].includes(type)) {
        regions.push(buffer.subarray(offset + 4, offset + 4 + length));
      }
      offset += 4 + length;
      if (last) {
        return [...regions, buffer.subarray(offset)];
      }
    }
  }
  const end = buffer.readUInt32LE(4) + 8;
  const regions: Buffer[] = [];
  for (let offset = 12; offset < end; ) {
    const length = buffer.readUInt32LE(offset + 4);
    const next = offset + 8 + length + (length % 2);
    if (
      buffer
        .subarray(offset, offset + 4)
        .toString()
        .toLowerCase() !== 'id3 '
    ) {
      regions.push(buffer.subarray(offset, next));
    }
    offset = next;
  }
  return [...regions, buffer.subarray(end)];
}

function preservedRegions(data: Uint8Array, format: 'mp3' | 'flac' | 'wav'): string[] {
  return rawPreservedRegions(data, format).map(
    region => `${region.length}:${createHash('sha256').update(region).digest('hex')}`
  );
}

function smallWave(): Buffer {
  const source = pcmWave();
  const dataOffset = source.indexOf(Buffer.from('data'));
  const body = Buffer.concat([source.subarray(8, dataOffset), riffChunk('data', Buffer.alloc(1600, 42))]);
  const header = Buffer.alloc(8);
  header.write('RIFF');
  header.writeUInt32LE(body.length, 4);
  return Buffer.concat([header, body]);
}

describe('Windows replacement ownership', () => {
  for (const format of ['mp3', 'flac', 'wav'] as const) {
    it(`closes every input before replacing a ${format} file`, async () => {
      const directory = await mkdtemp(path.join(tmpdir(), 'windows-replace-'));
      const target = path.join(directory, `audio.${format}`);
      const original =
        format === 'wav'
          ? smallWave()
          : format === 'flac'
            ? makeFlac()
            : Uint8Array.from([255, 251, 144, 196, ...new Uint8Array(413)]);
      await writeFile(target, original);
      const opened = new Set<sources.ByteSource>();
      const openSource = sources.openSource;
      const rename = fs.rename.bind(fs);
      const openSpy = vi.spyOn(sources, 'openSource').mockImplementation(async input => {
        const source = await openSource(input);
        opened.add(source);
        const close = source.close.bind(source);
        source.close = async () => {
          await close();
          opened.delete(source);
        };
        return source;
      });
      const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
        // Model Windows refusing replacement while the tokenizer owns an input handle.
        // The backup, which takes its place by a rename as well, is not an input.
        if (opened.size && !String(to).endsWith('.bak')) {
          throw Object.assign(new Error('Input still open'), { code: 'EPERM' });
        }
        await rename(from, to);
      });
      try {
        await updateFile(target, { title: 'Windows replacement' }, { backup: true });
        expect(renameSpy.mock.calls.map(([, to]) => path.basename(String(to)))).toEqual([
          `audio.${format}.bak`,
          `audio.${format}`
        ]);
        expect(opened.size).toBe(0);
        expect((await readFile(`${target}.bak`)).equals(Buffer.from(original))).toBe(true);
        expect(preservedRegions(await readFile(target), format)).toEqual(preservedRegions(original, format));
        expect((await parseBuffer(await readFile(target))).common.title).toBe('Windows replacement');
      } finally {
        openSpy.mockRestore();
        renameSpy.mockRestore();
        await rm(directory, { recursive: true, force: true });
      }
    });
  }
});
