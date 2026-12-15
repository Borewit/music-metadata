import { createDebug } from 'obug';
import * as Token from 'token-types';
import { AbstractID3v1Parser } from '../id3v1/AbstractID3v1Parser.js';
import type { ITokenParser } from '../ParserFactory.js';
import { MusepackContentError } from './MusepackConentError.js';
import { MpcSv7Parser } from './sv7/MpcSv7Parser.js';
import { MpcSv8Parser } from './sv8/MpcSv8Parser.js';

const debug = createDebug('music-metadata:parser:musepack');

export class MusepackParser extends AbstractID3v1Parser {
  public async parseAudioData(): Promise<void> {
    const signature = await this.tokenizer.peekToken(new Token.StringType(3, 'latin1'));
    let mpcParser: ITokenParser;
    switch (signature) {
      case 'MP+': {
        debug('Stream-version 7');
        mpcParser = new MpcSv7Parser(this.metadata, this.tokenizer, this.options);
        break;
      }
      case 'MPC': {
        debug('Stream-version 8');
        mpcParser = new MpcSv8Parser(this.metadata, this.tokenizer, this.options);
        break;
      }
      default: {
        throw new MusepackContentError('Invalid signature prefix');
      }
    }

    this.metadata.setAudioOnly();

    return mpcParser.parse();
  }
}
