/**
 * The ``.ggtile`` file: one tile of a static tile pyramid.
 *
 * A pyramid splits a laid-out graph into square tiles, level by level, so a
 * browser can stream it from plain files on a CDN with no server. Each node
 * lives in exactly one tile: the coarsest tile, in rank order, that still had
 * room for it. Zoomed out you load a few coarse tiles holding the most
 * important nodes. Zoomed in you add finer tiles that hold the rest.
 *
 * Each edge is stored once, in the tile of the endpoint that loads LAST (the
 * deeper one, or the lower-ranked one at the same depth). The other endpoint
 * is named by its id, so it resolves against whatever is already loaded.
 *
 * Layout, little-endian, every column 4-byte aligned:
 *
 *   magic "GGTL" | u32 version | u32 nodeCount | u32 edgeCount | u32 flags
 *   u32  ids[n]
 *   f32  positions[2n]
 *   u32  lodRank[n]
 *   f32  radii[n]              if flags & RADII
 *   u8   colors[4n]            if flags & COLORS
 *   u16  categories[n]         if flags & CATEGORIES (padded to 4 bytes)
 *   u32  edgeOwner[m]          tile-local index of the endpoint stored here
 *   u32  edgeOther[m]          id of the other endpoint
 *   u32  labelOffsets[n + 1]   if flags & LABELS
 *   u8   labelBytes[...]
 *
 * Nodes are in ascending lodRank, and edges in ascending owner index.
 *
 * A tile keeps at most the pyramid's ``inlineEdges`` edges, those of its most
 * important nodes. The rest go to ``level/x/y.edges.ggtile`` (magic "GGTE":
 * u32 version, u32 edgeCount, u32 edgeOwner[m], u32 edgeOther[m]), which a
 * viewer loads only once it has zoomed well inside the tile. Without the split
 * the coarse tiles, whose nodes are the hubs, would carry most of the graph's
 * edges into the very first view.
 */

const MAGIC = 0x4c544747; // "GGTL" read as a little-endian u32
export const GGTILE_VERSION = 1;

export const TILE_FLAG_RADII = 1;
export const TILE_FLAG_COLORS = 2;
export const TILE_FLAG_CATEGORIES = 4;
export const TILE_FLAG_LABELS = 8;
const HEADER_BYTES = 20;

function align4(value: number): number {
  return (value + 3) & ~3;
}

export interface GraphTile {
  nodeCount: number;
  ids: Uint32Array;
  positions: Float32Array;
  lodRank: Uint32Array;
  radii?: Float32Array;
  colors?: Uint8Array | Uint8ClampedArray;
  categories?: Uint16Array;
  labelAt?: (index: number) => string | null;
  edgeCount: number;
  edgeOwner: Uint32Array;
  edgeOther: Uint32Array;
}

export interface EncodableTile extends Omit<GraphTile, "labelAt"> {
  labels?: ReadonlyArray<string | null>;
}

export function encodeTile(tile: EncodableTile): Uint8Array {
  const n = tile.nodeCount;
  const m = tile.edgeCount;
  check("ids", tile.ids.length, n);
  check("positions", tile.positions.length, n * 2);
  check("lodRank", tile.lodRank.length, n);
  check("edgeOwner", tile.edgeOwner.length, m);
  check("edgeOther", tile.edgeOther.length, m);
  if (tile.radii) check("radii", tile.radii.length, n);
  if (tile.colors) check("colors", tile.colors.length, n * 4);
  if (tile.categories) check("categories", tile.categories.length, n);
  if (tile.labels) check("labels", tile.labels.length, n);
  const encoder = new TextEncoder();
  const labels = tile.labels?.map((label) => encoder.encode(label ?? ""));
  const labelBytes = labels?.reduce((total, bytes) => total + bytes.length, 0) ?? 0;

  let flags = 0;
  let size = HEADER_BYTES + n * 16 + m * 8;
  if (tile.radii) {
    flags |= TILE_FLAG_RADII;
    size += n * 4;
  }
  if (tile.colors) {
    flags |= TILE_FLAG_COLORS;
    size += n * 4;
  }
  if (tile.categories) {
    flags |= TILE_FLAG_CATEGORIES;
    size += align4(n * 2);
  }
  if (labels) {
    flags |= TILE_FLAG_LABELS;
    size += (n + 1) * 4 + align4(labelBytes);
  }
  const buffer = new ArrayBuffer(size);
  const header = new DataView(buffer);
  header.setUint32(0, MAGIC, true);
  header.setUint32(4, GGTILE_VERSION, true);
  header.setUint32(8, n, true);
  header.setUint32(12, m, true);
  header.setUint32(16, flags, true);
  let offset = HEADER_BYTES;
  const column = <T extends Column>(Make: ColumnConstructor<T>, length: number): T => {
    const view = new Make(buffer, offset, length);
    offset += align4(view.byteLength);
    return view;
  };
  column(Uint32Array, n).set(tile.ids);
  column(Float32Array, n * 2).set(tile.positions);
  column(Uint32Array, n).set(tile.lodRank);
  if (tile.radii) column(Float32Array, n).set(tile.radii);
  if (tile.colors) column(Uint8Array, n * 4).set(tile.colors);
  if (tile.categories) column(Uint16Array, n).set(tile.categories);
  column(Uint32Array, m).set(tile.edgeOwner);
  column(Uint32Array, m).set(tile.edgeOther);
  if (labels) {
    const offsets = column(Uint32Array, n + 1);
    for (let index = 0; index < n; index += 1) {
      offsets[index + 1] = offsets[index] + labels[index].length;
    }
    const bytes = column(Uint8Array, labelBytes);
    let cursor = 0;
    for (const label of labels) {
      bytes.set(label, cursor);
      cursor += label.length;
    }
  }
  return new Uint8Array(buffer);
}

type Column = Uint8Array | Uint8ClampedArray | Uint16Array | Uint32Array | Float32Array;

interface ColumnConstructor<T extends Column> {
  new (buffer: ArrayBufferLike, byteOffset: number, length: number): T;
  readonly BYTES_PER_ELEMENT: number;
}

function check(name: string, actual: number, expected: number): void {
  if (actual !== expected) {
    throw new RangeError(`${name} has ${actual} values, expected ${expected}.`);
  }
}

/** Decode a ``.ggtile`` buffer into views over it. Throws on a malformed or
 *  truncated tile rather than returning part of one. */
export function decodeTile(source: ArrayBuffer | Uint8Array): GraphTile {
  const bytes = source instanceof Uint8Array ? source : new Uint8Array(source);
  const aligned = bytes.byteOffset % 4 === 0 ? bytes : new Uint8Array(bytes);
  const buffer = aligned.buffer;
  const base = aligned.byteOffset;
  const end = base + aligned.byteLength;
  if (aligned.byteLength < HEADER_BYTES) {
    throw new RangeError("Not a .ggtile file: shorter than its header.");
  }
  const header = new DataView(buffer, base, HEADER_BYTES);
  if (header.getUint32(0, true) !== MAGIC) {
    throw new RangeError("Not a .ggtile file: bad magic number.");
  }
  const version = header.getUint32(4, true);
  if (version !== GGTILE_VERSION) {
    throw new RangeError(`Unsupported .ggtile version ${version}.`);
  }
  const n = header.getUint32(8, true);
  const m = header.getUint32(12, true);
  const flags = header.getUint32(16, true);
  let offset = base + HEADER_BYTES;
  const take = <T extends Column>(Make: ColumnConstructor<T>, length: number): T => {
    const byteLength = length * Make.BYTES_PER_ELEMENT;
    if (offset + byteLength > end) throw new RangeError(".ggtile file is truncated.");
    const view = new Make(buffer, offset, length);
    offset += align4(byteLength);
    return view;
  };
  const ids = take(Uint32Array, n);
  const positions = take(Float32Array, n * 2);
  const lodRank = take(Uint32Array, n);
  const radii = flags & TILE_FLAG_RADII ? take(Float32Array, n) : undefined;
  const colors = flags & TILE_FLAG_COLORS ? take(Uint8ClampedArray, n * 4) : undefined;
  const categories = flags & TILE_FLAG_CATEGORIES ? take(Uint16Array, n) : undefined;
  const edgeOwner = take(Uint32Array, m);
  const edgeOther = take(Uint32Array, m);
  for (let edge = 0; edge < m; edge += 1) {
    if (edgeOwner[edge] >= n) {
      throw new RangeError(`.ggtile edge owner ${edgeOwner[edge]} is outside ${n} nodes.`);
    }
  }
  let labelAt: GraphTile["labelAt"];
  if (flags & TILE_FLAG_LABELS) {
    const labelOffsets = take(Uint32Array, n + 1);
    for (let index = 0; index < n; index += 1) {
      if (labelOffsets[index + 1] < labelOffsets[index]) {
        throw new RangeError(".ggtile label offsets go backwards.");
      }
    }
    const labelBytes = take(Uint8Array, labelOffsets[n]);
    const decoder = new TextDecoder();
    labelAt = (index: number) => {
      const start = labelOffsets[index];
      const stop = labelOffsets[index + 1];
      if (stop <= start) return null;
      return decoder.decode(labelBytes.subarray(start, stop));
    };
  }
  return {
    nodeCount: n,
    ids,
    positions,
    lodRank,
    radii,
    colors,
    categories,
    labelAt,
    edgeCount: m,
    edgeOwner,
    edgeOther,
  };
}

const EDGE_MAGIC = 0x45544747; // "GGTE"

export interface TileEdges {
  edgeCount: number;
  edgeOwner: Uint32Array;
  edgeOther: Uint32Array;
}

export function encodeTileEdges(edges: TileEdges): Uint8Array {
  check("edgeOwner", edges.edgeOwner.length, edges.edgeCount);
  check("edgeOther", edges.edgeOther.length, edges.edgeCount);
  const buffer = new ArrayBuffer(12 + edges.edgeCount * 8);
  const header = new DataView(buffer);
  header.setUint32(0, EDGE_MAGIC, true);
  header.setUint32(4, GGTILE_VERSION, true);
  header.setUint32(8, edges.edgeCount, true);
  new Uint32Array(buffer, 12, edges.edgeCount).set(edges.edgeOwner);
  new Uint32Array(buffer, 12 + edges.edgeCount * 4, edges.edgeCount).set(edges.edgeOther);
  return new Uint8Array(buffer);
}

/** Decode a tile's overflow edges. ``nodeCount`` is the tile's, to check
 *  every owner against. */
export function decodeTileEdges(source: ArrayBuffer | Uint8Array, nodeCount: number): TileEdges {
  const bytes = source instanceof Uint8Array ? source : new Uint8Array(source);
  const aligned = bytes.byteOffset % 4 === 0 ? bytes : new Uint8Array(bytes);
  if (aligned.byteLength < 12) throw new RangeError("Not a tile edge file: shorter than its header.");
  const header = new DataView(aligned.buffer, aligned.byteOffset, 12);
  if (header.getUint32(0, true) !== EDGE_MAGIC) throw new RangeError("Not a tile edge file: bad magic number.");
  const version = header.getUint32(4, true);
  if (version !== GGTILE_VERSION) throw new RangeError(`Unsupported tile edge file version ${version}.`);
  const m = header.getUint32(8, true);
  if (aligned.byteLength < 12 + m * 8) throw new RangeError("Tile edge file is truncated.");
  const edgeOwner = new Uint32Array(aligned.buffer, aligned.byteOffset + 12, m);
  const edgeOther = new Uint32Array(aligned.buffer, aligned.byteOffset + 12 + m * 4, m);
  for (let edge = 0; edge < m; edge += 1) {
    if (edgeOwner[edge] >= nodeCount) {
      throw new RangeError(`Tile edge owner ${edgeOwner[edge]} is outside ${nodeCount} nodes.`);
    }
  }
  return { edgeCount: m, edgeOwner, edgeOther };
}

/** A tile with its overflow edges merged in, still in ascending owner order. */
export function withTileEdges(tile: GraphTile, more: TileEdges): GraphTile {
  const total = tile.edgeCount + more.edgeCount;
  const edgeOwner = new Uint32Array(total);
  const edgeOther = new Uint32Array(total);
  let a = 0;
  let b = 0;
  for (let out = 0; out < total; out += 1) {
    const takeInline =
      b >= more.edgeCount || (a < tile.edgeCount && tile.edgeOwner[a] <= more.edgeOwner[b]);
    if (takeInline) {
      edgeOwner[out] = tile.edgeOwner[a];
      edgeOther[out] = tile.edgeOther[a];
      a += 1;
    } else {
      edgeOwner[out] = more.edgeOwner[b];
      edgeOther[out] = more.edgeOther[b];
      b += 1;
    }
  }
  return { ...tile, edgeCount: total, edgeOwner, edgeOther };
}
