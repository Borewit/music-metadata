/**
 * The origination date of a Broadcast Audio Extension chunk, shared by the reader and the writer.
 */

/** Place of the origination date in the chunk */
export const originationDate = { offset: 320, length: 10 };

/**
 * EBU Tech 3285 allows any separator; a date which is not set may be empty or hold zeros.
 * @return Date as YYYY-MM-DD, or undefined if it is not set or not valid
 */
export function parseOriginationDate(value: string): string | undefined {
  const match = /^(\d{4})\D(0[1-9]|1[0-2])\D(0[1-9]|[12]\d|3[01])$/.exec(value);
  return match && match[1] !== '0000' ? match.slice(1).join('-') : undefined;
}
