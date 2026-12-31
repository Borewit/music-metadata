import { tryParseApeHeader } from '../../apev2/APEv2Parser.js';
import { BasicParser } from '../../common/BasicParser.js';
import { FourCcToken } from '../../common/FourCC.js';
import { MusepackContentError } from '../MusepackConentError.js';
import * as SV8 from './StreamVersion8.js';

export class MpcSv8Parser extends BasicParser {
  private audioLength = 0;

  public async parse(): Promise<void> {
    const signature = await this.tokenizer.readToken(FourCcToken);
    if (signature !== 'MPCK') {
      throw new MusepackContentError('Invalid Magic number');
    }
    this.metadata.setFormat('container', 'Musepack, SV8');
    this.metadata.setAudioCodec({ name: 'musepack8' });
    this.metadata.setFormat('lossless', false);
    return this.parsePacket();
  }

  private async parsePacket(): Promise<void> {
    const sv8reader = new SV8.StreamReader(this.tokenizer);

    do {
      const header = await sv8reader.readPacketHeader();

      switch (header.key) {
        case 'SH': {
          // Stream Header
          const sh = await sv8reader.readStreamHeader(header.payloadLength);
          // The sample count includes the samples to skip at the beginning, as of a file cut by mpccut
          const numberOfSamples = Math.max(0, sh.sampleCount - sh.beginningOfSilence);
          this.metadata.setFormat('numberOfSamples', numberOfSamples);
          this.metadata.setFormat('sampleRate', sh.sampleFrequency);
          this.metadata.setFormat('duration', numberOfSamples / sh.sampleFrequency);
          this.metadata.setFormat('numberOfChannels', sh.channelCount);
          break;
        }

        case 'AP': // Audio Packet
          this.audioLength += header.payloadLength;
          await this.tokenizer.ignore(header.payloadLength);
          break;

        case 'RG': // Replaygain
        case 'EI': // Encoder Info
        case 'SO': // Seek Table Offset
        case 'ST': // Seek Table
        case 'CT': // Chapter-Tag
          await this.tokenizer.ignore(header.payloadLength);
          break;

        case 'SE': // Stream End
          if (this.metadata.format.duration) {
            this.metadata.setFormat('bitrate', (this.audioLength * 8) / this.metadata.format.duration);
          }
          return tryParseApeHeader(this.metadata, this.tokenizer, this.options);

        default:
          // A key consists of two capital letters
          if (!/^[A-Z]{2}$/.test(header.key)) {
            throw new MusepackContentError(`Unexpected header: ${header.key}`);
          }
          await this.tokenizer.ignore(header.payloadLength);
          break;
      }
      // biome-ignore lint/correctness/noConstantCondition: break is handled in the switch statement
    } while (true);
  }
}
