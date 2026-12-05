import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { InvalidPatchError, MediaFile, parseFile, type TagPatch, updateBuffer } from '../lib/index.js';
import * as sources from '../lib/write/core/source.js';
import { makeFlac } from './helpers/flac.js';

const fixture = (name: string) => fs.readFile(fileURLToPath(new URL(`./samples/mp4/${name}.m4a`, import.meta.url)));

describe('MediaFile save queue', () => {
  it('reads back a saved year from a file which also has a separate year frame', async () => {
    const frame = (id: string, text: string) => {
      const header = Buffer.alloc(10);
      header.write(id);
      header.writeUInt32BE(text.length + 1, 4);
      return Buffer.concat([header, Buffer.from([3]), Buffer.from(text)]);
    };
    // ID3v2.4 with a recording date, followed by the year frame of ID3v2.3 which some taggers keep.
    const frames = Buffer.concat([frame('TDRC', '2010-05-06'), frame('TYER', '1999')]);
    const tag = Buffer.alloc(10);
    tag.write('ID3');
    tag[3] = 4;
    tag[9] = frames.length;
    const audio = Buffer.alloc(5 * 417);
    for (let offset = 0; offset < audio.length; offset += 417) {
      audio.set([0xff, 0xfb, 0x90, 0x64], offset);
    }
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mm-year-frame-'));
    const filePath = path.join(directory, 'year-frame.mp3');
    try {
      await fs.writeFile(filePath, Buffer.concat([tag, frames, audio]));
      const mediaFile = await MediaFile.open(filePath);
      expect(mediaFile.metadata.common.year).toBe(2010);

      mediaFile.metadata.common.year = 2015;
      await mediaFile.save();
      expect(mediaFile.metadata.common).toMatchObject({ date: '2015', year: 2015 });
      expect((await parseFile(filePath)).common).toMatchObject({ date: '2015', year: 2015 });
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it.each([false, true])('captures artwork arrays and bytes before waiting to save (Buffer=%s)', async useBuffer => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mm-artwork-snapshot-'));
    let release: () => void;
    const waiting = new Promise<void>(resolve => {
      release = resolve;
    });
    const originalOpenSource = sources.openSource;
    const pending: Promise<unknown>[] = [];
    let open: ReturnType<typeof vi.spyOn> | undefined;
    try {
      const file = path.join(directory, 'track.flac');
      await fs.writeFile(file, makeFlac());
      const mediaFile = await MediaFile.open(file);
      const bytes = [255, 216, 255, 217];
      const data = useBuffer ? Buffer.from(bytes) : new Uint8Array(bytes);
      const picture = { format: 'image/jpeg', description: 'Submitted cover', data };
      const pictures = [picture];
      mediaFile.metadata.common.picture = pictures;
      let calls = 0;
      open = vi.spyOn(sources, 'openSource').mockImplementation(async filePath => {
        if (++calls === 2) {
          await waiting;
        }
        return originalOpenSource(filePath);
      });
      pending.push(mediaFile.save());
      data[2] = 1;
      pending.push(mediaFile.save());
      data[2] = 2;
      picture.data = Uint8Array.of(255, 216, 3, 217);
      picture.description = 'Later cover';
      pictures.push({ format: 'image/jpeg', description: 'Another cover', data: Uint8Array.from(bytes) });
      await pending[0];
      expect((await parseFile(file)).common.picture?.map(value => Array.from(value.data))).toEqual([bytes]);
      expect((await parseFile(file)).common.picture?.[0]).toMatchObject({
        format: 'image/jpeg',
        description: 'Submitted cover'
      });
      release();
      await pending[1];
      expect((await parseFile(file)).common.picture?.map(value => Array.from(value.data))).toEqual([
        [255, 216, 1, 217]
      ]);
      expect(mediaFile.metadata.common.picture).toBe(pictures);
      expect(pictures[0]).toBe(picture);
      expect(picture.description).toBe('Later cover');
      await mediaFile.save();
      expect((await parseFile(file)).common.picture?.map(value => Array.from(value.data))).toEqual([
        [255, 216, 3, 217],
        bytes
      ]);
    } finally {
      release();
      await Promise.allSettled(pending);
      open?.mockRestore();
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it.each([undefined, null, [255, 216, 255, 217], 'invalid'].map(data => ({ data })))(
    'leaves invalid artwork data to the existing validation: %j',
    async ({ data }) => {
      const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mm-artwork-validation-'));
      try {
        const file = path.join(directory, 'track.flac');
        const original = Buffer.from(makeFlac());
        await fs.writeFile(file, original);
        const mediaFile = await MediaFile.open(file);
        Object.assign(mediaFile.metadata.common, { picture: [{ format: 'image/jpeg', data }] });
        await expect(mediaFile.save()).rejects.toThrow('picture[0].data must be a Uint8Array');
        expect(await fs.readFile(file)).toEqual(original);
      } finally {
        await fs.rm(directory, { recursive: true, force: true });
      }
    }
  );

  it.each([
    { field: 'replayGainTrackGain', key: 'dB', submitted: -3, later: -9 },
    { field: 'replayGainAlbumGain', key: 'dB', submitted: -3, later: -9 },
    { field: 'replayGainTrackPeak', key: 'ratio', submitted: 0.8, later: 0.5 },
    { field: 'replayGainAlbumPeak', key: 'ratio', submitted: 0.8, later: 0.5 }
  ] as const)('captures $field objects before waiting to save', async ({ field, key, submitted, later }) => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mm-replaygain-snapshot-'));
    try {
      const file = path.join(directory, 'track.m4a');
      await fs.writeFile(file, await fixture('aac-faststart'));
      const mediaFile = await MediaFile.open(file);
      mediaFile.metadata.common[field] = { dB: -3, ratio: 0.8 };
      const pending = mediaFile.save();
      mediaFile.metadata.common[field]![key] = later;
      await pending;
      expect((await parseFile(file)).common[field]?.[key]).toBeCloseTo(submitted, 6);
      expect(mediaFile.metadata.common[field]?.[key]).toBe(later);
      await mediaFile.save();
      expect((await parseFile(file)).common[field]?.[key]).toBeCloseTo(later, 6);
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it.each(
    [
      { field: 'track', number: 'trackNumber', total: 'trackTotal' },
      { field: 'disk', number: 'discNumber', total: 'discTotal' },
      { field: 'movementIndex', number: 'movementNumber', total: 'movementTotal' }
    ].flatMap(fields => [false, true].map(canonicalNumber => ({ ...fields, canonicalNumber })))
  )(
    'captures queued $field objects with canonicalNumber=$canonicalNumber',
    async ({ field, number, total, canonicalNumber }) => {
      const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mm-number-pair-snapshot-'));
      let release: () => void;
      const waiting = new Promise<void>(resolve => {
        release = resolve;
      });
      const originalOpenSource = sources.openSource;
      const pending: Promise<unknown>[] = [];
      let open: ReturnType<typeof vi.spyOn> | undefined;
      try {
        const file = path.join(directory, 'track.m4a');
        await fs.writeFile(file, await fixture('aac-faststart'));
        const mediaFile = await MediaFile.open(file);
        const common = mediaFile.metadata.common as TagPatch;
        delete common[number];
        delete common[total];
        if (canonicalNumber) {
          common[number] = 11;
        }
        const pair = { no: 2, of: 4 };
        common[field] = pair;
        let calls = 0;
        open = vi.spyOn(sources, 'openSource').mockImplementation(async filePath => {
          if (++calls === 2) {
            await waiting;
          }
          return originalOpenSource(filePath);
        });
        pending.push(mediaFile.save());
        Object.assign(pair, { no: 3, of: 5 });
        pending.push(mediaFile.save());
        Object.assign(pair, { no: 7, of: 9 });
        await pending[0];
        expect((await parseFile(file)).common).toMatchObject({ [number]: canonicalNumber ? 11 : 2, [total]: 4 });
        release();
        await pending[1];
        expect((await parseFile(file)).common).toMatchObject({ [number]: canonicalNumber ? 11 : 3, [total]: 5 });
        expect(common[field]).toBe(pair);
        expect(pair).toEqual({ no: 7, of: 9 });
        await mediaFile.save();
        expect((await parseFile(file)).common).toMatchObject({ [number]: canonicalNumber ? 11 : 7, [total]: 9 });
      } finally {
        release();
        await Promise.allSettled(pending);
        open?.mockRestore();
        await fs.rm(directory, { recursive: true, force: true });
      }
    }
  );

  it.each([{ year: 2021 }, { year: 2022 }, { year: 2020, date: '2022-07-16' }])(
    'preserves queued year/date intent for %j',
    async queued => {
      const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mm-date-queue-'));
      try {
        const file = path.join(directory, 'track.m4a');
        await fs.writeFile(file, await updateBuffer(await fixture('aac-faststart'), { date: '2020' }));
        const mediaFile = await MediaFile.open(file);
        mediaFile.metadata.common.year = 2021;
        const first = mediaFile.save();
        Object.assign(mediaFile.metadata.common, queued, { title: 'Queued title' });
        const second = mediaFile.save();
        await Promise.all([first, second]);
        const date = queued.date ?? String(queued.year);
        const expected = { title: 'Queued title', date, year: Number.parseInt(date, 10) };
        expect((await parseFile(file)).common).toMatchObject(expected);
        expect(mediaFile.metadata.common).toMatchObject(expected);
        expect((await mediaFile.save()).bytesWritten).toBe(0);
      } finally {
        await fs.rm(directory, { recursive: true, force: true });
      }
    }
  );

  it.each([
    { date: '2021-05-06', queued: { year: 2022 }, expected: { date: '2022', year: 2022 } },
    { date: '2021-05-06', queued: { year: null }, expected: { date: undefined, year: undefined } },
    { date: null, queued: { year: 2022 }, expected: { date: '2022', year: 2022 } },
    { date: '2021-05-06', queued: { title: 'Queued title' }, expected: { date: '2021-05-06', year: 2021 } },
    { date: '2021-05-06', queued: { year: 2021 }, expected: { date: '2021-05-06', year: 2021 } },
    { date: '2021-05-06', queued: { year: 2022, date: '2023-07-08' }, expected: { date: '2023-07-08', year: 2023 } },
    { date: '2021-05-06', queued: { date: '2020' }, expected: { date: '2020', year: 2020 } },
    { date: '2021-05-06', dryRun: true, queued: { year: 2022 }, expected: { date: '2021-05-06', year: 2021 } },
    {
      date: '2021-05-06',
      queued: { year: 2022 },
      later: { date: '2024-09-10', year: 2024 },
      expected: { date: '2022', year: 2022 }
    }
  ])('applies queued year intent after a pending date save: %j', async testCase => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mm-date-then-year-queue-'));
    try {
      const file = path.join(directory, 'track.m4a');
      await fs.writeFile(file, await updateBuffer(await fixture('aac-faststart'), { date: '2020' }));
      const mediaFile = await MediaFile.open(file);
      Object.assign(mediaFile.metadata.common, { date: testCase.date });
      const first = mediaFile.save({ dryRun: testCase.dryRun });
      Object.assign(mediaFile.metadata.common, testCase.queued);
      const second = mediaFile.save();
      Object.assign(mediaFile.metadata.common, testCase.later);
      await Promise.all([first, second]);
      const live = testCase.later ?? testCase.expected;
      const saved = (await parseFile(file)).common;
      expect({ date: saved.date, year: saved.year }).toEqual(testCase.expected);
      const common = mediaFile.metadata.common;
      expect({ date: common.date, year: common.year }).toEqual(live);
      await mediaFile.save();
      const next = (await parseFile(file)).common;
      expect({ date: next.date, year: next.year }).toEqual(live);
      expect((await mediaFile.save()).bytesWritten).toBe(0);
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it.each([
    { queued: {}, expected: { date: '2021-05-06', year: 2021 } },
    { date: null, queued: {}, expected: { date: undefined, year: undefined } },
    { queued: { year: 2022 }, expected: { date: '2022', year: 2022 } },
    { queued: { year: 2021 }, expected: { date: '2021-05-06', year: 2021 } },
    { queued: { year: null }, expected: { date: undefined, year: undefined } },
    { queued: { year: 2022, date: '2023-07-08' }, expected: { date: '2023-07-08', year: 2023 } }
  ])(
    'keeps queued date/year intent separate from a later live year edit: %j',
    async ({ date = '2021-05-06', queued, expected }) => {
      const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mm-year-intent-'));
      try {
        const file = path.join(directory, 'track.m4a');
        await fs.writeFile(file, await updateBuffer(await fixture('aac-faststart'), { date: '2020' }));
        const mediaFile = await MediaFile.open(file);
        Object.assign(mediaFile.metadata.common, { date });
        const first = mediaFile.save();
        Object.assign(mediaFile.metadata.common, queued, { title: 'Queued title' });
        const second = mediaFile.save();
        mediaFile.metadata.common.year = 2024;
        await Promise.all([first, second]);
        const saved = (await parseFile(file)).common;
        expect({ date: saved.date, year: saved.year }).toEqual(expected);
        expect(saved.title).toBe('Queued title');
        expect(mediaFile.metadata.common.date).toBe(expected.date);
        expect(mediaFile.metadata.common.year).toBe(2024);
      } finally {
        await fs.rm(directory, { recursive: true, force: true });
      }
    }
  );

  it.each([
    { year: 2022, expected: { date: '2022', year: 2022 } },
    { year: 2022, later: { year: 2024 }, expected: { date: '2022', year: 2022 } },
    { year: 2022, later: { date: '2024-09-10', year: 2024 }, expected: { date: '2022', year: 2022 } },
    { year: null, expected: { date: undefined, year: undefined } },
    { year: 2022, date: '2023-07-08', expected: { date: '2023-07-08', year: 2023 } },
    { year: 2022, dryRun: true, expected: { date: '2022', year: 2022 } }
  ])('uses the reconciled date for an unrelated save behind a queued year edit: %j', async testCase => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mm-reconciled-date-'));
    try {
      const file = path.join(directory, 'track.m4a');
      await fs.writeFile(file, await updateBuffer(await fixture('aac-faststart'), { date: '2020' }));
      const mediaFile = await MediaFile.open(file);
      mediaFile.metadata.common.date = '2021-05-06';
      const first = mediaFile.save();
      Object.assign(mediaFile.metadata.common, { year: testCase.year });
      const second = mediaFile.save({ dryRun: testCase.dryRun });
      mediaFile.metadata.common.title = 'Queued title';
      if (testCase.date !== undefined) {
        mediaFile.metadata.common.date = testCase.date;
      }
      const third = mediaFile.save();
      Object.assign(mediaFile.metadata.common, testCase.later);
      await Promise.all([first, second, third]);
      const saved = (await parseFile(file)).common;
      expect({ date: saved.date, year: saved.year }).toEqual(testCase.expected);
      expect(saved.title).toBe('Queued title');
      const common = mediaFile.metadata.common;
      expect({ date: common.date, year: common.year }).toEqual({ ...testCase.expected, ...testCase.later });
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it.each([
    { dryRun: false, liveDate: '2021', expectedDate: '2021' },
    { dryRun: true, liveDate: '2021', expectedDate: '2021' },
    { dryRun: false, liveDate: '2022', expectedDate: '2023' },
    { dryRun: false, liveDate: '2020', expectedDate: '2020' },
    { dryRun: false, liveDate: '2024-07-16', expectedDate: '2024-07-16' },
    { dryRun: false, liveDate: undefined, expectedDate: undefined },
    { dryRun: false, removeDate: true, liveDate: undefined, expectedDate: undefined },
    { dryRun: false, submittedDate: '2025-07-16', liveDate: '2021', expectedDate: '2021' }
  ])('reconciles queued dates without replacing post-submission edits: %j', async testCase => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mm-date-queue-reconciliation-'));
    let release: () => void;
    const waiting = new Promise<void>(resolve => {
      release = resolve;
    });
    const originalOpenSource = sources.openSource;
    const pending: Promise<unknown>[] = [];
    let open: ReturnType<typeof vi.spyOn> | undefined;
    try {
      const file = path.join(directory, 'track.m4a');
      await fs.writeFile(file, await updateBuffer(await fixture('aac-faststart'), { date: '2020' }));
      const mediaFile = await MediaFile.open(file);
      let calls = 0;
      open = vi.spyOn(sources, 'openSource').mockImplementation(async filePath => {
        if (++calls === 3) {
          await waiting;
        }
        return originalOpenSource(filePath);
      });
      mediaFile.metadata.common.year = testCase.removeDate ? null : 2021;
      pending.push(mediaFile.save({ dryRun: testCase.dryRun }));
      mediaFile.metadata.common.year = 2022;
      pending.push(mediaFile.save());
      mediaFile.metadata.common.year = 2023;
      if (testCase.submittedDate !== undefined) {
        mediaFile.metadata.common.date = testCase.submittedDate;
      }
      pending.push(mediaFile.save());
      await Promise.all(pending.slice(0, 2));
      mediaFile.metadata.common.date = testCase.liveDate;
      release();
      await Promise.all(pending);
      const savedDate = testCase.submittedDate ?? '2023';
      expect((await parseFile(file)).common).toMatchObject({ date: savedDate, year: Number.parseInt(savedDate, 10) });
      expect(mediaFile.metadata.common.date).toBe(testCase.expectedDate);
    } finally {
      release();
      await Promise.allSettled(pending);
      open?.mockRestore();
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it.each([true, false])('serializes saves in call order with atomic=%s', async atomic => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mm-save-queue-'));
    let release: () => void;
    const waiting = new Promise<void>(resolve => {
      release = resolve;
    });
    const originalOpenSource = sources.openSource;
    const pending: Promise<unknown>[] = [];
    let open: ReturnType<typeof vi.spyOn> | undefined;
    try {
      const file = path.join(directory, 'track.m4a');
      await fs.writeFile(file, await fixture('aac-faststart'));
      const mediaFile = await MediaFile.open(file);
      open = vi.spyOn(sources, 'openSource').mockImplementationOnce(async filePath => {
        await waiting;
        return originalOpenSource(filePath);
      });
      mediaFile.metadata.common.title = 'First';
      pending.push(mediaFile.save({ atomic }));
      mediaFile.metadata.common.title = 'Queued';
      pending.push(mediaFile.save({ atomic }));
      mediaFile.metadata.common.title = 'Later';
      await Promise.resolve();
      expect(open.mock.calls).toHaveLength(1);
      release();
      await Promise.all(pending);
      expect((await parseFile(file)).common.title).toBe('Queued');
      expect(mediaFile.metadata.common.title).toBe('Later');
      await mediaFile.save({ atomic });
      expect((await parseFile(file)).common.title).toBe('Later');
    } finally {
      release();
      await Promise.allSettled(pending);
      open?.mockRestore();
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('continues queued saves after a failed save', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mm-save-queue-failure-'));
    try {
      const file = path.join(directory, 'track.m4a');
      await fs.writeFile(file, await fixture('aac-faststart'));
      const mediaFile = await MediaFile.open(file);
      mediaFile.metadata.common.replayGainTrackGain = { dB: Number.NaN, ratio: 0.5 };
      const failed = mediaFile.save();
      mediaFile.metadata.common.replayGainTrackGain = { dB: -3, ratio: 0.5 };
      mediaFile.metadata.common.title = 'Valid';
      const saved = mediaFile.save();
      await Promise.all([expect(failed).rejects.toBeInstanceOf(InvalidPatchError), saved]);
      expect((await parseFile(file)).common.title).toBe('Valid');
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it.each([true, false])(
    'reconciles queued date-derived years without reverting later title edits (dryRun=%s)',
    async dryRun => {
      const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mm-save-queue-year-'));
      try {
        const file = path.join(directory, 'track.m4a');
        await fs.writeFile(file, await updateBuffer(await fixture('aac-faststart'), { date: '2020' }));
        const mediaFile = await MediaFile.open(file);
        mediaFile.metadata.common.date = '2021-01-01';
        const first = mediaFile.save({ dryRun });
        mediaFile.metadata.common.date = '2022-01-01';
        const second = mediaFile.save();
        await Promise.all([first, second]);
        expect((await parseFile(file)).common).toMatchObject({ date: '2022-01-01', year: 2022 });
        expect(mediaFile.metadata.common).toMatchObject({ date: '2022-01-01', year: 2022 });
        mediaFile.metadata.common.title = 'Unrelated title edit';
        await mediaFile.save();
        expect((await parseFile(file)).common).toMatchObject({
          title: 'Unrelated title edit',
          date: '2022-01-01',
          year: 2022
        });
        expect((await mediaFile.save()).bytesWritten).toBe(0);
      } finally {
        await fs.rm(directory, { recursive: true, force: true });
      }
    }
  );

  it.each([
    { liveYear: 2022, expectedYear: 2023 },
    { liveYear: 2021, expectedYear: 2021 },
    { liveYear: 2020, expectedYear: 2020 },
    { liveYear: 2024, expectedYear: 2024 },
    { liveYear: undefined, expectedYear: undefined },
    { liveYear: null, expectedYear: null }
  ])('reconciles queued years without replacing post-submission edits: %j', async ({ liveYear, expectedYear }) => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mm-save-queue-year-reconciliation-'));
    let release: () => void;
    const waiting = new Promise<void>(resolve => {
      release = resolve;
    });
    const originalOpenSource = sources.openSource;
    const pending: Promise<unknown>[] = [];
    let open: ReturnType<typeof vi.spyOn> | undefined;
    try {
      const file = path.join(directory, 'track.m4a');
      await fs.writeFile(file, await updateBuffer(await fixture('aac-faststart'), { date: '2020' }));
      const mediaFile = await MediaFile.open(file);
      let calls = 0;
      open = vi.spyOn(sources, 'openSource').mockImplementation(async filePath => {
        if (++calls === 3) {
          await waiting;
        }
        return originalOpenSource(filePath);
      });
      for (const date of ['2021-01-01', '2022-01-01', '2023-01-01']) {
        mediaFile.metadata.common.date = date;
        pending.push(mediaFile.save());
      }
      await Promise.all(pending.slice(0, 2));
      expect(mediaFile.metadata.common.year).toBe(2022);
      mediaFile.metadata.common.year = liveYear;
      release();
      await Promise.all(pending);
      expect((await parseFile(file)).common).toMatchObject({ date: '2023-01-01', year: 2023 });
      expect(mediaFile.metadata.common.year).toBe(expectedYear);
    } finally {
      release();
      await Promise.allSettled(pending);
      open?.mockRestore();
      await fs.rm(directory, { recursive: true, force: true });
    }
  });
});
