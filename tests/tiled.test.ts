import { describe, expect, it } from "vitest";
import { createInMemoryWindowSource, type StaticGraph } from "../src/streaming/source.ts";
import { syntheticGraph } from "../src/synthetic.ts";
import { layoutGraph } from "../src/layout/index.ts";
import { buildTilePyramid, tileEdgesPath, tilePath } from "../src/tiled/build.ts";
import { decodeTile, encodeTile } from "../src/tiled/format.ts";
import { createTiledWindowSource } from "../src/tiled/source.ts";

function laidOut(nodeCount: number): StaticGraph {
  const prepared = syntheticGraph({ nodeCount, seed: 7 });
  const { positions, lodRank } = layoutGraph(prepared.nodeCount, prepared.edges);
  const ids = new Uint32Array(prepared.nodeCount);
  // Ids that are not indices, so a mix-up between the two shows.
  for (let node = 0; node < prepared.nodeCount; node += 1) ids[node] = 1_000_000 + node * 3;
  return {
    nodeCount: prepared.nodeCount,
    ids,
    positions,
    lodRank,
    labelAt: (node) => `n${node}`,
    edgeCount: prepared.edges.length / 2,
    edges: prepared.edges,
  };
}

function servedFrom(pyramid: ReturnType<typeof buildTilePyramid>, detail?: number) {
  const files = new Map<string, Uint8Array>();
  for (const tile of pyramid.tiles) {
    files.set(tilePath(tile.level, tile.x, tile.y), tile.bytes);
    if (tile.edgeBytes) files.set(tileEdgesPath(tile.level, tile.x, tile.y), tile.edgeBytes);
  }
  const requested: string[] = [];
  const source = createTiledWindowSource({
    manifest: pyramid.manifest,
    detail,
    loadTile: async (path) => {
      requested.push(path);
      const bytes = files.get(path);
      if (!bytes) throw new Error(`no tile ${path}`);
      return bytes.slice().buffer;
    },
  });
  return { source, requested };
}

function edgeSet(window: { ids: Uint32Array; edges: Uint32Array; edgeCount: number }) {
  const set = new Set<string>();
  for (let edge = 0; edge < window.edgeCount; edge += 1) {
    const a = window.ids[window.edges[edge * 2]];
    const b = window.ids[window.edges[edge * 2 + 1]];
    set.add(a < b ? `${a}-${b}` : `${b}-${a}`);
  }
  return set;
}

describe(".ggtile format", () => {
  it("round-trips every column", () => {
    const bytes = encodeTile({
      nodeCount: 2,
      ids: Uint32Array.from([7, 9]),
      positions: Float32Array.from([1, 2, 3, 4]),
      lodRank: Uint32Array.from([0, 5]),
      radii: Float32Array.from([1.5, 2.5]),
      colors: Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]),
      categories: Uint16Array.from([3, 1]),
      labels: ["alpha", null],
      edgeCount: 1,
      edgeOwner: Uint32Array.from([1]),
      edgeOther: Uint32Array.from([42]),
    });
    const tile = decodeTile(bytes);
    expect([...tile.ids]).toEqual([7, 9]);
    expect([...tile.positions]).toEqual([1, 2, 3, 4]);
    expect([...(tile.radii ?? [])]).toEqual([1.5, 2.5]);
    expect([...(tile.colors ?? [])]).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect([...(tile.categories ?? [])]).toEqual([3, 1]);
    expect(tile.labelAt?.(0)).toBe("alpha");
    expect(tile.labelAt?.(1)).toBeNull();
    expect([...tile.edgeOwner]).toEqual([1]);
    expect([...tile.edgeOther]).toEqual([42]);
  });

  it("rejects a truncated tile and an owner outside the tile", () => {
    const good = encodeTile({
      nodeCount: 1,
      ids: Uint32Array.from([1]),
      positions: Float32Array.from([0, 0]),
      lodRank: Uint32Array.from([0]),
      edgeCount: 1,
      edgeOwner: Uint32Array.from([0]),
      edgeOther: Uint32Array.from([2]),
    });
    expect(() => decodeTile(good.slice(0, good.length - 4))).toThrow(/truncated/);
    const bad = good.slice();
    new DataView(bad.buffer).setUint32(20 + 4 + 8 + 4, 5, true);
    expect(() => decodeTile(bad)).toThrow(/outside/);
  });
});

describe("tile pyramid", () => {
  const graph = laidOut(3000);
  const pyramid = buildTilePyramid(graph, { tileCapacity: 64, maxLevel: 10 });

  it("puts every node in exactly one tile and every edge once", () => {
    const seen = new Set<number>();
    let edges = 0;
    for (const tile of pyramid.tiles) {
      const decoded = decodeTile(tile.bytes);
      for (const id of decoded.ids) {
        expect(seen.has(id)).toBe(false);
        seen.add(id);
      }
      expect(decoded.nodeCount).toBeLessThanOrEqual(
        tile.level === pyramid.manifest.maxLevel ? graph.nodeCount : 64,
      );
      edges += decoded.edgeCount;
    }
    expect(seen.size).toBe(graph.nodeCount);
    expect(edges).toBe(graph.edgeCount);
  });

  it("fills level 0 with the most important nodes", () => {
    const root = pyramid.tiles.find((tile) => tile.level === 0);
    const decoded = decodeTile(root!.bytes);
    expect([...decoded.lodRank]).toEqual(Array.from({ length: 64 }, (_, rank) => rank));
  });

  it("refuses duplicate ids", () => {
    const duplicate = { ...graph, ids: new Uint32Array(graph.nodeCount) };
    expect(() => buildTilePyramid(duplicate)).toThrow(/appears twice/);
  });
});

describe("tiled window source", () => {
  const graph = laidOut(3000);
  const pyramid = buildTilePyramid(graph, { tileCapacity: 64, maxLevel: 10 });
  const extent = pyramid.manifest.extent;

  it("answers like the in-memory source once the box reaches the deepest level", async () => {
    const memory = createInMemoryWindowSource(graph);
    const { source } = servedFrom(pyramid);
    const cx = (extent.minX + extent.maxX) / 2;
    const cy = (extent.minY + extent.maxY) / 2;
    const half = (extent.maxX - extent.minX) / 64;
    const bounds = { minX: cx - half, minY: cy - half, maxX: cx + half, maxY: cy + half };
    const request = { bounds, maxNodes: 100_000, maxEdges: 100_000 };
    const expected = await memory.fetchWindow(request);
    const actual = await source.fetchWindow(request);
    expect(source.levelFor(bounds)).toBe(pyramid.manifest.maxLevel);
    expect([...actual.ids]).toEqual([...expected.ids]);
    expect(edgeSet(actual)).toEqual(edgeSet(expected));
    expect(actual.hasMore).toBe(false);
  });

  it("serves the top-ranked nodes of a zoomed-out box from coarse tiles only", async () => {
    const { source, requested } = servedFrom(pyramid, 1);
    const { originX, originY, size } = pyramid.manifest;
    const root = { minX: originX, minY: originY, maxX: originX + size, maxY: originY + size };
    const window = await source.fetchWindow({ bounds: root, maxNodes: 50, maxEdges: 1000 });
    expect(requested).toEqual([tilePath(0, 0, 0)]);
    expect(window.nodeCount).toBe(50);
    expect(window.hasMore).toBe(true);
    const ranks = [...window.ids].map((id) => graph.lodRank[(id - 1_000_000) / 3]);
    expect(ranks).toEqual(Array.from({ length: 50 }, (_, rank) => rank));
    expect(window.labelAt?.(0)).toBe(`n${(window.ids[0] - 1_000_000) / 3}`);
  });

  it("keeps coarse tiles small and loads their edge files only when zoomed in", async () => {
    const split = buildTilePyramid(graph, { tileCapacity: 64, maxLevel: 10, inlineEdges: 16 });
    expect(split.manifest.edgeFiles.flat().length).toBeGreaterThan(0);
    const { originX, originY, size } = split.manifest;
    const root = { minX: originX, minY: originY, maxX: originX + size, maxY: originY + size };
    const far = servedFrom(split, 1);
    const overview = await far.source.fetchWindow({ bounds: root, maxNodes: 64, maxEdges: 100_000 });
    expect(far.requested.some((path) => path.endsWith(".edges.ggtile"))).toBe(false);
    expect(overview.edgeCount).toBeLessThanOrEqual(16);

    // Deep inside, every edge among the drawn nodes is back.
    const memory = createInMemoryWindowSource(graph);
    const near = servedFrom(split);
    const cx = (extent.minX + extent.maxX) / 2;
    const cy = (extent.minY + extent.maxY) / 2;
    const half = (extent.maxX - extent.minX) / 64;
    const bounds = { minX: cx - half, minY: cy - half, maxX: cx + half, maxY: cy + half };
    const request = { bounds, maxNodes: 100_000, maxEdges: 100_000 };
    const expected = await memory.fetchWindow(request);
    const actual = await near.source.fetchWindow(request);
    expect(near.requested.some((path) => path.endsWith(".edges.ggtile"))).toBe(true);
    expect(edgeSet(actual)).toEqual(edgeSet(expected));
  });

  it("fetches a shared tile once and survives one waiter aborting", async () => {
    let calls = 0;
    const files = new Map(pyramid.tiles.map((tile) => [tilePath(tile.level, tile.x, tile.y), tile.bytes]));
    const source = createTiledWindowSource({
      manifest: pyramid.manifest,
      loadTile: async (path) => {
        calls += 1;
        await new Promise((resolve) => setTimeout(resolve, 5));
        return files.get(path)!.slice().buffer;
      },
    });
    const aborted = new AbortController();
    const first = source.fetchWindow({ bounds: extent, maxNodes: 10, maxEdges: 10, signal: aborted.signal });
    const second = source.fetchWindow({ bounds: extent, maxNodes: 10, maxEdges: 10 });
    aborted.abort();
    await expect(first).rejects.toMatchObject({ name: "AbortError" });
    expect((await second).nodeCount).toBe(10);
    // One fetch per distinct tile, though two windows asked for each.
    expect(calls).toBe(source.cachedTileCount());
  });

  it("starts a fresh fetch after every waiter aborted", async () => {
    const files = new Map(pyramid.tiles.map((tile) => [tilePath(tile.level, tile.x, tile.y), tile.bytes]));
    const source = createTiledWindowSource({
      manifest: pyramid.manifest,
      loadTile: async (path, signal) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        if (signal.aborted) throw new DOMException("aborted", "AbortError");
        return files.get(path)!.slice().buffer;
      },
    });
    const aborted = new AbortController();
    const first = source.fetchWindow({ bounds: extent, maxNodes: 10, maxEdges: 10, signal: aborted.signal });
    aborted.abort();
    await expect(first).rejects.toMatchObject({ name: "AbortError" });
    expect((await source.fetchWindow({ bounds: extent, maxNodes: 10, maxEdges: 10 })).nodeCount).toBe(10);
  });
});
