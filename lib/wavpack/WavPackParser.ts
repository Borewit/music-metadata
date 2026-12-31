import { textDecode } from '@borewit/text-codec';
import { EndOfStreamError } from 'strtok3';
import * as Token from 'token-types';
import { tryParseApeHeader } from '../apev2/APEv2Parser.js';
import { BasicParser } from '../common/BasicParser.js';
import { makeUnexpectedFileContentError } from '../ParseError.js';
import { BlockHeaderToken, type IBlockHeader, type IMetadataId, MetadataIdToken } from './WavPackToken.js';

export class WavPackContentError extends makeUnexpectedFileContentError('WavPack') {}

/** The MD5 of the audio; the alternative id is used when the audio is not stored as little-endian PCM, such as DSD */
const MD5_CHECKSUM_IDS = [0x26, 0x29];

/**
 * WavPack Parser
 */
export class WavPackParser extends BasicParser {
  private audioDataSize = 0;
  private sampleRate = 0;
  private dsdMultiplier = 1;
  private physicalEof = false;

  public async parse(): Promise<void> {
    this.metadata.setAudioOnly();

    this.audioDataSize = 0;

    // First parse all WavPack blocks
    await this.parseWavPackBlocks();
    if (this.physicalEof) {
      return;
    }
    // try to parse APEv2 header

    return tryParseApeHeader(this.metadata, this.tokenizer, this.options);
  }

  public async parseWavPackBlocks(): Promise<void> {
    let totalSamples: number | undefined;
    let firstAudioIndex: number | undefined;
    let sampleExtent = 0;
    let groupIndex: number | undefined;
    let groupSamples = 0;
    let groupChannels = 0;
    let channelsKnown = false;
    let complete = true;
    let isDsd = false;
    const preamble = new Uint8Array(4);
    while (true) {
      if ((await this.tokenizer.peekBuffer(preamble, { mayBeLess: true })) < 4) {
        this.physicalEof = true;
        break;
      }
      // What follows the last block, such as a tag, doesn't need to be a FourCC
      if (textDecode(preamble, 'latin1') !== 'wvpk') {
        break;
      }

      const header = await this.tokenizer.readToken<IBlockHeader>(BlockHeaderToken);
      if (header.BlockID !== 'wvpk') {
        throw new WavPackContentError('Invalid WavPack Block-ID');
      }
      if (!this.metadata.format.container) {
        this.metadata.setFormat('container', 'WavPack');
      }

      // Metadata may precede the audio, and a cut can start at a nonzero sample index.
      if (header.blockSamples > 0 && firstAudioIndex === undefined) {
        firstAudioIndex = header.blockIndex;
        sampleExtent = firstAudioIndex;
        this.metadata.setFormat('lossless', !header.flags.isHybrid);
        this.metadata.setFormat('bitsPerSample', header.flags.bitsPerSample);
        if (header.flags.samplingRate > 0) {
          this.sampleRate = header.flags.samplingRate;
        }
        isDsd = header.flags.isDSD;
        totalSamples = firstAudioIndex === 0 && header.totalSamples > 0 ? header.totalSamples : undefined;
        this.metadata.setFormat('numberOfChannels', header.flags.isMono ? 1 : 2);
        this.metadata.setFormat('codec', header.flags.isDSD ? 'DSD' : 'PCM');
        this.metadata.setAudioCodec({ name: 'wavpack', profile: header.flags.isDSD ? 'DSD' : undefined });
      }

      const ignoreBytes = header.blockSize - (BlockHeaderToken.len - 8);
      if (
        ignoreBytes < 0 ||
        (this.tokenizer.fileInfo.size !== undefined &&
          ignoreBytes > this.tokenizer.fileInfo.size - this.tokenizer.position)
      ) {
        throw new WavPackContentError('WavPack block exceeds available input');
      }

      if (header.blockSamples === 0 || header.blockIndex === firstAudioIndex) {
        const afterAudio = header.blockSamples === 0 && firstAudioIndex !== undefined;
        await this.parseMetadataSubBlock(header, ignoreBytes, afterAudio);
      } else if ((await this.tokenizer.ignore(ignoreBytes)) !== ignoreBytes) {
        throw new EndOfStreamError();
      }
      if (header.blockSamples > 0) {
        // Channel blocks share an index and sample count; advance only when the group is complete.
        if (header.flags.isInitialBlock) {
          complete &&= groupIndex === undefined && header.blockIndex === sampleExtent;
          groupIndex = header.blockIndex;
          groupSamples = header.blockSamples;
          groupChannels = 0;
        }
        groupChannels += header.flags.isMono ? 1 : 2;
        complete &&=
          groupIndex === header.blockIndex && groupSamples === header.blockSamples && isDsd === header.flags.isDSD;
        if (header.flags.isFinalBlock) {
          sampleExtent = header.blockIndex + header.blockSamples;
          groupIndex = undefined;
          if (!channelsKnown) {
            // Audio with more than two channels is split into a mono or stereo block per channel (pair)
            this.metadata.setFormat('numberOfChannels', groupChannels);
            channelsKnown = true;
          }
        }
        this.audioDataSize += header.blockSize; // Count audio data for bit-rate calculation
      }
    }
    if (totalSamples === undefined && complete && groupIndex === undefined && firstAudioIndex !== undefined) {
      totalSamples = (sampleExtent - firstAudioIndex) * (isDsd ? 8 : 1);
    } else if (totalSamples === undefined && (!complete || groupIndex !== undefined)) {
      this.metadata.addWarning('Cannot determine WavPack duration from incomplete or non-contiguous blocks');
    }
    const samplingRate = this.sampleRate * this.dsdMultiplier;
    if (samplingRate > 0 && Number.isSafeInteger(samplingRate)) {
      this.metadata.setFormat('sampleRate', samplingRate);
    }
    if (totalSamples !== undefined) {
      this.metadata.setFormat('numberOfSamples', totalSamples);
      const rate = this.metadata.format.sampleRate;
      if (rate && rate > 0) {
        this.metadata.setFormat('duration', totalSamples / rate);
      }
    }
    if (this.metadata.format.duration) {
      this.metadata.setFormat('bitrate', (this.audioDataSize * 8) / this.metadata.format.duration);
    }
  }

  /**
   * Ref: http://www.wavpack.com/WavPack5FileFormat.pdf, 3.0 Metadata Sub-blocks
   * @param header Header
   * @param remainingLength Remaining length
   * @param afterAudio A metadata-only block after audio must not redefine the audio format.
   */
  private async parseMetadataSubBlock(
    header: IBlockHeader,
    remainingLength: number,
    afterAudio: boolean
  ): Promise<void> {
    let remaining = remainingLength;
    while (remaining > MetadataIdToken.len) {
      const id = await this.tokenizer.readToken<IMetadataId>(MetadataIdToken);
      const dataSizeInWords = await this.tokenizer.readNumber(id.largeBlock ? Token.UINT24_LE : Token.UINT8);
      const headerSize = MetadataIdToken.len + (id.largeBlock ? Token.UINT24_LE.len : Token.UINT8.len);
      if (dataSizeInWords * 2 > remaining - headerSize) {
        throw new WavPackContentError('Metadata sub-block exceeds its enclosing block');
      }
      remaining -= headerSize + dataSizeInWords * 2;
      const size = dataSizeInWords * 2 - (id.isOddSize ? 1 : 0);
      if (size < 0) {
        throw new WavPackContentError('Invalid WavPack metadata sub-block size');
      }

      // The DSD rate is followed by compressed audio. Read only the fields we use.
      let read = 0;
      if (MD5_CHECKSUM_IDS.includes(id.functionId) && size === 16) {
        this.metadata.setFormat('audioMD5', await this.readToken(new Token.Uint8ArrayType(16)));
        read = 16;
      } else if (!afterAudio && id.functionId === 0xe) {
        // ID_DSD_BLOCK: https://github.com/dbry/WavPack/issues/71#issuecomment-483094813
        if (size < 1) {
          throw new WavPackContentError('Truncated WavPack DSD metadata');
        }
        if (!header.flags.isDSD) {
          throw new WavPackContentError('Only expect DSD block if DSD-flag is set');
        }
        this.dsdMultiplier = 2 ** (await this.readToken(Token.UINT8)) * 8;
        read = Token.UINT8.len;
      } else if (!afterAudio && id.functionId === 0x27) {
        // ID_SAMPLE_RATE
        if (size < 3) {
          throw new WavPackContentError('Truncated WavPack sample rate');
        }
        this.sampleRate = await this.readToken(Token.UINT24_LE);
        read = Token.UINT24_LE.len;
      }

      // Skip unused data and the padding byte of an odd-sized sub-block.
      const skip = dataSizeInWords * 2 - read;
      if (skip > 0 && (await this.tokenizer.ignore(skip)) !== skip) {
        throw new EndOfStreamError();
      }
    }
    if (remaining !== 0) {
      throw new WavPackContentError('metadata-sub-block should fit it remaining length');
    }
  }
}
