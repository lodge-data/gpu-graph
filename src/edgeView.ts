/**
 * Which of a window's edges to draw for the view on screen.
 *
 * A window covers more than the screen: the streamer asks for a box about
 * twice the viewport, so a pan hits its cache instead of the network. Drawing
 * its edges as they come goes wrong in two ways. Most of them are off screen,
 * or cross the screen between two nodes that are not on it, so the lines in
 * view say nothing about the nodes in view. And the amount of line on screen
 * swings with zoom: a few thousand edges vanish at an overview, the same
 * window zoomed in is a solid wash.
 *
 * So for each view this keeps the edges with an end on screen (or just off
 * it), lowest tier first and shortest first, and stops once the lines would
 * cover a set share of the canvas. A view a little over that share is dimmed
 * rather than cut, so edges fade as the view fills before any are dropped.
 * Long lines are faded by their length: they show which way an edge goes
 * without burying the short lines between the nodes in view.
 */

import type { ViewportBounds } from "./bounds.ts";
import type { WindowScene } from "./scene.ts";

/** How far past each side of the view an edge's end may be, as a share of the
 *  view's width or height, and still count as on screen. Covers the pan the
 *  streamer allows before it fetches the next window. */
export const EDGE_VIEW_MARGIN = 0.25;

/** Default share of the canvas the drawn edge lines may cover. */
export const DEFAULT_EDGE_INK = 0.22;

/** Default lowest opacity edges are dimmed to before any are cut. */
export const DEFAULT_EDGE_MIN_OPACITY = 0.45;

/** Edges are ranked within a tier by on-screen length in doubling classes
 *  from this many pixels, shortest first. */
const SHORT_EDGE_PX = 16;
const LENGTH_CLASSES = 12;
const KEY_COUNT = 256 * LENGTH_CLASSES;

/** Lines longer than this on screen are faded in proportion, down to
 *  ``MIN_LONG_EDGE_FADE``: a line to a node far off screen still shows which
 *  way it goes, without drowning the short lines between nodes in view. */
export const LONG_EDGE_PX = 240;
const MIN_LONG_EDGE_FADE = 0.2;

export interface EdgeViewOptions {
  /** The view on screen, in layout units. */
  view: ViewportBounds;
  /** Screen pixels per layout unit. */
  pixelsPerUnit: number;
  /** Share of the canvas the drawn lines may cover, counting a pixel once per
   *  line that crosses it. ``null`` draws every edge with an end in view. */
  ink: number | null;
  /** Most edges drawn. */
  limit: number;
  /** Lowest opacity a dense view is dimmed to before edges are cut. */
  minOpacity?: number;
}

export interface EdgeView {
  /** The scene with only the drawn edges, in draw order. Node arrays are the
   *  input scene's own. */
  scene: WindowScene;
  /** Opacity for the edge layer. */
  opacity: number;
}

/** Length of the part of segment ``(x0, y0)-(x1, y1)`` inside ``box``
 *  (Liang-Barsky). */
export function clippedLength(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  box: ViewportBounds,
): number {
  const dx = x1 - x0;
  const dy = y1 - y0;
  // The parameter range [enter, leave] of the segment that lies inside the
  // box, narrowed one side at a time. Written out with no arrays or closures:
  // this runs for every edge of a window each time the edges are chosen.
  let enter = 0;
  let leave = 1;
  let t: number;
  if (dx === 0) {
    if (x0 < box.minX || x0 > box.maxX) return 0;
  } else {
    const a = (box.minX - x0) / dx;
    const b = (box.maxX - x0) / dx;
    t = Math.min(a, b);
    if (t > enter) enter = t;
    t = Math.max(a, b);
    if (t < leave) leave = t;
  }
  if (dy === 0) {
    if (y0 < box.minY || y0 > box.maxY) return 0;
  } else {
    const a = (box.minY - y0) / dy;
    const b = (box.maxY - y0) / dy;
    t = Math.min(a, b);
    if (t > enter) enter = t;
    t = Math.max(a, b);
    if (t < leave) leave = t;
  }
  return enter < leave ? (leave - enter) * Math.sqrt(dx * dx + dy * dy) : 0;
}

function inside(x: number, y: number, box: ViewportBounds): boolean {
  return x >= box.minX && x <= box.maxX && y >= box.minY && y <= box.maxY;
}

/** Choose and order the edges to draw for ``options.view``. */
export function selectViewEdges(scene: WindowScene, options: EdgeViewOptions): EdgeView {
  const { view, pixelsPerUnit } = options;
  const minOpacity = options.minOpacity ?? DEFAULT_EDGE_MIN_OPACITY;
  const padX = (view.maxX - view.minX) * EDGE_VIEW_MARGIN;
  const padY = (view.maxY - view.minY) * EDGE_VIEW_MARGIN;
  const near: ViewportBounds = {
    minX: view.minX - padX,
    minY: view.minY - padY,
    maxX: view.maxX + padX,
    maxY: view.maxY + padY,
  };
  const source = scene.edgeSourcePositions;
  const target = scene.edgeTargetPositions;
  const total = scene.edgeWidths.length;

  // Order the edges with an end near the view by tier, then by length class
  // on screen, shortest first, with a counting sort. A line across the whole
  // screen costs as much ink as dozens of short ones and says less about the
  // nodes around it, so it comes last in its tier. Within a class, window
  // order stands: sources send the most important edges first.
  const keyOf = new Uint16Array(total);
  const inkOf = new Float32Array(total);
  const fadeOf = new Float32Array(total);
  const counts = new Uint32Array(KEY_COUNT + 1);
  const isNear = new Uint8Array(total);
  for (let edge = 0; edge < total; edge += 1) {
    const s = edge * 3;
    const x0 = source[s];
    const y0 = source[s + 1];
    const x1 = target[s];
    const y1 = target[s + 1];
    if (!inside(x0, y0, near) && !inside(x1, y1, near)) continue;
    isNear[edge] = 1;
    const lengthPx = Math.sqrt((x1 - x0) ** 2 + (y1 - y0) ** 2) * pixelsPerUnit;
    const lengthClass = Math.min(LENGTH_CLASSES - 1, Math.floor(Math.log2(1 + lengthPx / SHORT_EDGE_PX)));
    const key = scene.edgeTiers[edge] * LENGTH_CLASSES + lengthClass;
    keyOf[edge] = key;
    const fade = Math.max(MIN_LONG_EDGE_FADE, Math.min(1, LONG_EDGE_PX / lengthPx));
    fadeOf[edge] = fade;
    inkOf[edge] = clippedLength(x0, y0, x1, y1, view) * pixelsPerUnit * scene.edgeWidths[edge] * fade;
    counts[key + 1] += 1;
  }
  for (let key = 0; key < KEY_COUNT; key += 1) counts[key + 1] += counts[key];
  const candidates = counts[KEY_COUNT];
  const order = new Uint32Array(candidates);
  const cursor = counts.slice(0, KEY_COUNT);
  for (let edge = 0; edge < total; edge += 1) {
    if (isNear[edge]) order[cursor[keyOf[edge]]++] = edge;
  }

  // Take edges in order until the lines would cover ``ink`` of the canvas,
  // dimmed, at the lowest opacity.
  const canvasPixels =
    (view.maxX - view.minX) * (view.maxY - view.minY) * pixelsPerUnit * pixelsPerUnit;
  const inkTarget = options.ink === null ? Infinity : options.ink * canvasPixels;
  const ceiling = inkTarget / minOpacity;
  const limit = Math.max(0, Math.min(Math.floor(options.limit), candidates));
  let drawn = 0;
  let covered = 0;
  for (; drawn < limit; drawn += 1) {
    const pixels = inkOf[order[drawn]];
    if (covered + pixels > ceiling) break;
    covered += pixels;
  }
  const opacity = covered > inkTarget ? Math.max(minOpacity, inkTarget / covered) : 1;

  const edgeSourcePositions = new Float32Array(drawn * 3);
  const edgeTargetPositions = new Float32Array(drawn * 3);
  const edgeColors = new Uint8ClampedArray(drawn * 4);
  const edgeWidths = new Float32Array(drawn);
  const edgeTiers = new Uint8Array(drawn);
  for (let index = 0; index < drawn; index += 1) {
    const edge = order[index];
    for (let axis = 0; axis < 3; axis += 1) {
      edgeSourcePositions[index * 3 + axis] = source[edge * 3 + axis];
      edgeTargetPositions[index * 3 + axis] = target[edge * 3 + axis];
    }
    for (let channel = 0; channel < 3; channel += 1) {
      edgeColors[index * 4 + channel] = scene.edgeColors[edge * 4 + channel];
    }
    edgeColors[index * 4 + 3] = scene.edgeColors[edge * 4 + 3] * fadeOf[edge];
    edgeWidths[index] = scene.edgeWidths[edge];
    edgeTiers[index] = scene.edgeTiers[edge];
  }
  return {
    scene: { ...scene, edgeSourcePositions, edgeTargetPositions, edgeColors, edgeWidths, edgeTiers },
    opacity,
  };
}
