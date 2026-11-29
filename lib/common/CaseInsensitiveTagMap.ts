import { CommonTagMapper } from './GenericTagMapper.js';
import type { INativeTagMap, TagType } from './GenericTagTypes.js';

// The built-in mappers reuse the same native field definitions for every input.
const normalizedMaps = new WeakMap<INativeTagMap, INativeTagMap>();

function normalizeMap(tagMap: INativeTagMap): INativeTagMap {
  const cached = normalizedMaps.get(tagMap);
  if (cached) {
    return cached;
  }
  const upperCaseMap: INativeTagMap = Object.create(null);
  for (const [tag, commonName] of Object.entries(tagMap)) {
    upperCaseMap[tag.toUpperCase()] = commonName;
  }
  normalizedMaps.set(tagMap, Object.freeze(upperCaseMap));
  return upperCaseMap;
}

export class CaseInsensitiveTagMap extends CommonTagMapper {
  public constructor(tagTypes: TagType[], tagMap: INativeTagMap) {
    super(tagTypes, normalizeMap(tagMap));
  }

  /**
   * @tag  Native header tag
   * @return common tag name (alias)
   */
  protected getCommonName(tag: string) {
    return super.getCommonName(tag.toUpperCase());
  }
}
