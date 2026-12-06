/**
 * Overlays: marks a caller draws on top of the streamed graph, in layout
 * coordinates, whatever window is loaded.
 *
 * A search result or a path to highlight usually reaches outside the current
 * window: its nodes may not be loaded at this zoom, or at all. So an overlay
 * carries its own positions instead of naming nodes, and stays put while the
 * windows under it change.
 */

import { COORDINATE_SYSTEM } from "@deck.gl/core";
import { PathLayer, ScatterplotLayer, TextLayer } from "@deck.gl/layers";
import { LABEL_FONT_FAMILY, LABEL_LINE_HEIGHT } from "./labels.ts";

export type OverlayColor = readonly [number, number, number, number];

export interface OverlayPath {
  /** Layout x, y per vertex. */
  points: ReadonlyArray<readonly [number, number]>;
  color?: OverlayColor;
  widthPx?: number;
}

export interface OverlayPoint {
  x: number;
  y: number;
  radiusPx?: number;
  color?: OverlayColor;
  /** Drawn under the point on a plate, always, never decluttered away, so
   *  it reads apart from the graph's own labels. */
  label?: string;
  labelColor?: OverlayColor;
  /** The plate behind the label. Its border takes the point's color. */
  labelBackground?: OverlayColor;
}

export interface GpuGraphOverlay {
  paths?: ReadonlyArray<OverlayPath>;
  points?: ReadonlyArray<OverlayPoint>;
}

export const OVERLAY_PATH_LAYER_ID = "gpu-graph-overlay-paths";
export const OVERLAY_POINT_LAYER_ID = "gpu-graph-overlay-points";
export const OVERLAY_LABEL_LAYER_ID = "gpu-graph-overlay-labels";

const DEFAULT_OVERLAY_COLOR: OverlayColor = [0, 229, 255, 255];
const OVERLAY_RIM: OverlayColor = [7, 9, 16, 255];
const DEFAULT_LABEL_COLOR: OverlayColor = [255, 255, 255, 255];
const DEFAULT_LABEL_BACKGROUND: OverlayColor = [7, 9, 16, 235];

export function createOverlayLayers(overlay: GpuGraphOverlay) {
  const paths = overlay.paths ?? [];
  const points = overlay.points ?? [];
  const labeled = points.filter((point) => point.label);
  const layers = [];
  if (paths.length > 0) {
    layers.push(
      new PathLayer<OverlayPath>({
        id: OVERLAY_PATH_LAYER_ID,
        data: paths as OverlayPath[],
        coordinateSystem: COORDINATE_SYSTEM.CARTESIAN,
        getPath: (path) => path.points.map(([x, y]) => [x, y, 0]) as never,
        getColor: (path) => [...(path.color ?? DEFAULT_OVERLAY_COLOR)] as never,
        getWidth: (path) => path.widthPx ?? 3,
        widthUnits: "pixels",
        capRounded: true,
        jointRounded: true,
        pickable: false,
      }),
    );
  }
  if (points.length > 0) {
    layers.push(
      new ScatterplotLayer<OverlayPoint>({
        id: OVERLAY_POINT_LAYER_ID,
        data: points as OverlayPoint[],
        coordinateSystem: COORDINATE_SYSTEM.CARTESIAN,
        getPosition: (point) => [point.x, point.y, 0],
        getRadius: (point) => point.radiusPx ?? 7,
        radiusUnits: "pixels",
        getFillColor: (point) => [...(point.color ?? DEFAULT_OVERLAY_COLOR)] as never,
        stroked: true,
        getLineColor: [...OVERLAY_RIM] as never,
        lineWidthUnits: "pixels",
        getLineWidth: 2,
        pickable: false,
      }),
    );
  }
  if (labeled.length > 0) {
    layers.push(
      new TextLayer<OverlayPoint>({
        id: OVERLAY_LABEL_LAYER_ID,
        data: labeled,
        coordinateSystem: COORDINATE_SYSTEM.CARTESIAN,
        getPosition: (point) => [point.x, point.y, 0],
        getText: (point) => point.label ?? "",
        getColor: (point) => [...(point.labelColor ?? DEFAULT_LABEL_COLOR)] as never,
        getPixelOffset: (point) => [0, (point.radiusPx ?? 7) + 7],
        getSize: 14,
        sizeUnits: "pixels",
        fontFamily: LABEL_FONT_FAMILY,
        lineHeight: LABEL_LINE_HEIGHT,
        characterSet: "auto",
        fontSettings: { sdf: true, fontSize: 64, buffer: 8, radius: 12, cutoff: 0.25 },
        background: true,
        backgroundPadding: [7, 4],
        backgroundBorderRadius: 5,
        getBackgroundColor: (point) => [...(point.labelBackground ?? DEFAULT_LABEL_BACKGROUND)] as never,
        getBorderColor: (point) => [...(point.color ?? DEFAULT_OVERLAY_COLOR)] as never,
        getBorderWidth: 1,
        getTextAnchor: "middle",
        getAlignmentBaseline: "top",
        billboard: false,
        pickable: false,
      }),
    );
  }
  return layers;
}
