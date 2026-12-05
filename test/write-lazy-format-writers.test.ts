import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const lib = path.join(import.meta.dirname, '..', 'lib');

/** Modules which build the update of one container format */
const formatWriters = [
  'write/apev2/apev2.ts',
  'write/asf/asf.ts',
  'write/flac/flac.ts',
  'write/id3v2/id3v2.ts',
  'write/mp4/mp4.ts',
  'write/ogg/ogg.ts',
  'write/wav/wav.ts'
];

/** Relative modules a source file loads with an import or export statement, ignoring those used as a type only */
function staticImports(file: string): string[] {
  const source = fs.readFileSync(file, 'utf8');
  const imports: string[] = [];
  for (const [, clause, specifier] of source.matchAll(
    /^(?:import|export)\s+(?!type\b)([^'";]*?)\s*from\s+['"](\.[^'"]+)['"]/gm
  )) {
    const named = /^\{([^}]*)\}$/.exec(clause.trim());
    const typesOnly = named?.[1]
      .split(',')
      .map(name => name.trim())
      .filter(name => name.length > 0)
      .every(name => name.startsWith('type '));
    if (!typesOnly) {
      imports.push(path.resolve(path.dirname(file), specifier.replace(/\.js$/, '.ts')));
    }
  }
  return imports;
}

/** Modules loaded with the given module, before anything is written */
function loadedWith(entry: string): Set<string> {
  const loaded = new Set<string>();
  const pending = [path.join(lib, entry)];
  while (pending.length > 0) {
    const file = pending.pop() as string;
    if (!loaded.has(file)) {
      loaded.add(file);
      pending.push(...staticImports(file));
    }
  }
  return new Set([...loaded].map(file => path.relative(lib, file).split(path.sep).join('/')));
}

describe('format writers', () => {
  it.each(['core.ts', 'index.ts', 'write/browser.ts', 'write/index.ts'])(
    'are not loaded with %s, but when their format is first written',
    entry => {
      const loaded = loadedWith(entry);
      // The entry point does load the shared dispatch, which loads the writers on demand
      expect(loaded.has('write/core/shared.ts')).toBe(true);
      expect(formatWriters.filter(writer => loaded.has(writer))).toEqual([]);
    }
  );

  it('are loaded by the shared dispatch on demand', () => {
    const dispatch = fs.readFileSync(path.join(lib, 'write/core/shared.ts'), 'utf8');
    for (const writer of formatWriters) {
      expect(fs.existsSync(path.join(lib, writer))).toBe(true);
      const specifier = `../${writer.slice('write/'.length).replace(/\.ts$/, '.js')}`;
      expect(dispatch).toContain(`import('${specifier}')`);
    }
  });
});
