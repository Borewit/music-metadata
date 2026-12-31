import { EndOfStreamError, isRandomAccessTokenizer } from 'strtok3';
import { TagFooter } from '../apev2/APEv2Token.js';
import { BasicParser } from '../common/BasicParser.js';
import { ID3v1Parser } from './ID3v1Parser.js';
import { scanAppendingHeaders } from './TrailingTags.js';

/**
 * Parse the audio payload and collect any trailing ID3v1 and APEv2 metadata.
 */
export abstract class AbstractID3v1Parser extends BasicParser {
  public async parse(): Promise<void> {
    const randomAccess = isRandomAccessTokenizer(this.tokenizer);
    // Find the trailing tags first: the MPEG duration needs to know where the audio ends.
    if (randomAccess && this.options.includePostHeaders) {
      await scanAppendingHeaders(this.tokenizer, this.options);
    }
    if (!(await this.untilEndOfStream(() => this.parseAudioData()))) {
      return;
    }
    if (!this.options.includePostHeaders && this.metadata.hasAny()) {
      if (randomAccess && this.options.hasID3v1 === undefined && this.needsAudioSize()) {
        await scanAppendingHeaders(this.tokenizer, this.options);
      }
      this.finalize();
      return;
    }
    // The scan stays outside the end-of-stream handling, so a failed read still rejects.
    if (randomAccess && !this.options.includePostHeaders) {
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
        return false;
      }
      throw err;
    }
  }

  /**
   * Parse the container-specific audio payload.
   */
  public abstract parseAudioData(): Promise<void>;

  /** Move the end of the audio to the start of an APEv2 tag which is found at the end of the file. */
  protected leaveOutApeTag(start: number, end: number): number {
    const apeHeader = this.options.apeHeader;
    if (!apeHeader) {
      return end;
    }
    // The offset is that of the first item, after the optional header
    const apeStart = apeHeader.offset - (apeHeader.footer.flags.containsHeader ? TagFooter.len : 0);
    return apeStart > start ? Math.min(end, apeStart) : end;
  }

  /** Whether `finalize` needs to know where the audio ends, also when the tags behind it are skipped */
  protected needsAudioSize(): boolean {
    return false;
  }

  protected finalize() {
    return;
  }
}
