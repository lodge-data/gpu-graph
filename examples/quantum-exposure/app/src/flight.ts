/**
 * Camera moves: frame a box, and fly between two views.
 */

import type { GpuGraph, ViewportBounds } from "../../../../src/index.ts";

export interface View {
  x: number;
  y: number;
  zoom: number;
}

/** The view that fits ``bounds`` into the part of the canvas the panel does
 *  not cover, with ``padding`` as a fraction of that area on each side. */
export function viewForBounds(
  bounds: ViewportBounds,
  size: { width: number; height: number },
  covered: { left: number; bottom: number },
  padding: number,
): View {
  const width = Math.max(1, size.width - covered.left);
  const height = Math.max(1, size.height - covered.bottom);
  const spanX = Math.max(1e-6, bounds.maxX - bounds.minX);
  const spanY = Math.max(1e-6, bounds.maxY - bounds.minY);
  const scale = Math.min((width * (1 - 2 * padding)) / spanX, (height * (1 - 2 * padding)) / spanY);
  const zoom = Math.log2(scale);
  // Center the box in the uncovered area: shift the camera by half the
  // covered strip, in world units.
  const x = (bounds.minX + bounds.maxX) / 2 - covered.left / 2 / scale;
  const y = (bounds.minY + bounds.maxY) / 2 + covered.bottom / 2 / scale;
  return { x, y, zoom };
}

let flight = 0;

/** Animate the camera to ``to``. Long moves pull out first so the trip
 *  reads as one motion across the map. */
export function flyTo(graph: GpuGraph, to: View, options: { reducedMotion: boolean; durationMs?: number }): Promise<void> {
  const id = ++flight;
  const from = graph.getView();
  if (options.reducedMotion) {
    graph.setView(to);
    return Promise.resolve();
  }
  const scale = Math.pow(2, Math.min(from.zoom, to.zoom));
  const distancePx = Math.hypot(to.x - from.x, to.y - from.y) * scale;
  const dip = Math.max(0, Math.min(4, Math.log2(distancePx / 600 + 1)));
  const duration = options.durationMs ?? 900 + dip * 280;
  const start = performance.now();
  return new Promise((resolve) => {
    const step = (now: number) => {
      if (id !== flight) return resolve();
      const t = Math.min(1, (now - start) / duration);
      const eased = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
      const zoom = from.zoom + (to.zoom - from.zoom) * eased - dip * Math.sin(Math.PI * eased);
      graph.setView({
        x: from.x + (to.x - from.x) * eased,
        y: from.y + (to.y - from.y) * eased,
        zoom,
      });
      if (t < 1) requestAnimationFrame(step);
      else {
        graph.setView(to);
        resolve();
      }
    };
    requestAnimationFrame(step);
  });
}
