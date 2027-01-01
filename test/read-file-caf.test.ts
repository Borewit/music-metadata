import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { EndOfStreamError } from 'strtok3';
import * as CafToken from '../lib/caf/CafToken.js';
import * as mm from '../lib/index.js';
import { Parsers } from './helpers/metadata-parsers.js';
import { sampleFile, samplePath } from './helpers/util.js';

const cafSamplePath = path.join(samplePath, 'caf');
const cafMimeType = 'audio/caf';

// CAFChannelLabel, the values used by the channel layout fixtures
const channelLeft = 1;
const channelRight = 2;
const channelCenter = 3;
const channelLeftSurround = 4;
const channelRightSurround = 5;
const channelCenterSurround = 6;
const channelUseCoordinates = 100;

const fileHeader = Buffer.concat([Buffer.from('caff', 'latin1'), Buffer.from([0, 1, 0, 0])]);

function chunkHeader(type: string, size: number): Buffer {
  const header = Buffer.alloc(12);
  header.write(type, 0, 4, 'latin1');
  header.writeBigInt64BE(BigInt(size), 4);
  return header;
}

const audioDescription = (() => {
  const desc = Buffer.alloc(32);
  desc.writeDoubleBE(8000, 0);
  desc.write('lpcm', 8, 4, 'latin1');
  desc.writeUInt32BE(1, 16); // mBytesPerPacket
  desc.writeUInt32BE(1, 20); // mFramesPerPacket
  desc.writeUInt32BE(1, 24); // mChannelsPerFrame
  desc.writeUInt32BE(8, 28); // mBitsPerChannel
  return desc;
})();

function channelDescription(
  channelLabel: number,
  channelFlags = 0,
  coordinates: [number, number, number] = [0, 0, 0]
): CafToken.IChannelDescription {
  return { channelLabel, channelFlags, coordinates };
}

function parseSyntheticCaf(...chunks: Buffer[]): Promise<mm.IAudioMetadata> {
  return mm.parseBuffer(new Uint8Array(Buffer.concat([fileHeader, ...chunks])), { mimeType: cafMimeType });
}

function infoBody(entries: [string, string][]): Buffer {
  const pairs: Buffer[] = [];
  for (const [key, value] of entries) {
    pairs.push(Buffer.from(`${key}\0${value}\0`, 'utf8'));
  }
  const count = Buffer.alloc(4);
  count.writeUInt32BE(entries.length, 0);
  return Buffer.concat([count, ...pairs]);
}

describe('Parse CAF (Core Audio File Format)', () => {
  interface ICafFormat {
    codec: string;
    lossless: boolean;
    sampleRate: number;
    numberOfChannels: number;
    bitsPerSample?: number;
    numberOfSamples: number;
    duration: number;
    bitrate: number;
  }

  function checkFormat(format: mm.IFormat, expected: ICafFormat) {
    expect(format.container, 'format.container').toBe('CAF');
    expect(format.audioCodec?.name, 'format.audioCodec.name').toBe(expected.codec);
    expect(format.lossless, 'format.lossless').toBe(expected.lossless);
    expect(format.sampleRate, 'format.sampleRate').toBe(expected.sampleRate);
    expect(format.numberOfChannels, 'format.numberOfChannels').toBe(expected.numberOfChannels);
    expect(format.bitsPerSample, 'format.bitsPerSample').toBe(expected.bitsPerSample);
    expect(format.numberOfSamples, 'format.numberOfSamples').toBe(expected.numberOfSamples);
    expect(format.duration!, 'format.duration').closeTo(expected.duration, 1e-9);
    expect(format.bitrate!, 'format.bitrate').closeTo(expected.bitrate, 1);
    expect(format.hasAudio, 'format.hasAudio').toBe(true);
    expect(format.hasVideo, 'format.hasVideo').toBe(false);
    expect(format.tagTypes, 'format.tagTypes').toStrictEqual(['CAF']);
  }

  describe('LPCM', () => {
    const cases: { file: string; format: ICafFormat }[] = [
      {
        file: 'lpcm-le-16bit.caf',
        format: {
          codec: 'pcm_s16le',
          lossless: true,
          sampleRate: 44100,
          numberOfChannels: 2,
          bitsPerSample: 16,
          numberOfSamples: 4410,
          duration: 0.1,
          bitrate: 1411200
        }
      },
      {
        file: 'lpcm-be-16bit.caf',
        format: {
          codec: 'pcm_s16be',
          lossless: true,
          sampleRate: 44100,
          numberOfChannels: 2,
          bitsPerSample: 16,
          numberOfSamples: 4410,
          duration: 0.1,
          bitrate: 1411200
        }
      },
      {
        file: 'lpcm-be-24bit.caf',
        format: {
          codec: 'pcm_s24be',
          lossless: true,
          sampleRate: 48000,
          numberOfChannels: 1,
          bitsPerSample: 24,
          numberOfSamples: 4800,
          duration: 0.1,
          bitrate: 1152000
        }
      },
      {
        file: 'lpcm-float32.caf',
        format: {
          codec: 'pcm_f32le',
          lossless: true,
          sampleRate: 44100,
          numberOfChannels: 2,
          bitsPerSample: 32,
          numberOfSamples: 4410,
          duration: 0.1,
          bitrate: 2822400
        }
      },
      {
        file: 'lpcm-float64.caf',
        format: {
          codec: 'pcm_f64be',
          lossless: true,
          sampleRate: 44100,
          numberOfChannels: 2,
          bitsPerSample: 64,
          numberOfSamples: 4410,
          duration: 0.1,
          bitrate: 5644800
        }
      },
      {
        file: 'ulaw.caf',
        format: {
          codec: 'pcm_mulaw',
          lossless: false,
          sampleRate: 8000,
          numberOfChannels: 1,
          bitsPerSample: 8,
          numberOfSamples: 800,
          duration: 0.1,
          bitrate: 64000
        }
      },
      {
        file: 'alaw.caf',
        format: {
          codec: 'pcm_alaw',
          lossless: false,
          sampleRate: 8000,
          numberOfChannels: 1,
          bitsPerSample: 8,
          numberOfSamples: 800,
          duration: 0.1,
          bitrate: 64000
        }
      }
    ];

    for (const { file, format } of cases) {
      it(`parses ${file}`, async () => {
        const metadata = await mm.parseFile(path.join(cafSamplePath, file));
        checkFormat(metadata.format, format);
      });
    }
  });

  describe('Compressed formats', () => {
    it('parses an AAC file', async () => {
      const { format } = await mm.parseFile(path.join(cafSamplePath, 'aac.caf'));
      checkFormat(format, {
        codec: 'aac',
        lossless: false,
        sampleRate: 44100,
        numberOfChannels: 2,
        numberOfSamples: 4410,
        duration: 0.1,
        bitrate: 53600
      });
    });

    it('parses an ALAC file', async () => {
      const { format } = await mm.parseFile(path.join(cafSamplePath, 'alac.caf'));
      checkFormat(format, {
        codec: 'alac',
        lossless: true,
        sampleRate: 44100,
        numberOfChannels: 2,
        bitsPerSample: 16,
        numberOfSamples: 4410,
        duration: 0.1,
        bitrate: 148560
      });
    });

    it('parses an IMA4 file', async () => {
      const { format } = await mm.parseFile(path.join(cafSamplePath, 'ima4.caf'));
      checkFormat(format, {
        codec: 'adpcm_ima_qt',
        lossless: false,
        sampleRate: 44100,
        numberOfChannels: 2,
        numberOfSamples: 4410,
        duration: 0.1,
        bitrate: 375360
      });
    });
  });

  describe('FLAC frame bit depth', () => {
    const desc = Buffer.from(audioDescription);
    desc.writeDoubleBE(48000, 0);
    desc.write('flac', 8, 4, 'latin1');
    desc.fill(0, 16, 24);
    desc.writeUInt32BE(0, 28);

    // The first frame of flac-24bit-ffmpeg.caf, including its header CRC-8 (0x99).
    const frame = Buffer.from('fff87a0c0001df9900000000b1d4', 'hex');
    const description = Buffer.concat([chunkHeader('desc', desc.length), desc]);

    function dataChunk(payload: Buffer, size = payload.length + 4): Buffer {
      return Buffer.concat([chunkHeader('data', size), Buffer.alloc(4), payload]);
    }

    it('reads the bits per sample in a CAF FLAC file written by FFmpeg', async () => {
      const { format } = await mm.parseFile(sampleFile('caf/flac-24bit-ffmpeg.caf'));
      expect(format.bitsPerSample, 'format.bitsPerSample').toBe(24);
      expect(format.numberOfSamples, 'format.numberOfSamples').toBe(480);
      expect(format.duration, 'format.duration').toBe(0.01);
      expect(format.bitrate, 'format.bitrate').toBe(11200);
    });

    it.each([
      ['a wrong CRC-8', Buffer.from('fff87a0c0001df98', 'hex')],
      ['a sample size code of zero with valid CRC-8', Buffer.from('fff87a000001df71', 'hex')],
      ['a reserved sample size code with valid CRC-8', Buffer.from('fff87a060001df05', 'hex')],
      ['a short header', frame.subarray(0, 7)],
      ['an empty audio payload', Buffer.alloc(0)]
    ])('leaves the bit depth out for %s and continues reading chunks', async (_name, payload) => {
      const info = infoBody([['title', 'After audio data']]);
      const { format, common } = await parseSyntheticCaf(
        description,
        dataChunk(payload),
        // The next chunk starts with the CRC-8 missing from the short header.
        chunkHeader('\x99pad', 0),
        chunkHeader('info', info.length),
        info
      );
      expect(format.bitsPerSample, 'format.bitsPerSample').toBeUndefined();
      expect(common.title, 'common.title').toBe('After audio data');
    });

    it('reads the bit depth from data of unknown size when the input size is known', async () => {
      // Describe a constant packet size so both input types can derive duration.
      const fixedPacketDesc = Buffer.from(desc);
      fixedPacketDesc.writeUInt32BE(frame.length, 16);
      fixedPacketDesc.writeUInt32BE(480, 20);
      const file = Buffer.concat([fileHeader, chunkHeader('desc', desc.length), fixedPacketDesc, dataChunk(frame, -1)]);
      const buffer = await mm.parseBuffer(file, { mimeType: cafMimeType });
      const stream = await mm.parseStream(
        Readable.from([file], { objectMode: false }),
        { mimeType: cafMimeType },
        { duration: true }
      );
      expect(stream.format.bitsPerSample, 'stream bitsPerSample').toBeUndefined();
      for (const { format } of [buffer, stream]) {
        expect(format.duration, 'format.duration').toBe(0.01);
        expect(format.bitrate, 'format.bitrate').toBe(11200);
      }
      expect(buffer.format.bitsPerSample, 'buffer bitsPerSample').toBe(24);
    });

    it('prefers the bit depth from a Magic Cookie after the Audio Data chunk', async () => {
      // dfLa box containing a 16-bit, 48000 Hz, mono STREAMINFO block.
      const cookie = Buffer.from(
        `0000003264664c61000000008000002201e001e00000000000000bb800f0${'00'.repeat(20)}`,
        'hex'
      );
      const { format } = await parseSyntheticCaf(
        description,
        dataChunk(frame),
        chunkHeader('kuki', cookie.length),
        cookie
      );
      expect(format.bitsPerSample, 'format.bitsPerSample').toBe(16);
    });
  });

  describe('Magic Cookie chunk', () => {
    // 24-bit, 44100 Hz, stereo
    const alacConfig = '0000100000' + '18' + '280a0e02000000006004' + '00204cc0' + '0000ac44';
    const alacBox = `00000024616c616300000000${alacConfig}`;
    const streamInfo = '12001200' + '000000000000' + '0ac44370' + '00000000'.repeat(5);
    const flacBox = '0000003264664c6100000000' + `80000022${streamInfo}`;

    // The information chunk after the cookie shows that the whole cookie is consumed
    async function parseCookie(formatId: string, cookie: string, bitsPerChannel = 0): Promise<number | undefined> {
      const desc = Buffer.from(audioDescription);
      desc.write(formatId, 8, 4, 'latin1');
      desc.writeUInt32BE(bitsPerChannel, 28);
      const kuki = Buffer.from(cookie, 'hex');
      const info = infoBody([['title', 'Cookie']]);
      const { format, common } = await parseSyntheticCaf(
        chunkHeader('desc', desc.length),
        desc,
        chunkHeader('kuki', kuki.length),
        kuki,
        chunkHeader('info', info.length),
        info
      );
      expect(common.title, 'common.title').toBe('Cookie');
      return format.bitsPerSample;
    }

    it.each([
      ['ALAC', 'alac', alacConfig],
      ['ALAC, configuration in a box', 'alac', `0000000c66726d61616c6163${alacBox}0000000800000000`],
      ['ALAC, followed by a channel layout', 'alac', `${alacConfig}000000186368616e0000000000650002${'00'.repeat(40)}`],
      ['FLAC', 'flac', flacBox]
    ])('reads the bits per sample of %s', async (_name, formatId, cookie) => {
      expect(await parseCookie(formatId, cookie)).toBe(24);
    });

    it.each([
      ['an empty cookie', 'alac', ''],
      ['a truncated ALAC configuration', 'alac', alacConfig.slice(0, -2)],
      ['an ALAC configuration with an invalid bit depth', 'alac', alacConfig.replace('18', 'ff')],
      ['a FLAC box without room for STREAMINFO', 'flac', flacBox.replace('00000032', '0000000c')],
      ['a truncated FLAC configuration', 'flac', flacBox.slice(0, -2)],
      ['a FLAC configuration without STREAMINFO', 'flac', flacBox.replace('80000022', '84000022')],
      ['the cookie of another codec', 'aac ', alacConfig]
    ])('leaves the bits per sample out for %s', async (_name, formatId, cookie) => {
      expect(await parseCookie(formatId, cookie)).toBeUndefined();
    });

    it('keeps mBitsPerChannel of the Audio Description chunk', async () => {
      expect(await parseCookie('alac', alacConfig, 16)).toBe(16);
    });
  });

  describe('Packet Table chunk', () => {
    it('uses mNumberValidFrames for the duration', async () => {
      const { format } = await mm.parseFile(path.join(cafSamplePath, 'alac.caf'));
      expect(format.numberOfSamples, 'format.numberOfSamples').toBe(4410);
    });

    it('falls back to the constant bitrate when the packet count is zero', async () => {
      // The packet table declares no packets, so the frame count follows from
      // mBytesPerPacket and mFramesPerPacket instead
      const { format } = await mm.parseFile(path.join(cafSamplePath, 'pakt-zero-packets.caf'));
      expect(format.numberOfSamples, 'format.numberOfSamples').toBe(4480);
      expect(format.duration!, 'format.duration').closeTo(4480 / 22050, 1e-9);
      expect(format.bitrate!, 'format.bitrate').closeTo(187425, 1);
    });

    it('omits the duration when mNumberValidFrames is negative', async () => {
      // A variable bitrate format has no constant bitrate to fall back on
      const { format } = await mm.parseFile(path.join(cafSamplePath, 'flac-negative-valid-frames.caf'));
      expect(format.numberOfSamples, 'format.numberOfSamples').toBeUndefined();
      expect(format.duration, 'format.duration').toBeUndefined();
      expect(format.bitrate, 'format.bitrate').toBeUndefined();
      expect(format.audioCodec?.name, 'format.audioCodec.name').toBe('flac');
      expect(format.lossless, 'format.lossless').toBe(true);
    });

    it('rejects a truncated variable length integer', async () => {
      await expect(mm.parseFile(path.join(cafSamplePath, 'malformed-truncated-pakt.caf'))).rejects.toThrowError({
        asymmetricMatch: (error: Error) =>
          error instanceof mm.UnexpectedFileContentError &&
          expect
            .stringMatching(/Packet Table data section holds 1 byte\(s\) for 2 packet table entries/)
            .asymmetricMatch(error.message)
      });
    });
  });

  describe('Information chunk', () => {
    it('maps the documented keys to common tags', async () => {
      const { common } = await mm.parseFile(path.join(cafSamplePath, 'info-tags.caf'));
      expect(common.title).toBe('Fixture Piece');
      expect(common.artist).toBe('Able Baker');
      expect(common.album).toBe('The Book of Fixtures');
      expect(common.trackNumber).toStrictEqual(7);
      expect(common.bpm).toBe(120);
      expect(common.key).toBe('Cm');
      expect(common.year).toBe(2004);
      expect(common.recordingDate).toBe('2004-06-01T12:00:00Z');
      expect(common.date).toBeUndefined();
      expect(common.composers).toStrictEqual(['Charlie Delta']);
      expect(common.lyricists).toStrictEqual(['Echo Foxtrot']);
      expect(common.genres).toStrictEqual(['Jazz']);
      expect(common.copyright).toBe('Copyright 2004 The CoolBandName');
      expect(common.encoderSettings).toBe('Fixture Encoder v4.2');
      expect(common.encodedBy).toBe('Fixture App v1.0');
    });

    it('keeps a comma separated value intact', async () => {
      const { common } = await mm.parseFile(path.join(cafSamplePath, 'info-tags.caf'));
      expect(common.comments).toStrictEqual([{ text: 'first note, second note' }]);
    });

    it('splits comma separated values of list keys', async () => {
      const body = infoBody([
        ['artist', 'Able Baker, Charlie Delta'],
        ['composer', 'Charlie Delta, Echo Foxtrot'],
        ['lyricist', ' Echo Foxtrot, Golf Hotel '],
        ['genre', 'Jazz,,Rock'],
        ['title', 'Split Title'],
        ['comments', 'first note, second note']
      ]);
      const { common, native } = await parseSyntheticCaf(
        chunkHeader('desc', 32),
        audioDescription,
        chunkHeader('info', body.length),
        body
      );
      expect(common.artists).toStrictEqual(['Able Baker', 'Charlie Delta']);
      expect(common.composers).toStrictEqual(['Charlie Delta', 'Echo Foxtrot']);
      expect(common.lyricists).toStrictEqual(['Echo Foxtrot', 'Golf Hotel']);
      expect(common.genres).toStrictEqual(['Jazz', 'Rock']);
      expect(common.title).toBe('Split Title');
      // Freeform text keeps its literal comma
      expect(common.comments).toStrictEqual([{ text: 'first note, second note' }]);
      const info = new Map(native.CAF.map(tag => [tag.id, tag.value]));
      expect(info.get('artist')).toBe('Able Baker, Charlie Delta');
      expect(info.get('composer')).toBe('Charlie Delta, Echo Foxtrot');
    });

    for (const id of ['constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf']) {
      for (const stream of [false, true]) {
        it(`keeps an unmapped ${id} tag native (${stream ? 'stream' : 'buffer'})`, async () => {
          const entries: [string, string][] = [
            [id, 'Custom value'],
            ['title', 'Following title']
          ];
          const body = infoBody(entries);
          const data = Buffer.concat([
            fileHeader,
            chunkHeader('desc', 32),
            audioDescription,
            chunkHeader('info', body.length),
            body
          ]);
          const metadata = stream
            ? await mm.parseStream(Readable.from([data], { objectMode: false }), cafMimeType)
            : await mm.parseBuffer(data, cafMimeType);
          expect(metadata.native.CAF).toStrictEqual(entries.map(([id, value]) => ({ id, value })));
          expect(metadata.common.title).toBe('Following title');
          expect(Object.keys(metadata.common)).to.have.members(['title']);
          expect(Object.getPrototypeOf(metadata.common)).toBe(Object.prototype);
        });
      }
    }

    it('preserves every entry as a native tag', async () => {
      const { native, nativeTyped } = await mm.parseFile(path.join(cafSamplePath, 'info-tags.caf'));
      const entries = native.CAF;
      expect(entries).toHaveLength(21);

      const info = nativeTyped.CAF;
      expect(info).toBeDefined();
      expect(info).toStrictEqual(mm.orderTags(entries));
      expect(info.title).toStrictEqual(['Fixture Piece']);
      expect(info['nominal bit rate']).toStrictEqual(['128 kbits']);
      expect(info['channel layout']).toStrictEqual(['5.1 Surround']);
      // Undocumented keys Apple reserves, and ones written by third party tools
      expect(info['.hidden reserved key']).toStrictEqual(['reserved value']);
      expect(info.ApplicationKey).toStrictEqual(['application value']);
      expect(info['approximate duration in seconds']).toStrictEqual(['0.064']);
    });

    it('reads a channel layout and an information chunk from the same file', async () => {
      const { native } = await mm.parseFile(path.join(cafSamplePath, 'mpeg4-aac-control.caf'));
      expect(native.CAF).toStrictEqual([
        { id: 'channelLayoutTag', value: 6619138 }, // kAudioChannelLayoutTag_Mono
        { id: 'channelLayoutBitmap', value: 0 },
        { id: 'encoder', value: 'Lavf63.1.102' }
      ]);
    });
  });

  describe('Channel Layout chunk', () => {
    it('reads the layout tag, bitmap and descriptions', async () => {
      const { native } = await mm.parseFile(path.join(cafSamplePath, 'chan-descriptions.caf'));
      expect(native.CAF).toStrictEqual([
        { id: 'channelLayoutTag', value: 1245190 }, // kAudioChannelLayoutTag_5_1
        { id: 'channelLayoutBitmap', value: 63 },
        {
          id: 'channelLayoutDescriptions',
          value: [
            channelDescription(channelLeft),
            channelDescription(channelRight),
            channelDescription(channelCenter),
            channelDescription(channelLeftSurround),
            channelDescription(channelRightSurround),
            channelDescription(channelCenterSurround)
          ]
        }
      ]);
    });

    it('keeps the flags and coordinates of a description', async () => {
      const body = Buffer.alloc(12 + 20);
      body.writeUInt32BE(0, 4);
      body.writeUInt32BE(1, 8);
      body.writeUInt32BE(channelUseCoordinates, 12);
      body.writeUInt32BE(3, 16);
      body.writeFloatBE(1.5, 20);
      body.writeFloatBE(2.5, 24);
      body.writeFloatBE(3.5, 28);
      const { native } = await parseSyntheticCaf(
        chunkHeader('desc', 32),
        audioDescription,
        chunkHeader('chan', body.length),
        body
      );
      expect(native.CAF).toStrictEqual([
        { id: 'channelLayoutTag', value: 0 },
        { id: 'channelLayoutBitmap', value: 0 },
        {
          id: 'channelLayoutDescriptions',
          value: [channelDescription(channelUseCoordinates, 3, [1.5, 2.5, 3.5])]
        }
      ]);
    });

    it('reads descriptions that outnumber the channel bitmap', async () => {
      // The bitmap covers 3 channels, the descriptions cover 4
      const { native, format } = await mm.parseFile(path.join(cafSamplePath, 'chan-bitmap-layout.caf'));
      expect(native.CAF).toStrictEqual([
        { id: 'channelLayoutTag', value: 65536 }, // kAudioChannelLayoutTag_Quadraphonic
        { id: 'channelLayoutBitmap', value: 7 },
        {
          id: 'channelLayoutDescriptions',
          value: [
            channelDescription(channelLeft),
            channelDescription(channelRight),
            channelDescription(channelCenter),
            channelDescription(channelRightSurround)
          ]
        }
      ]);
      // The channel count always comes from the audio description
      expect(format.numberOfChannels, 'format.numberOfChannels').toBe(4);
    });

    it('omits the descriptions when the chunk declares none', async () => {
      // A mpeg4-aac-control sample has a channel layout without descriptions
      const { native } = await mm.parseFile(path.join(cafSamplePath, 'mpeg4-aac-control.caf'));
      const descriptions = native.CAF.find(tag => tag.id === 'channelLayoutDescriptions');
      expect(descriptions, 'channelLayoutDescriptions').toBeUndefined();
    });
  });

  describe('Audio Data chunk', () => {
    it('accepts a data chunk that runs to the end of the file', async () => {
      const { format } = await mm.parseFile(path.join(cafSamplePath, 'data-unknown-size.caf'));
      expect(format.numberOfSamples, 'format.numberOfSamples').toBe(512);
      expect(format.duration, 'format.duration').toBe(0.064);
      expect(format.bitrate!, 'format.bitrate').closeTo(64000, 1);
    });

    it('derives fixed-packet duration from an unknown-size stream', async () => {
      const data = await readFile(path.join(cafSamplePath, 'data-unknown-size.caf'));
      const { format } = await mm.parseStream(
        Readable.from([data], { objectMode: false }),
        { mimeType: cafMimeType },
        { duration: true }
      );
      expect(format.numberOfSamples, 'format.numberOfSamples').toBe(512);
      expect(format.duration, 'format.duration').toBe(0.064);
      expect(format.bitrate!, 'format.bitrate').closeTo(64000, 1);
    });

    it('does not scan an unknown-size stream unless duration is requested', async () => {
      const data = await readFile(path.join(cafSamplePath, 'data-unknown-size.caf'));
      const { format } = await mm.parseStream(Readable.from([data], { objectMode: false }), { mimeType: cafMimeType });
      expect(format.numberOfSamples, 'format.numberOfSamples').toBeUndefined();
      expect(format.duration, 'format.duration').toBeUndefined();
    });

    for (const [file, packetTable, duration, sampleRate] of [
      ['aac.caf', true, true, 44100],
      ['ima4.caf', true, true, 44100],
      ['aac.caf', false, true, 44100],
      ['data-unknown-size.caf', false, false, 8000],
      ['flac-24bit-ffmpeg.caf', false, false, 48000],
      ['flac-24bit-ffmpeg.caf', true, true, 48000]
    ] as const) {
      it(`returns metadata before EOF (${file}, packet table=${packetTable}, duration=${duration})`, async () => {
        // Leave the data chunk and stream open, with no audio bytes in the FLAC case.
        const flac = file === 'flac-24bit-ffmpeg.caf';
        const source = await readFile(path.join(cafSamplePath, file));
        const chunks: Buffer[] = [source.subarray(0, 8)];
        const flacData: Buffer[] = [];
        for (let offset = 8; offset < source.length; ) {
          const type = source.toString('latin1', offset, offset + 4);
          const size = Number(source.readBigInt64BE(offset + 4));
          const end = size < 0 ? source.length : offset + 12 + size;
          if (type === 'data') {
            const body = offset + 12;
            // Put the FLAC packet table before the open-ended data chunk.
            (flac ? flacData : chunks).push(chunkHeader('data', -1), source.subarray(body, flac ? body + 4 : end));
          } else if (packetTable || type !== 'pakt') {
            chunks.push(source.subarray(offset, end));
          }
          offset = end;
        }
        const stream = new PassThrough();
        stream.write(Buffer.concat([...chunks, ...flacData]));
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const metadata = await Promise.race([
            mm.parseStream(stream, cafMimeType, duration ? { duration } : undefined),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error('Parser waited for live audio EOF')), 1000);
            })
          ]);
          expect(metadata.format.container).toBe('CAF');
          expect(metadata.format.sampleRate).toBe(sampleRate);
          expect(metadata.format.duration).toBe(packetTable ? (flac ? 0.01 : 0.1) : undefined);
          expect(metadata.format.bitrate, 'no payload size is available').toBeUndefined();
          if (flac) {
            expect(metadata.format.bitsPerSample).toBeUndefined();
          }
          expect(stream.readableEnded, 'the source has not ended').toBe(false);
        } finally {
          clearTimeout(timer);
          stream.destroy();
        }
      });
    }

    it('counts only complete fixed packets in an unknown-size stream', async () => {
      const desc = Buffer.alloc(32);
      desc.writeDoubleBE(44100, 0);
      desc.write('lpcm', 8, 4, 'latin1');
      desc.writeUInt32BE(4, 16); // mBytesPerPacket
      desc.writeUInt32BE(2, 20); // mFramesPerPacket
      desc.writeUInt32BE(1, 24); // mChannelsPerFrame
      desc.writeUInt32BE(16, 28); // mBitsPerChannel
      // 10 payload bytes cover two complete packets, leaving a truncated packet
      const data = Buffer.alloc(4 + 10);
      const file = Buffer.concat([fileHeader, chunkHeader('desc', desc.length), desc, chunkHeader('data', -1), data]);
      const { format } = await mm.parseStream(
        Readable.from([file], { objectMode: false }),
        { mimeType: cafMimeType },
        { duration: true }
      );
      expect(format.numberOfSamples, 'format.numberOfSamples').toBe(4);
      expect(format.duration, 'format.duration').toBe(4 / 44100);
    });
  });

  describe('Unknown chunks', () => {
    it('skips a uuid and a free chunk', async () => {
      const { format } = await mm.parseFile(path.join(cafSamplePath, 'unknown-chunk.caf'));
      expect(format.numberOfSamples, 'format.numberOfSamples').toBe(512);
      expect(format.duration, 'format.duration').toBe(0.064);
    });

    it('skips the magic cookie of a FLAC file', async () => {
      const { format, native } = await mm.parseFile(path.join(cafSamplePath, 'flac-negative-valid-frames.caf'));
      expect(format.audioCodec?.name, 'format.audioCodec.name').toBe('flac');
      // Everything after the skipped chunks is still read
      expect(native.CAF, 'native.CAF').toBeDefined();
    });
  });

  describe('Packet Table variable length integers', () => {
    // A zero means the value is variable, and is then stored per packet
    const variable = (bytesPerPacket: number, framesPerPacket: number): CafToken.IAudioDescription => ({
      sampleRate: 44100,
      formatId: 'lpcm',
      formatFlags: 0,
      bytesPerPacket,
      framesPerPacket,
      channelsPerFrame: 2,
      bitsPerChannel: 16
    });
    const bytesVariable = variable(0, 1);
    const bothVariable = variable(0, 0);
    const constant = variable(4, 1);

    it('accepts a value that spans multiple bytes', () => {
      // 128 encodes as 0x81 0x00, the high-order bit marks the continuation
      expect(CafToken.decodePacketTableEntries(new Uint8Array([0x81, 0x00]), bytesVariable, 1)).toBe(2);
    });

    it('accepts a value that spans three bytes', () => {
      expect(CafToken.decodePacketTableEntries(new Uint8Array([0x81, 0x80, 0x00]), bytesVariable, 1)).toBe(3);
    });

    it('counts one entry per packet', () => {
      const body = new Uint8Array([0x01, 0x81, 0x00]);
      expect(CafToken.decodePacketTableEntries(body, bytesVariable, 2)).toBe(3);
    });

    it('counts two entries per packet when both values are variable', () => {
      const body = new Uint8Array([0x81, 0x00, 0x02]);
      expect(CafToken.decodePacketTableEntries(body, bothVariable, 1)).toBe(3);
    });

    it('ignores trailing space reserved by the chunk', () => {
      const body = new Uint8Array([0x01, 0xff, 0xff]);
      expect(CafToken.decodePacketTableEntries(body, bytesVariable, 1)).toBe(1);
    });

    it('reads no entries for a format with a constant packet size', () => {
      expect(CafToken.decodePacketTableEntries(new Uint8Array(0), constant, 16)).toBe(0);
    });

    it('rejects an entry that continues past the data section', () => {
      expect(() => CafToken.decodePacketTableEntries(new Uint8Array([0x81]), bytesVariable, 1)).to.throw(
        CafToken.CafContentError,
        /Packet Table data section ends in the middle of a variable length integer/
      );
    });
  });

  describe('Unrecognised format ID', () => {
    function fileWithFormatId(formatId: string, formatFlags = 0): Uint8Array {
      const fileHeader = Buffer.concat([Buffer.from('caff', 'latin1'), Buffer.from([0, 1, 0, 0])]);
      const chunkHeader = (type: string, size: number): Buffer => {
        const header = Buffer.alloc(12);
        header.write(type, 0, 4, 'latin1');
        header.writeBigInt64BE(BigInt(size), 4);
        return header;
      };
      const desc = Buffer.alloc(32);
      desc.writeDoubleBE(48000, 0);
      desc.write(formatId, 8, 4, 'latin1');
      desc.writeUInt32BE(formatFlags, 12);
      desc.writeUInt32BE(4, 16); // mBytesPerPacket
      desc.writeUInt32BE(1024, 20); // mFramesPerPacket
      desc.writeUInt32BE(2, 24); // mChannelsPerFrame
      desc.writeUInt32BE(24, 28); // mBitsPerChannel
      const data = Buffer.alloc(4 + 4096);
      data.writeInt32BE(0, 0); // mEditCount
      return new Uint8Array(
        Buffer.concat([fileHeader, chunkHeader('desc', 32), desc, chunkHeader('data', data.length), data])
      );
    }

    it('reports an unknown format ID as the codec ID', async () => {
      const { format } = await mm.parseBuffer(fileWithFormatId('zzzz'), { mimeType: cafMimeType });
      expect(format.audioCodec?.name, 'format.audioCodec.name').toBeUndefined();
      expect(format.audioCodec?.id, 'format.audioCodec.id').toBe('zzzz');
      expect(format.trackInfo[0].codec?.id, 'track.codec.id').toBe('zzzz');
    });

    it('does not claim losslessness for an unknown format ID', async () => {
      const { format } = await mm.parseBuffer(fileWithFormatId('zzzz'), { mimeType: cafMimeType });
      expect(format.lossless, 'format.lossless').toBeUndefined();
    });

    it('still derives the remaining format fields', async () => {
      const { format } = await mm.parseBuffer(fileWithFormatId('zzzz'), { mimeType: cafMimeType });
      expect(format.sampleRate, 'format.sampleRate').toBe(48000);
      expect(format.numberOfChannels, 'format.numberOfChannels').toBe(2);
      expect(format.bitsPerSample, 'format.bitsPerSample').toBe(24);
      // 1024 frames per packet over 4096 bytes of 4 byte packets
      expect(format.numberOfSamples, 'format.numberOfSamples').toBe(1024 * 1024);
    });

    // The format flags of `aac ` are the MPEG-4 Audio Object Type
    it.each([
      [0, undefined],
      [2, 'LC'],
      [5, 'HE-AAC'],
      [29, 'HE-AACv2']
    ])('reads the profile of AAC from format flags %s: %s', async (formatFlags, profile) => {
      const { format } = await mm.parseBuffer(fileWithFormatId('aac ', formatFlags), { mimeType: cafMimeType });
      expect(format.audioCodec).toEqual({ name: 'aac', id: 'aac ', ...(profile ? { profile } : {}) });
    });

    it('takes the format flags of other audio for no profile', async () => {
      const { format } = await mm.parseBuffer(fileWithFormatId('alac', 2), { mimeType: cafMimeType });
      expect(format.audioCodec).toEqual({ name: 'alac', id: 'alac' });
    });
  });

  describe('Security hardening', () => {
    it('rejects an invalid file-type', async () => {
      const file = Buffer.concat([Buffer.from('cafx', 'latin1'), fileHeader.subarray(4)]);
      await expect(mm.parseBuffer(new Uint8Array(file), { mimeType: cafMimeType })).rejects.toThrowError({
        asymmetricMatch: (error: Error) =>
          error instanceof mm.UnexpectedFileContentError &&
          expect.stringMatching(/Invalid file-type, expected 'caff', found 'cafx'/).asymmetricMatch(error.message)
      });
    });

    it('rejects a file that does not start with an Audio Description chunk', async () => {
      const file = Buffer.concat([fileHeader, chunkHeader('free', 8), Buffer.alloc(8)]);
      await expect(mm.parseBuffer(new Uint8Array(file), { mimeType: cafMimeType })).rejects.toThrowError({
        asymmetricMatch: (error: Error) =>
          error instanceof mm.UnexpectedFileContentError &&
          expect.stringMatching(/Expected an Audio Description chunk, found 'free'/).asymmetricMatch(error.message)
      });
    });

    it('rejects a file without an Audio Description chunk', async () => {
      await expect(mm.parseBuffer(new Uint8Array(fileHeader), { mimeType: cafMimeType })).rejects.toThrowError({
        asymmetricMatch: (error: Error) =>
          error instanceof mm.UnexpectedFileContentError &&
          expect.stringMatching(/Missing Audio Description chunk/).asymmetricMatch(error.message)
      });
    });

    it('rejects an Audio Description chunk that is too small', async () => {
      const file = Buffer.concat([fileHeader, chunkHeader('desc', 24), audioDescription.subarray(0, 24)]);
      await expect(mm.parseBuffer(new Uint8Array(file), { mimeType: cafMimeType })).rejects.toThrowError({
        asymmetricMatch: (error: Error) =>
          error instanceof mm.UnexpectedFileContentError &&
          expect.stringMatching(/Audio Description chunk size 24 is smaller than 32/).asymmetricMatch(error.message)
      });
    });

    it('rejects a truncated Audio Description chunk', async () => {
      const file = Buffer.concat([fileHeader, chunkHeader('desc', 32), audioDescription.subarray(0, 24)]);
      await expect(mm.parseBuffer(new Uint8Array(file), { mimeType: cafMimeType })).rejects.toThrowError(
        EndOfStreamError
      );
    });

    it('rejects an Audio Data chunk that is too small to hold mEditCount', async () => {
      const file = Buffer.concat([fileHeader, chunkHeader('desc', 32), audioDescription, chunkHeader('data', 2)]);
      await expect(mm.parseBuffer(new Uint8Array(file), { mimeType: cafMimeType })).rejects.toThrowError({
        asymmetricMatch: (error: Error) =>
          error instanceof mm.UnexpectedFileContentError &&
          expect
            .stringMatching(/Audio Data chunk size 2 is too small to hold mEditCount/)
            .asymmetricMatch(error.message)
      });
    });

    for (const chunkSize of [8004, -1]) {
      for (const input of ['buffer', 'stream with known length', 'stream with unknown length']) {
        it(`rejects a truncated Audio Data chunk (size=${chunkSize}) from a ${input}`, async () => {
          const file = Buffer.concat([
            fileHeader,
            chunkHeader('desc', 32),
            audioDescription,
            chunkHeader('data', chunkSize),
            Buffer.alloc(chunkSize === -1 ? 2 : 4)
          ]);
          const result =
            input === 'buffer'
              ? mm.parseBuffer(new Uint8Array(file), { mimeType: cafMimeType })
              : mm.parseStream(Readable.from([file], { objectMode: false }), {
                  mimeType: cafMimeType,
                  size: input === 'stream with known length' ? file.length : undefined
                });
          if (chunkSize >= 0 && input !== 'stream with unknown length') {
            await expect(result).rejects.toThrowError({
              asymmetricMatch: (error: Error) =>
                error instanceof mm.UnexpectedFileContentError &&
                expect
                  .stringContaining('Audio Data chunk size 8004 exceeds available input size 4')
                  .asymmetricMatch(error.message)
            });
          } else {
            await expect(result).rejects.toThrowError(EndOfStreamError);
          }
        });
      }
    }

    it('rejects an unknown chunk that declares an unknown size', async () => {
      const file = Buffer.concat([fileHeader, chunkHeader('desc', 32), audioDescription, chunkHeader('uuid', -1)]);
      await expect(mm.parseBuffer(new Uint8Array(file), { mimeType: cafMimeType })).rejects.toThrowError({
        asymmetricMatch: (error: Error) =>
          error instanceof mm.UnexpectedFileContentError &&
          expect.stringMatching(/Chunk size -1 may only be -1 for an Audio Data chunk/).asymmetricMatch(error.message)
      });
    });

    it('rejects an Information chunk that is too small to hold mNumEntries', async () => {
      const file = Buffer.concat([fileHeader, chunkHeader('desc', 32), audioDescription, chunkHeader('info', 2)]);
      await expect(mm.parseBuffer(new Uint8Array(file), { mimeType: cafMimeType })).rejects.toThrowError({
        asymmetricMatch: (error: Error) =>
          error instanceof mm.UnexpectedFileContentError &&
          expect
            .stringMatching(/Information chunk size 2 is too small to hold mNumEntries/)
            .asymmetricMatch(error.message)
      });
    });

    it('rejects an Information chunk with an unterminated string', async () => {
      const body = Buffer.from([0, 0, 0, 1, 0x6b, 0x65, 0x79]); // mNumEntries = 1, then "key" without a NUL
      const file = Buffer.concat([
        fileHeader,
        chunkHeader('desc', 32),
        audioDescription,
        chunkHeader('info', body.length),
        body
      ]);
      await expect(mm.parseBuffer(new Uint8Array(file), { mimeType: cafMimeType })).rejects.toThrowError({
        asymmetricMatch: (error: Error) =>
          error instanceof mm.UnexpectedFileContentError &&
          expect.stringMatching(/Information chunk contains an unterminated string/).asymmetricMatch(error.message)
      });
    });

    it('rejects an Information chunk whose size exceeds the input', async () => {
      const file = Buffer.concat([
        fileHeader,
        chunkHeader('desc', 32),
        audioDescription,
        chunkHeader('info', 64 * 1024 * 1024)
      ]);
      await expect(mm.parseBuffer(new Uint8Array(file), { mimeType: cafMimeType })).rejects.toThrowError({
        asymmetricMatch: (error: Error) =>
          error instanceof mm.UnexpectedFileContentError &&
          expect
            .stringMatching(/Information chunk size 67108864 exceeds available input size 0/)
            .asymmetricMatch(error.message)
      });
    });

    it('rejects a Packet Table chunk whose size exceeds the input', async () => {
      const file = Buffer.concat([
        fileHeader,
        chunkHeader('desc', 32),
        audioDescription,
        chunkHeader('pakt', 64 * 1024 * 1024)
      ]);
      await expect(mm.parseBuffer(new Uint8Array(file), { mimeType: cafMimeType })).rejects.toThrowError({
        asymmetricMatch: (error: Error) =>
          error instanceof mm.UnexpectedFileContentError &&
          expect
            .stringMatching(/Packet Table chunk size 67108864 exceeds available input size 0/)
            .asymmetricMatch(error.message)
      });
    });

    it('rejects a Channel Layout chunk whose description array exceeds the input', async () => {
      const body = Buffer.alloc(12);
      body.writeUInt32BE(0, 4); // mChannelBitmap
      body.writeUInt32BE(1, 8); // mNumberChannelDescriptions, one 20 byte description missing
      const file = Buffer.concat([
        fileHeader,
        chunkHeader('desc', 32),
        audioDescription,
        chunkHeader('chan', 32),
        body
      ]);
      await expect(mm.parseBuffer(new Uint8Array(file), { mimeType: cafMimeType })).rejects.toThrowError({
        asymmetricMatch: (error: Error) =>
          error instanceof mm.UnexpectedFileContentError &&
          expect
            .stringMatching(/Channel Layout chunk size 32 exceeds available input size 12/)
            .asymmetricMatch(error.message)
      });
    });

    it('rejects a Channel Layout chunk whose descriptions exceed its size', async () => {
      const body = Buffer.alloc(12);
      body.writeUInt32BE(0, 4); // mChannelBitmap
      body.writeUInt32BE(4, 8); // mNumberChannelDescriptions, needs 48 more bytes
      const file = Buffer.concat([
        fileHeader,
        chunkHeader('desc', 32),
        audioDescription,
        chunkHeader('chan', 12),
        body
      ]);
      await expect(mm.parseBuffer(new Uint8Array(file), { mimeType: cafMimeType })).rejects.toThrowError({
        asymmetricMatch: (error: Error) =>
          error instanceof mm.UnexpectedFileContentError &&
          expect
            .stringMatching(/Channel Layout chunk declares 4 description\(s\) which exceed its size of 12/)
            .asymmetricMatch(error.message)
      });
    });

    it('rejects a Channel Layout chunk that is too small to hold its header', async () => {
      const file = Buffer.concat([fileHeader, chunkHeader('desc', 32), audioDescription, chunkHeader('chan', 8)]);
      await expect(mm.parseBuffer(new Uint8Array(file), { mimeType: cafMimeType })).rejects.toThrowError({
        asymmetricMatch: (error: Error) =>
          error instanceof mm.UnexpectedFileContentError &&
          expect.stringMatching(/Channel Layout chunk size 8 is smaller than 12/).asymmetricMatch(error.message)
      });
    });

    it('rejects a Channel Layout chunk with an incomplete description array', async () => {
      const body = Buffer.alloc(12 + 8);
      body.writeUInt32BE(0, 4);
      body.writeUInt32BE(2, 8); // 2 descriptions need 24 bytes, only 8 available
      const file = Buffer.concat([
        fileHeader,
        chunkHeader('desc', 32),
        audioDescription,
        chunkHeader('chan', 20),
        body
      ]);
      await expect(mm.parseBuffer(new Uint8Array(file), { mimeType: cafMimeType })).rejects.toThrowError({
        asymmetricMatch: (error: Error) =>
          error instanceof mm.UnexpectedFileContentError &&
          expect
            .stringMatching(/Channel Layout chunk declares 2 description\(s\) which exceed its size of 20/)
            .asymmetricMatch(error.message)
      });
    });

    it('rejects a description array that is shorter than its declared count', () => {
      expect(() => CafToken.parseChannelDescriptions(new Uint8Array(8), 2)).to.throw(
        CafToken.CafContentError,
        /Channel Layout chunk declares 2 description\(s\) for 8 byte\(s\)/
      );
    });

    it('rejects a Packet Table chunk that is too small to hold its header', async () => {
      const file = Buffer.concat([fileHeader, chunkHeader('desc', 32), audioDescription, chunkHeader('pakt', 8)]);
      await expect(mm.parseBuffer(new Uint8Array(file), { mimeType: cafMimeType })).rejects.toThrowError({
        asymmetricMatch: (error: Error) =>
          error instanceof mm.UnexpectedFileContentError &&
          expect.stringMatching(/Packet Table chunk size 8 is smaller than 24/).asymmetricMatch(error.message)
      });
    });

    it('omits derived format fields when the description has no frame count', async () => {
      const file = Buffer.concat([fileHeader, chunkHeader('desc', 32), audioDescription]);
      const { format } = await mm.parseBuffer(new Uint8Array(file), { mimeType: cafMimeType });
      expect(format.numberOfSamples, 'format.numberOfSamples').toBeUndefined();
      expect(format.duration, 'format.duration').toBeUndefined();
      expect(format.bitrate, 'format.bitrate').toBeUndefined();
    });

    it('omits derived format fields for a non-positive sample rate', async () => {
      const zeroRateDescription = Buffer.from(audioDescription);
      zeroRateDescription.writeDoubleBE(0, 0);
      const file = Buffer.concat([fileHeader, chunkHeader('desc', 32), zeroRateDescription]);
      const { format } = await mm.parseBuffer(new Uint8Array(file), { mimeType: cafMimeType });
      expect(format.numberOfSamples, 'format.numberOfSamples').toBeUndefined();
      expect(format.duration, 'format.duration').toBeUndefined();
      expect(format.bitrate, 'format.bitrate').toBeUndefined();
    });

    it('bounds decoded Information and Channel Layout entry allocations', () => {
      expect(() =>
        CafToken.parseInfoEntries(
          infoBody([
            ['a', ''],
            ['b', '']
          ]),
          1
        )
      ).to.throw(CafToken.CafContentError, 'Information entry count 2 exceeds entry limit 1');
      expect(() => CafToken.parseChannelDescriptions(new Uint8Array(40), 2, 1)).to.throw(
        CafToken.CafContentError,
        'Channel Layout description count 2 exceeds entry limit 1'
      );
    });

    it.each([
      ['artist', 'artists'],
      ['composer', 'composers'],
      ['lyricist', 'lyricists'],
      ['genre', 'genres']
    ] as const)('bounds comma-separated native %s values before splitting them', async (key, field) => {
      const body = infoBody([[key, 'First,Second']]);
      const file = Buffer.concat([
        fileHeader,
        chunkHeader('desc', audioDescription.length),
        audioDescription,
        chunkHeader('info', body.length),
        body
      ]);
      await expect(mm.parseBuffer(file, { mimeType: cafMimeType }, { maxMetadataEntries: 1 })).rejects.toThrowError({
        asymmetricMatch: (error: Error) =>
          error instanceof CafToken.CafContentError &&
          expect.stringContaining('Comma-separated value count 2 exceeds entry limit 1').asymmetricMatch(error.message)
      });
      const metadata = await mm.parseBuffer(file, { mimeType: cafMimeType }, { maxMetadataEntries: 2 });
      expect(metadata.common[field]).toStrictEqual(['First', 'Second']);
    });

    it('reassembles a large Information chunk from a stream in bounded pieces', async () => {
      const value = 'x'.repeat(100000);
      const body = infoBody([['artist', value]]);
      expect(body.length, 'body larger than a single bounded read').toBeGreaterThan(64 * 1024);
      const file = Buffer.concat([
        fileHeader,
        chunkHeader('desc', 32),
        audioDescription,
        chunkHeader('info', body.length),
        body
      ]);
      const { common } = await mm.parseStream(
        Readable.from([file], { objectMode: false }),
        { mimeType: cafMimeType },
        { maxMemoryAllocation: body.length }
      );
      expect(common.artist).toBe(value);
      expect(common.artists, 'a display credit is not an artist list').toBeUndefined();
    });

    it('rejects an oversized Information chunk from an unknown-length stream before reading its body', async () => {
      const file = Buffer.concat([fileHeader, chunkHeader('desc', 32), audioDescription, chunkHeader('info', 100000)]);
      await expect(
        mm.parseStream(
          Readable.from([file], { objectMode: false }),
          { mimeType: cafMimeType },
          { maxMemoryAllocation: 64 * 1024 }
        )
      ).rejects.toThrowError({
        asymmetricMatch: (error: Error) =>
          error instanceof mm.UnexpectedFileContentError &&
          expect.stringContaining('Metadata size 100000 exceeds allocation limit 65536').asymmetricMatch(error.message)
      });
    });

    it('rejects a truncated Information chunk body from a stream', async () => {
      const value = 'x'.repeat(100000);
      const body = infoBody([['artist', value]]);
      const file = Buffer.concat([
        fileHeader,
        chunkHeader('desc', 32),
        audioDescription,
        chunkHeader('info', body.length),
        body.subarray(0, body.length - 1)
      ]);
      await expect(
        mm.parseStream(Readable.from([file], { objectMode: false }), { mimeType: cafMimeType })
      ).rejects.toThrowError(EndOfStreamError);
    });

    it('handles an unknown-size data chunk from a stream without a known length', async () => {
      const data = Buffer.alloc(4 + 512);
      const file = Buffer.concat([
        fileHeader,
        chunkHeader('desc', 32),
        audioDescription,
        chunkHeader('data', -1),
        data
      ]);
      const { format } = await mm.parseStream(Readable.from([file], { objectMode: false }), { mimeType: cafMimeType });
      expect(format.numberOfSamples, 'format.numberOfSamples').toBeUndefined();
      expect(format.duration, 'format.duration').toBeUndefined();
      expect(format.bitrate, 'format.bitrate').toBeUndefined();
    });
  });

  describe('Parsers', () => {
    const files = [
      'lpcm-le-16bit.caf',
      'ima4.caf',
      'pakt-zero-packets.caf',
      'info-tags.caf',
      'chan-descriptions.caf',
      'data-unknown-size.caf',
      'unknown-chunk.caf',
      'flac-negative-valid-frames.caf'
    ];

    for (const file of files) {
      describe(file, () => {
        for (const parser of Parsers) {
          it(parser.description, async () => {
            const { format } = await parser.parse(path.join(cafSamplePath, file), cafMimeType);
            expect(format.container, 'format.container').toBe('CAF');
            expect(format.sampleRate!, 'format.sampleRate').toBeGreaterThan(0);
          });
        }
      });
    }
  });
});
