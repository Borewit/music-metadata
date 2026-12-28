/** The highest compression ratio of deflate */
const maxRatio = 1032;

const limitExceeded = 'decompressed data exceeds allocation limit';

export interface InflateBudget {
  /** Number of bytes which may still be decompressed */
  left: number;
  /** Data was not decompressed, as the budget did not allow it */
  exceeded?: boolean;
}

/**
 * Decompress zlib data (RFC 1950).
 * @param data Compressed data
 * @param budget Number of bytes which may be decompressed, which is reduced by what is decompressed
 * @throws Error when the data is invalid or exceeds the limit, or when the runtime has no `DecompressionStream`
 */
export async function inflate(data: Uint8Array, budget: InflateBudget): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('this runtime cannot decompress');
  }
  if (budget.left <= 0) {
    budget.exceeded = true;
    throw new Error(limitExceeded);
  }
  const reader = new Blob([new Uint8Array(data)]).stream().pipeThrough(new DecompressionStream('deflate')).getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      length += value.length;
      if (length > budget.left) {
        budget.exceeded = true;
        await reader.cancel();
        throw new Error(limitExceeded);
      }
      chunks.push(value);
    }
  } catch (error) {
    // What was decompressed before the failure is not known: count the most it can be
    budget.left -= data.length * maxRatio;
    throw error;
  }
  budget.left -= length;
  const result = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}
