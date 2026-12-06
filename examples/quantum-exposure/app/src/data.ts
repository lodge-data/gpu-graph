/**
 * The viewer's data: gzipped tiles, the search index and package details,
 * all static files under /data.
 */

import {
  createTiledWindowSource,
  type GraphWindowSource,
  type TilePyramidManifest,
  type ViewportBounds,
} from "../../../../src/index.ts";
import { matchName, parseLine, parseShard, shardOf, type Ecosystem, type Hit } from "./search-format.ts";

export type { Ecosystem, Hit };

export interface Meta {
  snapshot: string;
  packages: number;
  dependencyEdges: number;
  drawnNodes: number;
  drawnEdges: number;
  byEcosystem: Record<"npm" | "PyPI", { packages: number; exposed: number; drawn: number }>;
  detailBlock: number;
  leftOutAsSpam: number;
  /** Set when this build carries only part of the drawn graph, as the Lodge
   *  app does. */
  subset?: { drawnNodes: number };
}

/** seeds.json: the crypto libraries the exposure is measured from. */
export interface SeedFile {
  seeds: Array<{ system: "NPM" | "PYPI"; name: string; primitives: string; reason: string }>;
}

export interface PathStep {
  node: number;
  name: string;
  x: number;
  y: number;
}

export interface Detail {
  node: number;
  name: string;
  ecosystem: Ecosystem;
  version: string;
  distance: number | null;
  dependents: number;
  deprecated: boolean;
  description: string;
  /** From the package to its nearest seed, inclusive. Just the package when
   *  it is not exposed. */
  path: PathStep[];
}

const DATA = "/data";

async function getJson<T>(url: string): Promise<T> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return (await response.json()) as T;
}

async function gunzip(response: Response): Promise<ArrayBuffer> {
  if (!response.body) throw new Error("Empty tile response.");
  const stream = response.body.pipeThrough(new DecompressionStream("gzip"));
  return new Response(stream).arrayBuffer();
}

export function loadMeta(): Promise<Meta> {
  return getJson<Meta>(`${DATA}/meta.json`);
}

export function loadHome(): Promise<ViewportBounds> {
  return getJson<ViewportBounds>(`${DATA}/tiles/home.json`);
}

export function loadSeedFile(): Promise<SeedFile> {
  return getJson<SeedFile>(`${DATA}/seeds.json`);
}

/** The graph, streamed from the static tile pyramid. ``detail`` trades
 *  bytes for density: tiles per screen side. */
export async function loadGraphSource(detail: number): Promise<GraphWindowSource> {
  const manifest = await getJson<TilePyramidManifest>(`${DATA}/tiles/manifest.json`);
  return createTiledWindowSource({
    manifest,
    detail,
    loadTile: async (path, signal) => {
      const response = await fetch(`${DATA}/tiles/${path}.gz`, { signal });
      if (!response.ok) throw new Error(`Tile ${path}: HTTP ${response.status}`);
      return gunzip(response);
    },
  });
}

// --- search ---------------------------------------------------------------
//
// The index is ~5,000 shards over all package names in lowercase order. A
// name lives in the last shard whose first name sorts at or before it. Short
// prefixes whose names run across many shards (``r``, ``re``, ``rea``) have
// precomputed suggestions, grouped into files by their first two characters.

interface SearchIndex {
  starts: string[];
  topFiles: Set<string>;
}

/** Shards read for a long prefix whose names run past its first shard. */
const MAX_SCAN_SHARDS = 3;
const TOP_PREFIX_LENGTH = 3;

let indexPromise: Promise<SearchIndex> | null = null;
const shardCache = new Map<number, Promise<Hit[]>>();
const topCache = new Map<string, Promise<Record<string, string[]>>>();

function loadIndex(): Promise<SearchIndex> {
  if (!indexPromise) {
    indexPromise = getJson<{ starts: string[]; topFiles: string[] }>(`${DATA}/search/index.json`).then((raw) => ({
      starts: raw.starts,
      topFiles: new Set(raw.topFiles),
    }));
    indexPromise.catch(() => {
      indexPromise = null;
    });
  }
  return indexPromise;
}

/** Warm the index so the first keystroke does not wait for it. */
export function preloadSearch(): void {
  void loadIndex().catch(() => undefined);
}

function hex(text: string): string {
  return Array.from(new TextEncoder().encode(text), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function loadShard(shard: number): Promise<Hit[]> {
  let hits = shardCache.get(shard);
  if (!hits) {
    hits = fetch(`${DATA}/search/s/${shard}.txt`)
      .then((response) => {
        if (!response.ok) throw new Error(`Search shard ${shard}: HTTP ${response.status}`);
        return response.text();
      })
      .then(parseShard);
    shardCache.set(shard, hits);
    hits.catch(() => shardCache.delete(shard));
  }
  return hits;
}

function loadTops(fileKey: string): Promise<Record<string, string[]>> {
  let tops = topCache.get(fileKey);
  if (!tops) {
    tops = getJson<Record<string, string[]>>(`${DATA}/search/top/${hex(fileKey)}.json`);
    topCache.set(fileKey, tops);
    tops.catch(() => topCache.delete(fileKey));
  }
  return tops;
}

const byDependents = (a: Hit, b: Hit) => b.dependents - a.dependents || a.name.localeCompare(b.name);

/** Up to ``limit`` packages whose names start with ``query``, most depended
 *  on first. */
export async function suggest(query: string, limit = 8): Promise<Hit[]> {
  const key = query.trim().toLowerCase();
  if (key.length === 0) return [];
  const index = await loadIndex();
  const fileKey = key.slice(0, 2);
  if (key.length <= TOP_PREFIX_LENGTH && index.topFiles.has(fileKey)) {
    const lines = (await loadTops(fileKey))[key];
    if (lines) return lines.map(parseLine).filter((hit): hit is Hit => hit !== null).slice(0, limit);
  }
  const first = shardOf(index.starts, key);
  const shards = [first];
  for (let next = first + 1; next < index.starts.length && shards.length < MAX_SCAN_SHARDS; next += 1) {
    if (!index.starts[next].startsWith(key)) break;
    shards.push(next);
  }
  const hits = (await Promise.all(shards.map(loadShard))).flat();
  return hits
    .filter((hit) => hit.name.toLowerCase().startsWith(key))
    .sort(byDependents)
    .slice(0, limit);
}

/** Every package named ``name`` (case-insensitively), exact case first. */
export async function lookup(name: string, ecosystem?: Ecosystem): Promise<Hit[]> {
  const wanted = name.trim();
  const key = wanted.toLowerCase();
  if (key.length === 0) return [];
  const index = await loadIndex();
  return matchName(await loadShard(shardOf(index.starts, key)), wanted, ecosystem);
}

// --- details --------------------------------------------------------------

type RawDetail = [string, "n" | "p", string, number | null, number, boolean, string, Array<[number, string, number, number]>];

const blockCache = new Map<number, Promise<RawDetail[]>>();

export async function detail(node: number, block: number): Promise<Detail> {
  const key = Math.floor(node / block);
  let rows = blockCache.get(key);
  if (!rows) {
    rows = getJson<RawDetail[]>(`${DATA}/details/${key}.json`);
    blockCache.set(key, rows);
    rows.catch(() => blockCache.delete(key));
  }
  const row = (await rows)[node - key * block];
  if (!row) throw new Error(`No details for node ${node}.`);
  const [name, eco, version, distance, dependents, deprecated, description, path] = row;
  return {
    node,
    name,
    ecosystem: eco === "n" ? "npm" : "pypi",
    version,
    distance,
    dependents,
    deprecated,
    description,
    path: path.map(([step, stepName, x, y]) => ({ node: step, name: stepName, x, y })),
  };
}
