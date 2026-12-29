import type { ITag } from '../type.js';
import type * as generic from './GenericTagTypes.js';
import type { IWarningCollector } from './MetadataCollector.js';

export interface IGenericTagMapper {
  /**
   * Which tagType is able to map to the generic mapping format
   */
  tagTypes: generic.TagType[];

  /**
   * Basic tag map
   */
  tagMap: generic.INativeTagMap;

  /**
   * Map native tag to generic tag
   * @param tag       Native tag
   * @param warnings  Register warnings
   * @return Generic tag, if native tag could be mapped
   */
  mapGenericTag(tag: ITag, warnings: IWarningCollector): generic.IGenericTag | null;
}

export class CommonTagMapper implements IGenericTagMapper {
  public static maxRatingScore = 1;

  public static toIntOrNull(str: string): number | null {
    const cleaned = Number.parseInt(str, 10);
    return Number.isNaN(cleaned) ? null : cleaned;
  }

  /**
   * Split the text of a number and a total: `1/10`, `1of10` or `1 of 10`; a total after a slash comes first
   * @return Text of the number and of the total, the total is undefined if there is no separator
   */
  public static splitNumberPair(text: string): [no: string, of: string | undefined] {
    const [no, of] = text.split('/', 2);
    const pair = /^\s*(\d+)\s*of\s*(\d+)/i.exec(no);
    return pair ? [pair[1], of ?? pair[2]] : [no, of];
  }

  // converts 1/10 to no : 1, of : 10
  // or 1 to no : 1, of : null
  public static normalizeTrack(origVal: number | string) {
    const [no, of] = CommonTagMapper.splitNumberPair(origVal.toString());
    return {
      no: Number.parseInt(no, 10) || null,
      of: Number.parseInt(of ?? '', 10) || null
    };
  }

  public tagTypes: generic.TagType[];

  public tagMap: generic.INativeTagMap;

  public constructor(tagTypes: generic.TagType[], tagMap: generic.INativeTagMap) {
    this.tagTypes = tagTypes;
    this.tagMap = tagMap;
  }

  /**
   * Process and set common tags
   * write common tags to
   * @param tag Native tag
   * @param warnings Register warnings
   * @return common name
   */
  public mapGenericTag(tag: ITag, warnings: IWarningCollector): generic.IGenericTag | null {
    tag = { id: tag.id, value: tag.value }; // clone object

    this.postMap(tag, warnings);

    // Convert native tag event to generic 'alias' tag
    const id = this.getCommonName(tag.id);
    if (id) {
      return { id, value: tag.value };
    }
    const name = this.getCustomName(tag);
    return name === undefined ? null : { id: 'customTags', value: { name, value: tag.value as string } };
  }

  /**
   * Name of a text tag which is defined by a user or an application, and maps to no other common tag
   * @param tag Native tag which has no common name
   * @return Name of the custom tag, undefined if the native tag is not a custom text tag
   */
  protected getCustomName(_tag: ITag): string | undefined {
    return undefined;
  }

  /**
   * Convert native tag key to common tag key
   * @param tag Native header tag
   * @return common tag name (alias)
   */
  protected getCommonName(tag: string): generic.GenericTagId | undefined {
    return Object.hasOwn(this.tagMap, tag) ? this.tagMap[tag] : undefined;
  }

  /**
   * Handle post mapping exceptions / correction
   * @param tag Tag e.g. {"©alb", "Buena Vista Social Club")
   * @param warnings Used to register warnings
   */
  protected postMap(_tag: ITag, _warnings: IWarningCollector): void {
    return;
  }
}
