import { createDebug } from 'obug';
import { EndOfStreamError } from 'strtok3';
import { BasicParser } from '../common/BasicParser.js';
import { ID3v1Parser } from './ID3v1Parser.js';

const debug = createDebug('music-metadata:parser:ID3');

/**
 * Parse the audio payload and collect any trailing ID3v1 and APEv2 metadata.
 */
export abstract class AbstractID3v1Parser extends BasicParser {
  public async parse(): Promise<void> {
    try {
      await this.parseAudioData();
      if (!(this.options.skipPostHeaders && this.metadata.hasAny())) {
        await new ID3v1Parser(this.metadata, this.tokenizer, this.options).parse();
      }
      this.finalize();
    } catch (err) {
      if (err instanceof EndOfStreamError) {
        debug('End-of-stream');
      } else {
        throw err;
      }
    }
  }

  /**
   * Parse the container-specific audio payload.
   */
  public abstract parseAudioData(): Promise<void>;

  protected finalize() {
    return;
  }
}
