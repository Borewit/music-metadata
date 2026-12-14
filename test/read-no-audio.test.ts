import { fromBuffer } from 'strtok3';
import { assert, describe, expect, it } from 'vitest';
import * as mm from '../lib/index.js';

describe('Content which is not audio', () => {
  it.each([
    ['text', 'audio/mpeg', 'No MPEG audio frame found'],
    ['', 'audio/mpeg', 'No MPEG audio frame found'],
    ['this is not audio', 'audio/wav', 'Not a RIFF file'],
    ['', 'audio/wav', 'Not a RIFF file']
  ])('reports no audio for "%s" as %s', async (text, mimeType, message) => {
    const { format, quality } = await mm.parseBuffer(new TextEncoder().encode(text), mimeType);
    assert.strictEqual(format.hasAudio, false);
    assert.isUndefined(format.codec);
    assert.deepEqual(format.trackInfo, []);
    assert.deepEqual(quality.warnings, [{ message }]);
  });

  it('rejects when the header of a WAV file cannot be read', async () => {
    const tokenizer = fromBuffer(new Uint8Array(100), { fileInfo: { mimeType: 'audio/wav' } });
    const failure = new Error('Read failed');
    tokenizer.readBuffer = () => Promise.reject(failure);
    await expect(mm.parseFromTokenizer(tokenizer)).rejects.toBe(failure);
  });
});
