import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { assert } from 'vitest';
import { parseBuffer, TrackType } from '../lib/index.js';
import { samplePath } from './helpers/util.js';

// Replicate the duration contract used by OpenClaw's Matrix media integration:
// https://github.com/openclaw/openclaw/blob/6e298fbd79e0d4896b438555434eeccb90de4f2e/extensions/matrix/src/matrix/send/media.test.ts
// Fixtures contain 441 packets/frames at 44,100 Hz, with an odd-sized JUNK
// chunk before COMM. IMA4 packets contain 64 decoded frames per channel.
// OpenClaw currently corrects Apple packet counts in its application adapter;
// assert the expected duration directly here so that workaround is unnecessary.
describe('OpenClaw integration: Matrix media duration', () => {
  for (const { name, durationMs, channels } of [
    { name: 'ima4-mono', durationMs: 640, channels: 1 },
    { name: 'ima4-stereo', durationMs: 640, channels: 2 },
    { name: 'ima4-decoded-frames', durationMs: 640, channels: 1 },
    { name: 'alaw', durationMs: 10, channels: 1 },
    { name: 'ulaw', durationMs: 10, channels: 1 },
    { name: 'ima4-malformed-packets', durationMs: 10, channels: 1 }
  ]) {
    it(`resolves ${name} to ${durationMs} ms`, async () => {
      const fileName = `openclaw-${name}.aifc`;
      const buffer = await readFile(path.join(samplePath, 'aiff', fileName));
      // Keep the public API, hints and options identical to resolveMediaDurationMs.
      const { format, common } = await parseBuffer(
        buffer,
        { mimeType: 'audio/aiff', size: buffer.byteLength, path: fileName },
        { duration: true, skipCovers: true }
      );
      assert.strictEqual(format.container, 'AIFF-C');
      assert.strictEqual(format.sampleRate, 44100);
      assert.strictEqual(format.numberOfChannels, channels);
      assert.strictEqual(common.title, `OpenClaw duration regression: ${name}`);
      assert.isNumber(format.duration);
      assert.isTrue(Number.isFinite(format.duration));
      assert.strictEqual(Math.max(0, Math.round(format.duration! * 1000)), durationMs);
    });
  }
});

// Timing fixture from OpenClaw's Matrix send integration test:
// https://github.com/openclaw/openclaw/blob/2e4b2fe92921559886f22afbbe6da34abadf2d50/extensions/matrix/src/matrix/send.test.ts
function makeAacTimingFixture(mediaTicks: number, edits: readonly (number | undefined)[]): Buffer {
  const timescale = 48_000;
  function words(...values: number[]): Buffer {
    const buffer = Buffer.alloc(values.length * 4);
    values.forEach((value, index) => {
      buffer.writeUInt32BE(value, index * 4);
    });
    return buffer;
  }

  function box(type: string, ...parts: Buffer[]): Buffer {
    const payload = Buffer.concat(parts);
    return Buffer.concat([words(payload.length + 8), Buffer.from(type), payload]);
  }

  const movieTicks = Math.max(...edits.map(ticks => ticks ?? mediaTicks));
  const mvhd = box('mvhd', words(0, 0, 0, timescale, movieTicks), Buffer.alloc(80));
  const tracks = edits.map((ticks, index) => {
    const tkhd = box('tkhd', words(3, 0, 0, index + 1, 0, ticks ?? mediaTicks), Buffer.alloc(60));
    const edts = ticks === undefined ? Buffer.alloc(0) : box('edts', box('elst', words(0, 1, ticks, 448, 0x00010000)));
    const mdhd = box('mdhd', words(0, 0, 0, timescale, mediaTicks, 0));
    const hdlr = box('hdlr', words(0, 0), Buffer.from('soun'), Buffer.alloc(13));
    const mp4a = box('mp4a', words(0, 1, 0, 0, 0x00010010, 0, timescale * 65536));
    const stbl = box('stbl', box('stsd', words(0, 1), mp4a));
    return box('trak', tkhd, edts, box('mdia', mdhd, hdlr, box('minf', stbl)));
  });
  return Buffer.concat([box('ftyp', Buffer.from('isom'), words(0), Buffer.from('isom')), box('moov', mvhd, ...tracks)]);
}

describe('OpenClaw integration: Matrix MP4 AAC duration', () => {
  it.each([
    { name: 'edited AAC', mediaTicks: 26_624, edits: [24_000], durationMs: 555, containerDurationMs: 500 },
    {
      name: 'two edited AAC tracks',
      mediaTicks: 26_624,
      edits: [24_000, 25_200],
      durationMs: 555,
      containerDurationMs: 525
    },
    { name: 'unedited AAC', mediaTicks: 14_336, edits: [undefined], durationMs: 299, containerDurationMs: 299 }
  ])(
    'reports track and presentation durations for $name',
    async ({ mediaTicks, edits, durationMs, containerDurationMs }) => {
      const buffer = makeAacTimingFixture(mediaTicks, edits);
      const { format } = await parseBuffer(
        buffer,
        { mimeType: 'audio/mp4', size: buffer.byteLength, path: 'clip.m4a' },
        { duration: true, skipCovers: true }
      );
      assert.strictEqual(format.codec, 'MPEG-4/AAC');
      assert.lengthOf(format.trackInfo, edits.length);
      assert.strictEqual(Math.round((format.containerDuration ?? Number.NaN) * 1000), containerDurationMs);
      assert.strictEqual(Math.round((format.duration ?? Number.NaN) * 1000), durationMs);
    }
  );
});

function makeEbmlTimingFixture(docType: string): Buffer {
  function element(id: string, ...parts: Buffer[]): Buffer {
    const payload = Buffer.concat(parts);
    // All elements in this fixture fit in a one-byte EBML size.
    assert.isBelow(payload.length, 127);
    return Buffer.concat([Buffer.from(id, 'hex'), Buffer.of(0x80 | payload.length), payload]);
  }

  function track(number: number, type: TrackType, codec: string): Buffer {
    return element(
      'ae',
      element('d7', Buffer.of(number)),
      element('83', Buffer.of(type)),
      element('86', Buffer.from(codec))
    );
  }

  function blockGroup(trackNumber: number, durationMs: number): Buffer {
    const block = Buffer.of(0x80 | trackNumber, 0, 0, 0, 0);
    return element('a0', element('a1', block), element('9b', Buffer.of(durationMs)));
  }

  const header = element('1a45dfa3', element('4282', Buffer.from(docType)));
  const tracks = element('1654ae6b', track(1, TrackType.audio, 'A_OPUS'), track(2, TrackType.video, 'V_VP9'));
  // Omit Segment Duration so the parser derives both timelines from the blocks.
  const cluster = element('1f43b675', element('e7', Buffer.of(0)), blockGroup(1, 40), blockGroup(2, 100));
  return Buffer.concat([header, element('18538067', tracks, cluster)]);
}

describe('OpenClaw integration: Matrix EBML duration', () => {
  it.each([
    { docType: 'matroska', mimeType: 'video/x-matroska', fileName: 'clip.mkv' },
    { docType: 'webm', mimeType: 'video/webm', fileName: 'clip.webm' }
  ])('reports separate audio and presentation durations for $docType', async ({ docType, mimeType, fileName }) => {
    const buffer = makeEbmlTimingFixture(docType);
    const { format } = await parseBuffer(
      buffer,
      { mimeType, size: buffer.byteLength, path: fileName },
      { duration: true, skipCovers: true }
    );
    assert.strictEqual(format.container, `EBML/${docType}`);
    assert.strictEqual(format.duration, 0.04);
    assert.strictEqual(format.containerDuration, 0.1);
  });
});
