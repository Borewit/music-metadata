import { textDecode } from '@borewit/text-codec';
import { isRandomAccessTokenizer } from 'strtok3';
import * as Token from 'token-types';

import { getMaxMemoryAllocation } from '../common/Allocation.js';
import { BasicParser } from '../common/BasicParser.js';
import { makeUnexpectedFileContentError } from '../ParseError.js';
import { amrFrameSizes, amrWbFrameSizes, FrameHeader } from './AmrToken.js';

export class AmrContentError extends makeUnexpectedFileContentError('AMR') {}

/** Every AMR and AMR-WB frame holds 20 ms of audio. */
const framesPerSecond = 50;

interface IAmrVariant {
  magic: string;
  codec: 'amr_nb' | 'amr_wb';
  name: 'AMR' | 'AMR-WB';
  multiChannel: boolean;
  sampleRate: number;
  frameSizes: readonly (number | undefined)[];
}

/** Magic numbers of RFC 4867, sections 5.1 and 5.2, longest first. */
const variants: readonly IAmrVariant[] = [
  {
    magic: '#!AMR-WB_MC1.0\n',
    codec: 'amr_wb',
    name: 'AMR-WB',
    multiChannel: true,
    sampleRate: 16000,
    frameSizes: amrWbFrameSizes
  },
  {
    magic: '#!AMR_MC1.0\n',
    codec: 'amr_nb',
    name: 'AMR',
    multiChannel: true,
    sampleRate: 8000,
    frameSizes: amrFrameSizes
  },
  {
    magic: '#!AMR-WB\n',
    codec: 'amr_wb',
    name: 'AMR-WB',
    multiChannel: false,
    sampleRate: 16000,
    frameSizes: amrWbFrameSizes
  },
  {
    magic: '#!AMR\n',
    codec: 'amr_nb',
    name: 'AMR',
    multiChannel: false,
    sampleRate: 8000,
    frameSizes: amrFrameSizes
  }
];

const magicProbeLength = Math.max(...variants.map(variant => variant.magic.length));

/** Bytes walked to decide whether the duration can be estimated from the file size. */
const estimateProbeLength = 4096;

interface IFrameWalk {
  frames: number;
  bytes: number;
  /** All frames counted have the same frame type */
  constantType: boolean;
  /** The walk did not stop at an invalid frame type */
  valid: boolean;
}

/**
 * AMR and AMR-WB storage format
 * Ref: RFC 4867, section 5: https://www.rfc-editor.org/rfc/rfc4867#section-5
 * The format defines no metadata, and no tagging tool writes tags to it: the audio runs to the end of the input.
 */
export class AmrParser extends BasicParser {
  public async parse(): Promise<void> {
    const probe = new Uint8Array(magicProbeLength);
    const probed = await this.tokenizer.peekBuffer(probe, { mayBeLess: true });
    const header = textDecode(probe.subarray(0, probed), 'latin1');
    const variant = variants.find(candidate => header.startsWith(candidate.magic));
    if (!variant) {
      throw new AmrContentError('Invalid AMR magic number');
    }
    await this.tokenizer.ignore(variant.magic.length);

    let channels = 1;
    if (variant.multiChannel) {
      // The CHAN field holds the number of channels in the lowest 4 bits; the reserved bits are ignored
      channels = (await this.tokenizer.readToken(Token.UINT32_BE)) & 0x0f;
      if (channels === 0) {
        throw new AmrContentError('Invalid number of channels: 0');
      }
    }

    this.metadata.setFormat('container', variant.name);
    this.metadata.setFormat('codec', variant.codec);
    this.metadata.setFormat('lossless', false);
    this.metadata.setFormat('sampleRate', variant.sampleRate);
    this.metadata.setFormat('numberOfChannels', channels);
    this.metadata.setAudioOnly();

    const audioStart = this.tokenizer.position;
    const size = this.tokenizer.fileInfo.size;

    // With the estimateDuration option, the duration is estimated as without the duration option
    if (
      this.options.duration &&
      !(this.options.estimateDuration && size !== undefined && isRandomAccessTokenizer(this.tokenizer))
    ) {
      const walk = await this.walkFrames(variant, size === undefined ? undefined : size - audioStart);
      this.setDuration(variant, Math.floor(walk.frames / channels), walk.bytes);
      return;
    }

    if (size === undefined) {
      return;
    }
    // Discontinuous transmission stores silence as short SID or NO_DATA frames:
    // estimate from the file size only when the frames walked all have the same size.
    const audioBytes = size - audioStart;
    const window = audioBytes > estimateProbeLength;
    const walk = await this.walkFrames(variant, Math.min(audioBytes, estimateProbeLength), window);
    if (!window) {
      // All audio is walked: count it as with the duration option
      this.setDuration(variant, Math.floor(walk.frames / channels), walk.bytes);
      return;
    }
    if (walk.frames === 0 || !walk.constantType || !walk.valid) {
      if (this.options.duration && isRandomAccessTokenizer(this.tokenizer)) {
        // No estimate: count the frames after all
        this.tokenizer.setPosition(audioStart);
        const all = await this.walkFrames(variant, audioBytes);
        this.setDuration(variant, Math.floor(all.frames / channels), all.bytes);
      }
      return;
    }
    const frameSize = walk.bytes / walk.frames;
    this.setDuration(variant, Math.floor(audioBytes / frameSize / channels), audioBytes);
  }

  private setDuration(variant: IAmrVariant, frameBlocks: number, audioBytes: number): void {
    if (frameBlocks === 0) {
      return;
    }
    const duration = frameBlocks / framesPerSecond;
    this.metadata.setFormat('numberOfSamples', (frameBlocks * variant.sampleRate) / framesPerSecond);
    this.metadata.setFormat('duration', duration);
    this.metadata.setFormat('bitrate', (8 * audioBytes) / duration);
  }

  /**
   * Walk the frame headers, reading the input in blocks rather than frame by frame.
   * @param length Number of bytes to walk, undefined to walk to the end of the input
   * @param window The bytes walked are only the start of the audio: a frame which continues past them is not truncated
   */
  private async walkFrames(variant: IAmrVariant, length?: number, window = false): Promise<IFrameWalk> {
    const buffer = new Uint8Array(Math.min(64 * 1024, getMaxMemoryAllocation(this.options)));
    let remaining = length ?? Number.POSITIVE_INFINITY;
    let frames = 0;
    let bytes = 0;
    let firstType: number | undefined;
    let constantType = true;
    // Bytes of the current frame which continue in the next block
    let carry = 0;
    // Size of the last frame counted, to discount it when the input ends inside it
    let lastSize = 0;
    while (remaining > 0) {
      // With mayBeLess, the end of the input reads 0 bytes
      const read = await this.tokenizer.readBuffer(buffer, {
        length: Math.min(buffer.length, remaining),
        mayBeLess: true
      });
      if (read === 0) {
        break;
      }
      remaining -= read;
      let offset = carry;
      while (offset < read) {
        const { frameType } = FrameHeader.get(buffer, offset);
        const size = variant.frameSizes[frameType];
        if (size === undefined) {
          this.metadata.addWarning(
            `Invalid ${variant.name} frame type ${frameType} at offset ${this.tokenizer.position - read + offset}`
          );
          return { frames, bytes, constantType, valid: false };
        }
        firstType ??= frameType;
        constantType &&= frameType === firstType;
        ++frames;
        bytes += size;
        lastSize = size;
        offset += size;
      }
      carry = offset - read;
    }
    if (carry > 0) {
      // The last frame counted continues past the bytes walked
      if (!window) {
        this.metadata.addWarning(`Truncated ${variant.name} frame at the end of the audio`);
      }
      --frames;
      bytes -= lastSize;
    }
    return { frames, bytes, constantType, valid: true };
  }
}
