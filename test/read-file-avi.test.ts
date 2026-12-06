import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { assert, describe, expect, it } from 'vitest';
import * as mm from '../lib/index.js';
import { ParserFactory } from '../lib/ParserFactory.js';
import { samplePath } from './helpers/util.js';

const { TrackType } = mm;
const aviSamples = path.join(samplePath, 'avi');

/** Offset of the data of the first chunk with the given ID */
function findChunk(file: Uint8Array, id: string): number {
  const offset = Buffer.from(file).indexOf(id, 0, 'latin1');
  assert.isAtLeast(offset, 0, `chunk ${id}`);
  return offset + 8;
}

describe('Parse RIFF/AVI format', () => {
  it('reads the video and audio stream of an AVI file', async () => {
    const { format, common } = await mm.parseFile(path.join(aviSamples, 'video-audio.avi'));

    assert.strictEqual(format.container, 'AVI');
    assert.isTrue(format.hasVideo);
    assert.isTrue(format.hasAudio);
    assert.deepEqual(format.trackInfo, [
      {
        id: 0,
        type: TrackType.video,
        codecId: 'FMP4',
        codecName: 'FMP4',
        duration: 2.1,
        video: { frameRate: 10, pixelWidth: 32, pixelHeight: 24 }
      },
      {
        id: 1,
        type: TrackType.audio,
        codecId: '0x0055',
        codecName: 'MPEGLAYER3',
        lossless: false,
        bitrate: 32000,
        duration: (79 * 32) / 1225,
        audio: { samplingFrequency: 22050, channels: 1 }
      }
    ]);
    assert.strictEqual(format.containerDuration, 2.1);
    // The format describes the audio stream
    assert.strictEqual(format.codec, 'MPEGLAYER3');
    assert.strictEqual(format.sampleRate, 22050);
    assert.strictEqual(format.numberOfChannels, 1);
    assert.strictEqual(format.bitrate, 32000);
    assert.approximately(format.duration as number, 2.0637, 0.0001);

    assert.deepEqual(format.tagTypes, ['exif']);
    assert.strictEqual(common.title, 'AVI title');
    assert.strictEqual(common.artist, 'AVI artist');
  });

  it('reads a video-only AVI file', async () => {
    const { format } = await mm.parseFile(path.join(aviSamples, 'video-only.avi'));

    assert.isTrue(format.hasVideo);
    assert.isFalse(format.hasAudio);
    assert.strictEqual(format.trackInfo.length, 1);
    assert.strictEqual(format.trackInfo[0].codecId, 'MJPG');
    assert.strictEqual(format.trackInfo[0].video?.frameRate, 25);
    assert.strictEqual(format.duration, 1.2);
    assert.strictEqual(format.containerDuration, 1.2);
  });

  it('reads an audio-only AVI file', async () => {
    const { format } = await mm.parseFile(path.join(aviSamples, 'audio-only.avi'));

    assert.isFalse(format.hasVideo);
    assert.isTrue(format.hasAudio);
    assert.strictEqual(format.codec, 'PCM');
    assert.isTrue(format.lossless);
    assert.strictEqual(format.bitsPerSample, 16);
    assert.strictEqual(format.sampleRate, 8000);
    assert.strictEqual(format.duration, 1.5);
  });

  it('detects AVI by its signature, MIME type and extension', async () => {
    const file = await readFile(path.join(aviSamples, 'video-only.avi'));

    for (const mimeType of [undefined, 'video/vnd.avi', 'video/x-msvideo', 'video/avi']) {
      const { format } = await mm.parseBuffer(file, mimeType);
      assert.strictEqual(format.container, 'AVI', `MIME type ${mimeType}`);
    }
    const { format } = await mm.parseStream(Readable.from([file], { objectMode: false }), { path: 'video.avi' });
    assert.strictEqual(format.container, 'AVI');
    assert.strictEqual(format.duration, 1.2);
  });

  it('selects the RIFF parser by the AVI extension and MIME types', () => {
    const factory = new ParserFactory();
    assert.strictEqual(factory.findLoaderForExtension('video.AVI')?.parserType, 'riff');
    for (const mimeType of ['video/vnd.avi', 'video/avi', 'video/x-avi', 'video/msvideo', 'video/x-msvideo']) {
      assert.strictEqual(factory.findLoaderForContentType(mimeType)?.parserType, 'riff', mimeType);
    }
    assert.isUndefined(factory.findLoaderForContentType('video/mpeg'));
  });

  it('reads the name of a stream', async () => {
    const file = await readFile(path.join(aviSamples, 'video-only.avi'));
    // Use the padding of the stream list for the stream name
    const padding = file.indexOf('JUNK', findChunk(file, 'strf'), 'latin1');
    file.write('strn', padding, 'latin1');
    file.write('Main video\0', padding + 8, 'latin1');

    const { format } = await mm.parseBuffer(file);
    assert.strictEqual(format.trackInfo[0].name, 'Main video');
  });

  it('ignores a stream with a truncated stream header', async () => {
    const file = await readFile(path.join(aviSamples, 'video-audio.avi'));
    const streamHeader = findChunk(file, 'strh');
    // Move the remainder of the stream header to a padding chunk
    file.writeUInt32LE(24, streamHeader - 4);
    file.write('JUNK', streamHeader + 24, 'latin1');
    file.writeUInt32LE(24, streamHeader + 28);

    const { format } = await mm.parseBuffer(file);
    assert.deepEqual(
      format.trackInfo.map(track => [track.id, track.type]),
      [[1, TrackType.audio]]
    );
  });

  it('omits a video codec which is not a FourCC', async () => {
    const file = await readFile(path.join(aviSamples, 'video-only.avi'));
    // BI_RGB: uncompressed video
    file.writeUInt32LE(0, findChunk(file, 'strf') + 16);

    const { format } = await mm.parseBuffer(file);
    assert.notProperty(format.trackInfo[0], 'codecId');
    assert.strictEqual(format.trackInfo[0].video?.pixelWidth, 32);
  });

  it('rejects a truncated CSET chunk', async () => {
    const file = await readFile(path.join(aviSamples, 'video-audio.avi'));
    const padding = file.indexOf('JUNK', findChunk(file, 'INAM'), 'latin1');
    file.write('CSET', padding, 'latin1');
    file.writeUInt32LE(4, padding + 4);

    await expect(mm.parseBuffer(file)).rejects.toThrow('CSET chunk must contain at least 8 bytes');
  });

  it('uses the OpenDML frame count for a file of more than one RIFF chunk', async () => {
    const file = await readFile(path.join(aviSamples, 'video-only.avi'));
    // Shorten the stream to the frames of the first RIFF chunk
    const streamHeader = findChunk(file, 'strh');
    file.writeUInt32LE(10, streamHeader + 32);
    // Append the extended header to the header list
    const headerList = file.indexOf('hdrl', 0, 'latin1') - 8;
    const headerEnd = headerList + 8 + file.readUInt32LE(headerList + 4);
    const extended = Buffer.alloc(24);
    extended.write('LIST', 0, 'latin1');
    extended.writeUInt32LE(16, 4);
    extended.write('odmldmlh', 8, 'latin1');
    extended.writeUInt32LE(4, 16);
    extended.writeUInt32LE(50, 20);
    file.writeUInt32LE(file.readUInt32LE(headerList + 4) + extended.length, headerList + 4);
    file.writeUInt32LE(file.readUInt32LE(4) + extended.length, 4);
    const openDml = Buffer.concat([file.subarray(0, headerEnd), extended, file.subarray(headerEnd)]);

    const { format } = await mm.parseBuffer(openDml);
    assert.strictEqual(format.trackInfo[0].duration, 0.4);
    assert.strictEqual(format.containerDuration, 2);
    assert.strictEqual(format.duration, 2);
  });

  it('omits the duration when the header does not give the stream length', async () => {
    const file = await readFile(path.join(aviSamples, 'video-only.avi'));
    file.writeUInt32LE(0, findChunk(file, 'avih') + 16);
    file.writeUInt32LE(0, findChunk(file, 'strh') + 32);

    const { format } = await mm.parseBuffer(file);
    assert.strictEqual(format.trackInfo.length, 1);
    assert.notProperty(format.trackInfo[0], 'duration');
    assert.isUndefined(format.duration);
    assert.isUndefined(format.containerDuration);
  });

  it('ignores a stream header exceeding its list', async () => {
    const file = await readFile(path.join(aviSamples, 'video-only.avi'));
    file.writeUInt32LE(0xffffffff, findChunk(file, 'strh') - 4);

    const { format } = await mm.parseBuffer(file);
    assert.deepEqual(format.trackInfo, []);
    assert.strictEqual(format.containerDuration, 1.2);
  });

  it('adds the start of a delayed stream to the presentation duration', async () => {
    const file = await readFile(path.join(aviSamples, 'video-only.avi'));
    // dwStart: 50 frames at 25 frames per second
    file.writeUInt32LE(50, findChunk(file, 'strh') + 28);

    const { format } = await mm.parseBuffer(file);
    assert.strictEqual(format.trackInfo[0].duration, 1.2);
    assert.strictEqual(format.containerDuration, 3.2);
  });

  it('numbers the streams including those which are not reported', async () => {
    const file = await readFile(path.join(aviSamples, 'video-audio.avi'));
    file.write('txts', findChunk(file, 'strh'), 'latin1');

    const { format } = await mm.parseBuffer(file);
    assert.deepEqual(
      format.trackInfo.map(track => [track.id, track.type]),
      [[1, TrackType.audio]]
    );
  });

  it('decodes the INFO tags with the code page declared by CSET', async () => {
    const file = await readFile(path.join(aviSamples, 'video-audio.avi'));
    // Replace the padding following the INFO list by a CSET chunk for Windows-1252
    const title = findChunk(file, 'INAM');
    const padding = file.indexOf('JUNK', title, 'latin1');
    const paddingSize = file.readUInt32LE(padding + 4);
    file.write('CSET', padding, 'latin1');
    file.writeUInt32LE(8, padding + 4);
    file.writeUInt16LE(1252, padding + 8);
    file.write('JUNK', padding + 16, 'latin1');
    file.writeUInt32LE(paddingSize - 16, padding + 20);
    file[title] = 0x80;

    const { common } = await mm.parseBuffer(file);
    assert.strictEqual(common.title, '€VI title');
  });

  it('applies the allocation limit to the header list', async () => {
    const file = await readFile(path.join(aviSamples, 'video-only.avi'));
    await expect(mm.parseBuffer(file, undefined, { maxMemoryAllocation: 1024 })).rejects.toThrow(
      'exceeds allocation limit 1024'
    );
  });

  it('does not write tags to an AVI file', async () => {
    const file = await readFile(path.join(aviSamples, 'video-only.avi'));
    await expect(mm.updateBuffer(file, { title: 'Title' })).rejects.toThrow(mm.UnsupportedFeatureError);
  });
});
