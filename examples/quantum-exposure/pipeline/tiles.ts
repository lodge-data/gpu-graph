/**
 * Cut quantum-exposure.ggraph into a gzipped static tile pyramid for the
 * viewer.
 *
 *   node --experimental-strip-types tiles.ts <build dir> <site dir>
 *
 * Writes <site dir>/data/tiles/manifest.json and gzipped tiles named
 * <level>/<x>/<y>.ggtile.gz. Gzipped by hand because a CDN only compresses
 * content types it knows, and binary tiles are not one of them. The viewer
 * inflates them with the browser's DecompressionStream.
 *
 * Node ids in the tiles are drawn-node indices (row order of the .ggraph),
 * the same numbering as the details files written by app_data.py.
 */

import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { decodeGraph } from "../../../src/format.ts";
import { buildTilePyramid, tileEdgesPath, tilePath } from "../../../src/tiled/build.ts";

const TILE_CAPACITY = 2048;
const MAX_LEVEL = 14;
const INLINE_EDGES = 6144;

/** The box the viewer opens on, centered on the main component rather than
 *  on the ring of tiny disconnected ones around it: the median position of
 *  the 20,000 most important packages, reaching 2.5 times the wider
 *  quartile on each side. The 10th and 90th percentiles already fall in the
 *  ring, so quartiles are what measure the main component. */
function homeView(graph: { nodeCount: number; positions: Float32Array; lodRank: Uint32Array }) {
  const xs: number[] = [];
  const ys: number[] = [];
  for (let index = 0; index < graph.nodeCount; index += 1) {
    if (graph.lodRank[index] >= 20_000) continue;
    xs.push(graph.positions[index * 2]);
    ys.push(graph.positions[index * 2 + 1]);
  }
  xs.sort((a, b) => a - b);
  ys.sort((a, b) => a - b);
  const at = (values: number[], fraction: number) => values[Math.floor(fraction * (values.length - 1))];
  const span = (values: number[]) => {
    const center = at(values, 0.5);
    const half = 2.5 * Math.max(center - at(values, 0.25), at(values, 0.75) - center);
    return [center - half, center + half] as const;
  };
  const [minX, maxX] = span(xs);
  const [minY, maxY] = span(ys);
  return { minX, minY, maxX, maxY };
}

async function main(): Promise<void> {
  const [buildDir, siteDir, flag] = process.argv.slice(2);
  if (!buildDir || !siteDir || (flag !== undefined && flag !== "--home-only")) {
    console.error("usage: tiles.ts <build dir> <site dir> [--home-only]");
    process.exit(2);
  }
  const graph = decodeGraph(new Uint8Array(await readFile(join(buildDir, "quantum-exposure.ggraph"))));
  if (flag === "--home-only") {
    const home = homeView(graph);
    await writeFile(join(siteDir, "data", "tiles", "home.json"), JSON.stringify(home));
    console.error(`home: ${JSON.stringify(home)}`);
    return;
  }
  const ids = new Uint32Array(graph.nodeCount);
  for (let index = 0; index < graph.nodeCount; index += 1) ids[index] = index;
  const pyramid = buildTilePyramid(
    { ...graph, ids },
    { tileCapacity: TILE_CAPACITY, maxLevel: MAX_LEVEL, inlineEdges: INLINE_EDGES },
  );
  const out = join(siteDir, "data", "tiles");
  await rm(out, { recursive: true, force: true });
  let raw = 0;
  let zipped = 0;
  let largest = 0;
  let files = 0;
  const write = async (path: string, bytes: Uint8Array) => {
    const gz = gzipSync(bytes, { level: 9 });
    const target = join(out, `${path}.gz`);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, gz);
    raw += bytes.byteLength;
    zipped += gz.byteLength;
    largest = Math.max(largest, gz.byteLength);
    files += 1;
  };
  for (const tile of pyramid.tiles) {
    await write(tilePath(tile.level, tile.x, tile.y), tile.bytes);
    if (tile.edgeBytes) await write(tileEdgesPath(tile.level, tile.x, tile.y), tile.edgeBytes);
  }
  await writeFile(join(out, "manifest.json"), JSON.stringify(pyramid.manifest));
  await writeFile(join(out, "home.json"), JSON.stringify(homeView(graph)));
  const perLevel = pyramid.manifest.tiles.map((codes, level) => `${level}:${codes.length}`).join(" ");
  console.error(
    `tiles: ${files} files (${perLevel}), ${(raw / 1e6).toFixed(1)} MB raw, ` +
      `${(zipped / 1e6).toFixed(1)} MB gzipped, largest ${(largest / 1e3).toFixed(0)} KB gzipped`,
  );
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exit(1);
});
