import { createDebug } from 'obug';
import { type IGetToken, type IRandomAccessTokenizer, type ITokenizer, isRandomAccessTokenizer } from 'strtok3';
import { StringType, UINT8 } from 'token-types';
import { APEv2Parser } from '../apev2/APEv2Parser.js';
import { BasicParser } from '../common/BasicParser.js';
import type { INativeMetadataCollector } from '../common/MetadataCollector.js';
import * as util from '../common/Util.js';
import type { AnyTagValue, IApeHeader, IPrivateOptions } from '../type.js';

const debug = createDebug('music-metadata:parser:ID3v1');

/**
 * ID3v1 Genre mappings
 * Ref: https://de.wikipedia.org/wiki/Liste_der_ID3v1-Genres
 */
export const Genres = [
  'Blues',
  'Classic Rock',
  'Country',
  'Dance',
  'Disco',
  'Funk',
  'Grunge',
  'Hip-Hop',
  'Jazz',
  'Metal',
  'New Age',
  'Oldies',
  'Other',
  'Pop',
  'R&B',
  'Rap',
  'Reggae',
  'Rock',
  'Techno',
  'Industrial',
  'Alternative',
  'Ska',
  'Death Metal',
  'Pranks',
  'Soundtrack',
  'Euro-Techno',
  'Ambient',
  'Trip-Hop',
  'Vocal',
  'Jazz+Funk',
  'Fusion',
  'Trance',
  'Classical',
  'Instrumental',
  'Acid',
  'House',
  'Game',
  'Sound Clip',
  'Gospel',
  'Noise',
  'Alt. Rock',
  'Bass',
  'Soul',
  'Punk',
  'Space',
  'Meditative',
  'Instrumental Pop',
  'Instrumental Rock',
  'Ethnic',
  'Gothic',
  'Darkwave',
  'Techno-Industrial',
  'Electronic',
  'Pop-Folk',
  'Eurodance',
  'Dream',
  'Southern Rock',
  'Comedy',
  'Cult',
  'Gangsta Rap',
  'Top 40',
  'Christian Rap',
  'Pop/Funk',
  'Jungle',
  'Native American',
  'Cabaret',
  'New Wave',
  'Psychedelic',
  'Rave',
  'Showtunes',
  'Trailer',
  'Lo-Fi',
  'Tribal',
  'Acid Punk',
  'Acid Jazz',
  'Polka',
  'Retro',
  'Musical',
  'Rock & Roll',
  'Hard Rock',
  'Folk',
  'Folk/Rock',
  'National Folk',
  'Swing',
  'Fast-Fusion',
  'Bebob',
  'Latin',
  'Revival',
  'Celtic',
  'Bluegrass',
  'Avantgarde',
  'Gothic Rock',
  'Progressive Rock',
  'Psychedelic Rock',
  'Symphonic Rock',
  'Slow Rock',
  'Big Band',
  'Chorus',
  'Easy Listening',
  'Acoustic',
  'Humour',
  'Speech',
  'Chanson',
  'Opera',
  'Chamber Music',
  'Sonata',
  'Symphony',
  'Booty Bass',
  'Primus',
  'Porn Groove',
  'Satire',
  'Slow Jam',
  'Club',
  'Tango',
  'Samba',
  'Folklore',
  'Ballad',
  'Power Ballad',
  'Rhythmic Soul',
  'Freestyle',
  'Duet',
  'Punk Rock',
  'Drum Solo',
  'A Cappella',
  'Euro-House',
  'Dance Hall',
  'Goa',
  'Drum & Bass',
  'Club-House',
  'Hardcore',
  'Terror',
  'Indie',
  'BritPop',
  'Negerpunk',
  'Polsk Punk',
  'Beat',
  'Christian Gangsta Rap',
  'Heavy Metal',
  'Black Metal',
  'Crossover',
  'Contemporary Christian',
  'Christian Rock',
  'Merengue',
  'Salsa',
  'Thrash Metal',
  'Anime',
  'JPop',
  'Synthpop',
  'Abstract',
  'Art Rock',
  'Baroque',
  'Bhangra',
  'Big Beat',
  'Breakbeat',
  'Chillout',
  'Downtempo',
  'Dub',
  'EBM',
  'Eclectic',
  'Electro',
  'Electroclash',
  'Emo',
  'Experimental',
  'Garage',
  'Global',
  'IDM',
  'Illbient',
  'Industro-Goth',
  'Jam Band',
  'Krautrock',
  'Leftfield',
  'Lounge',
  'Math Rock',
  'New Romantic',
  'Nu-Breakz',
  'Post-Punk',
  'Post-Rock',
  'Psytrance',
  'Shoegaze',
  'Space Rock',
  'Trop Rock',
  'World Music',
  'Neoclassical',
  'Audiobook',
  'Audio Theatre',
  'Neue Deutsche Welle',
  'Podcast',
  'Indie Rock',
  'G-Funk',
  'Dubstep',
  'Garage Rock',
  'Psybient'
];

/**
 * ID3v1 tag header interface
 */
interface IId3v1Header {
  title?: string;
  artist?: string;
  album?: string;
  year?: string;
  comment?: string;
  track?: number;
  genre?: number;
}

/**
 * Spec: http://id3.org/ID3v1
 * Wiki: https://en.wikipedia.org/wiki/ID3
 */
export const id3v1TagLength = 128;

const Iid3v1Token: IGetToken<IId3v1Header | null> = {
  len: id3v1TagLength,

  /**
   * @param buf Buffer possibly holding the 128-byte ID3v1/1.1 metadata header
   * @param off Offset in buffer in bytes
   * @returns ID3v1/1.1 header if the first 3 bytes equal 'TAG', otherwise null is returned
   */
  get: (buf: Uint8Array, off): IId3v1Header | null => {
    if (!isID3v1Header(buf, off)) {
      return null;
    }

    const zeroByte = UINT8.get(buf, off + 125);
    const track = UINT8.get(buf, off + 126);
    // ID3v1.1 replaces the final two comment bytes with a zero separator and a nonzero track number.
    const hasTrack = zeroByte === 0 && track !== 0;
    return {
      title: new Id3v1StringType(30).get(buf, off + 3),
      artist: new Id3v1StringType(30).get(buf, off + 33),
      album: new Id3v1StringType(30).get(buf, off + 63),
      year: new Id3v1StringType(4).get(buf, off + 93),
      comment: new Id3v1StringType(hasTrack ? 28 : 30).get(buf, off + 97),
      track: hasTrack ? track : undefined,
      genre: UINT8.get(buf, off + 127)
    };
  }
};

class Id3v1StringType implements IGetToken<string | undefined> {
  public len: number;

  private stringType;

  constructor(len: number) {
    this.len = len;
    this.stringType = new StringType(len, 'latin1');
  }

  public get(buf: Uint8Array, off: number): string | undefined {
    let value = this.stringType.get(buf, off);
    value = util.trimRightNull(value);
    value = value.trim();
    return value.length > 0 ? value : undefined;
  }
}

export class ID3v1Parser extends BasicParser {
  private apeHeader: IApeHeader | undefined;

  public constructor(metadata: INativeMetadataCollector, tokenizer: ITokenizer, options: IPrivateOptions) {
    super(metadata, tokenizer, options);
    this.apeHeader = options.apeHeader;
  }

  private static getGenre(genreIndex: number): string | undefined {
    if (genreIndex < Genres.length) {
      return Genres[genreIndex];
    }
    return undefined; // ToDO: generate warning
  }

  public async parse(): Promise<void> {
    if (!this.tokenizer.fileInfo.size) {
      debug('Skip checking for ID3v1 because the file-size is unknown');
      return;
    }

    // Format parsers (notably Musepack) can consume this tag in stream order.
    // The seekable fallback must not traverse that same item range a second time.
    if (
      this.apeHeader &&
      isRandomAccessTokenizer(this.tokenizer) &&
      (this.tokenizer.position <= this.apeHeader.offset || !this.metadata.native.APEv2)
    ) {
      this.tokenizer.setPosition(this.apeHeader.offset);
      const apeParser = new APEv2Parser(this.metadata, this.tokenizer, this.options);
      await apeParser.parseTags(this.apeHeader.footer);
    }

    const offset = this.tokenizer.fileInfo.size - Iid3v1Token.len;
    if (this.tokenizer.position > offset) {
      debug('Already consumed the last 128 bytes');
      return;
    }
    if (this.options.hasID3v1 === false && isRandomAccessTokenizer(this.tokenizer)) {
      this.tokenizer.setPosition(this.tokenizer.fileInfo.size);
      return;
    }
    const header = await this.tokenizer.readToken<IId3v1Header | null>(Iid3v1Token, offset);
    if (header) {
      debug('ID3v1 header found at: pos=%s', this.tokenizer.fileInfo.size - Iid3v1Token.len);
      const props: (keyof IId3v1Header)[] = ['title', 'artist', 'album', 'comment', 'track', 'year'];
      for (const id of props) {
        if (header[id] && header[id] !== '') {
          await this.addTag(id, header[id]);
        }
      }
      const genre = ID3v1Parser.getGenre(header.genre ?? 255);
      if (genre) {
        await this.addTag('genre', genre);
      }
    } else {
      debug('ID3v1 header not found at: pos=%s', this.tokenizer.fileInfo.size - Iid3v1Token.len);
    }
  }

  private async addTag(id: string, value: AnyTagValue): Promise<void> {
    await this.metadata.addTag('ID3v1', id, value);
  }
}

export async function hasID3v1Header(tokenizer: IRandomAccessTokenizer): Promise<boolean> {
  if (tokenizer.fileInfo.size >= id3v1TagLength) {
    const tag = new Uint8Array(3);
    await tokenizer.peekBuffer(tag, { position: tokenizer.fileInfo.size - id3v1TagLength });
    return isID3v1Header(tag, 0);
  }
  return false;
}

export function isID3v1Header(bytes: Uint8Array, offset: number): boolean {
  return bytes[offset] === 0x54 && bytes[offset + 1] === 0x41 && bytes[offset + 2] === 0x47;
}
