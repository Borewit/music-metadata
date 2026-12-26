import type { IGetToken } from 'strtok3';
import * as Token from 'token-types';
import { StringType } from 'token-types';
import * as util from '../common/Util.js';

/**
 * Page header
 * Ref: https://www.xiph.org/ogg/doc/framing.html#page_header
 */
export interface IPageHeader {
  /**
   * capture_pattern
   * A header begins with a capture pattern that simplifies identifying pages;
   * once the decoder has found the capture pattern it can do a more intensive job of verifying that it has in fact found a page boundary (as opposed to an inadvertent coincidence in the byte stream).
   */
  capturePattern: string;
  /**
   * stream_structure_version
   */
  version: number;
  /**
   * header_type_flag
   */
  headerType: {
    /**
     * True: continued packet;
     * False: fresh packet
     */
    continued: boolean;

    /**
     * True: first page of logical bitstream (bos)
     * False: not first page of logical bitstream
     */
    firstPage: boolean;

    /**
     * True: last page of logical bitstream (eos)
     * False: not last page of logical bitstream
     */
    lastPage: boolean;
  };
  /**
   * The total samples encoded after including all packets finished on this page
   * The position specified in the frame header of the last page tells how long the data coded by the bitstream is.
   * -1 indicates that no packet finishes on this page.
   */
  absoluteGranulePosition: number;
  streamSerialNumber: number;
  pageSequenceNo: number;
  pageChecksum: number;
  /**
   * The number of segment entries to appear in the segment table.
   * The maximum number of 255 segments (255 bytes each) sets the maximum possible physical page size at 65307 bytes or
   * just under 64kB (thus we know that a header corrupted so as destroy sizing/alignment information will not cause a
   * runaway bitstream. We'll read in the page according to the corrupted size information that's guaranteed to be a
   * reasonable size regardless, notice the checksum mismatch, drop sync and then look for recapture).
   */
  page_segments: number;
}

export const PageHeader: IGetToken<IPageHeader> = {
  len: 27,

  get: (buf, off): IPageHeader => {
    const granulePosition = Token.UINT64_LE.get(buf, off + 6);
    return {
      capturePattern: new StringType(4, 'latin1').get(buf, off),
      version: Token.UINT8.get(buf, off + 4),

      headerType: {
        continued: util.getBit(buf, off + 5, 0),
        firstPage: util.getBit(buf, off + 5, 1),
        lastPage: util.getBit(buf, off + 5, 2)
      },
      // packet_flag: Token.UINT8.get(buf, off + 5),
      absoluteGranulePosition: granulePosition === 0xffffffffffffffffn ? -1 : Number(granulePosition),
      streamSerialNumber: Token.UINT32_LE.get(buf, off + 14),
      pageSequenceNo: Token.UINT32_LE.get(buf, off + 18),
      pageChecksum: Token.UINT32_LE.get(buf, off + 22),
      page_segments: Token.UINT8.get(buf, off + 26)
    };
  }
};

export interface ISegmentTable {
  totalPageSize: number;
  lacingValues: Uint8Array;
}

export class SegmentTable implements IGetToken<ISegmentTable> {
  public len: number;

  constructor(header: IPageHeader) {
    this.len = header.page_segments;
  }

  public get(buf: Uint8Array, off: number): ISegmentTable {
    const lacingValues = Uint8Array.from(buf.subarray(off, off + this.len));
    return {
      totalPageSize: lacingValues.reduce((sum, length) => sum + length, 0),
      lacingValues
    };
  }
}

export interface IPageConsumer {
  /** False while required metadata is still being read; undefined if not tracked. */
  isMetadataComplete?: boolean;

  /**
   * Need to parse to end to be able to calculate the duration
   */
  durationOnLastPage: boolean;

  /**
   * Parse Ogg page
   * @param header Ogg page header
   * @param pageData Ogg page data
   */
  parsePage(header: IPageHeader, pageData: Uint8Array, lacingValues?: Uint8Array): Promise<void>;

  /**
   * Calculate duration of provided header
   */
  calculateDuration(enfOfStream: boolean): void;

  /**
   * Set the chapters from a cue sheet, if the codec has one
   */
  mapCueSheet?(): void;

  /**
   * Force to parse pending segments
   */
  flush(): Promise<void>;
}
