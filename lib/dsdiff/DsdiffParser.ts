import { createTokenizerView, type IGetToken } from 'strtok3';
import * as Token from 'token-types';
import { readToken } from '../common/Allocation.js';
import { BasicParser } from '../common/BasicParser.js';
import { FourCcToken } from '../common/FourCC.js';
import { parseEmbeddedID3v2 } from '../id3v2/EmbeddedID3v2.js';
import { makeUnexpectedFileContentError } from '../ParseError.js';
import { ChunkHeader64, type IChunkHeader64 } from './DsdiffToken.js';

export class DsdiffContentParseError extends makeUnexpectedFileContentError('DSDIFF') {}

/**
 * DSDIFF - Direct Stream Digital Interchange File Format (Phillips)
 *
 * Ref:
 * - http://www.sonicstudio.com/pdf/dsd/DSDIFF_1.5_Spec.pdf
 */
export class DsdiffParser extends BasicParser {
  private input = this.tokenizer;

  protected override readToken<T>(token: IGetToken<T>): Promise<T> {
    return readToken(this.input, token, this.options);
  }

  public async parse(): Promise<void> {
    const header = await this.readToken<IChunkHeader64>(ChunkHeader64);
    if (header.chunkID !== 'FRM8') {
      throw new DsdiffContentParseError('Unexpected chunk-ID');
    }

    this.validateChunkSize(header);
    this.requireChunkSize(header, FourCcToken.len);
    this.metadata.setAudioOnly();

    const type = (await this.readToken<string>(FourCcToken)).trim();
    switch (type) {
      case 'DSD':
        this.metadata.setFormat('container', `DSDIFF/${type}`);
        this.metadata.setFormat('lossless', true);
        await this.readChunks(header.chunkSize - BigInt(FourCcToken.len), child => this.readData(child));
        return;

      default:
        throw new DsdiffContentParseError(`Unsupported DSDIFF type: ${type}`);
    }
  }

  private validateChunkSize(header: IChunkHeader64, remainingSize?: bigint): void {
    const size = header.chunkSize;
    if (size < 0n || size > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new DsdiffContentParseError(`Invalid chunk size: ${size}`);
    }
    const paddedSize = size + (size & 1n);
    if (remainingSize !== undefined && paddedSize > remainingSize) {
      throw new DsdiffContentParseError(`Chunk ${header.chunkID} size ${size} exceeds its enclosing chunk`);
    }
    const fileSize = this.input.fileInfo.size;
    if (fileSize !== undefined && paddedSize > BigInt(fileSize - this.input.position)) {
      throw new DsdiffContentParseError(`Chunk ${header.chunkID} size ${size} exceeds remaining file size`);
    }
  }

  private requireChunkSize(header: IChunkHeader64, minimum: number): void {
    if (header.chunkSize < BigInt(minimum)) {
      throw new DsdiffContentParseError(`Chunk ${header.chunkID} is too small: ${header.chunkSize}`);
    }
  }

  private async ignoreBytes(length: bigint): Promise<void> {
    if ((await this.input.ignore(Number(length))) !== Number(length)) {
      throw new DsdiffContentParseError('Unexpected end of chunk');
    }
  }

  private async readChunks(remainingSize: bigint, handle: (header: IChunkHeader64) => Promise<void>): Promise<bigint> {
    while (remainingSize >= ChunkHeader64.len) {
      const header = await this.readToken(ChunkHeader64);
      this.validateChunkSize(header, remainingSize - BigInt(ChunkHeader64.len));
      const source = this.input;
      const payload = createTokenizerView(source, Number(header.chunkSize));
      this.input = payload;
      try {
        await handle(header);
        // Preserve exact-ignore checks for custom tokenizers as well as streams.
        await this.ignoreBytes(BigInt(payload.remaining));
      } finally {
        this.input = source;
        await payload.close();
      }
      const padding = header.chunkSize & 1n;
      await this.ignoreBytes(padding);
      remainingSize -= BigInt(ChunkHeader64.len) + header.chunkSize + padding;
    }
    return remainingSize;
  }

  private async readData(header: IChunkHeader64): Promise<void> {
    switch (header.chunkID.trim()) {
      case 'FVER': {
        this.requireChunkSize(header, Token.UINT32_LE.len);
        // 3.1 FORMAT VERSION CHUNK
        await this.readToken<number>(Token.UINT32_LE); // Version
        break;
      }

      case 'PROP': {
        this.requireChunkSize(header, FourCcToken.len);
        // 3.2 PROPERTY CHUNK
        const propType = await this.readToken(FourCcToken);
        if (propType !== 'SND ') {
          throw new DsdiffContentParseError('Unexpected PROP-chunk ID');
        }
        await this.handleSoundPropertyChunks(header.chunkSize - BigInt(FourCcToken.len));
        break;
      }

      case 'ID3': {
        // Unofficial ID3 tag support
        await parseEmbeddedID3v2(this.metadata, this.input, this.options, Number(header.chunkSize));
        break;
      }

      case 'DSD':
        if (this.metadata.format.numberOfChannels) {
          this.metadata.setFormat(
            'numberOfSamples',
            Number((header.chunkSize * BigInt(8)) / BigInt(this.metadata.format.numberOfChannels))
          );
        }
        if (this.metadata.format.numberOfSamples && this.metadata.format.sampleRate) {
          this.metadata.setFormat('duration', this.metadata.format.numberOfSamples / this.metadata.format.sampleRate);
        }
        break;

      case 'DST':
        await this.readFrameInformation(header);
        break;

      default:
        break;
    }
  }

  /**
   * The size of the compressed sound data does not tell its duration, but the DST Frame Information Chunk does.
   * That is the first chunk within the DST Sound Data Chunk. Ref: DSDIFF 1.5, section 3.4.1
   */
  private async readFrameInformation(soundData: IChunkHeader64): Promise<void> {
    if (soundData.chunkSize < BigInt(ChunkHeader64.len)) {
      return;
    }
    const header = await this.readToken(ChunkHeader64);
    if (header.chunkID !== 'FRTE') {
      return;
    }
    this.validateChunkSize(header, soundData.chunkSize - BigInt(ChunkHeader64.len));
    this.requireChunkSize(header, Token.UINT32_BE.len + Token.UINT16_BE.len);
    const numberOfFrames = await this.readToken<number>(Token.UINT32_BE);
    const frameRate = await this.readToken<number>(Token.UINT16_BE);
    if (numberOfFrames === 0 || frameRate === 0) {
      return;
    }
    const duration = numberOfFrames / frameRate;
    this.metadata.setFormat('duration', duration);
    this.metadata.setFormat('bitrate', (Number(soundData.chunkSize) * 8) / duration);
    if (this.metadata.format.sampleRate) {
      this.metadata.setFormat('numberOfSamples', (numberOfFrames * this.metadata.format.sampleRate) / frameRate);
    }
  }

  private async handleSoundPropertyChunks(remainingSize: bigint): Promise<void> {
    remainingSize = await this.readChunks(remainingSize, async sndPropHeader => {
      switch (sndPropHeader.chunkID.trim()) {
        case 'FS': {
          this.requireChunkSize(sndPropHeader, Token.UINT32_BE.len);
          // 3.2.1 Sample Rate Chunk
          const sampleRate = await this.readToken<number>(Token.UINT32_BE);
          this.metadata.setFormat('sampleRate', sampleRate);
          break;
        }

        case 'CHNL': {
          this.requireChunkSize(sndPropHeader, Token.UINT16_BE.len);
          // 3.2.2 Channels Chunk
          const numChannels = await this.readToken<number>(Token.UINT16_BE);
          this.metadata.setFormat('numberOfChannels', numChannels);
          await this.handleChannelChunks(sndPropHeader.chunkSize - BigInt(Token.UINT16_BE.len));
          break;
        }

        case 'CMPR': {
          this.requireChunkSize(sndPropHeader, FourCcToken.len + Token.UINT8.len);
          // 3.2.3 Compression Type Chunk
          const compressionId = await this.readToken<string>(FourCcToken);
          const compressionIdCode = compressionId.trim();
          const count = await this.readToken<number>(Token.UINT8);
          this.requireChunkSize(sndPropHeader, FourCcToken.len + Token.UINT8.len + count);
          // Some writers count a terminating zero in the length of the name, or pad it with spaces
          const compressionName = (await this.readToken<string>(new Token.StringType(count, 'ascii'))).replace(
            /[\0 ]+$/,
            ''
          );
          if (compressionIdCode === 'DSD') {
            this.metadata.setFormat('lossless', true);
            this.metadata.setFormat('bitsPerSample', 1);
          }
          this.metadata.setFormat('codec', `${compressionIdCode} (${compressionName})`);
          this.metadata.setAudioCodec({
            name: compressionIdCode === 'DSD' ? 'dsd_msbf' : compressionIdCode === 'DST' ? 'dst' : undefined,
            id: compressionId,
            description: compressionName || undefined
          });
          break;
        }

        case 'ABSS': {
          this.requireChunkSize(sndPropHeader, 8);
          // 3.2.4 Absolute Start Time Chunk
          await this.readToken<number>(Token.UINT16_BE); // Hours
          await this.readToken<number>(Token.UINT8); // Minutes
          await this.readToken<number>(Token.UINT8); // Seconds
          await this.readToken<number>(Token.UINT32_BE); // Samples
          break;
        }

        case 'LSCO': {
          this.requireChunkSize(sndPropHeader, Token.UINT16_BE.len);
          // 3.2.5 Loudspeaker Configuration Chunk
          await this.readToken<number>(Token.UINT16_BE); // Loudspeaker configuration
          break;
        }
        default:
      }
    });
    if (remainingSize !== 0n) {
      throw new DsdiffContentParseError('Incomplete sound-property chunk header');
    }
    if (
      this.metadata.format.lossless &&
      this.metadata.format.sampleRate &&
      this.metadata.format.numberOfChannels &&
      this.metadata.format.bitsPerSample
    ) {
      const bitrate =
        this.metadata.format.sampleRate * this.metadata.format.numberOfChannels * this.metadata.format.bitsPerSample;
      this.metadata.setFormat('bitrate', bitrate);
    }
  }

  private async handleChannelChunks(remainingSize: bigint): Promise<void> {
    while (remainingSize >= FourCcToken.len) {
      await this.readToken<string>(FourCcToken); // Channel ID
      remainingSize -= BigInt(FourCcToken.len);
    }
  }
}
