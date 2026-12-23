import * as Token from 'token-types';

// Independent atom inspection: do not use the writer's serializers to assert its output.
export interface Box {
  type: string;
  start: number;
  end: number;
  header: number;
}
export function boxes(data: Uint8Array, start = 0, end = data.length): Box[] {
  const result: Box[] = [];
  while (start < end) {
    const remaining = end - start;
    if (remaining < 8) {
      throw new Error('Truncated test box header');
    }
    const size = Token.UINT32_BE.get(data, start);
    const header = size === 1 ? 16 : 8;
    if (remaining < header) {
      throw new Error('Truncated test box header');
    }
    const length = size === 1 ? Number(Token.UINT64_BE.get(data, start + 8)) : size || end - start;
    if (!Number.isSafeInteger(length) || length < header || length > remaining) {
      throw new Error('Invalid test box size');
    }
    result.push({
      type: Buffer.from(data.subarray(start + 4, start + 8)).toString('latin1'),
      start,
      end: start + length,
      header
    });
    start += length;
  }
  return result;
}
const containers = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts', 'tref', 'udta']);
export function descendants(data: Uint8Array, start = 0, end = data.length): Box[] {
  return boxes(data, start, end).flatMap(box => [
    box,
    ...(containers.has(box.type) ? descendants(data, box.start + box.header, box.end) : [])
  ]);
}
export const body = (data: Uint8Array, box: Box) => data.subarray(box.start + box.header, box.end);
export const find = (data: Uint8Array, type: string) => descendants(data).filter(box => box.type === type);
export const atom = (type: string, data: Uint8Array) => {
  const out = Buffer.alloc(8 + data.length);
  out.writeUInt32BE(out.length);
  out.write(type, 4, 'latin1');
  out.set(data, 8);
  return out;
};
/** An atom with the given payloads as its content */
export const box = (type: string, ...payloads: Uint8Array[]): Buffer => atom(type, Buffer.concat(payloads));
export function rewrite(data: Uint8Array, change: (box: Box, payload: Uint8Array) => Uint8Array | null): Buffer {
  return Buffer.concat(
    boxes(data).flatMap(box => {
      let payload = body(data, box);
      if (containers.has(box.type)) {
        payload = rewrite(payload, change);
      }
      const updated = change(box, payload);
      return updated === null ? [] : [atom(box.type, updated)];
    })
  );
}
export function alter(input: Uint8Array, change: Parameters<typeof rewrite>[1]): Buffer {
  const modified = rewrite(input, change);
  const movie = boxes(input).find(box => box.type === 'moov')!;
  const delta = modified.length - input.length;
  return rewrite(modified, (box, payload) => {
    if (box.type !== 'stco' && box.type !== 'co64') {
      return payload;
    }
    const out = Buffer.from(payload);
    const width = box.type === 'stco' ? 4 : 8;
    for (let p = 8; p < out.length; p += width) {
      const offset = width === 4 ? out.readUInt32BE(p) : Number(out.readBigUInt64BE(p));
      const updated = offset + (offset >= movie.end ? delta : 0);
      if (width === 4) {
        out.writeUInt32BE(updated, p);
      } else {
        out.writeBigUInt64BE(BigInt(updated), p);
      }
    }
    return out;
  });
}
