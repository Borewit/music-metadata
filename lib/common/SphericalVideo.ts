import * as Token from 'token-types';

import type { IProjectionBounds, IVideoTrack, ProjectionType } from '../type.js';

/** Properties of a video track defined by Spherical Video V2 */
export type SphericalVideo = Pick<IVideoTrack, 'projectionType' | 'projectionPose' | 'projectionBounds'>;

/** Projection types, in the order of the Matroska `ProjectionType` element */
export const projectionTypes: readonly ProjectionType[] = ['rectangular', 'equirectangular', 'cubemap', 'mesh'];

/**
 * Read the content of an equirectangular projection box (`equi`), which Matroska stores as `ProjectionPrivate`.
 * Ref: https://github.com/google/spatial-media/blob/master/docs/spherical-video-v2-rfc.md#equirectangular-projection-box-equi
 * @param data Content of the box, starting with its version and flags
 * @returns Undefined when the box is truncated, or has an unknown version
 */
export function readProjectionBounds(data: Uint8Array): IProjectionBounds | undefined {
  if (data.length < 20 || data[0] !== 0) {
    return undefined;
  }
  // 0.32 fixed-point values
  const [top, bottom, left, right] = [4, 8, 12, 16].map(offset => Token.UINT32_BE.get(data, offset) / 2 ** 32);
  return { top, bottom, left, right };
}
