import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { type ILyricsTag, lrcToLyrics, MediaFile, parseBuffer, parseFile, updateBuffer } from '../lib/index.js';
import { syncSafe } from './helpers/id3v2.js';

const audio = Buffer.from([255, 251, 144, 196, ...new Uint8Array(413)]);
type Version = 3 | 4;
type Encoding = 0 | 1 | 2 | 3;

// Build reader fixtures independently of the writer, including the different frame sizes.
function frame(version: Version, id: string, body: Uint8Array): Buffer {
  const header = Buffer.alloc(10);
  header.write(id, 0, 'ascii');
  if (version === 3) {
    header.writeUInt32BE(body.length, 4);
  } else {
    header.set(syncSafe(body.length), 4);
  }
  return Buffer.concat([header, body]);
}

function text(value: string, encoding: Encoding, terminated = false): Buffer {
  const bytes = Buffer.from(value, encoding === 0 ? 'latin1' : encoding === 3 ? 'utf8' : 'utf16le');
  if (encoding === 2) {
    bytes.swap16();
  }
  return Buffer.concat([
    encoding === 1 ? Buffer.from([255, 254]) : Buffer.alloc(0),
    bytes,
    Buffer.alloc(terminated ? (encoding === 1 || encoding === 2 ? 2 : 1) : 0)
  ]);
}

function lyricsFrame(version: Version, encoding: Encoding, entry: ILyricsTag): Buffer {
  const header = Buffer.concat([Buffer.from([encoding]), Buffer.from(entry.language, 'ascii')]);
  const descriptor = text(entry.descriptor, encoding, true);
  if (entry.timeStampFormat === 0) {
    return frame(version, 'USLT', Buffer.concat([header, descriptor, text(entry.text, encoding)]));
  }
  return frame(
    version,
    'SYLT',
    Buffer.concat([
      header,
      Buffer.from([entry.timeStampFormat, entry.contentType]),
      descriptor,
      ...entry.lines.flatMap(line => {
        const timestamp = Buffer.alloc(4);
        timestamp.writeUInt32BE(line.timestamp);
        return [text(line.text, encoding, true), timestamp];
      })
    ])
  );
}

function source(version: Version, encoding: Encoding, lyrics: ILyricsTag[]): Buffer {
  const frames = lyrics.map(entry => lyricsFrame(version, encoding, entry));
  // Place an unrelated private frame between lyrics frames to exercise ordered replacement.
  frames.splice(1, 0, frame(version, 'PRIV', Buffer.from('example.org\0private bytes')));
  const body = Buffer.concat([
    frame(version, 'TIT2', Buffer.from('\0Original title')),
    ...frames,
    frame(version, 'TPE1', Buffer.from('\0Original artist'))
  ]);
  return Buffer.concat([Buffer.from([73, 68, 51, version, 0, 0]), syncSafe(body.length), body, audio]);
}

function audioPayload(bytes: Uint8Array): Uint8Array {
  const size = bytes.subarray(6, 10).reduce((size, byte) => size * 128 + byte, 0);
  return bytes.subarray(10 + size);
}

function plain(text: string, descriptor = '', language = 'eng'): ILyricsTag {
  return { language, descriptor, text, contentType: 1, timeStampFormat: 0, lines: [] };
}

function synchronized(overrides: Partial<ILyricsTag> = {}): ILyricsTag {
  return {
    language: 'eng',
    descriptor: 'Timing',
    contentType: 1,
    timeStampFormat: 2,
    lines: [{ text: 'First line', timestamp: 1250 }],
    ...overrides
  };
}

function lyricIds(metadata: Awaited<ReturnType<typeof parseBuffer>>): string[] {
  return metadata.native['ID3v2.4'].filter(tag => tag.id === 'USLT' || tag.id === 'SYLT').map(tag => tag.id);
}

const encodings: { version: Version; encoding: Encoding }[] = [
  { version: 3, encoding: 0 },
  { version: 3, encoding: 1 },
  { version: 4, encoding: 0 },
  { version: 4, encoding: 1 },
  { version: 4, encoding: 2 },
  { version: 4, encoding: 3 }
];

describe.each(encodings)('ID3v2.$version lyrics with encoding $encoding', ({ version, encoding }) => {
  const words = encoding === 0 ? ' Café\r\nDeuxième ligne ' : ' 第一行 🎵\r\nDeuxième ligne ';
  const lyrics = [
    synchronized({
      descriptor: '',
      lines: [
        { text: words, timestamp: 0 },
        { text: '', timestamp: 0xffffffff }
      ]
    }),
    plain(words.repeat(20), 'Original', encoding === 0 ? 'fra' : 'zho'),
    synchronized({ language: 'fra', descriptor: words, timeStampFormat: 1, lines: [] }),
    plain('', 'Empty text'),
    synchronized({ descriptor: 'Empty milliseconds', lines: [] }),
    synchronized({ descriptor: 'MPEG frames', timeStampFormat: 1, lines: [{ text: words, timestamp: 42 }] }),
    plain('Last line', 'Translation')
  ];

  for (const replaceId3 of version === 3 ? [true] : [false, true]) {
    it(`preserves all common values and entry order with replaceId3=${replaceId3}`, async () => {
      const input = source(version, encoding, lyrics);
      const original = Buffer.from(input);
      const before = await parseBuffer(input, { mimeType: 'audio/mpeg' });
      expect(before.common.lyrics).toEqual(lyrics);

      const output = await updateBuffer(input, { lyrics: before.common.lyrics }, { replaceId3 });
      expect(output[3]).toBe(4);
      expect(input).toEqual(original);
      expect(Buffer.from(audioPayload(output))).toEqual(audio);
      const after = await parseBuffer(output, { mimeType: 'audio/mpeg' });
      expect(after.common.lyrics).toEqual(before.common.lyrics);
      expect(lyricIds(after)).toEqual(['SYLT', 'USLT', 'SYLT', 'USLT', 'SYLT', 'SYLT', 'USLT']);
      if (!replaceId3) {
        const unrelated = (tags: (typeof after.native)[string]) =>
          tags.filter(tag => tag.id !== 'USLT' && tag.id !== 'SYLT');
        expect(unrelated(after.native['ID3v2.4'])).toEqual(unrelated(before.native['ID3v2.4']));
        expect(after.native['ID3v2.4'].map(tag => tag.id)).toEqual([
          'TIT2',
          'SYLT',
          'USLT',
          'SYLT',
          'USLT',
          'SYLT',
          'SYLT',
          'USLT',
          'PRIV',
          'TPE1'
        ]);
      }

      const second = await updateBuffer(output, { lyrics: after.common.lyrics });
      expect((await parseBuffer(second, { mimeType: 'audio/mpeg' })).common.lyrics).toEqual(lyrics);
      expect(Buffer.from(audioPayload(second))).toEqual(audio);
    });
  }
});

describe('ID3 common lyrics writing', () => {
  it.each([3, 4] as const)('roundtrips every supported ID3v2.%i content type', async version => {
    const lyrics = Array.from({ length: version === 3 ? 7 : 9 }, (_, contentType) =>
      synchronized({ contentType, descriptor: `Type ${contentType}` })
    );
    const input = source(version, 1, lyrics);
    const before = await parseBuffer(input);
    expect(before.common.lyrics).toEqual(lyrics);
    const after = await parseBuffer(await updateBuffer(input, { lyrics: before.common.lyrics }, { replaceId3: true }));
    expect(after.common.lyrics).toEqual(lyrics);
  });

  it('appends lyrics in common order when there are no existing lyrics frames', async () => {
    const input = source(4, 3, []);
    const lyrics = [synchronized(), plain('Words'), synchronized({ descriptor: 'Empty', lines: [] })];
    const after = await parseBuffer(await updateBuffer(input, { lyrics }));
    expect(after.common.lyrics).toEqual(lyrics);
    expect(after.native['ID3v2.4'].map(tag => tag.id)).toEqual(['TIT2', 'PRIV', 'TPE1', 'SYLT', 'USLT', 'SYLT']);
  });

  it('writes both forms of a combined entry, including empty synchronized text', async () => {
    const entry = synchronized({ text: 'Words', lines: [] });
    const after = await parseBuffer(await updateBuffer(audio, { lyrics: entry }));
    expect(lyricIds(after)).toEqual(['USLT', 'SYLT']);
    expect(after.common.lyrics).toEqual([plain('Words', 'Timing'), synchronized({ lines: [] })]);
  });

  it.each([{}, { lines: [] }, { text: '' }])('keeps an explicit empty plain entry: %j', async lyrics => {
    const after = await parseBuffer(await updateBuffer(audio, { lyrics }));
    expect(lyricIds(after)).toEqual(['USLT']);
    // No language is known: written as XXX, which reads as none
    expect(after.common.lyrics).toEqual([{ ...plain(''), language: undefined }]);
  });

  it.each([1, 2])(
    'writes empty synchronized lyrics with timestamp format %i and omitted lines',
    async timeStampFormat => {
      const after = await parseBuffer(await updateBuffer(audio, { lyrics: { timeStampFormat, contentType: 0 } }));
      expect(lyricIds(after)).toEqual(['SYLT']);
      expect(after.common.lyrics).toEqual([
        synchronized({ language: undefined, descriptor: '', timeStampFormat, contentType: 0, lines: [] })
      ]);
    }
  );

  it.each([null, [], ''] as const)('removes both lyric forms with %j', async lyrics => {
    const input = source(4, 3, [synchronized({ lines: [] }), plain('Words')]);
    const after = await parseBuffer(await updateBuffer(input, { lyrics }));
    expect(lyricIds(after)).toEqual([]);
    expect(after.common.lyrics).toBeUndefined();
    expect(after.common.title).toBe('Original title');
  });

  describe('LRC text in an un-synchronized lyrics frame', () => {
    const lrc = '[ar:Artist]\nIntro\n[00:01.00]First line\n(spoken)\n[00:02.50]<00:02.50>Second <00:03.00>line\n';
    const lyrics = {
      language: 'eng',
      descriptor: '',
      text: 'Intro\nFirst line\n(spoken)\nSecond line',
      contentType: 1,
      timeStampFormat: 2,
      lines: [
        { text: 'Intro' },
        { timestamp: 1000, text: 'First line' },
        { text: '(spoken)' },
        {
          timestamp: 2500,
          text: 'Second line',
          words: [
            { timestamp: 2500, text: 'Second ' },
            { timestamp: 3000, text: 'line' }
          ]
        }
      ]
    };
    const rendered = 'Intro\n[00:01.000]First line\n(spoken)\n[00:02.500]<00:02.500>Second <00:03.000>line';

    it.each([
      [3, 0],
      [3, 1],
      [4, 2],
      [4, 3]
    ] as const)(
      'keeps the stored text when the common tags of ID3v2.%i are written back (text encoding %i)',
      async (version, encoding) => {
        const input = source(version, encoding, [plain(lrc)]);
        const { common } = await parseBuffer(input);
        expect(common.lyrics).toEqual([lyrics]);

        const updated = await updateBuffer(input, { ...common, title: 'New title' }, { replaceId3: version === 3 });

        const after = await parseBuffer(updated);
        expect(after.common.lyrics).toEqual([lyrics]);
        expect(after.native['ID3v2.4'].filter(tag => tag.id === 'USLT' || tag.id === 'SYLT')).toEqual([
          { id: 'USLT', value: { language: 'eng', descriptor: '', text: lrc } }
        ]);
      }
    );

    it('writes the time tags in milliseconds when a time of the stored text is changed', async () => {
      const input = source(3, 3, [plain(lrc)]);
      const { common } = await parseBuffer(input);
      const [entry] = common.lyrics!;
      const lines = entry.lines.map((line, index) => (index === 1 ? { ...line, timestamp: 1100 } : line));

      const updated = await updateBuffer(input, { lyrics: [{ ...entry, lines }] }, { replaceId3: true });

      const after = await parseBuffer(updated);
      expect(after.native['ID3v2.4'].filter(tag => tag.id === 'USLT')).toEqual([
        { id: 'USLT', value: { language: 'eng', descriptor: '', text: rendered.replace('01.000', '01.100') } }
      ]);
    });

    it('keeps the stored text of each of two entries with the same lines', async () => {
      const first = '[ar:First]\n[00:01.00]Words';
      const second = '[ar:Second]\n[00:01.00]Words';
      const input = source(3, 1, [plain(first, 'A'), plain(second, 'B')]);
      const { common } = await parseBuffer(input);

      const updated = await updateBuffer(input, { ...common, title: 'New title' }, { replaceId3: true });

      const after = await parseBuffer(updated);
      expect(after.native['ID3v2.4'].filter(tag => tag.id === 'USLT').map(tag => tag.value)).toEqual([
        { language: 'eng', descriptor: 'A', text: first },
        { language: 'eng', descriptor: 'B', text: second }
      ]);
    });

    it('keeps the stored text of the last of two tags which are replaced', async () => {
      const first = source(3, 3, [plain('[ar:First]\n[00:01.00]Words')]);
      const last = '[ar:Last]\n[00:01.00]Words';
      const input = Buffer.concat([first.subarray(0, first.length - audio.length), source(3, 3, [plain(last)])]);
      const { common } = await parseBuffer(input);

      const updated = await updateBuffer(input, { ...common, title: 'New title' }, { replaceId3: true });

      const after = await parseBuffer(updated);
      expect(after.native['ID3v2.4'].filter(tag => tag.id === 'USLT').map(tag => tag.value)).toEqual([
        { language: 'eng', descriptor: '', text: last }
      ]);
    });

    it('does not take the stored text of an earlier tag, which the last tag replaces', async () => {
      const first = source(3, 3, [plain('[ar:First]\n[00:01.00]Words')]);
      const input = Buffer.concat([
        first.subarray(0, first.length - audio.length),
        source(3, 3, [plain('[ar:Last]\n[00:02.00]Words')])
      ]);
      const { common } = await parseBuffer(input);
      const [entry] = common.lyrics!;
      const lyrics = [{ ...entry, lines: [{ text: 'Words', timestamp: 1000 }] }];

      const updated = await updateBuffer(input, { ...common, lyrics }, { replaceId3: true });

      const after = await parseBuffer(updated);
      expect(after.native['ID3v2.4'].filter(tag => tag.id === 'USLT').map(tag => tag.value)).toEqual([
        { descriptor: '', text: '[00:01.000]Words', language: 'eng' }
      ]);
    });

    it('keeps the stored text of each of two entries without a language', async () => {
      const first = '[ar:First]\n[00:01.00]Words';
      const second = '[ar:Second]\n[00:01.00]Words';
      const input = source(3, 3, [plain(first, 'A', 'XXX'), plain(second, 'B', 'XXX')]);
      const { common } = await parseBuffer(input);

      const updated = await updateBuffer(input, { ...common, title: 'New title' }, { replaceId3: true });

      const after = await parseBuffer(updated);
      expect(after.native['ID3v2.4'].filter(tag => tag.id === 'USLT').map(tag => tag.value)).toEqual([
        { descriptor: 'A', text: first },
        { descriptor: 'B', text: second }
      ]);
    });

    it('keeps the time of each line through MediaFile', async () => {
      const directory = await mkdtemp(path.join(tmpdir(), 'music-metadata-lrc-'));
      const filePath = path.join(directory, 'lrc.mp3');
      try {
        await writeFile(filePath, source(3, 1, [plain(lrc)]));
        const file = await MediaFile.open(filePath);
        file.metadata.common.title = 'New title';
        await file.save({ replaceId3: true });

        const after = await parseFile(filePath);
        expect(after.common.lyrics).toEqual([lyrics]);
        // The stored text is kept, with its time tags, spacing and ID tags
        expect(after.native['ID3v2.4'].filter(tag => tag.id === 'USLT')).toEqual([
          { id: 'USLT', value: { language: 'eng', descriptor: '', text: lrc } }
        ]);
      } finally {
        await rm(directory, { recursive: true });
      }
    });

    it('keeps the stored text of each of two entries with the same lines through MediaFile', async () => {
      const directory = await mkdtemp(path.join(tmpdir(), 'music-metadata-lrc-'));
      const filePath = path.join(directory, 'lrc.mp3');
      try {
        const first = '[ar:First]\n[00:01.00]Words';
        const second = '[ar:Second]\n[00:01.00]Words';
        await writeFile(filePath, source(3, 1, [plain(first, 'A'), plain(second, 'B')]));
        const file = await MediaFile.open(filePath);
        await file.save({ replaceId3: true });

        const after = await parseFile(filePath);
        expect(after.native['ID3v2.4'].filter(tag => tag.id === 'USLT').map(tag => tag.value)).toEqual([
          { language: 'eng', descriptor: 'A', text: first },
          { language: 'eng', descriptor: 'B', text: second }
        ]);
      } finally {
        await rm(directory, { recursive: true });
      }
    });

    it('keeps the stored text of the remaining entry when MediaFile saves without the other one', async () => {
      const directory = await mkdtemp(path.join(tmpdir(), 'music-metadata-lrc-'));
      const filePath = path.join(directory, 'lrc.mp3');
      try {
        const second = '[ar:Second]\n[00:01.00]Words';
        await writeFile(filePath, source(3, 1, [plain('[ar:First]\n[00:01.00]Words', 'A'), plain(second, 'B')]));
        const file = await MediaFile.open(filePath);
        file.metadata.common.lyrics = file.metadata.common.lyrics?.slice(1);
        await file.save({ replaceId3: true });

        const after = await parseFile(filePath);
        expect(after.native['ID3v2.4'].filter(tag => tag.id === 'USLT').map(tag => tag.value)).toEqual([
          { language: 'eng', descriptor: 'B', text: second }
        ]);
      } finally {
        await rm(directory, { recursive: true });
      }
    });

    it('does not take the stored text of a comment for the lyrics through MediaFile', async () => {
      const directory = await mkdtemp(path.join(tmpdir(), 'music-metadata-lrc-'));
      const filePath = path.join(directory, 'lrc.mp3');
      try {
        const lyricsText = '[ar:Lyrics]\n[00:01.00]Words';
        const comment = frame(
          3,
          'COMM',
          Buffer.concat([
            Buffer.from([3]),
            Buffer.from('eng'),
            text('', 3, true),
            text('[ar:Comment]\n[00:01.00]Words', 3)
          ])
        );
        const body = Buffer.concat([comment, lyricsFrame(3, 3, plain(lyricsText))]);
        await writeFile(
          filePath,
          Buffer.concat([Buffer.from([73, 68, 51, 3, 0, 0]), syncSafe(body.length), body, audio])
        );
        const file = await MediaFile.open(filePath);
        await file.save({ replaceId3: true });

        const after = await parseFile(filePath);
        expect(after.native['ID3v2.4'].filter(tag => tag.id === 'USLT').map(tag => tag.value)).toEqual([
          { language: 'eng', descriptor: '', text: lyricsText }
        ]);
      } finally {
        await rm(directory, { recursive: true });
      }
    });

    it('keeps the stored text when only the descriptor changes through MediaFile', async () => {
      const directory = await mkdtemp(path.join(tmpdir(), 'music-metadata-lrc-'));
      const filePath = path.join(directory, 'lrc.mp3');
      try {
        const stored = '[ar:Artist]\n[00:01.00]Words';
        await writeFile(filePath, source(3, 1, [plain(stored, 'A')]));
        const file = await MediaFile.open(filePath);
        file.metadata.common.lyrics = file.metadata.common.lyrics?.map(entry => ({ ...entry, descriptor: 'B' }));
        await file.save({ replaceId3: true });

        const after = await parseFile(filePath);
        expect(after.native['ID3v2.4'].filter(tag => tag.id === 'USLT').map(tag => tag.value)).toEqual([
          { language: 'eng', descriptor: 'B', text: stored }
        ]);
      } finally {
        await rm(directory, { recursive: true });
      }
    });

    it('keeps the stored text of an unchanged entry when another entry is changed to the same lines', async () => {
      const directory = await mkdtemp(path.join(tmpdir(), 'music-metadata-lrc-'));
      const filePath = path.join(directory, 'lrc.mp3');
      try {
        const second = '[ar:Second]\n[00:02.00]Two';
        await writeFile(filePath, source(3, 1, [plain('[ar:First]\n[00:01.00]One', 'A'), plain(second, 'B')]));
        const file = await MediaFile.open(filePath);
        const [a, b] = file.metadata.common.lyrics ?? [];
        file.metadata.common.lyrics = [{ ...a, text: b.text, lines: b.lines }, b];
        await file.save({ replaceId3: true });

        const after = await parseFile(filePath);
        expect(after.native['ID3v2.4'].filter(tag => tag.id === 'USLT').map(tag => tag.value)).toContainEqual({
          language: 'eng',
          descriptor: 'B',
          text: second
        });
      } finally {
        await rm(directory, { recursive: true });
      }
    });

    it('keeps the LRC text of an earlier save when MediaFile saves again', async () => {
      const directory = await mkdtemp(path.join(tmpdir(), 'music-metadata-lrc-'));
      const filePath = path.join(directory, 'lrc.mp3');
      try {
        await writeFile(filePath, source(3, 1, [plain('[ar:Old]\n[00:01.00]Words')]));
        const file = await MediaFile.open(filePath);
        const edited = '[ar:New]\n[00:01.00]Words';
        file.metadata.common.lyrics = [
          { ...file.metadata.common.lyrics?.[0], text: edited, lines: [], timeStampFormat: 0 }
        ];
        await file.save({ replaceId3: true });
        file.metadata.common.lyrics = (await parseFile(filePath)).common.lyrics;
        await file.save({ replaceId3: true });

        const after = await parseFile(filePath);
        expect(after.native['ID3v2.4'].filter(tag => tag.id === 'USLT').map(tag => tag.value)).toEqual([
          { language: 'eng', descriptor: '', text: edited }
        ]);
      } finally {
        await rm(directory, { recursive: true });
      }
    });

    it('leaves the lyrics frames of an MP3 as they are, as stripFlacId3 is for FLAC only', async () => {
      const directory = await mkdtemp(path.join(tmpdir(), 'music-metadata-lrc-'));
      const filePath = path.join(directory, 'lyrics.mp3');
      try {
        const input = source(4, 1, [plain('Words')]);
        await writeFile(filePath, input);
        const uslt = (data: Buffer) =>
          data.subarray(data.indexOf('USLT'), data.indexOf('USLT') + 10 + data[data.indexOf('USLT') + 7]!);
        const file = await MediaFile.open(filePath);
        file.metadata.common.title = 'New title';
        await file.save({ stripFlacId3: true });

        expect(uslt(await readFile(filePath))).toEqual(uslt(input));
      } finally {
        await rm(directory, { recursive: true });
      }
    });

    it('writes the edited lines through MediaFile', async () => {
      const directory = await mkdtemp(path.join(tmpdir(), 'music-metadata-lrc-'));
      const filePath = path.join(directory, 'lrc.mp3');
      try {
        await writeFile(filePath, source(3, 1, [plain(lrc)]));
        const file = await MediaFile.open(filePath);
        const edited = {
          ...lyrics,
          lines: lyrics.lines.map(line => (line.words ? { ...line, timestamp: 2400 } : line))
        };
        file.metadata.common.lyrics = [edited];
        await file.save({ replaceId3: true });

        const after = await parseFile(filePath);
        expect(after.common.lyrics).toEqual([edited]);
        expect(after.native['ID3v2.4'].filter(tag => tag.id === 'USLT')).toEqual([
          {
            id: 'USLT',
            value: { language: 'eng', descriptor: '', text: rendered.replace('[00:02.500]', '[00:02.400]') }
          }
        ]);
      } finally {
        await rm(directory, { recursive: true });
      }
    });

    it.each([
      [
        'spaces around the words',
        {
          text: 'One two',
          timestamp: 1000,
          words: [
            { text: ' One', timestamp: 1000 },
            { text: ' two ', timestamp: 1500 }
          ]
        },
        '[00:01.000]<00:01.000>One<00:01.500> two'
      ],
      [
        'a single word which starts with the line',
        { text: 'One', timestamp: 1000, words: [{ text: 'One', timestamp: 1000 }] },
        '[00:01.000]One'
      ],
      [
        'a word which the offset takes to the start of its line',
        lrcToLyrics('[offset:+2000]\n[00:01.00]<00:01.50>One')!.lines[0]!,
        '[00:00.000]One'
      ]
    ])('writes one frame of LRC text for %s', async (_, line, expected) => {
      const after = await parseBuffer(await updateBuffer(audio, { lyrics: { text: line.text, lines: [line] } }));
      expect(lyricIds(after)).toEqual(['USLT']);
      expect(after.native['ID3v2.4'][0]?.value).toMatchObject({ text: expected });
    });

    it.each([['a line with spaces around it', { text: ' (Chorus)' }, '[00:01.000]One\n(Chorus)\n[00:05.000]Two']])(
      'writes LRC text for lines with a time next to %s without one',
      async (_, line, expected) => {
        const lines = [{ text: 'One', timestamp: 1000 }, line, { text: 'Two', timestamp: 5000 }];
        const after = await parseBuffer(await updateBuffer(audio, { lyrics: { lines } }));
        expect(lyricIds(after)).toEqual(['USLT']);
        expect(after.native['ID3v2.4'][0]?.value).toMatchObject({ text: expected });
      }
    );

    it('leaves out an empty line without a time next to lines with a time', async () => {
      const lines = [{ text: 'One', timestamp: 1000 }, { text: '' }, { text: 'Two', timestamp: 5000 }];
      const after = await parseBuffer(await updateBuffer(audio, { lyrics: { lines } }));
      expect(lyricIds(after)).toEqual(['SYLT']);
      expect(after.common.lyrics?.[0]?.lines).toEqual([lines[0], lines[2]]);
    });

    it('writes only plain text for lines of which the times were removed', async () => {
      const lines = [{ text: 'One' }, { text: '' }, { text: 'Two' }];
      const after = await parseBuffer(await updateBuffer(audio, { lyrics: { timeStampFormat: 2, lines } }));
      expect(lyricIds(after)).toEqual(['USLT']);
      expect(after.common.lyrics?.map(entry => entry.text)).toEqual(['One\n\nTwo']);
    });

    it('writes the lines of an entry of which the text was not changed along', async () => {
      const lines = [{ text: 'New intro' }, ...lyrics.lines.slice(1)];
      const after = await parseBuffer(await updateBuffer(audio, { lyrics: { ...lyrics, lines } }));
      expect(lyricIds(after)).toEqual(['USLT']);
      expect(after.common.lyrics).toEqual([{ ...lyrics, lines, text: lyrics.text.replace('Intro', 'New intro') }]);
    });
  });

  it('leaves lyrics unchanged when the patch omits them', async () => {
    const lyrics = [synchronized({ lines: [] }), plain('Words')];
    const input = source(4, 3, lyrics);
    const after = await parseBuffer(await updateBuffer(input, { title: 'Updated title' }));
    expect(after.common.lyrics).toEqual(lyrics);
  });

  it('keeps native overrides after the common lyrics patch', async () => {
    const after = await parseBuffer(
      await updateBuffer(audio, {
        lyrics: [synchronized(), plain('Common text')],
        native: { SYLT: null, USLT: { text: 'Native text', language: 'fra', descriptor: 'Override' } }
      })
    );
    expect(lyricIds(after)).toEqual(['USLT']);
    expect(after.common.lyrics).toEqual([plain('Native text', 'Override', 'fra')]);
  });

  it('requires explicit replacement of ID3v2.3 without changing the input', async () => {
    const input = source(3, 1, [synchronized()]);
    const original = Buffer.from(input);
    const before = await parseBuffer(input);
    await expect(updateBuffer(input, { lyrics: before.common.lyrics })).rejects.toThrow('Only ID3v2.4');
    expect(input).toEqual(original);
  });

  it('preserves ID3v2.3 lyrics through MediaFile.save replacement', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'id3-lyrics-roundtrip-'));
    try {
      const target = path.join(directory, 'lyrics.mp3');
      const lyrics = [synchronized({ lines: [] }), plain('第一行', 'Original', 'zho'), synchronized()];
      await writeFile(target, source(3, 1, lyrics));
      const file = await MediaFile.open(target);
      expect(file.metadata.common.lyrics).toEqual(lyrics);
      await file.save({ replaceId3: true });
      const output = await readFile(target);
      expect(output[3]).toBe(4);
      expect(Buffer.from(audioPayload(output))).toEqual(audio);
      const after = await parseFile(target);
      expect(after.common.lyrics).toEqual(lyrics);
      expect(after.common.title).toBe('Original title');
      expect(after.common.artist).toBe('Original artist');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
