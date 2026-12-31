import { textDecode } from '@borewit/text-codec';
import * as strtok3 from 'strtok3';
import * as Token from 'token-types';
import { getMaxMetadataEntries } from '../common/Allocation.js';
import { BasicParser } from '../common/BasicParser.js';
import { FourCcToken } from '../common/FourCC.js';
import { isMultiByteUtf8 } from '../common/Util.js';
import { parseEmbeddedID3v2 } from '../id3v2/EmbeddedID3v2.js';
import * as iff from '../iff/index.js';
import * as AiffToken from './AiffToken.js';
import { AiffContentError, type CompressionTypeCode, compressionTypes, uncompressedTypes } from './AiffToken.js';

/**
 * AIFF - Audio Interchange File Format
 *
 * Ref:
 * - http://www-mmsp.ece.mcgill.ca/Documents/AudioFormats/AIFF/AIFF.html
 * - http://www-mmsp.ece.mcgill.ca/Documents/AudioFormats/AIFF/Docs/AIFF-1.3.pdf
 */
export class AIFFParser extends BasicParser {
  private isCompressed: boolean | null = null;
  private soundDataBytes: number | undefined;
  private soundDataComplete = false;
  private utf8TextWarned = false;
  private common: AiffToken.ICommon | undefined;

  public async parse(): Promise<void> {
    const header = await this.readToken<iff.IChunkHeader>(iff.Header);
    if (header.chunkID !== 'FORM') {
      throw new AiffContentError("Invalid Chunk-ID, expected 'FORM'"); // Not AIFF format
    }

    const type = await this.readToken<string>(FourCcToken);
    switch (type) {
      case 'AIFF':
        this.metadata.setFormat('container', type);
        this.isCompressed = false;
        break;

      case 'AIFC':
        this.metadata.setFormat('container', 'AIFF-C');
        this.isCompressed = true;
        break;

      default:
        throw new AiffContentError(`Unsupported AIFF type: ${type}`);
    }
    this.metadata.setFormat('lossless', !this.isCompressed);
    this.metadata.setAudioOnly();

    let remaining = header.chunkSize - FourCcToken.len;
    if (remaining < 0) {
      throw new AiffContentError(`Invalid FORM chunk size: ${header.chunkSize}`);
    }
    try {
      while (remaining >= iff.Header.len) {
        const chunkHeader = await this.readToken<iff.IChunkHeader>(iff.Header);
        remaining -= iff.Header.len;
        const available = this.tokenizer.fileInfo.size;
        if (
          chunkHeader.chunkSize > remaining ||
          (available !== undefined && chunkHeader.chunkSize > available - this.tokenizer.position)
        ) {
          throw new AiffContentError(
            `Chunk ${chunkHeader.chunkID} size ${chunkHeader.chunkSize} exceeds remaining FORM data`
          );
        }

        const nextChunk = 2 * Math.round(chunkHeader.chunkSize / 2);
        const bytesRead = await this.readData(chunkHeader);
        const ignored = await this.tokenizer.ignore(nextChunk - bytesRead);
        if (chunkHeader.chunkID === 'SSND') {
          this.soundDataComplete = ignored === nextChunk - bytesRead;
        }
        remaining -= nextChunk;
      }
    } catch (err) {
      if (!(err instanceof strtok3.EndOfStreamError)) {
        throw err;
      }
    }

    // Apple IMA4 COMM stores packet counts; some encoders already store decoded
    // frames. Only expand counts corroborated by the complete SSND payload.
    // Each packet contains 64 frames in 34 bytes per channel.
    // A positive rate can overflow Number without changing the packet size.
    const common = this.common;
    if (
      common?.compressionType === 'ima4' &&
      common.numChannels > 0 &&
      common.numSampleFrames > 0 &&
      common.sampleRate > 0 &&
      this.soundDataComplete &&
      this.soundDataBytes === common.numSampleFrames * common.numChannels * 34
    ) {
      this.setFrameCount(common.numSampleFrames * 64);
    }

    // COMM and SSND can appear in either order.
    const duration = this.metadata.format.duration;
    if (this.soundDataBytes !== undefined && duration !== undefined && duration > 0) {
      const bitrate = (8 * this.soundDataBytes) / duration;
      if (Number.isFinite(bitrate)) {
        this.metadata.setFormat('bitrate', bitrate);
      }
    }
  }

  private setFrameCount(samples: number): void {
    this.metadata.setFormat('numberOfSamples', samples);
    const rate = this.metadata.format.sampleRate;
    const duration = rate === undefined ? undefined : samples / rate;
    this.metadata.setFormat('duration', Number.isFinite(duration) ? duration : undefined);
  }

  public async readData(header: iff.IChunkHeader): Promise<number> {
    switch (header.chunkID) {
      case 'COMM': {
        // The Common Chunk
        if (this.isCompressed === null) {
          throw new AiffContentError('Failed to parse AIFF.COMM chunk when compression type is unknown');
        }
        const common = await this.readToken<AiffToken.ICommon>(new AiffToken.Common(header, this.isCompressed));
        this.common = common;
        if (common.compressionType && uncompressedTypes.has(common.compressionType)) {
          this.metadata.setFormat('lossless', true);
        }
        this.metadata.setFormat('bitsPerSample', common.sampleSize);
        const rate = common.sampleRate;
        this.metadata.setFormat('sampleRate', Number.isFinite(rate) && rate > 0 ? rate : undefined);
        this.metadata.setFormat('numberOfChannels', common.numChannels);
        this.setFrameCount(common.numSampleFrames);
        this.metadata.setAudioCodec({
          name: AiffToken.getCodec(common),
          id: common.compressionType,
          // AIFF-C names its compression; AIFF has none
          description: common.compressionType ? common.compressionName || undefined : undefined
        });
        if (common.compressionName || common.compressionType) {
          this.metadata.setFormat(
            'codec',
            common.compressionName ?? compressionTypes[common.compressionType as CompressionTypeCode]
          );
        }
        return header.chunkSize;
      }

      case 'ID3 ': {
        // ID3-meta-data
        await parseEmbeddedID3v2(this.metadata, this.tokenizer, this.options, header.chunkSize);
        return header.chunkSize;
      }

      case 'SSND': {
        this.soundDataComplete = false;
        if (header.chunkSize < AiffToken.SoundDataHeader.len) {
          throw new AiffContentError('SSND chunk is too small to contain its header');
        }
        const sound = await this.readToken(AiffToken.SoundDataHeader);
        const payloadSize = header.chunkSize - AiffToken.SoundDataHeader.len;
        if (sound.offset > payloadSize) {
          throw new AiffContentError('SSND alignment offset exceeds its payload size');
        }
        this.soundDataBytes = payloadSize - sound.offset;
        return AiffToken.SoundDataHeader.len;
      }

      case 'NAME': // Sample name chunk
      case 'AUTH': // Author chunk
      case '(c) ': // Copyright chunk
      case 'ANNO': // Annotation chunk
        return this.readTextChunk(header);

      case 'COMT': // Comments chunk
        return this.readCommentsChunk(header);

      default:
        return 0;
    }
  }

  public async readTextChunk(header: iff.IChunkHeader): Promise<number> {
    const bytes = await this.readToken(new Token.Uint8ArrayType(header.chunkSize));
    await this.addText(header.chunkID, bytes);
    return header.chunkSize;
  }

  private async readCommentsChunk(header: iff.IChunkHeader): Promise<number> {
    const bytes = await this.readToken(new Token.Uint8ArrayType(header.chunkSize));
    if (bytes.length < 2) {
      this.metadata.addWarning('Truncated AIFF comments chunk');
      return header.chunkSize;
    }
    const numComments = Token.UINT16_BE.get(bytes, 0);
    const maxEntries = getMaxMetadataEntries(this.options);
    if (numComments > maxEntries) {
      throw new AiffContentError(`Comment count ${numComments} exceeds entry limit ${maxEntries}`);
    }
    let offset = 2;
    for (let i = 0; i < numComments; ++i) {
      if (offset + 8 > bytes.length) {
        this.metadata.addWarning('Truncated AIFF comments chunk');
        break;
      }
      const marker = Token.INT16_BE.get(bytes, offset + 4);
      const count = Token.UINT16_BE.get(bytes, offset + 6);
      const textStart = offset + 8;
      const textEnd = textStart + count;
      if (textEnd > bytes.length) {
        this.metadata.addWarning('Truncated AIFF comments chunk');
        break;
      }
      if (marker === 0) {
        await this.addText('COMT', bytes.subarray(textStart, textEnd));
      }
      offset = textEnd + (count & 1); // the text is padded to an even length
    }
    return header.chunkSize;
  }

  private async addText(id: string, bytes: Uint8Array): Promise<void> {
    // The text should be ASCII, but applications such as FFmpeg write UTF-8
    const isUtf8 = isMultiByteUtf8(bytes);
    if (isUtf8 && !this.utf8TextWarned) {
      this.utf8TextWarned = true;
      this.metadata.addWarning('AIFF text chunks are read as UTF-8, not as ASCII');
    }
    const value = textDecode(bytes, isUtf8 ? 'utf-8' : 'ascii');
    let valueCount = 1;
    for (let offset = value.indexOf('\0'); offset >= 0; offset = value.indexOf('\0', offset + 1)) {
      ++valueCount;
    }
    const maxEntries = getMaxMetadataEntries(this.options);
    if (valueCount > maxEntries) {
      throw new AiffContentError(`Text value count ${valueCount} exceeds entry limit ${maxEntries}`);
    }
    const values = value
      .split('\0')
      .map(v => v.trim())
      .filter(v => v?.length);
    await Promise.all(values.map(v => this.metadata.addTag('AIFF', id, v)));
  }
}
