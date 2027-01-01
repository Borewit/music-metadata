import * as strtok3 from 'strtok3';
import * as Token from 'token-types';
import { getMaxMetadataEntries } from '../common/Allocation.js';
import { BasicParser } from '../common/BasicParser.js';
import { getAacProfile, getPcmCodec } from '../common/Codec.js';
import { FlacContentError, parseFlacFrameHeader, validateFlacFrameCrc8 } from '../flac/FlacToken.js';
import type { AudioCodec } from '../type.js';
import * as CafToken from './CafToken.js';
import { CafContentError, type IAudioDescription, type IPacketTableHeader } from './CafToken.js';

interface ICodecInfo {
  /** Text of the deprecated `format.codec` */
  codec: string;
  /** Not set for uncompressed audio, of which the codec depends on the format flags */
  name?: AudioCodec;
  lossless: boolean;
}

// Unrecognised mFormatID values are reported as-is, without claiming losslessness.
const codecByFormatId: Record<string, ICodecInfo> = {
  lpcm: { codec: 'PCM', lossless: true },
  'ac-3': { codec: 'ac-3', name: 'ac3', lossless: false },
  'ec-3': { codec: 'ec-3', name: 'eac3', lossless: false },
  opus: { codec: 'opus', name: 'opus', lossless: false },
  samr: { codec: 'samr', name: 'amr_nb', lossless: false },
  sawb: { codec: 'sawb', name: 'amr_wb', lossless: false },
  agsm: { codec: 'agsm', name: 'gsm', lossless: false },
  Qclp: { codec: 'Qclp', name: 'qcelp', lossless: false },
  MAC3: { codec: 'MAC3', name: 'mace3', lossless: false },
  MAC6: { codec: 'MAC6', name: 'mace6', lossless: false },
  ima4: { codec: 'IMA4 ADPCM', name: 'adpcm_ima_qt', lossless: false },
  alac: { codec: 'ALAC', name: 'alac', lossless: true },
  flac: { codec: 'FLAC', name: 'flac', lossless: true },
  ulaw: { codec: 'ITU-T G.711 mu-law', name: 'pcm_mulaw', lossless: false },
  alaw: { codec: 'ITU-T G.711 A-law', name: 'pcm_alaw', lossless: false },
  '.mp1': { codec: 'MPEG-1 Layer I', name: 'mp1', lossless: false },
  '.mp2': { codec: 'MPEG-1 Layer II', name: 'mp2', lossless: false },
  '.mp3': { codec: 'MPEG-1 Layer III', name: 'mp3', lossless: false },
  'aac ': { codec: 'AAC', name: 'aac', lossless: false },
  aace: { codec: 'AAC', name: 'aac', lossless: false },
  aacf: { codec: 'AAC', name: 'aac', lossless: false },
  aacg: { codec: 'AAC', name: 'aac', lossless: false },
  aach: { codec: 'AAC', name: 'aac', lossless: false },
  aacl: { codec: 'AAC', name: 'aac', lossless: false },
  aacp: { codec: 'AAC', name: 'aac', lossless: false }
};

const editCountLen = 4;
const numEntriesLen = 4;

/**
 * CAF - Core Audio File Format
 *
 * Ref: https://developer.apple.com/library/archive/documentation/MusicAudio/Reference/CAFSpec/CAF_spec/CAF_spec.html
 */
export class CafParser extends BasicParser {
  private desc: IAudioDescription | undefined;
  private packetTable: IPacketTableHeader | undefined;
  private dataBytes: number | undefined;
  private flacFrameBitDepth: number | undefined;
  private expectedFirstChunk = true;
  private reachedEndOfFile = false;

  public async parse(): Promise<void> {
    const header = await this.tokenizer.readToken<CafToken.ICafFileHeader>(CafToken.FileHeader);
    if (header.fileType !== 'caff') {
      throw new CafContentError(`Invalid file-type, expected 'caff', found '${header.fileType}'`);
    }

    this.metadata.setFormat('container', 'CAF');
    this.metadata.setAudioOnly();

    while (!this.reachedEndOfFile && !this.endOfFileReached()) {
      let chunkHeader: CafToken.ICafChunkHeader;
      try {
        chunkHeader = await this.tokenizer.readToken<CafToken.ICafChunkHeader>(CafToken.ChunkHeader);
      } catch (error) {
        if (error instanceof strtok3.EndOfStreamError) {
          break;
        }
        throw error;
      }
      if (this.expectedFirstChunk) {
        this.expectedFirstChunk = false;
        if (chunkHeader.chunkType !== 'desc') {
          throw new CafContentError(`Expected an Audio Description chunk, found '${chunkHeader.chunkType}'`);
        }
      }
      await this.readChunk(chunkHeader);
    }

    if (!this.desc) {
      throw new CafContentError('Missing Audio Description chunk');
    }
    // A Magic Cookie may follow the Audio Data chunk.
    if (this.metadata.format.bitsPerSample === undefined && this.flacFrameBitDepth !== undefined) {
      this.metadata.setFormat('bitsPerSample', this.flacFrameBitDepth);
    }
    this.applyDerivedFormat();
  }

  private endOfFileReached(): boolean {
    const { size } = this.tokenizer.fileInfo;
    return size !== undefined && size - this.tokenizer.position < CafToken.ChunkHeader.len;
  }

  private async readChunk(header: CafToken.ICafChunkHeader): Promise<void> {
    switch (header.chunkType) {
      case 'desc':
        return this.readAudioDescription(header.chunkSize);

      case 'kuki':
        return this.readMagicCookie(header.chunkSize);

      case 'pakt':
        return this.readPacketTable(header.chunkSize);

      case 'data':
        return this.readAudioData(header.chunkSize);

      case 'info':
        return this.readInfo(header.chunkSize);

      case 'chan':
        return this.readChannelLayout(header.chunkSize);

      default:
        return this.skipUnknownChunk(header.chunkSize);
    }
  }

  private async readAudioDescription(chunkSize: number): Promise<void> {
    if (chunkSize < CafToken.AudioDescription.len) {
      throw new CafContentError(
        `Audio Description chunk size ${chunkSize} is smaller than ${CafToken.AudioDescription.len}`
      );
    }
    this.desc = await this.tokenizer.readToken<IAudioDescription>(CafToken.AudioDescription);
    await this.tokenizer.ignore(chunkSize - CafToken.AudioDescription.len);
    this.applyAudioDescription(this.desc);
  }

  private applyAudioDescription(desc: IAudioDescription): void {
    this.metadata.setFormat('sampleRate', desc.sampleRate);
    this.metadata.setFormat('numberOfChannels', desc.channelsPerFrame);
    if (desc.bitsPerChannel > 0) {
      this.metadata.setFormat('bitsPerSample', desc.bitsPerChannel);
    }

    const codec = codecByFormatId[desc.formatId];
    this.metadata.setFormat('codec', codec ? codec.codec : desc.formatId);
    this.metadata.setAudioCodec({
      name:
        desc.formatId === 'lpcm'
          ? getPcmCodec(desc.bitsPerChannel, {
              float: (desc.formatFlags & 1) !== 0,
              bigEndian: (desc.formatFlags & 2) === 0
            })
          : codec?.name,
      id: desc.formatId,
      // The format flags of `aac ` are the MPEG-4 Audio Object Type; zero when not given
      profile: desc.formatId === 'aac ' ? getAacProfile(desc.formatFlags) : undefined
    });
    if (codec) {
      this.metadata.setFormat('lossless', codec.lossless);
    }
  }

  private async readMagicCookie(chunkSize: number): Promise<void> {
    // The Audio Description chunk has no bits per channel for compressed audio
    if (!this.desc || this.desc.bitsPerChannel > 0 || chunkSize < 0) {
      return this.skipUnknownChunk(chunkSize);
    }
    const buffer = new Uint8Array(Math.min(chunkSize, CafToken.maxMagicCookieLen));
    const bytesRead = await this.tokenizer.readBuffer(buffer, { mayBeLess: true });
    const bitDepth = CafToken.parseMagicCookieBitDepth(this.desc.formatId, buffer.subarray(0, bytesRead));
    if (bitDepth) {
      this.metadata.setFormat('bitsPerSample', bitDepth);
    }
    await this.tokenizer.ignore(chunkSize - bytesRead);
  }

  private async readPacketTable(chunkSize: number): Promise<void> {
    const desc = this.desc;
    if (!desc) {
      throw new CafContentError('Packet Table chunk found before the Audio Description chunk');
    }
    if (chunkSize < CafToken.PacketTableHeader.len) {
      throw new CafContentError(
        `Packet Table chunk size ${chunkSize} is smaller than ${CafToken.PacketTableHeader.len}`
      );
    }
    this.validateChunkAvailability(chunkSize, 'Packet Table');
    const packetTable = await this.tokenizer.readToken<IPacketTableHeader>(CafToken.PacketTableHeader);
    const body = await this.readChunkBody(chunkSize - CafToken.PacketTableHeader.len, 'Packet Table');
    CafToken.decodePacketTableEntries(body, desc, packetTable.numberPackets);
    this.packetTable = packetTable;
  }

  private async readAudioData(chunkSize: number): Promise<void> {
    if (chunkSize >= 0 && chunkSize < editCountLen) {
      throw new CafContentError(`Audio Data chunk size ${chunkSize} is too small to hold mEditCount`);
    }
    if (chunkSize >= 0) {
      this.validateChunkAvailability(chunkSize, 'Audio Data');
    }
    if ((await this.tokenizer.ignore(editCountLen)) !== editCountLen) {
      throw new strtok3.EndOfStreamError();
    }

    const { size } = this.tokenizer.fileInfo;
    // With neither size known, the parser may return before any audio arrives.
    const available =
      chunkSize === -1 ? (size ?? this.tokenizer.position) - this.tokenizer.position : chunkSize - editCountLen;
    if (available > 0 && this.desc?.formatId === 'flac' && this.metadata.format.bitsPerSample === undefined) {
      this.flacFrameBitDepth = await this.peekFlacFrameBitDepth(Math.min(16, available));
    }

    if (chunkSize === -1) {
      this.reachedEndOfFile = true; // Runs to the end of the file, nothing can follow
      if (size !== undefined) {
        this.dataBytes = size - this.tokenizer.position;
        await this.tokenizer.ignore(this.dataBytes);
        return;
      }
      if (!this.options.duration) {
        return;
      }
      const desc = this.desc;
      if (
        !desc ||
        desc.sampleRate <= 0 ||
        this.deriveFrameCount(desc) !== undefined ||
        desc.bytesPerPacket <= 0 ||
        desc.framesPerPacket <= 0
      ) {
        // A packet table may already supply duration; variable packets cannot use a byte count.
        return;
      }
      this.dataBytes = await this.readToPhysicalEof();
      return;
    }

    const dataBytes = chunkSize - editCountLen;
    if ((await this.tokenizer.ignore(dataBytes)) !== dataBytes) {
      throw new strtok3.EndOfStreamError();
    }
    this.dataBytes = dataBytes;
  }

  private async peekFlacFrameBitDepth(length: number): Promise<number | undefined> {
    try {
      const buffer = new Uint8Array(length);
      const bytesRead = await this.tokenizer.peekBuffer(buffer, { mayBeLess: true });
      const bytes = buffer.subarray(0, bytesRead);
      const header = parseFlacFrameHeader(bytes, 0);
      if (validateFlacFrameCrc8(bytes, header.crc8Position, header.storedCrc8)) {
        return header.bitsPerSample;
      }
    } catch (error) {
      if (!(error instanceof FlacContentError || error instanceof strtok3.EndOfStreamError)) {
        throw error;
      }
    }
    return undefined;
  }

  /**
   * Consume the remaining input, counting bytes until physical end-of-stream.
   * Only needed for duration recovery when neither the data chunk nor the input declares a size.
   */
  private async readToPhysicalEof(): Promise<number> {
    const buffer = new Uint8Array(64 * 1024);
    let bytes = 0;
    for (;;) {
      const read = await this.tokenizer.readBuffer(buffer, { mayBeLess: true });
      if (read === 0) {
        return bytes;
      }
      bytes += read;
    }
  }

  private async readInfo(chunkSize: number): Promise<void> {
    if (chunkSize < numEntriesLen) {
      throw new CafContentError(`Information chunk size ${chunkSize} is too small to hold mNumEntries`);
    }
    const body = await this.readChunkBody(chunkSize, 'Information');
    const entries = CafToken.parseInfoEntries(body, getMaxMetadataEntries(this.options));
    for (const { key, value } of entries) {
      if (['artist', 'composer', 'lyricist', 'genre'].includes(key)) {
        let count = 1;
        for (let offset = value.indexOf(','); offset >= 0; offset = value.indexOf(',', offset + 1)) {
          ++count;
        }
        if (count > getMaxMetadataEntries(this.options)) {
          throw new CafContentError(
            `Comma-separated value count ${count} exceeds entry limit ${getMaxMetadataEntries(this.options)}`
          );
        }
      }
      await this.metadata.addTag('CAF', key, value);
    }
  }

  private async readChannelLayout(chunkSize: number): Promise<void> {
    if (chunkSize < CafToken.ChannelLayoutHeader.len) {
      throw new CafContentError(
        `Channel Layout chunk size ${chunkSize} is smaller than ${CafToken.ChannelLayoutHeader.len}`
      );
    }
    this.validateChunkAvailability(chunkSize, 'Channel Layout');
    const header = await this.tokenizer.readToken<CafToken.IChannelLayoutHeader>(CafToken.ChannelLayoutHeader);

    const descriptionLen = header.numberChannelDescriptions * CafToken.channelDescriptionLen;
    const bodyLen = CafToken.ChannelLayoutHeader.len + descriptionLen;
    if (bodyLen > chunkSize) {
      throw new CafContentError(
        `Channel Layout chunk declares ${header.numberChannelDescriptions} description(s) which exceed its size of ${chunkSize}`
      );
    }

    const descriptions =
      descriptionLen > 0
        ? CafToken.parseChannelDescriptions(
            await this.readChunkBody(descriptionLen, 'Channel Layout'),
            header.numberChannelDescriptions,
            getMaxMetadataEntries(this.options)
          )
        : [];

    await this.addChannelLayout(header, descriptions);
    await this.tokenizer.ignore(chunkSize - bodyLen);
  }

  private async addChannelLayout(
    header: CafToken.IChannelLayoutHeader,
    descriptions: CafToken.IChannelDescription[]
  ): Promise<void> {
    await this.metadata.addTag('CAF', 'channelLayoutTag', header.channelLayoutTag);
    await this.metadata.addTag('CAF', 'channelLayoutBitmap', header.channelBitmap);
    if (descriptions.length > 0) {
      // No common tag describes channel order so keep the complete descriptions
      await this.metadata.addTag('CAF', 'channelLayoutDescriptions', descriptions);
    }
  }

  /**
   * Rejects a whole chunk whose declared size exceeds the remaining input.
   * Only applicable when the total input size is known.
   */
  private validateChunkAvailability(chunkSize: number, chunkType: string): void {
    const { size } = this.tokenizer.fileInfo;
    if (size !== undefined) {
      const available = size - this.tokenizer.position;
      if (chunkSize > available) {
        throw new CafContentError(`${chunkType} chunk size ${chunkSize} exceeds available input size ${available}`);
      }
    }
  }

  /**
   * Reads a chunk body without trusting its declared size.
   * @param chunkSize Declared body size
   * @param chunkType Chunk name for error messages
   */
  private async readChunkBody(chunkSize: number, chunkType: string): Promise<Uint8Array> {
    this.validateChunkAvailability(chunkSize, chunkType);
    return this.readToken(new Token.Uint8ArrayType(chunkSize));
  }

  private async skipUnknownChunk(chunkSize: number): Promise<void> {
    if (chunkSize < 0) {
      throw new CafContentError(`Chunk size ${chunkSize} may only be -1 for an Audio Data chunk`);
    }
    await this.tokenizer.ignore(chunkSize);
  }

  // Deferred: the packet table and audio payload may arrive after the description
  private applyDerivedFormat(): void {
    const desc = this.desc;
    if (!desc || desc.sampleRate <= 0) {
      return;
    }
    const frames = this.deriveFrameCount(desc);
    if (frames === undefined) {
      return;
    }
    const duration = frames / desc.sampleRate;
    this.metadata.setFormat('numberOfSamples', frames);
    this.metadata.setFormat('duration', duration);
    if (this.dataBytes !== undefined) {
      this.metadata.setFormat('bitrate', (8 * this.dataBytes) / duration);
    }
  }

  private deriveFrameCount(desc: IAudioDescription): number | undefined {
    const packetTable = this.packetTable;
    if (packetTable) {
      // Signed field, writers emit negative values. Already excludes priming and remainder frames.
      if (packetTable.numberValidFrames > 0) {
        return packetTable.numberValidFrames;
      }
    }
    if (desc.bytesPerPacket > 0 && desc.framesPerPacket > 0 && this.dataBytes !== undefined) {
      // Count only complete packets so truncated payloads cannot inflate the extent.
      const frames = Math.floor(this.dataBytes / desc.bytesPerPacket) * desc.framesPerPacket;
      if (frames > 0) {
        return frames;
      }
    }
    return undefined;
  }
}
