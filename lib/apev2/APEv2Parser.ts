import { textDecode } from '@borewit/text-codec';
import * as strtok3 from 'strtok3';
import { StringType, UINT32_LE } from 'token-types';
import { getMaxMetadataEntries, getTokenizerOptions, readBuffer, validateAllocation } from '../common/Allocation.js';
import { BasicParser } from '../common/BasicParser.js';
import { apeTagPreamble } from '../common/MediaFileType.js';
import type { INativeMetadataCollector } from '../common/MetadataCollector.js';
import * as util from '../common/Util.js';
import { id3v1TagLength, isID3v1Header } from '../id3v1/ID3v1Header.js';
import { getLyricsHeaderLength } from '../lyrics3/Lyrics3.js';
import { makeUnexpectedFileContentError } from '../ParseError.js';
import type { IOptions } from '../type.js';
import {
  DataType,
  DescriptorParser,
  Header,
  type IDescriptor,
  type IFooter,
  type IHeader,
  type IOldHeader,
  type ITagItemHeader,
  OldFormatFlag,
  OldHeader,
  TagFooter,
  TagItemHeader
} from './APEv2Token.js';

const tagFormat = 'APEv2';

/** The first version with an APE_DESCRIPTOR: 3.98 */
const descriptorVersion = 3980;

interface IApeInfo {
  descriptor?: IDescriptor;
  header?: IHeader;
  footer?: IFooter;
}

export class ApeContentError extends makeUnexpectedFileContentError('APEv2') {}

function endsInTagFooter(buffer: Uint8Array, end: number): boolean {
  return end >= TagFooter.len && TagFooter.get(buffer, end - TagFooter.len).ID === apeTagPreamble;
}

export function tryParseApeHeader(
  metadata: INativeMetadataCollector,
  tokenizer: strtok3.ITokenizer,
  options: IOptions
) {
  const apeParser = new APEv2Parser(metadata, tokenizer, options);
  return apeParser.tryParseApeHeader();
}

export class APEv2Parser extends BasicParser {
  /**
   * Calculate the media file duration
   * @param ah ApeHeader
   * @return {number} duration in seconds
   */
  public static calculateDuration(ah: IHeader): number {
    return APEv2Parser.calculateNumberOfSamples(ah) / ah.sampleRate;
  }

  /** Number of samples per channel, which are called blocks by Monkey's Audio */
  private static calculateNumberOfSamples(ah: IHeader): number {
    return (ah.totalFrames > 1 ? ah.blocksPerFrame * (ah.totalFrames - 1) : 0) + ah.finalFrameBlocks;
  }

  private static parseTagFooter(
    metadata: INativeMetadataCollector,
    buffer: Uint8Array,
    options: IOptions
  ): Promise<void> {
    const footer = TagFooter.get(buffer, buffer.length - TagFooter.len);
    if (footer.ID !== apeTagPreamble) {
      throw new ApeContentError('Unexpected APEv2 Footer ID preamble value');
    }
    // The footer's size covers the items and the footer: whatever precedes them isn't part of the tag
    const tag = buffer.subarray(Math.max(0, buffer.length - footer.size));
    const apeParser = new APEv2Parser(metadata, strtok3.fromBuffer(tag, getTokenizerOptions(options)), options);
    return apeParser.parseTags(footer);
  }

  private ape: IApeInfo = {};

  /**
   * Parse APEv1 / APEv2 header if header signature found
   */
  public async tryParseApeHeader(): Promise<void> {
    if (this.tokenizer.fileInfo.size && this.tokenizer.fileInfo.size - this.tokenizer.position < TagFooter.len) {
      return;
    }

    const footer = await this.tokenizer.peekToken<IFooter>(TagFooter);
    if (footer.ID === apeTagPreamble) {
      await this.tokenizer.ignore(TagFooter.len);
      return this.parseTags(footer);
    }
    if (this.tokenizer.fileInfo.size) {
      // Without a header, the APEv2 tag is found by its footer, which an ID3v1 tag may follow
      const remaining = this.tokenizer.fileInfo.size - this.tokenizer.position;
      validateAllocation(remaining, this.options, message => new ApeContentError(message));
      const buffer = new Uint8Array(remaining);
      await this.tokenizer.peekBuffer(buffer);
      let end = buffer.length;
      if (!endsInTagFooter(buffer, end) && end >= id3v1TagLength && isID3v1Header(buffer, end - id3v1TagLength)) {
        end -= id3v1TagLength;
        end -= getLyricsHeaderLength(buffer.subarray(0, end));
      }
      if (endsInTagFooter(buffer, end)) {
        await this.tokenizer.ignore(end); // Leave a following ID3v1 tag to its parser
        return APEv2Parser.parseTagFooter(this.metadata, buffer.subarray(0, end), this.options);
      }
    }
  }

  /** Monkey's Audio and WavPack can have an ID3v1 tag after their optional APEv2 tag. */
  public async parseTrailingTags(): Promise<void> {
    await this.tryParseApeHeader();
    if (this.options.skipPostHeaders && this.metadata.hasAny()) {
      return;
    }
    const { size } = this.tokenizer.fileInfo;
    if (size !== undefined && size - this.tokenizer.position >= id3v1TagLength) {
      const { ID3v1Parser } = await import('../id3v1/ID3v1Parser.js');
      await new ID3v1Parser(this.metadata, this.tokenizer, this.options).parse();
    }
  }

  public async parse(): Promise<void> {
    const oldHeader = await this.tokenizer.peekToken<IOldHeader>(OldHeader);

    if (oldHeader.ID !== 'MAC ') {
      throw new ApeContentError('Unexpected descriptor ID');
    }
    if (oldHeader.version < descriptorVersion) {
      return this.parseOld(oldHeader);
    }

    const descriptor = await this.tokenizer.readToken<IDescriptor>(DescriptorParser);
    this.ape.descriptor = descriptor;
    const lenExp = descriptor.descriptorBytes - DescriptorParser.len;
    const header = await (lenExp > 0 ? this.parseDescriptorExpansion(lenExp) : this.parseHeader());

    this.metadata.setAudioOnly();
    await this.tokenizer.ignore(header.forwardBytes);
    return this.parseTrailingTags();
  }

  /** Parse a file which is written before version 3.98 */
  private async parseOld(header: IOldHeader): Promise<void> {
    const start = this.tokenizer.position;
    this.metadata.setAudioOnly();
    this.setFormat(header);

    const { formatFlags, totalFrames } = header;
    await this.tokenizer.ignore(OldHeader.len + (formatFlags & OldFormatFlag.hasPeakLevel ? 4 : 0));
    const seekElements =
      formatFlags & OldFormatFlag.hasSeekElements ? await this.tokenizer.readToken<number>(UINT32_LE) : totalFrames;
    if (totalFrames > 0 && seekElements >= totalFrames) {
      // The size of the audio is not stored: skip up to the last frame, of which the seek table holds the position
      const wavHeaderBytes = formatFlags & OldFormatFlag.createWavHeader ? 0 : header.wavHeaderBytes;
      await this.tokenizer.ignore(wavHeaderBytes + (totalFrames - 1) * UINT32_LE.len);
      const lastFrame = await this.tokenizer.readToken<number>(UINT32_LE);
      await this.tokenizer.ignore(Math.max(0, start + lastFrame - this.tokenizer.position));
    }
    return this.parseTrailingTags();
  }

  public async parseTags(footer: IFooter): Promise<void> {
    if (footer.fields > getMaxMetadataEntries(this.options)) {
      throw new ApeContentError(
        `Tag item count ${footer.fields} exceeds entry limit ${getMaxMetadataEntries(this.options)}`
      );
    }
    const keyBuffer = new Uint8Array(256); // maximum tag key length

    let bytesRemaining = footer.size - TagFooter.len;

    for (let i = 0; i < footer.fields; i++) {
      if (bytesRemaining < TagItemHeader.len) {
        this.metadata.addWarning(
          `APEv2 Tag-header: ${footer.fields - i} items remaining, but no more tag data to read.`
        );
        break;
      }

      // Only APEv2 tag has tag item headers
      const tagItemHeader = await this.tokenizer.readToken<ITagItemHeader>(TagItemHeader);
      bytesRemaining -= TagItemHeader.len;

      // Reserve the value bytes before looking for the key terminator.
      if (tagItemHeader.size >= bytesRemaining) {
        throw new ApeContentError(`Invalid tag item size: ${tagItemHeader.size}`);
      }
      const keyBytes = await this.tokenizer.peekBuffer(keyBuffer, {
        length: Math.min(keyBuffer.length, bytesRemaining - tagItemHeader.size),
        mayBeLess: true
      });
      let zero = keyBuffer.subarray(0, keyBytes).indexOf(0);
      if (zero === -1) {
        throw new ApeContentError('Unterminated tag item key');
      }
      const key = await this.tokenizer.readToken<string>(new StringType(zero, 'ascii'));
      await this.tokenizer.ignore(1);
      bytesRemaining -= key.length + 1;

      if (
        this.tokenizer.fileInfo.size !== undefined &&
        tagItemHeader.size > this.tokenizer.fileInfo.size - this.tokenizer.position
      ) {
        throw new ApeContentError(`Invalid tag item size: ${tagItemHeader.size}`);
      }
      bytesRemaining -= tagItemHeader.size;

      switch (tagItemHeader.flags.dataType) {
        case DataType.text_utf8: {
          // utf-8 text-string
          const value = textDecode(await this.readTagValue(tagItemHeader.size), 'utf-8');
          let valueCount = 1;
          for (let offset = value.indexOf('\0'); offset >= 0; offset = value.indexOf('\0', offset + 1)) {
            ++valueCount;
          }
          if (valueCount > getMaxMetadataEntries(this.options)) {
            throw new ApeContentError(
              `Text value count ${valueCount} exceeds entry limit ${getMaxMetadataEntries(this.options)}`
            );
          }
          const values = value.split(/\x00/g);

          await Promise.all(values.map(val => this.metadata.addTag(tagFormat, key, val)));
          break;
        }

        case DataType.binary: // binary (probably artwork)
          if (this.options.skipCovers) {
            await this.tokenizer.ignore(tagItemHeader.size);
          } else {
            const picData = await this.readTagValue(tagItemHeader.size);

            zero = util.findZero(picData);
            const description = textDecode(picData.subarray(0, zero), 'utf-8');
            const data = picData.subarray(zero + 1);

            await this.metadata.addTag(tagFormat, key, {
              description,
              data
            });
          }
          break;

        case DataType.external_info:
          await this.tokenizer.ignore(tagItemHeader.size);
          break;

        case DataType.reserved:
          this.metadata.addWarning(`APEv2 header declares a reserved datatype for "${key}"`);
          await this.tokenizer.ignore(tagItemHeader.size);
          break;
      }
    }
  }

  private async readTagValue(size: number): Promise<Uint8Array> {
    return readBuffer(this.tokenizer, size, this.options, undefined, message => new ApeContentError(message));
  }

  private async parseDescriptorExpansion(lenExp: number): Promise<{ forwardBytes: number }> {
    await this.tokenizer.ignore(lenExp);
    return this.parseHeader();
  }

  /** @return The duration in seconds */
  private setFormat(header: IHeader): number {
    this.metadata.setFormat('lossless', true);
    this.metadata.setFormat('container', "Monkey's Audio");
    this.metadata.setFormat('codec', "Monkey's Audio");
    this.metadata.setAudioCodec({ name: 'ape' });

    this.metadata.setFormat('bitsPerSample', header.bitsPerSample);
    this.metadata.setFormat('sampleRate', header.sampleRate);
    this.metadata.setFormat('numberOfChannels', header.channel);
    this.metadata.setFormat('numberOfSamples', APEv2Parser.calculateNumberOfSamples(header));
    const duration = APEv2Parser.calculateDuration(header);
    this.metadata.setFormat('duration', duration);
    return duration;
  }

  private async parseHeader(): Promise<{ forwardBytes: number }> {
    const header = await this.tokenizer.readToken(Header);
    const duration = this.setFormat(header);

    if (!this.ape.descriptor) {
      throw new ApeContentError('Missing APE descriptor');
    }

    const frameDataBytes = this.ape.descriptor.apeFrameDataBytesHigh * 2 ** 32 + this.ape.descriptor.apeFrameDataBytes;
    if (duration > 0) {
      this.metadata.setFormat('bitrate', (frameDataBytes * 8) / duration);
    }

    return {
      forwardBytes:
        this.ape.descriptor.seekTableBytes +
        this.ape.descriptor.headerDataBytes +
        frameDataBytes +
        this.ape.descriptor.terminatingDataBytes
    };
  }
}

export class APEv2TagParser extends APEv2Parser {
  public override async parse(): Promise<void> {
    const header = await this.tokenizer.readToken(TagFooter);
    if (
      header.ID !== apeTagPreamble ||
      header.version !== 2000 ||
      !header.flags.isHeader ||
      header.size < TagFooter.len
    ) {
      throw new ApeContentError('Invalid leading APEv2 tag header');
    }
    const itemsEnd = this.tokenizer.position + header.size - TagFooter.len;
    const fileSize = this.tokenizer.fileInfo.size;
    if (fileSize !== undefined && itemsEnd > fileSize) {
      throw new ApeContentError('Leading APEv2 tag exceeds file size');
    }
    await this.parseTags(header);
    const padding = itemsEnd - this.tokenizer.position;
    if (padding > 0 && (await this.tokenizer.ignore(padding)) !== padding) {
      throw new ApeContentError('Truncated leading APEv2 tag');
    }

    // Writers disagree on the footer flag. Consume a matching footer when present.
    const footerBytes = new Uint8Array(TagFooter.len);
    if ((await this.tokenizer.peekBuffer(footerBytes, { mayBeLess: true })) === TagFooter.len) {
      const footer = TagFooter.get(footerBytes, 0);
      if (
        footer.ID === header.ID &&
        !footer.flags.isHeader &&
        footer.version === header.version &&
        footer.size === header.size &&
        footer.fields === header.fields
      ) {
        await this.tokenizer.ignore(TagFooter.len);
      }
    }
  }
}
