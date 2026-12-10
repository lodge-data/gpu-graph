/**
 * ``GpuGraph``: a framework-free graph canvas over a streaming data source.
 *
 * It composes the same pieces a production canvas uses (the layers, the camera
 * math, the tile cache, the label declutter) behind one small API:
 *
 *   const graph = new GpuGraph({ container, source });
 *   graph.fit();
 *   graph.destroy();
 *
 * The camera drives everything. Each view change is reported to the streamer,
 * which asks the source for the most important nodes in the tile around the
 * viewport once the camera rests. The window that comes back is laid out as
 * GPU buffers once; zooming and panning after that only move the camera.
 */

import type {
  Deck,
  Layer,
  OrthographicView,
  OrthographicViewState,
  PickingInfo,
  ViewStateChangeParameters,
} from "@deck.gl/core";
import {
  viewportBoundsFromState,
  type ViewportBounds,
} from "./bounds.ts";
import { ClickTracker } from "./click.ts";
import { DEFAULT_LABEL_COLOR } from "./colors.ts";
import { createGraphDeck } from "./deck.ts";
import { ARROW_BASE_EDGE_LIMIT, edgeArrowWorldLength } from "./edgeArrows.ts";
import { DEFAULT_EDGE_INK, EDGE_VIEW_MARGIN, selectViewEdges, type EdgeView } from "./edgeView.ts";
import { NODE_PICKING_RADIUS_PX } from "./lasso.ts";
import {
  declutterLabels,
  labelBoxSize,
  labelDisplayText,
  quantizeLabelZoom,
  type LabelAnchor,
} from "./labels.ts";
import {
  createGlowEdgeLayer,
  createGlowLayer,
  createGlowNodeLayer,
  exposureCount,
  GLOW_LABEL_COLOR,
  GLOW_NODE_RADIUS_MIN_PX,
  GlowEffect,
} from "./glow.ts";
import {
  AMBIENT_LABEL_BUDGET,
  createEdgeArrowLayer,
  createEdgeLayer,
  createHighlightNodeLayer,
  createLabelLayer,
  createNodeLayer,
  LABEL_FONT_SIZE,
  LABEL_NODE_GAP_PX,
  NODE_LAYER_ID,
  NODE_RADIUS_MAX_PX,
  NODE_RADIUS_MIN_PX,
  nodeLabelAnchor,
  type GraphLabelDatum,
} from "./layers.ts";
import { createOverlayLayers, type GpuGraphOverlay } from "./overlay.ts";
import { buildWindowScene, type EdgeStyleFn, type WindowScene } from "./scene.ts";
import type { GraphWindow, GraphWindowSource } from "./streaming/source.ts";
import {
  createViewportStreamer,
  type ViewportStreamer,
} from "./streaming/streamer.ts";
import { selectTopIndices } from "./topK.ts";
import {
  DEFAULT_VIEW_STATE,
  assertFitViewOptions,
  fitSceneViewState,
  fitViewState,
  MAX_VIEW_ZOOM,
  MIN_VIEW_ZOOM,
  normalizeViewState,
  type FitInsets,
  type Size,
  type ViewState,
} from "./viewport.ts";
import { isGlowAvailable, isWebglAvailable } from "./webgl.ts";

export interface GpuGraphNodeEvent {
  /** The node's stable id from the source. */
  id: number;
  /** Its index in the current window. */
  index: number;
  label: string | null;
  x: number;
  y: number;
}

export interface GpuGraphOptions {
  container: HTMLDivElement;
  source: GraphWindowSource;
  /** Most nodes drawn at once. Default 100,000. */
  maxNodes?: number;
  /** Most edges drawn at once. Default 200,000. */
  maxEdges?: number;
  /** Draw decluttered labels for the most connected nodes. Default true. */
  labels?: boolean;
  /** Draw arrowheads on edges (small windows only). Default false. */
  directed?: boolean;
  /** Draw nodes and edges as light that adds up, so density shows as
   *  brightness however many nodes share a pixel. Every color gives the same
   *  light. Made for a dark page and large budgets: all of a window's edges
   *  are drawn, over several frames once the camera rests, so ``edgeInk``,
   *  ``edgeLimitForZoom`` and ``directed`` do not apply. A browser without
   *  floating-point render targets draws the graph the ordinary way.
   *  Default false. */
  glow?: boolean;
  /** Share of the canvas the edge lines on screen may cover, counting a
   *  pixel once per line through it. Only edges with an end on screen are
   *  drawn, lowest ``edgeStyle`` tier first, until they reach this share; a
   *  view a little over it is dimmed before edges are cut. So an overview and
   *  a close view carry about the same amount of line. Default 0.22.
   *  ``null`` turns this off and draws every edge with an end on screen. */
  edgeInk?: number | null;
  /** Tier and color for each edge of a window. Lower tiers are drawn first,
   *  so they are what a busy view keeps. Default: one tier, each edge tinted
   *  with its source node's color. */
  edgeStyle?: EdgeStyleFn;
  /** Most edges drawn at a zoom, or ``null`` for no cap. Default: no cap. */
  edgeLimitForZoom?: (zoom: number) => number | null;
  onNodeClick?: (node: GpuGraphNodeEvent | null) => void;
  onNodeHover?: (node: GpuGraphNodeEvent | null) => void;
  /** Called each time a window is drawn. */
  onWindow?: (window: GraphWindow, stats: GpuGraphStats) => void;
  /** Called when the WebGL device or a window request fails. Defaults to
   *  ``console.error``, so a failure is never silent. */
  onError?: (error: unknown) => void;
}

export interface GpuGraphStats {
  loadedNodes: number;
  drawnEdges: number;
  /** True when the visible tile held more nodes than ``maxNodes``. */
  windowHasMore: boolean;
  /** Frames per second over the last 120 frames of continuous drawing
   *  (idle pauses between interactions excluded). */
  fps: number;
  /** Median and 95th-percentile frame interval over the same span. */
  frameMsP50: number;
  frameMsP95: number;
  /** Time from request to drawn scene for the last window, in ms. */
  lastWindowMs: number;
  zoom: number;
}

export interface FitBoundsOptions {
  /** Screen pixels left clear around the bounds. Default: 9% of the
   *  uncovered width and height on each side. */
  padding?: number;
  /** Screen pixels along each edge covered by UI. The bounds are framed in
   *  the rest of the canvas. */
  insets?: FitInsets;
}

/** A fit waiting to be applied: to the whole graph, or to a caller's box. */
type PendingFit =
  | { kind: "extent" }
  | { kind: "bounds"; bounds: ViewportBounds; options: FitBoundsOptions };

const FRAME_SAMPLE_LIMIT = 120;

/** A label candidate with its text decoded and box measured once per window. */
interface LabelCandidate {
  index: number;
  text: string;
  box: { width: number; height: number };
}

/** Deck draws only when something changes, so the gap between two draws is
 *  either a frame of continuous motion or an idle pause between interactions.
 *  Gaps longer than this are idle pauses and are not counted as frames. Long
 *  stalls during motion are still visible to a benchmark that times
 *  ``requestAnimationFrame`` directly, as the demo's does. */
const IDLE_GAP_MS = 250;
/** Zoom change, in zoom levels, after which the drawn edges are chosen again
 *  without waiting for the next window. */
const EDGE_VIEW_ZOOM_STEP = 0.35;
/** Pan, as a share of the canvas, after which the drawn edges are chosen
 *  again: before the view reaches the edge of the margin they were chosen
 *  with. */
const EDGE_VIEW_PAN_SHARE = EDGE_VIEW_MARGIN * 0.8;

/** The value at ``fraction`` of an ascending-sorted sample. */
export function percentile(sorted: number[], fraction: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.round(fraction * (sorted.length - 1))),
  );
  return sorted[index];
}

export class GpuGraph {
  private readonly options: GpuGraphOptions;
  private readonly deck: Deck<OrthographicView> | null;
  private readonly streamer: ViewportStreamer;
  private readonly resizeObserver: ResizeObserver;
  private viewState: ViewState = DEFAULT_VIEW_STATE;
  private size: Size = { width: 1, height: 1 };
  private scene: WindowScene | null = null;
  private window: GraphWindow | null = null;
  private extent: ViewportBounds | null = null;
  /** The one owner of "frame something once the canvas can": set by fit()
   *  and fitBounds(), cleared by setView() and once applied. It starts as a
   *  fit to the whole graph, which is the automatic first fit. A fit waits
   *  while the canvas is unmeasured (0 or 1 px) or the extent it needs has
   *  not arrived, so it is applied once, at the real size. */
  private pendingFit: PendingFit | null = { kind: "extent" };
  private arrowLength = 0;
  private hovered: number | null = null;
  /** Per-window label inputs, decoded once: candidate indices in rank
   *  order with their display text and measured box. */
  private labelCandidates: LabelCandidate[] = [];
  /** Scene and label inputs built for a window, kept for as long as the
   *  window object is (the streamer's tile cache holds it). Per instance,
   *  because the label inputs depend on this renderer's options. */
  private readonly preparedWindows = new WeakMap<
    GraphWindow,
    { scene: WindowScene; labelCandidates: LabelCandidate[] }
  >();
  /** Edge and arrow layers for one choice of edges, and the node layer for
   *  one scene. Hover, label and edge changes reuse what did not change, so
   *  its attributes are not uploaded again. */
  private edgeLayers: { edgeView: EdgeView; layers: Layer[] } | null = null;
  private nodeLayer: { scene: WindowScene; layer: Layer } | null = null;
  /** The edges drawn for the current view, and the camera they were chosen
   *  for. Chosen again for each window and when the camera moves well away. */
  private edges: { view: EdgeView; camera: ViewState } | null = null;
  /** ``options.edgeInk`` with its default applied. */
  private readonly edgeInk: number | null;
  /** Set when the graph is drawn as light. */
  private readonly glow: { effect: GlowEffect; layer: Layer } | null = null;
  /** The light layers of one scene, its edge exposures made one a frame. */
  private glowLayers: { scene: WindowScene; exposures: number; nodes: Layer; edges: Layer[] } | null = null;
  private labels: GraphLabelDatum[] = [];
  private labelZoom = Number.NaN;
  private frameTimes: number[] = [];
  private frames = 0;
  private lastFrameAt = 0;
  private windowRequestedAt = 0;
  private lastWindowMs = 0;
  private destroyed = false;
  private readonly clickTracker = new ClickTracker();
  // Clicks are recognized here, not by deck.gl's tap timer (see click.ts).
  private readonly pointerListeners: [string, (event: PointerEvent) => void][] = [
    ["pointerdown", (event) => this.clickTracker.down(event)],
    ["pointermove", (event) => this.clickTracker.move(event)],
    ["pointercancel", () => this.clickTracker.cancel()],
    ["pointerup", (event) => this.handlePointerUp(event)],
  ];
  private edgeLimitPolicy: (zoom: number) => number | null;
  private overlayLayers: Layer[] = [];

  constructor(options: GpuGraphOptions) {
    this.options = options;
    this.edgeLimitPolicy = options.edgeLimitForZoom ?? (() => null);
    if (!isWebglAvailable()) {
      throw new Error("gpu-graph: WebGL is not available in this browser.");
    }
    if (options.glow && isGlowAvailable()) {
      const effect = new GlowEffect();
      this.glow = { effect, layer: createGlowLayer(effect) };
    }
    this.edgeInk = options.edgeInk === undefined ? DEFAULT_EDGE_INK : options.edgeInk;
    this.deck = createGraphDeck({
      glow: this.glow?.effect,
      parent: options.container,
      viewId: "gpu-graph",
      controller: { dragPan: true, scrollZoom: { smooth: false }, doubleClickZoom: true },
      onViewStateChange: (params) => this.handleViewStateChange(params),
      getCursor: ({ isDragging, isHovering }) =>
        isDragging ? "grabbing" : isHovering ? "pointer" : "grab",
      onDeviceError: (error) => this.reportError(error),
      onAfterRender: () => this.recordFrame(),
    });
    if (!this.deck) {
      throw new Error("gpu-graph: the WebGL device failed to initialize.");
    }
    this.deck.setProps({
      onHover: (info: PickingInfo) => this.handleHover(info),
    });
    this.streamer = createViewportStreamer({
      source: options.source,
      maxNodes: options.maxNodes ?? 100_000,
      maxEdges: options.maxEdges ?? 200_000,
      onWindow: (window) => this.showWindow(window),
      onError: (error) => this.reportError(error),
    });
    for (const [type, listener] of this.pointerListeners) {
      options.container.addEventListener(type, listener as EventListener);
    }
    this.resizeObserver = new ResizeObserver(() => this.measure());
    this.resizeObserver.observe(options.container);
    this.measure();
    void options.source.extent().then(
      (extent) => {
        if (this.destroyed) return;
        this.extent = extent;
        this.applyFit();
      },
      (error: unknown) => this.reportError(error),
    );
  }

  private reportError(error: unknown): void {
    if (this.options.onError) this.options.onError(error);
    else console.error("gpu-graph:", error);
  }

  /** Frame the whole graph, now or as soon as its extent and the canvas
   *  size are known. */
  fit(): void {
    this.pendingFit = { kind: "extent" };
    this.applyFit();
  }

  /** Frame ``bounds``, in layout coordinates, inside the part of the canvas
   *  that ``insets`` leaves uncovered. Applied now, or once the canvas has a
   *  size. A later ``setView`` or ``fit`` replaces it. */
  fitBounds(bounds: ViewportBounds, options: FitBoundsOptions = {}): void {
    const { minX, minY, maxX, maxY } = bounds;
    if (![minX, minY, maxX, maxY].every(Number.isFinite) || minX > maxX || minY > maxY) {
      throw new RangeError("fitBounds needs finite bounds with min at or below max.");
    }
    // Checked now, so a bad option throws here rather than on a later resize.
    assertFitViewOptions(options);
    this.pendingFit = { kind: "bounds", bounds: { minX, minY, maxX, maxY }, options };
    this.applyFit();
  }

  /** Change how many nodes and edges are drawn at once. */
  setBudget(maxNodes: number, maxEdges: number): void {
    this.windowRequestedAt = performance.now();
    this.streamer.setBudget(maxNodes, maxEdges);
  }

  /** Move the camera. ``zoom`` is log2 pixels per layout unit. It cancels
   *  any fit still waiting, the automatic first fit included, so a camera
   *  placed before the extent or the canvas size arrives stays put. */
  setView(view: { x: number; y: number; zoom: number }): void {
    this.pendingFit = null;
    this.updateView({ target: [view.x, view.y, 0], zoom: view.zoom });
  }

  getView(): { x: number; y: number; zoom: number } {
    return {
      x: this.viewState.target[0],
      y: this.viewState.target[1],
      zoom: this.viewState.zoom,
    };
  }

  stats(): GpuGraphStats {
    const sorted = [...this.frameTimes].sort((a, b) => a - b);
    const total = this.frameTimes.reduce((sum, value) => sum + value, 0);
    return {
      loadedNodes: this.scene?.nodeCount ?? 0,
      drawnEdges: this.drawnEdgeCount(),
      windowHasMore: this.window?.hasMore ?? false,
      fps: total > 0 ? (this.frameTimes.length * 1000) / total : 0,
      frameMsP50: percentile(sorted, 0.5),
      frameMsP95: percentile(sorted, 0.95),
      lastWindowMs: this.lastWindowMs,
      zoom: this.viewState.zoom,
    };
  }

  /** True when the window on screen is the one for where the camera rests:
   *  no camera move is pending, no window request is in flight, and with
   *  ``glow`` every edge is in the picture. */
  isSettled(): boolean {
    return this.streamer.isIdle() && !this.glow?.effect.isDeveloping;
  }

  /** Frames rendered since construction. */
  frameCount(): number {
    return this.frames;
  }

  /** Replace the zoom-to-edge-cap policy. ``null`` removes the cap. */
  setEdgeLimitForZoom(policy: ((zoom: number) => number | null) | null): void {
    this.edgeLimitPolicy = policy ?? (() => null);
    this.chooseEdges();
    this.renderLayers();
  }

  /** Draw paths, points and pinned labels over the graph, in layout
   *  coordinates, independent of which window is loaded. ``null`` clears. */
  setOverlay(overlay: GpuGraphOverlay | null): void {
    this.overlayLayers = overlay ? (createOverlayLayers(overlay) as Layer[]) : [];
    this.renderLayers();
  }

  /** Force a redraw next frame, for frame-rate measurement. */
  redraw(): void {
    this.deck?.redraw("gpu-graph: redraw requested");
  }

  destroy(): void {
    this.destroyed = true;
    for (const [type, listener] of this.pointerListeners) {
      this.options.container.removeEventListener(type, listener as EventListener);
    }
    this.resizeObserver.disconnect();
    this.streamer.destroy();
    this.deck?.finalize();
  }

  private recordFrame(): void {
    this.frames += 1;
    const now = performance.now();
    if (this.lastFrameAt > 0 && now - this.lastFrameAt <= IDLE_GAP_MS) {
      this.frameTimes.push(now - this.lastFrameAt);
      if (this.frameTimes.length > FRAME_SAMPLE_LIMIT) this.frameTimes.shift();
    }
    this.lastFrameAt = now;
    if (this.glow?.effect.isDeveloping) requestAnimationFrame(() => this.developGlow());
  }

  /** Draw the next frame of a glow picture that is not complete yet, making
   *  the next edge exposure if this scene has not needed it before. */
  private developGlow(): void {
    if (this.destroyed || !this.glow?.effect.isDeveloping) return;
    const layers = this.glowLayers;
    if (layers && layers.edges.length < layers.exposures) this.renderLayers();
    else this.redraw();
  }

  private measure(): void {
    const rect = this.options.container.getBoundingClientRect();
    const size = {
      width: Math.max(1, Math.round(rect.width)),
      height: Math.max(1, Math.round(rect.height)),
    };
    if (size.width === this.size.width && size.height === this.size.height) {
      return;
    }
    this.size = size;
    this.deck?.setProps({ width: size.width, height: size.height });
    this.applyFit();
    this.reportViewport();
  }

  /** Apply the pending fit if the canvas is measured and what it frames is
   *  known, then forget it, so an ordinary resize never moves the camera. */
  private applyFit(): void {
    const pending = this.pendingFit;
    if (!pending || this.size.width <= 1 || this.size.height <= 1) return;
    const view = this.pendingFitView(pending);
    if (!view) return;
    this.pendingFit = null;
    this.updateView(view);
  }

  /** The view a pending fit asks for, or ``null`` while the graph's extent
   *  has not arrived (or the graph is empty). */
  private pendingFitView(pending: PendingFit): ViewState | null {
    if (pending.kind === "bounds") {
      return fitViewState(pending.bounds, this.size, pending.options);
    }
    if (!this.extent) return null;
    return fitSceneViewState(this.extent, this.scene ?? { nodeCount: 0, nodeRadii: [] }, this.size);
  }

  private handleViewStateChange(
    params: ViewStateChangeParameters<OrthographicViewState>,
  ): void {
    this.updateView(normalizeViewState(params.viewState));
  }

  private updateView(next: ViewState): void {
    const zoom = Math.min(MAX_VIEW_ZOOM, Math.max(MIN_VIEW_ZOOM, next.zoom));
    this.viewState = { target: next.target, zoom };
    this.deck?.setProps({ viewState: { ...this.viewState } });
    if (this.edgeViewStale()) {
      this.chooseEdges();
      this.renderLayers();
    }
    this.refreshLabels(false);
    this.reportViewport();
  }

  private reportViewport(): void {
    if (this.size.width <= 1 || this.size.height <= 1) return;
    this.windowRequestedAt = performance.now();
    this.streamer.update(viewportBoundsFromState(this.viewState, this.size));
  }

  private showWindow(window: GraphWindow): void {
    if (this.destroyed) return;
    this.window = window;
    // The streamer replays cached windows when the camera returns to a tile;
    // the scene and label inputs built for that window are reused with it.
    let prepared = this.preparedWindows.get(window);
    if (!prepared) {
      const scene = buildWindowScene(window, { edgeStyle: this.options.edgeStyle });
      prepared = { scene, labelCandidates: this.rankLabelCandidates(window, scene) };
      this.preparedWindows.set(window, prepared);
    }
    this.scene = prepared.scene;
    this.labelCandidates = prepared.labelCandidates;
    this.hovered = null;
    if (this.options.directed && this.scene.edgeWidths.length > 0) {
      this.arrowLength = edgeArrowWorldLength(
        this.scene.edgeSourcePositions,
        this.scene.edgeTargetPositions,
        this.scene.edgeWidths.length,
        this.scene.nodeRadii,
      );
    }
    this.chooseEdges();
    this.refreshLabels(true);
    this.renderLayers();
    this.lastWindowMs = performance.now() - this.windowRequestedAt;
    this.options.onWindow?.(window, this.stats());
  }

  private drawnEdgeCount(): number {
    return (this.glow ? this.scene : this.edges?.view.scene)?.edgeWidths.length ?? 0;
  }

  /** Choose the window's edges for the camera as it is now (see
   *  ``edgeView.ts``). */
  private chooseEdges(): void {
    const scene = this.scene;
    if (!scene || this.glow || this.size.width <= 1 || this.size.height <= 1) {
      this.edges = null;
      return;
    }
    const limit = this.edgeLimitPolicy(this.viewState.zoom);
    const view = selectViewEdges(scene, {
      view: viewportBoundsFromState(this.viewState, this.size),
      pixelsPerUnit: 2 ** this.viewState.zoom,
      ink: this.edgeInk,
      limit: limit ?? scene.edgeWidths.length,
      previous: this.edges?.view,
    });
    this.edges = { view, camera: this.viewState };
  }

  /** True once the camera has zoomed or panned far enough from where the
   *  edges were chosen that they no longer fit the view. Windows arrive as
   *  the camera moves, so this only covers moves within one window. */
  private edgeViewStale(): boolean {
    const camera = this.edges?.camera;
    if (!this.scene || !camera) return false;
    if (Math.abs(camera.zoom - this.viewState.zoom) > EDGE_VIEW_ZOOM_STEP) return true;
    const pixels = 2 ** this.viewState.zoom;
    const dx = Math.abs(camera.target[0] - this.viewState.target[0]) * pixels;
    const dy = Math.abs(camera.target[1] - this.viewState.target[1]) * pixels;
    return dx > this.size.width * EDGE_VIEW_PAN_SHARE || dy > this.size.height * EDGE_VIEW_PAN_SHARE;
  }

  private renderLayers(): void {
    if (!this.deck) return;
    if (!this.scene) {
      // No window yet: an overlay can still be shown on its own.
      this.deck.setProps({ layers: [...this.overlayLayers] });
      return;
    }
    const scene = this.scene;
    const layers = this.glow ? this.lightLayers(this.glow, scene) : this.inkLayers(scene);
    const hovered = this.hovered;
    if (hovered !== null) {
      // The overlay resolves ids to indices; the hovered node is already an
      // index, so the one id it is given resolves to it directly.
      layers.push(createHighlightNodeLayer(scene, ["hovered"], () => hovered));
    }
    if (this.labels.length > 0) layers.push(createLabelLayer(this.labels));
    layers.push(...this.overlayLayers);
    this.deck.setProps({ layers });
  }

  /** The graph as light. Each call adds one edge exposure until the scene has
   *  them all, so a large window is uploaded over many frames. */
  private lightLayers(glow: { effect: GlowEffect; layer: Layer }, scene: WindowScene): Layer[] {
    if (this.glowLayers?.scene !== scene) {
      const exposures = exposureCount(scene);
      this.glowLayers = { scene, exposures, nodes: createGlowNodeLayer(scene, exposures), edges: [] };
      glow.effect.restart(exposures);
    }
    const { exposures, nodes, edges } = this.glowLayers;
    if (edges.length < exposures) edges.push(createGlowEdgeLayer(scene, edges.length, exposures));
    return [...edges, nodes, glow.layer];
  }

  /** The graph as discs and lines that cover each other. */
  private inkLayers(scene: WindowScene): Layer[] {
    const edgeView = this.edges?.view ?? null;
    if (!edgeView) {
      this.edgeLayers = null;
    } else if (this.edgeLayers?.edgeView !== edgeView) {
      const previous = this.edgeLayers;
      const edges = edgeView.scene;
      // The same edges at a new opacity: clone the layers so their
      // attributes are not uploaded again.
      const layers: Layer[] =
        previous && previous.edgeView.scene === edges
          ? previous.layers.map((layer, index) => (index === 0 ? layer.clone({ opacity: edgeView.opacity }) : layer))
          : [createEdgeLayer(edges, edgeView.opacity)];
      if (layers.length === 1 && this.options.directed && edges.edgeWidths.length <= ARROW_BASE_EDGE_LIMIT) {
        layers.push(createEdgeArrowLayer(edges, this.arrowLength));
      }
      this.edgeLayers = { edgeView, layers };
    }
    if (this.nodeLayer?.scene !== scene) {
      this.nodeLayer = { scene, layer: createNodeLayer(scene) };
    }
    return [...(this.edgeLayers?.layers ?? []), this.nodeLayer.layer];
  }

  private rankLabelCandidates(window: GraphWindow, scene: WindowScene): LabelCandidate[] {
    const labelAt = window.labelAt;
    if (!labelAt || this.options.labels === false) return [];
    return selectTopIndices({
      count: scene.nodeCount,
      scoreAt: (index) => scene.nodeDegree[index] * 1e3 + scene.nodeRadii[index],
      limit: AMBIENT_LABEL_BUDGET,
      admit: (index) => labelAt(index) !== null,
    }).map((index) => {
      const text = labelDisplayText(labelAt(index) ?? "");
      return { index, text, box: labelBoxSize(text, LABEL_FONT_SIZE) };
    });
  }

  /** Rebuild drawn labels when the window changed or the zoom crossed a
   *  label step. Panning alone keeps the set: boxes move together. */
  private refreshLabels(force: boolean): void {
    const scene = this.scene;
    const zoom = quantizeLabelZoom(this.viewState.zoom);
    if (!force && zoom === this.labelZoom) return;
    this.labelZoom = zoom;
    if (!scene || this.labelCandidates.length === 0) {
      if (this.labels.length > 0) {
        this.labels = [];
        if (!force) this.renderLayers();
      }
      return;
    }
    const scale = Math.pow(2, zoom);
    const kept = declutterLabels(this.labelCandidates, {
      anchor: ({ index, box }): LabelAnchor => {
        const radiusPx = Math.min(
          NODE_RADIUS_MAX_PX,
          Math.max(this.glow ? GLOW_NODE_RADIUS_MIN_PX : NODE_RADIUS_MIN_PX, scene.nodeRadii[index] * scale),
        );
        return {
          x: scene.nodePositions[index * 3] * scale,
          y: scene.nodePositions[index * 3 + 1] * scale + radiusPx,
          offsetY: LABEL_NODE_GAP_PX,
          width: box.width,
          height: box.height,
        };
      },
    });
    this.labels = kept.map(({ index, text }) => {
      const anchor = nodeLabelAnchor(
        scene.nodePositions[index * 3],
        scene.nodePositions[index * 3 + 1],
        scene.nodeRadii[index],
      );
      return {
        id: String(scene.nodeIds[index]),
        label: text,
        position: anchor.position,
        offset: anchor.offset,
        color: this.glow ? GLOW_LABEL_COLOR : DEFAULT_LABEL_COLOR,
        rank: {
          tier: "ambient",
          degree: scene.nodeDegree[index],
          radius: scene.nodeRadii[index],
        },
      };
    });
    if (!force) this.renderLayers();
  }

  private nodeEvent(index: number): GpuGraphNodeEvent | null {
    const scene = this.scene;
    if (!scene || index < 0 || index >= scene.nodeCount) return null;
    return {
      id: scene.nodeIds[index],
      index,
      label: this.window?.labelAt?.(index) ?? null,
      x: scene.nodePositions[index * 3],
      y: scene.nodePositions[index * 3 + 1],
    };
  }

  private pickedIndex(info: PickingInfo): number {
    return info.layer?.id === NODE_LAYER_ID && typeof info.index === "number"
      ? info.index
      : -1;
  }

  private handleHover(info: PickingInfo): void {
    const index = this.pickedIndex(info);
    const next = index >= 0 ? index : null;
    if (next === this.hovered) return;
    this.hovered = next;
    this.renderLayers();
    this.options.onNodeHover?.(next === null ? null : this.nodeEvent(next));
  }

  private handlePointerUp(event: PointerEvent): void {
    if (!this.clickTracker.up(event) || !this.deck || !this.options.onNodeClick) return;
    const rect = this.options.container.getBoundingClientRect();
    const info = this.deck.pickObject({
      x: event.clientX - rect.left,
      y: event.clientY - rect.top,
      radius: NODE_PICKING_RADIUS_PX,
      layerIds: [NODE_LAYER_ID],
    });
    const index = info ? this.pickedIndex(info) : -1;
    this.options.onNodeClick(index >= 0 ? this.nodeEvent(index) : null);
  }
}
