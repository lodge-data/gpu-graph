/**
 * A window source that streams a static tile pyramid: a manifest and
 * ``level/x/y.ggtile`` files, served from any static host or CDN.
 *
 * For a requested box it picks the level whose tiles are a fraction of the
 * box, loads the occupied tiles that overlap the box at that level and every
 * level above it, and answers with the lowest-ranked nodes inside the box and
 * the edges among them. Tiles are cached and shared between windows, and a
 * tile already being fetched is never fetched twice.
 */

import type { ViewportBounds } from "../bounds.ts";
import type { GraphWindow, GraphWindowRequest, GraphWindowSource } from "../streaming/source.ts";
import { tileCode, tileEdgesPath, tileIndex, tilePath, type TilePyramidManifest } from "./build.ts";
import { decodeTile, decodeTileEdges, withTileEdges, type GraphTile } from "./format.ts";

export interface TiledWindowSourceOptions {
  manifest: TilePyramidManifest;
  /** Fetch one file's bytes, given its path under the pyramid:
   *  ``level/x/y.ggtile`` or ``level/x/y.edges.ggtile``. */
  loadTile: (path: string, signal: AbortSignal) => Promise<ArrayBuffer>;
  /** Load a tile's overflow edges once the view is this many levels deeper
   *  than the tile. Default 2. */
  edgeFileLevels?: number;
  /** How many tiles of the chosen level should span the requested box's
   *  shorter side. Higher loads finer tiles sooner. Default 3. */
  detail?: number;
  /** Most decoded tiles kept. Default 384. */
  cacheTiles?: number;
}

export interface TiledWindowSource extends GraphWindowSource {
  /** The level a box would be answered at. */
  levelFor(bounds: ViewportBounds): number;
  /** Tiles decoded and held right now. */
  cachedTileCount(): number;
}

/** Fetch a manifest and build a source that loads tiles relative to it. */
export async function loadTiledWindowSource(
  manifestUrl: string,
  options: Omit<TiledWindowSourceOptions, "manifest" | "loadTile"> & {
    fetch?: typeof fetch;
  } = {},
): Promise<TiledWindowSource> {
  const fetcher = options.fetch ?? fetch;
  const response = await fetcher(manifestUrl);
  if (!response.ok) throw new Error(`Tile manifest ${manifestUrl}: HTTP ${response.status}`);
  const manifest = (await response.json()) as TilePyramidManifest;
  const base = new URL(".", new URL(manifestUrl, globalThis.location?.href ?? "http://localhost/"));
  return createTiledWindowSource({
    ...options,
    manifest,
    loadTile: async (path, signal) => {
      const tile = await fetcher(new URL(path, base), { signal });
      if (!tile.ok) throw new Error(`Tile ${path}: HTTP ${tile.status}`);
      return tile.arrayBuffer();
    },
  });
}

/** First edge slot of each tile-local owner, so a node's edges are a range.
 *  Built once per decoded tile. */
const ownerStartCache = new WeakMap<GraphTile, Uint32Array>();
function ownerStarts(tile: GraphTile): Uint32Array {
  let starts = ownerStartCache.get(tile);
  if (!starts) {
    starts = new Uint32Array(tile.nodeCount + 1);
    for (let edge = 0; edge < tile.edgeCount; edge += 1) starts[tile.edgeOwner[edge] + 1] += 1;
    for (let local = 0; local < tile.nodeCount; local += 1) starts[local + 1] += starts[local];
    ownerStartCache.set(tile, starts);
  }
  return starts;
}

function abortError(): DOMException {
  return new DOMException("The window request was aborted.", "AbortError");
}

export function createTiledWindowSource(options: TiledWindowSourceOptions): TiledWindowSource {
  const { manifest } = options;
  if (manifest.format !== "gpu-graph-tiles" || manifest.version !== 1) {
    throw new RangeError("Not a version 1 gpu-graph tile manifest.");
  }
  const detail = options.detail ?? 3;
  const cacheLimit = options.cacheTiles ?? 384;
  const edgeFileLevels = options.edgeFileLevels ?? 2;
  const occupied = manifest.tiles.map((codes) => new Set(codes));
  const withEdgeFile = (manifest.edgeFiles ?? []).map((codes) => new Set(codes));
  const cache = new Map<string, GraphTile>();
  const pending = new Map<string, { promise: Promise<GraphTile>; controller: AbortController; waiting: number }>();

  const levelFor = (bounds: ViewportBounds) => {
    const side = Math.max(1e-9, Math.min(bounds.maxX - bounds.minX, bounds.maxY - bounds.minY));
    // The tolerance keeps a box exactly one tile wide at that tile's level.
    const level = Math.ceil(Math.log2((manifest.size * detail) / side) - 1e-6);
    return Math.min(manifest.maxLevel, Math.max(0, level));
  };

  const remember = (path: string, tile: GraphTile) => {
    cache.delete(path);
    cache.set(path, tile);
    while (cache.size > cacheLimit) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  };

  /** One shared fetch per tile. It is aborted only when every window that
   *  asked for it has been aborted, so a pan never cancels a tile the next
   *  window also needs. */
  const shared = (
    key: string,
    signal: AbortSignal | undefined,
    load: (signal: AbortSignal) => Promise<GraphTile>,
  ): Promise<GraphTile> => {
    const path = key;
    const cached = cache.get(path);
    if (cached) {
      remember(path, cached);
      return Promise.resolve(cached);
    }
    let entry = pending.get(path);
    if (!entry) {
      const controller = new AbortController();
      const promise = load(controller.signal)
        .then((tile) => {
          remember(path, tile);
          return tile;
        })
        .finally(() => {
          if (pending.get(path) === entry) pending.delete(path);
        });
      entry = { promise, controller, waiting: 0 };
      pending.set(path, entry);
    }
    const job = entry;
    job.waiting += 1;
    return new Promise<GraphTile>((resolve, reject) => {
      const onAbort = () => {
        job.waiting -= 1;
        if (job.waiting === 0) {
          // Forget it now, so a window asking for this tile next starts a
          // fresh fetch instead of joining one that is being cancelled.
          if (pending.get(path) === job) pending.delete(path);
          job.controller.abort();
        }
        reject(abortError());
      };
      if (signal?.aborted) return onAbort();
      signal?.addEventListener("abort", onAbort, { once: true });
      job.promise.then(
        (tile) => {
          signal?.removeEventListener("abort", onAbort);
          job.waiting -= 1;
          resolve(tile);
        },
        (error: unknown) => {
          signal?.removeEventListener("abort", onAbort);
          job.waiting -= 1;
          reject(error);
        },
      );
    });
  };

  interface TileRef {
    path: string;
    edgesPath: string | null;
  }

  const nodeTile = (ref: TileRef, signal: AbortSignal | undefined) =>
    shared(ref.path, signal, async (inner) => decodeTile(await options.loadTile(ref.path, inner)));

  /** The tile with its edge file merged in, when it has one. */
  const fullTile = (ref: TileRef, signal: AbortSignal | undefined): Promise<GraphTile> => {
    const edgesPath = ref.edgesPath;
    if (!edgesPath) return nodeTile(ref, signal);
    return shared(`${ref.path}+edges`, signal, async (inner) => {
      const [tile, bytes] = await Promise.all([
        nodeTile(ref, inner),
        options.loadTile(edgesPath, inner),
      ]);
      return withTileEdges(tile, decodeTileEdges(bytes, tile.nodeCount));
    });
  };

  const tilesFor = (bounds: ViewportBounds, level: number): TileRef[] => {
    const refs: TileRef[] = [];
    for (let z = 0; z <= level; z += 1) {
      const x0 = tileIndex(bounds.minX, manifest.originX, manifest.size, z);
      const x1 = tileIndex(bounds.maxX, manifest.originX, manifest.size, z);
      const y0 = tileIndex(bounds.minY, manifest.originY, manifest.size, z);
      const y1 = tileIndex(bounds.maxY, manifest.originY, manifest.size, z);
      for (let x = x0; x <= x1; x += 1) {
        for (let y = y0; y <= y1; y += 1) {
          const code = tileCode(z, x, y);
          if (!occupied[z]?.has(code)) continue;
          const edges = level - z >= edgeFileLevels && withEdgeFile[z]?.has(code);
          refs.push({ path: tilePath(z, x, y), edgesPath: edges ? tileEdgesPath(z, x, y) : null });
        }
      }
    }
    return refs;
  };

  /** True when a level deeper than ``level`` holds a tile overlapping the box,
   *  i.e. zooming in would show nodes this window leaves out. */
  const deeperOverlaps = (bounds: ViewportBounds, level: number): boolean => {
    const z = level + 1;
    if (z > manifest.maxLevel) return false;
    const x0 = tileIndex(bounds.minX, manifest.originX, manifest.size, z);
    const x1 = tileIndex(bounds.maxX, manifest.originX, manifest.size, z);
    const y0 = tileIndex(bounds.minY, manifest.originY, manifest.size, z);
    const y1 = tileIndex(bounds.maxY, manifest.originY, manifest.size, z);
    for (let x = x0; x <= x1; x += 1) {
      for (let y = y0; y <= y1; y += 1) {
        if (occupied[z]?.has(tileCode(z, x, y))) return true;
      }
    }
    return false;
  };

  const fetchWindow = async ({ bounds, maxNodes, maxEdges, signal }: GraphWindowRequest): Promise<GraphWindow> => {
    if (signal?.aborted) throw abortError();
    const level = levelFor(bounds);
    const tiles = await Promise.all(tilesFor(bounds, level).map((ref) => fullTile(ref, signal)));
    if (signal?.aborted) throw abortError();

    // Candidates inside the box, ordered by global rank.
    const candidates: Array<{ tile: GraphTile; local: number; rank: number }> = [];
    for (const tile of tiles) {
      for (let local = 0; local < tile.nodeCount; local += 1) {
        const x = tile.positions[local * 2];
        const y = tile.positions[local * 2 + 1];
        if (x < bounds.minX || x > bounds.maxX || y < bounds.minY || y > bounds.maxY) continue;
        candidates.push({ tile, local, rank: tile.lodRank[local] });
      }
    }
    candidates.sort((a, b) => a.rank - b.rank);
    const budget = Math.max(0, Math.floor(maxNodes));
    const count = Math.min(budget, candidates.length);
    const hasMore = candidates.length > budget || deeperOverlaps(bounds, level);

    const ids = new Uint32Array(count);
    const positions = new Float32Array(count * 2);
    const anyTile = tiles[0];
    const radii = anyTile?.radii ? new Float32Array(count) : undefined;
    const colors = anyTile?.colors ? new Uint8ClampedArray(count * 4) : undefined;
    const categories = anyTile?.categories ? new Uint16Array(count) : undefined;
    const windowIndexOfId = new Map<number, number>();
    for (let index = 0; index < count; index += 1) {
      const { tile, local } = candidates[index];
      const id = tile.ids[local];
      ids[index] = id;
      windowIndexOfId.set(id, index);
      positions[index * 2] = tile.positions[local * 2];
      positions[index * 2 + 1] = tile.positions[local * 2 + 1];
      if (radii && tile.radii) radii[index] = tile.radii[local];
      if (colors && tile.colors) colors.set(tile.colors.subarray(local * 4, local * 4 + 4), index * 4);
      if (categories && tile.categories) categories[index] = tile.categories[local];
    }

    // Edges owned by a drawn node whose other end is drawn too, most
    // important owners first so a tight edge budget keeps the hubs' edges.
    const edgeBudget = Math.max(0, Math.floor(maxEdges));
    const edgeOut: number[] = [];
    for (let index = 0; index < count && edgeOut.length < edgeBudget * 2; index += 1) {
      const { tile, local } = candidates[index];
      const starts = ownerStarts(tile);
      for (let edge = starts[local]; edge < starts[local + 1]; edge += 1) {
        const other = windowIndexOfId.get(tile.edgeOther[edge]);
        if (other === undefined) continue;
        edgeOut.push(index, other);
        if (edgeOut.length >= edgeBudget * 2) break;
      }
    }

    // The window is cached by the renderer, so keep only the drawn slice.
    const chosen = candidates.slice(0, count);
    const labelAt = anyTile?.labelAt
      ? (index: number) => {
          const candidate = chosen[index];
          return candidate?.tile.labelAt?.(candidate.local) ?? null;
        }
      : undefined;
    return {
      nodeCount: count,
      ids,
      positions,
      radii,
      colors,
      categories,
      labelAt,
      edgeCount: edgeOut.length / 2,
      edges: Uint32Array.from(edgeOut),
      hasMore,
    };
  };

  return {
    extent: async () => manifest.extent,
    fetchWindow,
    levelFor,
    cachedTileCount: () => cache.size,
  };
}
