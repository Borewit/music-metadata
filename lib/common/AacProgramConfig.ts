import { getBitAllignedNumber } from './Util.js';

// ISO/IEC 14496-3:2019, Table 4.2: program_config_element.
export function readProgramConfigChannels(
  config: Uint8Array,
  bit: number,
  profile: number,
  samplingFrequencyIndex?: number
): { channels?: number; end: number } {
  const read = (width: number) => {
    const start = bit;
    bit += width;
    return bit <= config.length * 8 ? getBitAllignedNumber(config, 0, start, width) : 0;
  };

  bit += 4; // element_instance_tag
  const objectType = read(2);
  const frequencyIndex = read(4);
  if (
    objectType !== profile ||
    frequencyIndex > 12 ||
    (samplingFrequencyIndex !== undefined && frequencyIndex !== samplingFrequencyIndex)
  ) {
    return { end: config.length };
  }
  const elements = read(4) + read(4) + read(4); // front, side and back
  const lfe = read(2);
  const associatedData = read(3);
  const coupling = read(4);
  for (const width of [4, 4, 3]) {
    if (read(1)) {
      bit += width; // mono, stereo and matrix mixdown fields
    }
  }

  // Check the whole PCE, including the byte-aligned comment, before trusting the counts.
  const comment = Math.ceil((bit + 5 * elements + 4 * (lfe + associatedData) + 5 * coupling) / 8);
  const end = comment + 1 + config[comment];
  if (comment >= config.length || end > config.length) {
    return { end: config.length };
  }

  let channels = lfe;
  for (let i = 0; i < elements; i++) {
    channels += 1 + read(1); // single channel or channel pair
    bit += 4; // element tag
  }
  return { channels: channels || undefined, end };
}
