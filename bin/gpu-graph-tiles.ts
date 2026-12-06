#!/usr/bin/env node
/**
 * gpu-graph-tiles: cut a .ggraph into a static tile pyramid for a CDN.
 *
 *   gpu-graph-tiles graph.ggraph -o tiles/ [--capacity 4096] [--max-level 14]
 *
 * Writes tiles/manifest.json, tiles/<level>/<x>/<y>.ggtile and, for tiles with
 * more than --inline-edges edges, tiles/<level>/<x>/<y>.edges.ggtile. Serve the
 * folder from any static host and point loadTiledWindowSource at the
 * manifest.
 */

import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { decodeGraph } from "../src/format.ts";
import { buildTilePyramid, tileEdgesPath, tilePath } from "../src/tiled/build.ts";

const USAGE =
  "usage: gpu-graph-tiles <graph.ggraph> -o <dir> [--capacity n] [--max-level n]\n" +
  "\n" +
  "  --capacity   most nodes per tile before the next go a level deeper (default 4096)\n" +
  "  --max-level  deepest level; tiles there take every remaining node (default 14)\n" +
  "  --inline-edges  most edges kept in a tile file; the rest go to its edge file (default 8192)\n" +
  "  --clean      delete <dir> first\n" +
  "  -h, --help   print this help";

function usage(): never {
  console.error(USAGE);
  process.exit(2);
}

function integer(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed)) usage();
  return parsed;
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      out: { type: "string", short: "o" },
      capacity: { type: "string" },
      "max-level": { type: "string" },
      "inline-edges": { type: "string" },
      clean: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return;
  }
  if (!values.out || positionals.length !== 1) usage();
  const started = performance.now();
  const graph = decodeGraph(new Uint8Array(await readFile(positionals[0])));
  const pyramid = buildTilePyramid(graph, {
    tileCapacity: integer(values.capacity, 4096),
    maxLevel: integer(values["max-level"], 14),
    inlineEdges: integer(values["inline-edges"], 8192),
  });
  if (values.clean) await rm(values.out, { recursive: true, force: true });
  let bytes = 0;
  let largest = 0;
  let edgeFiles = 0;
  for (const tile of pyramid.tiles) {
    const path = join(values.out, tilePath(tile.level, tile.x, tile.y));
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, tile.bytes);
    bytes += tile.bytes.byteLength;
    largest = Math.max(largest, tile.bytes.byteLength);
    if (tile.edgeBytes) {
      await writeFile(join(values.out, tileEdgesPath(tile.level, tile.x, tile.y)), tile.edgeBytes);
      bytes += tile.edgeBytes.byteLength;
      edgeFiles += 1;
    }
  }
  await writeFile(join(values.out, "manifest.json"), JSON.stringify(pyramid.manifest));
  const perLevel = pyramid.manifest.tiles.map((codes, level) => `${level}:${codes.length}`).join(" ");
  console.error(
    `gpu-graph-tiles: ${graph.nodeCount.toLocaleString()} nodes, ${pyramid.tiles.length.toLocaleString()} tiles ` +
      `(${perLevel}), ${edgeFiles} edge files, ${(bytes / 1e6).toFixed(1)} MB, ` +
      `largest tile ${(largest / 1e3).toFixed(0)} KB, ` +
      `${((performance.now() - started) / 1000).toFixed(1)}s`,
  );
}

main().catch((error: unknown) => {
  console.error(`gpu-graph-tiles: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
