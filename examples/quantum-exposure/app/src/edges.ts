/**
 * How the map draws a dependency edge.
 *
 * An edge between two exposed packages carries the exposure, so it is drawn
 * first and in the color of its end farther from the crypto library. Every
 * other edge, most of them an exposed package's ordinary dependencies such as
 * lodash, is context: drawn after, in faint slate. Colored that way those
 * edges washed the exposed region orange and hid the paths that matter.
 *
 * Tiles do not keep an edge's direction, so this cannot say which end
 * depends on which. "Both ends exposed" needs no direction.
 */

import type { EdgeStyle, GraphWindow } from "../../../../src/index.ts";
import { BUCKET_COLORS, UNEXPOSED_BUCKET } from "../../pipeline/exposure.ts";

export const EXPOSURE_EDGE_ALPHA = 120;
export const CONTEXT_EDGE_COLOR = [118, 134, 168, 46] as const;

const EXPOSURE_STYLES: EdgeStyle[] = BUCKET_COLORS.map(([r, g, b]) => ({
  tier: 0,
  color: [r, g, b, EXPOSURE_EDGE_ALPHA] as const,
}));
const CONTEXT_STYLE: EdgeStyle = { tier: 1, color: CONTEXT_EDGE_COLOR };

export function exposureEdgeStyle(window: GraphWindow, a: number, b: number): EdgeStyle | null {
  const categories = window.categories;
  if (!categories) return null;
  const farther = Math.max(categories[a], categories[b]);
  return farther < UNEXPOSED_BUCKET ? EXPOSURE_STYLES[farther] : CONTEXT_STYLE;
}
