/**
 * ID3v2.3 and ID3v2.4 identifier of the ID3v2.2 frames which have the same body in these versions,
 * and which the writer carries over: a frame which is not listed here is not.
 */
export const id3v22FrameIds: Record<string, string> = {
  BUF: 'RBUF',
  CNT: 'PCNT',
  CRA: 'AENC',
  ETC: 'ETCO',
  GEO: 'GEOB',
  MCI: 'MCDI',
  MLL: 'MLLT',
  REV: 'RVRB',
  SLT: 'SYLT',
  STC: 'SYTC',
  TBP: 'TBPM',
  TDY: 'TDLY',
  TFT: 'TFLT',
  TKE: 'TKEY',
  TLE: 'TLEN',
  TMT: 'TMED',
  TOA: 'TOPE',
  TOF: 'TOFN',
  TOL: 'TOLY',
  TP4: 'TPE4',
  TRC: 'TSRC',
  TXX: 'TXXX',
  UFI: 'UFID',
  WAF: 'WOAF',
  WAS: 'WOAS',
  WCM: 'WCOM',
  WPB: 'WPUB',
  WXX: 'WXXX'
};

/**
 * ID3v2.3 identifier of the other ID3v2.2 frames with the same body.
 * Left out are a picture (PIC), of which the body differs, and a comment (COM):
 * in an ID3v2.3 tag, iTunes stored its own data in it, such as the volume normalization, without its description.
 */
const mappedFrameIds: Record<string, string> = {
  GP1: 'GRP1',
  IPL: 'IPLS',
  PCS: 'PCST',
  TAL: 'TALB',
  TCM: 'TCOM',
  TCO: 'TCON',
  TCP: 'TCMP',
  TCR: 'TCOP',
  TDA: 'TDAT',
  TEN: 'TENC',
  TIM: 'TIME',
  TLA: 'TLAN',
  TOR: 'TORY',
  TOT: 'TOAL',
  TP1: 'TPE1',
  TP2: 'TPE2',
  TP3: 'TPE3',
  TPA: 'TPOS',
  TPB: 'TPUB',
  TRK: 'TRCK',
  TS2: 'TSO2',
  TSA: 'TSOA',
  TSC: 'TSOC',
  TSP: 'TSOP',
  TSS: 'TSSE',
  TST: 'TSOT',
  TT1: 'TIT1',
  TT2: 'TIT2',
  TT3: 'TIT3',
  TXT: 'TEXT',
  TYE: 'TYER',
  ULT: 'USLT',
  WAR: 'WOAR',
  WCP: 'WCOP',
  WFD: 'WFED'
};

/**
 * iTunes 12.1 wrote ID3v2.2 frame identifiers in an ID3v2.3 tag, padded with a null character.
 * @param id Four characters
 * @returns The ID3v2.3 identifier, or the given one if it is not such an identifier
 */
export function fromPaddedV22FrameId(id: string): string {
  if (id[3] !== '\0') {
    return id;
  }
  const v22Id = id.slice(0, 3);
  return id3v22FrameIds[v22Id] ?? mappedFrameIds[v22Id] ?? id;
}
