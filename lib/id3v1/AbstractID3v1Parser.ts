import { createDebug } from 'obug';
import { EndOfStreamError, isRandomAccessTokenizer } from 'strtok3';
import { BasicParser } from '../common/BasicParser.js';
import { ID3v1Parser } from './ID3v1Parser.js';
import { scanAppendingHeaders } from './TrailingTags.js';

const debug = createDebug('music-metadata:parser:ID3');

/**
 * Parse the audio payload and collect any trailing ID3v1 and APEv2 metadata.
 */
export abstract class AbstractID3v1Parser extends BasicParser {
  public async parse(): Promise<void> {
    const randomAccess = isRandomAccessTokenizer(this.tokenizer);
    // Find the trailing tags first: the MPEG duration needs to know where the audio ends.
    if (randomAccess && !this.options.skipPostHeaders) {
      await scanAppendingHeaders(this.tokenizer, this.options);
    }
    if (!(await this.untilEndOfStream(() => this.parseAudioData()))) {
      return;
    }
    if (this.options.skipPostHeaders && this.metadata.hasAny()) {
      this.finalize();
      return;
    }
    // The scan stays outside the end-of-stream handling, so a failed read still rejects.
    if (randomAccess && this.options.skipPostHeaders) {
      await scanAppendingHeaders(this.tokenizer, this.options);
    }
    if (await this.untilEndOfStream(() => new ID3v1Parser(this.metadata, this.tokenizer, this.options).parse())) {
      this.finalize();
    }
  }

  /**
   * Run a parse step; an unexpected end of the stream ends parsing without an error.
   * @returns `false` if the stream ended
   */
  private async untilEndOfStream(step: () => Promise<void>): Promise<boolean> {
    try {
      await step();
      return true;
    } catch (err) {
      if (err instanceof EndOfStreamError) {
        debug('End-of-stream');
        return false;
      }
      throw err;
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
