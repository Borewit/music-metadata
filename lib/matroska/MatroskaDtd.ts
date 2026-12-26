import { DataType, type IElementType } from '../ebml/types.js';

/**
 * Elements of document type description
 * Derived from https://github.com/tungol/EBML/blob/master/doctypes/matroska.dtd
 * Extended with:
 * - https://www.matroska.org/technical/specs/index.html
 * Cardinality and paths audited against:
 * https://github.com/ietf-wg-cellar/matroska-specification/blob/master/ebml_matroska.xml
 * UID integers deliberately decode as bytes to preserve all 64 bits.
 * Recursive ChapterAtom/SimpleTag children are not expanded by this metadata subset.
 */
export const matroskaDtd = {
  name: 'dtd',
  container: {
    0x1a45dfa3: {
      // 5.1
      name: 'ebml',
      container: {
        0x4286: { name: 'ebmlVersion', value: DataType.uint }, // 5.1.1
        0x42f7: { name: 'ebmlReadVersion', value: DataType.uint }, // 5.1.2
        0x42f2: { name: 'ebmlMaxIDWidth', value: DataType.uint }, // 5.1.3
        0x42f3: { name: 'ebmlMaxSizeWidth', value: DataType.uint }, // 5.1.4
        0x4282: { name: 'docType', value: DataType.string }, // 5.1.5
        0x4287: { name: 'docTypeVersion', value: DataType.uint }, // 5.1.6
        0x4285: { name: 'docTypeReadVersion', value: DataType.uint } // 5.1.7
      }
    },

    // Matroska segments
    0x18538067: {
      name: 'segment',
      container: {
        // Meta Seek Information (also known as MetaSeek)
        0x114d9b74: {
          name: 'seekHead',
          multiple: true,
          container: {
            0x4dbb: {
              name: 'seek',
              multiple: true,
              container: {
                0x53ab: { name: 'id', value: DataType.binary },
                0x53ac: { name: 'position', value: DataType.uint }
              }
            }
          }
        },

        // Segment Information
        0x1549a966: {
          name: 'info',
          container: {
            0x73a4: { name: 'uid', value: DataType.uid },
            0x7384: { name: 'filename', value: DataType.string },
            0x3cb923: { name: 'prevUID', value: DataType.uid },
            0x3c83ab: { name: 'prevFilename', value: DataType.string },
            0x3eb923: { name: 'nextUID', value: DataType.uid },
            0x3e83bb: { name: 'nextFilename', value: DataType.string },
            0x2ad7b1: { name: 'timecodeScale', value: DataType.uint },
            0x4489: { name: 'duration', value: DataType.float },
            0x4461: { name: 'dateUTC', value: DataType.int },
            0x7ba9: { name: 'title', value: DataType.string },
            0x4d80: { name: 'muxingApp', value: DataType.string },
            0x5741: { name: 'writingApp', value: DataType.string }
          }
        },

        // Cluster
        0x1f43b675: {
          name: 'cluster',
          multiple: true,
          container: {
            0xe7: { name: 'timecode', value: DataType.uint },
            0x5854: {
              name: 'silentTracks',
              container: {
                0x58d7: { name: 'trackNumber', value: DataType.uint, multiple: true }
              }
            },
            0xa7: { name: 'position', value: DataType.uint },
            0xab: { name: 'prevSize', value: DataType.uint },
            0xa0: {
              name: 'blockGroup',
              multiple: true,
              container: {
                0xa1: { name: 'block', value: DataType.binary },
                0xa2: { name: 'blockVirtual', value: DataType.binary },
                0x9b: { name: 'blockDuration', value: DataType.uint },
                0x75a2: { name: 'discardPadding', value: DataType.int }
              }
            },
            0xa3: { name: 'simpleBlock', value: DataType.binary, multiple: true }
          }
        },

        // Track
        0x1654ae6b: {
          name: 'tracks',
          container: {
            0xae: {
              name: 'entries',
              multiple: true,
              container: {
                0xd7: { name: 'trackNumber', value: DataType.uint },
                0x73c5: { name: 'uid', value: DataType.uid },
                0x83: { name: 'trackType', value: DataType.uint },
                0xb9: { name: 'flagEnabled', value: DataType.bool },
                0x88: { name: 'flagDefault', value: DataType.bool },
                0x55aa: { name: 'flagForced', value: DataType.bool }, // extended
                0x9c: { name: 'flagLacing', value: DataType.bool },
                0x6de7: { name: 'minCache', value: DataType.uint },
                0x6df8: { name: 'maxCache', value: DataType.uint },
                0x23e383: { name: 'defaultDuration', value: DataType.uint },
                0x23314f: { name: 'trackTimecodeScale', value: DataType.float },
                0x56aa: { name: 'codecDelay', value: DataType.uint },
                0x536e: { name: 'name', value: DataType.string },
                0x22b59c: { name: 'language', value: DataType.string },
                0x22b59d: { name: 'languageIETF', value: DataType.string },
                0x86: { name: 'codecID', value: DataType.string },
                0x63a2: { name: 'codecPrivate', value: DataType.binary },
                0x258688: { name: 'codecName', value: DataType.string },
                0x3a9697: { name: 'codecSettings', value: DataType.string },
                0x3b4040: { name: 'codecInfoUrl', value: DataType.string, multiple: true },
                0x26b240: { name: 'codecDownloadUrl', value: DataType.string, multiple: true },
                0xaa: { name: 'codecDecodeAll', value: DataType.bool },
                0x6fab: { name: 'trackOverlay', value: DataType.uint, multiple: true },

                // Video
                0xe0: {
                  name: 'video',
                  container: {
                    0x9a: { name: 'flagInterlaced', value: DataType.uint },
                    0x53b8: { name: 'stereoMode', value: DataType.uint },
                    0xb0: { name: 'pixelWidth', value: DataType.uint },
                    0xba: { name: 'pixelHeight', value: DataType.uint },
                    0x54b0: { name: 'displayWidth', value: DataType.uint },
                    0x54ba: { name: 'displayHeight', value: DataType.uint },
                    0x54b2: { name: 'displayUnit', value: DataType.uint },
                    0x54b3: { name: 'aspectRatioType', value: DataType.uint },
                    0x2eb524: { name: 'colourSpace', value: DataType.binary },
                    0x2fb523: { name: 'gammaValue', value: DataType.float },
                    0x7670: {
                      name: 'projection',
                      container: {
                        0x7671: { name: 'type', value: DataType.uint },
                        0x7672: { name: 'private', value: DataType.binary },
                        0x7673: { name: 'poseYaw', value: DataType.float },
                        0x7674: { name: 'posePitch', value: DataType.float },
                        0x7675: { name: 'poseRoll', value: DataType.float }
                      }
                    }
                  }
                },

                // Audio
                0xe1: {
                  name: 'audio',
                  container: {
                    0xb5: { name: 'samplingFrequency', value: DataType.float },
                    0x78b5: { name: 'outputSamplingFrequency', value: DataType.float },
                    0x9f: { name: 'channels', value: DataType.uint }, // https://www.matroska.org/technical/specs/index.html
                    0x7d7b: { name: 'channelPositions', value: DataType.binary },
                    0x6264: { name: 'bitDepth', value: DataType.uint }
                  }
                },

                // Content Encoding
                0x6d80: {
                  name: 'contentEncodings',
                  container: {
                    0x6240: {
                      name: 'contentEncoding',
                      multiple: true,
                      container: {
                        0x5031: { name: 'order', value: DataType.uint },
                        0x5032: { name: 'scope', value: DataType.uint },
                        0x5033: { name: 'type', value: DataType.uint },
                        0x5034: {
                          name: 'contentCompression',
                          container: {
                            0x4254: { name: 'contentCompAlgo', value: DataType.uint },
                            0x4255: { name: 'contentCompSettings', value: DataType.binary }
                          }
                        },
                        0x5035: {
                          name: 'contentEncryption',
                          container: {
                            0x47e1: { name: 'contentEncAlgo', value: DataType.uint },
                            0x47e2: { name: 'contentEncKeyID', value: DataType.binary },
                            0x47e3: { name: 'contentSignature', value: DataType.binary },
                            0x47e4: { name: 'contentSigKeyID', value: DataType.binary },
                            0x47e5: { name: 'contentSigAlgo', value: DataType.uint },
                            0x47e6: { name: 'contentSigHashAlgo', value: DataType.uint }
                          }
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        },

        // Cueing Data
        0x1c53bb6b: {
          name: 'cues',
          container: {
            0xbb: {
              name: 'cuePoint',
              multiple: true,
              container: {
                0xb3: { name: 'cueTime', value: DataType.uint },
                0xb7: {
                  name: 'positions',
                  multiple: true,
                  container: {
                    0xf7: { name: 'track', value: DataType.uint },
                    0xf1: { name: 'clusterPosition', value: DataType.uint },
                    0x5378: { name: 'blockNumber', value: DataType.uint },
                    0xea: { name: 'codecState', value: DataType.uint },
                    0xdb: {
                      name: 'reference',
                      multiple: true,
                      container: {
                        0x96: { name: 'time', value: DataType.uint },
                        0x97: { name: 'cluster', value: DataType.uint },
                        0x535f: { name: 'number', value: DataType.uint },
                        0xeb: { name: 'codecState', value: DataType.uint }
                      }
                    },
                    0xf0: { name: 'relativePosition', value: DataType.uint } // extended
                  }
                }
              }
            }
          }
        },

        // Attachment
        0x1941a469: {
          name: 'attachments',
          container: {
            0x61a7: {
              name: 'attachedFiles',
              multiple: true,
              container: {
                0x467e: { name: 'description', value: DataType.string },
                0x466e: { name: 'name', value: DataType.string },
                0x4660: { name: 'mimeType', value: DataType.string },
                0x465c: { name: 'data', value: DataType.binary },
                0x46ae: { name: 'uid', value: DataType.uid }
              }
            }
          }
        },

        // Chapters
        0x1043a770: {
          name: 'chapters',
          container: {
            0x45b9: {
              name: 'editionEntry',
              multiple: true,
              container: {
                0xb6: {
                  name: 'chapterAtom',
                  multiple: true,
                  container: {
                    0x73c4: { name: 'uid', value: DataType.uid },
                    0x91: { name: 'timeStart', value: DataType.uint },
                    0x92: { name: 'timeEnd', value: DataType.uint },
                    0x98: { name: 'hidden', value: DataType.bool },
                    0x4598: { name: 'enabled', value: DataType.bool },
                    0x8f: {
                      name: 'track',
                      container: {
                        0x89: { name: 'trackUID', value: DataType.uid, multiple: true }
                      }
                    },
                    0x80: {
                      name: 'display',
                      multiple: true,
                      container: {
                        0x85: { name: 'string', value: DataType.string },
                        0x437c: { name: 'language', value: DataType.string, multiple: true },
                        0x437e: { name: 'country', value: DataType.string, multiple: true }
                      }
                    }
                  }
                }
              }
            }
          }
        },

        // Tagging
        0x1254c367: {
          name: 'tags',
          multiple: true,
          container: {
            0x7373: {
              name: 'tag',
              multiple: true,
              container: {
                0x63c0: {
                  name: 'target',
                  container: {
                    0x63c5: { name: 'tagTrackUID', value: DataType.uid, multiple: true },
                    0x63c4: { name: 'tagChapterUID', value: DataType.uid, multiple: true },
                    0x63c6: { name: 'tagAttachmentUID', value: DataType.uid, multiple: true },
                    0x63ca: { name: 'targetType', value: DataType.string }, // extended
                    0x68ca: { name: 'targetTypeValue', value: DataType.uint }, // extended
                    0x63c9: { name: 'tagEditionUID', value: DataType.uid, multiple: true } // extended
                  }
                },
                0x67c8: {
                  name: 'simpleTags',
                  multiple: true,
                  container: {
                    0x45a3: { name: 'name', value: DataType.string },
                    0x4487: { name: 'string', value: DataType.string },
                    0x4485: { name: 'binary', value: DataType.binary },
                    0x447a: { name: 'language', value: DataType.string }, // extended
                    0x447b: { name: 'languageIETF', value: DataType.string }, // extended
                    0x4484: { name: 'default', value: DataType.bool } // extended
                  }
                }
              }
            }
          }
        }
      }
    }
  }
} as const satisfies IElementType;
