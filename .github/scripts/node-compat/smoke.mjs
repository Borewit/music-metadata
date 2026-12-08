// Parse every sample and update a file of each writable format, with the compiled library.
// Prints one line per file; CI compares the output of the oldest supported Node.js with that of a current one.
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseBuffer, parseFile, updateBuffer } from '../../../lib/index.js';

const samples = fileURLToPath(new URL('../../../test/samples', import.meta.url));
const audio = /\.(aac|aiff?|ape|avi|caf|dsf|dff|flac|m4a|m4b|mka|mkv|mp2|mp3|mp4|mpc|oga|ogg|opus|spx|wav|webm|wma|wmv|wv|ogv)$/i;

async function* walk(dir) {
  for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      yield* walk(file);
    } else if (audio.test(entry.name)) {
      yield file;
    }
  }
}

for await (const file of walk(samples)) {
  const name = path.relative(samples, file);
  try {
    const { format, common } = await parseFile(file, { duration: true });
    console.log(`read ${name}: ${format.container} ${format.duration} ${common.title}`);
  } catch (error) {
    console.log(`read ${name}: ${error.name} ${error.message}`);
  }
}

for (const name of ['mp3/id3v2.3.mp3', 'flac/acoustid-fingerprint.flac', 'ogg/audio.vorbis.ogg', 'mp4/aac-faststart.m4a', 'wav/alaw.wav']) {
  try {
    const output = await updateBuffer(await readFile(path.join(samples, name)), { title: 'Node.js' }, name.endsWith('.mp3') ? { replaceId3: true } : {});
    console.log(`write ${name}: ${(await parseBuffer(output, { path: name })).common.title}`);
  } catch (error) {
    console.log(`write ${name}: ${error.name} ${error.message}`);
  }
}
