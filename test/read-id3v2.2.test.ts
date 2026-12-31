import path from 'node:path';
import { parseGenre } from '../lib/id3v2/FrameParser.js';
import { ID3v2Parser } from '../lib/id3v2/ID3v2Parser.js';
import * as mm from '../lib/index.js';
import { samplePath } from './helpers/util.js';

describe('ID3v2Parser', () => {
  const mp3Path = path.join(samplePath, 'mp3');

  it('removes unsynchronisation bytes from a buffer', () => {
    const expected = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00]);
    const sample = Uint8Array.from([0xff, 0xd8, 0xff, 0x00, 0xe0, 0x00]);
    const output = ID3v2Parser.removeUnsyncBytes(sample);
    expect(output, 'bytes').toStrictEqual(expected);
  });

  it('normalizes ID3v2.2 comments', async () => {
    const filePath = path.join(samplePath, 'mp3/issue_66.mp3');

    const metadata = await mm.parseFile(filePath, { duration: true });

    const id3v22 = mm.orderTags(metadata.native['ID3v2.2']);

    expect(id3v22.TP1, "['ID3v2.2'].TP1").toStrictEqual(['RushJet1']);
    expect(id3v22.TRK, "['ID3v2.2'].TRK").toStrictEqual(['2/15']);
    expect(id3v22.TYE, "['ID3v2.2'].TYE").toStrictEqual(['2011']);
    expect(id3v22.TEN, "['ID3v2.2'].TEN").toStrictEqual(['iTunes 10.2.2.14']);

    expect(id3v22.PIC, "['ID3v2.2'].PIC").toBeDefined();
    expect(id3v22.TCO, "['ID3v2.2'].TCO").toStrictEqual(['Chiptune']);
    expect(id3v22.TAL, "['ID3v2.2'].TAL").toStrictEqual(['Forgotten Music']);
    expect(id3v22.TT2, "['ID3v2.2'].TT2").toStrictEqual(['Ancient Ruin Adventure']);

    const expectedComment = [
      {
        descriptor: '',
        language: 'eng',
        text: 'UBI025, 23.05.2011, http://ubiktune.org/releases/ubi025-rushjet1-forgotten-music'
      },
      {
        descriptor: 'iTunPGAP',
        language: 'eng',
        text: '0'
      },
      {
        descriptor: 'iTunNORM',
        language: 'eng',
        text: ' 00000308 00000000 00001627 00000000 00006FD6 00000000 00007F21 00000000 0000BE68 00000000'
      },
      {
        descriptor: 'iTunSMPB',
        language: 'eng',
        text: ' 00000000 00000210 00000811 000000000043E1DF 00000000 001EBD63 00000000 00000000 00000000 00000000 00000000 00000000'
      }
    ];

    expect(id3v22.COM, "['ID3v2.2']['COM']").toStrictEqual(expectedComment);
    // The iTunes gapless flag reads as gapless, not as a comment
    expect(metadata.common.comments, 'common.comment').toStrictEqual(
      expectedComment.filter(comment => comment.descriptor !== 'iTunPGAP')
    );
    expect(metadata.common.gapless, 'common.gapless').toBe(false);
  });

  it("decodes file 'id3v2.2.mp3'", async () => {
    const filename = 'mp3/id3v2.2.mp3';
    const filePath = path.join(samplePath, filename);

    const metadata = await mm.parseFile(filePath, { duration: true });
    expect(metadata.common.title, 'title').toBe('You Are The One');
    expect(metadata.common.artist, 'artist').toBe('Shiny Toy Guns');
    expect(metadata.common.album, 'album').toBe('We Are Pilots');
    expect(metadata.common.year, 'year').toBe(2006);
    expect(metadata.common.trackNumber, 'track no').toBe(1);
    expect(metadata.common.trackTotal, 'track of').toBe(11);
    expect(metadata.common.genres, 'genres').toStrictEqual(['Alternative']);
    expect(metadata.common.picture[0].format, 'picture format').toBe('image/jpeg');
    expect(metadata.common.picture[0].data.length, 'picture length (verified with Mp3Tag)').toBe(99738);
    expect(metadata.common.gapless, 'common.gapless').toBe(false);
    expect(metadata.common.comments, 'common.comment').toStrictEqual([
      {
        descriptor: 'iTunNORM',
        language: 'eng',
        text: ' 0000299C 0000291D 0000DBE0 0000D6BA 0003C378 0003C2C1 0000902A 00008F1B 00012FC6 00015FBC'
      },
      {
        descriptor: 'iTunSMPB',
        language: 'eng',
        text: ' 00000000 00000210 00000AD4 0000000000B6499C 00000000 006327AD 00000000 00000000 00000000 00000000 00000000 00000000'
      },
      {
        descriptor: 'iTunes_CDDB_IDs',
        language: 'eng',
        text: '11+3ABC77F16B8A2F0F1E1A1EBAB868A98F+8210091'
      }
    ]);

    expect(metadata.native['ID3v2.2'], 'Native id3v2.2 tags should be present').toBeDefined();
    const id3v22 = mm.orderTags(metadata.native['ID3v2.2']);

    expect(id3v22.TP1, "['ID3v2.2'].TP1").toStrictEqual(['Shiny Toy Guns']);
    expect(id3v22.TRK, "['ID3v2.2'].TRK").toStrictEqual(['1/11']);
    expect(id3v22.TYE, "['ID3v2.2'].TYE").toStrictEqual(['2006']);

    expect(id3v22.PIC, "['ID3v2.2'].PIC").toBeDefined();
    expect(id3v22.TCO, "['ID3v2.2'].TCO").toStrictEqual(['Alternative']);
    expect(id3v22.TAL, "['ID3v2.2'].TAL").toStrictEqual(['We Are Pilots']);
    expect(id3v22.TT2, "['ID3v2.2'].TT2").toStrictEqual(['You Are The One']);

    expect(id3v22.ULT, "['ID3v2.2'].ULT").toStrictEqual([
      {
        descriptor: '',
        language: 'eng',
        /* eslint-disable max-len */
        text: "Black rose & a radio fire\nits so contagious\nsuch something changing my mind\nim gonna take whats evil\n\nYour cover melting inside\nwith wide eyes you tremble\nkissing over & over again\nyour god knows his faithful\n\nI try - to digest my pride\nbut passions grip i fear\nwhen i climb - into shallow vats of wine\ni think i almost hear - but its not clear\n\nYou are the one\nyou'll never be alone again\nyou're more then in my head - your more\n\nSpin faster shouting out loud\nyou cant steal whats paid for\nsuch something hurting again\nmurder son shes painful\n\nYou so believe your own lies\non my skin your fingers\nrunaway until the last time\nwere gonna lose forever\n\nwhen you try - don't try to say you wont\ntry to crawl into my head\nwhen you cry - cause it's all built up inside\nyour tears already said - already said\n\nYou'll never be alone again"
      }
    ]);
  });

  it('preserves slashes in ID3v2.2 genre (TCO)', async () => {
    const filePath = path.join(samplePath, 'mp3', 'issue-2724-id3v2.2.mp3');
    const { common } = await mm.parseFile(filePath);

    expect(common.genres, 'common.genre must not be split on "/"').toStrictEqual(['Duo Cello/Piano']);
  });

  it('05 I Believe You.mp3', async () => {
    const filePath = path.join(mp3Path, 'issue-641.mp3');
    const { format, common } = await mm.parseFile(filePath);

    expect(format.container, 'format.container').toBe('MPEG');
    expect(format.audioCodec?.name, 'format.audioCodec.name').toBe('mp3');
    expect(format.sampleRate, 'format.sampleRate').toBe(44100);
    const pics = common.picture;
    expect(pics[0].format, 'picture format').toBe('image/jpeg');
    expect(pics[0].type, 'picture type').toBe('Cover (front)');
  });

  describe('Tag mapping', () => {
    it('TBP (beats per minute)', async () => {
      const filePath = path.join(samplePath, 'mp3', 'Betty Lou.mp3');

      const { format, common } = await mm.parseFile(filePath, { duration: true });
      expect(format.container, 'format.container').toBe('MPEG');
      expect(format.audioCodec?.name, 'format.audioCodec.name').toBe('mp3');

      expect(common.title, 'common.title').toBe('Betty Lou');
      expect(common.artist, 'common.artist,').toBe('The Hub Caps');

      expect(common.bpm, 'common.bpm,').toBe(177);
    });

    it('iTunes-specific v2.2 grouping tag', async () => {
      const filePath = path.join(samplePath, 'mp3', 'issue-2574.mp3');

      const { native, common } = await mm.parseFile(filePath);
      expect(native['ID3v2.2'], 'Expect ID3v2.2 tag header to be present').toBeDefined();
      const gp1Tags = native['ID3v2.2'].filter(tag => tag.id === 'GP1');
      expect(gp1Tags.length, 'Expect ID3v2.2 GP1 tag to be present').toBe(1);
      expect(gp1Tags[0].value, 'Expect ID3v2.2 GP1 value').toBe('Official Live Recording');

      expect(common.grouping, 'Mapping ID3v2.2 GP1 => common.grouping').toBe('Official Live Recording');
    });
  });
});

describe('Post parse genre', () => {
  const cases: Record<string, [string, string[]][]> = {
    'reads a genre without a reference as it is': [
      ['Electronic', ['Electronic']],
      ['1stuff', ['1stuff']],
      ['RX/CR', ['RX/CR']],
      ['Duo Cello/Piano', ['Duo Cello/Piano']]
    ],
    'resolves the references a genre starts with': [
      ['(0)', ['Blues']],
      ['(52)(RX)', ['Electronic', 'Remix']],
      ['(52)(CR)', ['Electronic', 'Cover']],
      ['(RX)(CR)', ['Remix', 'Cover']],
      ['(0)(1)(2)', ['Blues', 'Classic Rock', 'Country']],
      ['(0)(160)(2)', ['Blues', 'Electroclash', 'Country']],
      ['(4)Eurodisco', ['Disco', 'Eurodisco']]
    ],
    'skips a reference to a number which is not in the genre list': [
      ['(0)(192)(2)', ['Blues', 'Country']],
      ['(0)(255)(2)', ['Blues', 'Country']],
      ['()', []]
    ],
    'resolves a number alone, and keeps it when it is not in the genre list': [
      ['52', ['Electronic']],
      ['0', ['Blues']],
      ['1990', ['1990']],
      ['255', ['255']]
    ],
    'keeps parentheses in the text of a genre': [
      ['Folk (Irish)', ['Folk (Irish)']],
      ['Pop (Korean) Ballad', ['Pop (Korean) Ballad']],
      ['(Something) Else', ['(Something) Else']],
      ['(4)Soul (Live)', ['Disco', 'Soul (Live)']],
      ['Rock (Live (2020))', ['Rock (Live (2020))']]
    ],
    'takes a reference only at the start of a genre': [
      ['Disco (1979)', ['Disco (1979)']],
      ['Rock (80)', ['Rock (80)']],
      ['Jazz (CR)', ['Jazz (CR)']],
      ['(4)Eurodisco(0)Mopey', ['Disco', 'Eurodisco(0)Mopey']]
    ],
    'reads two opening parentheses at the start of the text as one': [
      ['((52)', ['(52)']],
      ['((52)(RX)', ['(52)(RX)']],
      ['(4)((Live) set', ['Disco', '(Live) set']]
    ],
    'keeps a genre with an unclosed parenthesis as it is': [
      ['Electronic(unfinished', ['Electronic(unfinished']],
      ['(4)Folk (Irish', ['Disco', 'Folk (Irish']],
      ['(4', ['(4']]
    ],
    'trims the spaces around references and text': [
      ['(4) Eurodisco', ['Disco', 'Eurodisco']],
      [' (4) (RX) ', ['Disco', 'Remix']],
      [' Rock ', ['Rock']]
    ]
  };
  for (const [title, values] of Object.entries(cases)) {
    it(title, () => {
      for (const [value, expected] of values) {
        expect(parseGenre(value), `genre "${value}"`).toStrictEqual(expected);
      }
    });
  }
});
