import type { ITokenizer } from 'strtok3';
import * as Token from 'token-types';
import type { INativeMetadataCollector } from '../../common/MetadataCollector.js';
import type { IOptions } from '../../type.js';
import type { IPageHeader } from '../OggToken.js';
import { VorbisStream } from '../vorbis/VorbisStream.js';

import * as Opus from './Opus.js';
import { OpusContentError } from './Opus.js';

/**
 * Opus parser
 * Internet Engineering Task Force (IETF) - RFC 6716
 * Used by OggStream
 */
export class OpusStream extends VorbisStream {
  private idHeader: Opus.IIdHeader = null as unknown as Opus.IIdHeader;
  private audioOffset = -1;
  private tokenizer: ITokenizer;

  constructor(metadata: INativeMetadataCollector, options: IOptions, tokenizer: ITokenizer) {
    super(metadata, options);
    this.tokenizer = tokenizer;
    this.durationOnLastPage = true;
    this.parsePacketsOnPageEnd = true;
  }

  /**
   * Parse first Opus Ogg page
   * @param {IPageHeader} header
   * @param {Uint8Array} pageData
   */
  protected parseFirstPage(_header: IPageHeader, pageData: Uint8Array) {
    this.metadata.setFormat('codec', 'Opus');
    this.metadata.setFormat('lossless', false);
    // Parse Opus ID Header
    this.idHeader = new Opus.IdHeader(pageData.length).get(pageData, 0);
    if (this.idHeader.magicSignature !== 'OpusHead') {
      throw new OpusContentError('Illegal ogg/Opus magic-signature');
    }
    // RFC 7845, 5.1: an input sample rate of 0 is unspecified; Opus is decoded at 48 kHz
    this.metadata.setFormat('sampleRate', this.idHeader.inputSampleRate || 48000);
    this.metadata.setFormat('numberOfChannels', this.idHeader.channelCount);
    this.metadata.setAudioOnly();
  }

  protected async parseFullPage(pageData: Uint8Array): Promise<void> {
    const magicSignature = new Token.StringType(8, 'ascii').get(pageData, 0);
    switch (magicSignature) {
      case 'OpusTags':
        await this.parseUserCommentList(pageData, 8);
        // OpusTags now finishes before reading audio. Keep the summary estimate
        // independent of artwork size and the size of the first audio page.
        this.audioOffset = this.tokenizer.position;
        break;

      default:
        break;
    }
  }

  public calculateDuration(endOfStream: boolean, lastPageHeader = this.lastPageHeader) {
    if (
      lastPageHeader &&
      (endOfStream || lastPageHeader.headerType.lastPage) &&
      lastPageHeader.absoluteGranulePosition >= 0
    ) {
      // Calculate duration from last page we already read
      // A stream without audio ends before the pre-skip
      const pos_48bit = Math.max(0, lastPageHeader.absoluteGranulePosition - this.idHeader.preSkip);
      this.metadata.setFormat('numberOfSamples', pos_48bit);
      this.metadata.setFormat('duration', pos_48bit / 48000);

      if (this.audioOffset !== -1 && this.tokenizer.fileInfo.size && this.metadata.format.duration) {
        const dataSize = this.tokenizer.fileInfo.size - this.audioOffset;
        this.metadata.setFormat('bitrate', (8 * dataSize) / this.metadata.format.duration);
      }
    }
  }
}
