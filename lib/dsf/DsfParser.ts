import { AbstractID3v1Parser } from '../id3v1/AbstractID3v1Parser.js';
import { parseID3v2 } from '../id3v2/ID3v2Loader.js';
import { ID3v2Header } from '../id3v2/ID3v2Token.js';
import { makeUnexpectedFileContentError } from '../ParseError.js';
import {
  ChunkHeader,
  DsdChunk,
  FormatChunk,
  FormatId,
  type IChunkHeader,
  type IDsdChunk,
  type IFormatChunk
} from './DsfChunk.js';

export class DsdContentParseError extends makeUnexpectedFileContentError('DSD') {}

/**
 * DSF (dsd stream file) File Parser
 * Ref: https://dsd-guide.com/sites/default/files/white-papers/DSFFileFormatSpec_E.pdf
 */
export class DsfParser extends AbstractID3v1Parser {
  public async parseAudioData(): Promise<void> {
    const p0 = this.tokenizer.position; // mark start position, normally 0
    const chunkHeader = await this.tokenizer.readToken<IChunkHeader>(ChunkHeader);

    if (chunkHeader.id !== 'DSD ') {
      throw new DsdContentParseError('Invalid chunk signature');
    }

    if (chunkHeader.size !== BigInt(ChunkHeader.len + DsdChunk.len)) {
      throw new DsdContentParseError(`Invalid DSD chunk size: ${chunkHeader.size}`);
    }

    this.metadata.setFormat('container', 'DSF');
    this.metadata.setFormat('lossless', true);
    this.metadata.setAudioOnly();

    const dsdChunk = await this.tokenizer.readToken<IDsdChunk>(DsdChunk);

    if (dsdChunk.fileSize < chunkHeader.size) {
      throw new DsdContentParseError(`Invalid DSF file size: ${dsdChunk.fileSize}`);
    }

    await this.parseChunks(dsdChunk.fileSize - chunkHeader.size);

    if (dsdChunk.metadataPointer === 0n) {
      return;
    }

    const metadataOffset = dsdChunk.metadataPointer - BigInt(this.tokenizer.position - p0);

    if (
      metadataOffset < 0n ||
      metadataOffset > BigInt(Number.MAX_SAFE_INTEGER) ||
      dsdChunk.metadataPointer + BigInt(ID3v2Header.len) > dsdChunk.fileSize
    ) {
      throw new DsdContentParseError(`Invalid metadata pointer: ${dsdChunk.metadataPointer}`);
    }

    await this.tokenizer.ignore(Number(metadataOffset));

    return parseID3v2(this.metadata, this.tokenizer, this.options);
  }

  private async parseChunks(bytesRemaining: bigint): Promise<void> {
    const chunkHeaderSize = BigInt(ChunkHeader.len);

    while (bytesRemaining >= chunkHeaderSize) {
      const chunkHeader = await this.tokenizer.readToken<IChunkHeader>(ChunkHeader);

      if (chunkHeader.size < chunkHeaderSize) {
        throw new DsdContentParseError(`Invalid ${chunkHeader.id} chunk size: ${chunkHeader.size}`);
      }

      if (chunkHeader.size > bytesRemaining) {
        throw new DsdContentParseError(`${chunkHeader.id} chunk exceeds remaining file size`);
      }

      const payloadSize = chunkHeader.size - chunkHeaderSize;

      switch (chunkHeader.id) {
        case 'fmt ': {
          if (payloadSize < BigInt(FormatChunk.len)) {
            throw new DsdContentParseError(`Invalid fmt chunk size: ${chunkHeader.size}`);
          }

          const formatChunk = await this.tokenizer.readToken<IFormatChunk>(FormatChunk);

          // A DSD sample is one bit. "Bits per sample" is 1 or 8, and tells the bit order of the data bytes:
          // least or most significant bit first
          const bitsPerSample = 1;

          if (formatChunk.formatID === FormatId.dsdRaw) {
            this.metadata.setFormat('codec', 'DSD');
            this.metadata.setAudioCodec({
              name: formatChunk.bitsPerSample === 8 ? 'dsd_msbf_planar' : 'dsd_lsbf_planar'
            });
          }
          this.metadata.setFormat('numberOfChannels', formatChunk.channelNum);
          this.metadata.setFormat('sampleRate', formatChunk.samplingFrequency);
          this.metadata.setFormat('bitsPerSample', bitsPerSample);
          this.metadata.setFormat('numberOfSamples', Number(formatChunk.sampleCount));
          this.metadata.setFormat('duration', Number(formatChunk.sampleCount) / formatChunk.samplingFrequency);

          const bitrate = bitsPerSample * formatChunk.samplingFrequency * formatChunk.channelNum;

          this.metadata.setFormat('bitrate', bitrate);

          return; // We got what we want, stop further processing of chunks
        }

        default:
          await this.tokenizer.ignore(Number(payloadSize));
          break;
      }

      bytesRemaining -= chunkHeader.size;
    }
  }
}
