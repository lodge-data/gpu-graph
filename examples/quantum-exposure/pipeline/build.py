# /// script
# requires-python = ">=3.11"
# dependencies = [
#   "numpy>=2",
#   "pyarrow>=17",
# ]
# ///
"""Turn the deps.dev package graph into an exposure graph.

Reads nodes.parquet and edges.parquet from extract.py, then:

1. Marks the seed packages in seeds.json (distance 0).
2. Walks from the seeds to their dependents, breadth first, so every package
   gets the fewest dependency hops between it and a seed, the dependency it
   inherits that from ("via") and the seed at the end of the chain. Among
   equally short chains it follows the most depended-on package, so the path a
   reader sees runs through names they know.
3. Picks the packages to draw: every package with at least one dependent
   inside the npm/PyPI graph, plus every package on an exposure path of one of
   those. Packages nothing depends on and that reach no seed are leaves of the
   ecosystem and stay in the downloadable dataset only.
4. Writes the drawn graph as flat binary columns for layout.ts, and the full
   dataset as CSV for anyone to download.

Usage:

    uv run build.py --raw ../data/raw --out ../data/build
"""

from __future__ import annotations

import argparse
import csv
import gzip
import json
import sys
import time
from pathlib import Path

import numpy as np
import pyarrow.parquet as pq

UNREACHED = 255
SEEDS_PATH = Path(__file__).parent / "seeds.json"
SYSTEM_LABEL = {"NPM": "npm", "PYPI": "PyPI"}


def log(message: str) -> None:
    print(f"[{time.strftime('%H:%M:%S')}] {message}", file=sys.stderr, flush=True)


def load(raw: Path):
    nodes = pq.read_table(raw / "nodes.parquet")
    order = np.argsort(nodes["id"].to_numpy())
    ids = nodes["id"].to_numpy()[order]
    if not np.array_equal(ids, np.arange(len(ids))):
        raise ValueError("node ids are not dense 0..n-1")
    columns = {
        name: nodes[name].to_numpy(zero_copy_only=False)[order]
        for name in ("system", "name", "version", "deprecated", "description")
    }
    edges = pq.read_table(raw / "edges.parquet")
    src = edges["src"].to_numpy().astype(np.uint32)
    dst = edges["dst"].to_numpy().astype(np.uint32)
    return columns, src, dst


def csr(keys: np.ndarray, values: np.ndarray, n: int) -> tuple[np.ndarray, np.ndarray]:
    order = np.argsort(keys, kind="stable")
    counts = np.bincount(keys, minlength=n)
    offsets = np.zeros(n + 1, dtype=np.int64)
    np.cumsum(counts, out=offsets[1:])
    return offsets, values[order]


def neighbours(offsets: np.ndarray, targets: np.ndarray, frontier: np.ndarray):
    """All (from, to) pairs leaving the frontier, vectorized."""
    starts = offsets[frontier]
    counts = offsets[frontier + 1] - starts
    total = int(counts.sum())
    if total == 0:
        empty = np.empty(0, dtype=np.int64)
        return empty, empty
    origin = np.repeat(frontier, counts)
    base = np.repeat(starts - np.cumsum(counts) + counts, counts)
    positions = base + np.arange(total)
    return origin, targets[positions].astype(np.int64)


def exposure_bfs(n, src, dst, seeds, dependents):
    """Fewest hops from each package down its dependencies to a seed."""
    # Exposure flows from a dependency to its dependents: dst -> src.
    offsets, targets = csr(dst, src, n)
    distance = np.full(n, UNREACHED, dtype=np.uint8)
    via = np.full(n, -1, dtype=np.int64)
    seed_of = np.full(n, -1, dtype=np.int64)
    distance[seeds] = 0
    seed_of[seeds] = seeds
    frontier = np.asarray(seeds, dtype=np.int64)
    level = 0
    while frontier.size:
        level += 1
        if level >= UNREACHED:
            raise RuntimeError("exposure chain longer than 254 hops")
        origin, reached = neighbours(offsets, targets, frontier)
        fresh = distance[reached] == UNREACHED
        origin, reached = origin[fresh], reached[fresh]
        # Prefer the most depended-on parent for each newly reached package.
        order = np.lexsort((-dependents[origin], reached))
        origin, reached = origin[order], reached[order]
        reached, first = np.unique(reached, return_index=True)
        origin = origin[first]
        distance[reached] = level
        via[reached] = origin
        seed_of[reached] = seed_of[origin]
        if level <= 12 or reached.size == 0:
            log(f"  distance {level}: {reached.size:,} packages")
        frontier = reached
    return distance, via, seed_of


def resolve_seeds(columns, seeds_doc):
    index = {}
    for i, (system, name) in enumerate(zip(columns["system"], columns["name"])):
        index[(system, name)] = i
    found, missing = [], []
    for seed in seeds_doc["seeds"]:
        key = (seed["system"], seed["name"])
        if key in index:
            found.append(index[key])
        else:
            missing.append(f"{seed['system']}:{seed['name']}")
    return np.asarray(found, dtype=np.int64), missing


def select(n, src, dst, distance, via, dependents):
    """Packages that are depended on, plus the exposure chains of those."""
    keep = dependents > 0
    keep |= distance == 0
    # Close over exposure chains so every drawn package can show its path.
    frontier = np.flatnonzero(keep & (via >= 0))
    while frontier.size:
        parents = via[frontier]
        parents = parents[~keep[parents]]
        parents = np.unique(parents)
        keep[parents] = True
        frontier = parents[via[parents] >= 0]
    return keep


def path_names(i, via, label):
    chain = []
    while i >= 0:
        chain.append(label[i])
        i = via[i]
    return chain


def write_dataset(out: Path, columns, distance, via, seed_of, dependents, drawn, snapshot):
    n = len(distance)
    label = [f"{SYSTEM_LABEL[s]}:{name}" for s, name in zip(columns["system"], columns["name"])]
    with gzip.open(out / "packages.csv.gz", "wt", newline="", compresslevel=6) as handle:
        writer = csv.writer(handle)
        writer.writerow([
            "id", "ecosystem", "name", "version", "deprecated", "exposure_distance",
            "exposed_via", "nearest_crypto_seed", "path_to_seed", "direct_dependents",
            "drawn", "description",
        ])
        for i in range(n):
            exposed = distance[i] != UNREACHED
            writer.writerow([
                i,
                SYSTEM_LABEL[columns["system"][i]],
                columns["name"][i],
                columns["version"][i],
                int(bool(columns["deprecated"][i])),
                int(distance[i]) if exposed else "",
                label[via[i]] if via[i] >= 0 else "",
                label[seed_of[i]] if seed_of[i] >= 0 else "",
                " > ".join(path_names(i, via, label)) if exposed else "",
                int(dependents[i]),
                int(drawn[i]),
                columns["description"][i],
            ])
    log(f"wrote {out / 'packages.csv.gz'}")


def write_edges(out: Path, columns, src, dst):
    with gzip.open(out / "dependencies.csv.gz", "wt", newline="", compresslevel=6) as handle:
        writer = csv.writer(handle)
        writer.writerow(["package_id", "depends_on_id"])
        for chunk in range(0, src.size, 1_000_000):
            rows = np.stack([src[chunk:chunk + 1_000_000], dst[chunk:chunk + 1_000_000]], axis=1)
            writer.writerows(rows.tolist())
    log(f"wrote {out / 'dependencies.csv.gz'}")


def write_layout_inputs(out: Path, columns, src, dst, distance, via, seed_of, dependents, keep):
    """Flat little-endian columns for layout.ts, indexed by drawn-node index."""
    drawn = np.flatnonzero(keep)
    remap = np.full(keep.size, -1, dtype=np.int64)
    remap[drawn] = np.arange(drawn.size)
    edge_keep = keep[src] & keep[dst]
    edges = np.stack([remap[src[edge_keep]], remap[dst[edge_keep]]], axis=1).astype(np.uint32)
    layout = out / "layout-input"
    layout.mkdir(parents=True, exist_ok=True)
    edges.tofile(layout / "edges.u32")
    drawn.astype(np.uint32).tofile(layout / "package_ids.u32")
    distance[drawn].tofile(layout / "distance.u8")
    np.where(via[drawn] >= 0, remap[np.maximum(via[drawn], 0)], -1).astype(np.int32).tofile(layout / "via.i32")
    np.where(seed_of[drawn] >= 0, remap[np.maximum(seed_of[drawn], 0)], -1).astype(np.int32).tofile(layout / "seed.i32")
    dependents[drawn].astype(np.uint32).tofile(layout / "dependents.u32")
    np.asarray([0 if s == "NPM" else 1 for s in columns["system"][drawn]], dtype=np.uint8).tofile(layout / "ecosystem.u8")
    with open(layout / "names.txt", "w") as handle:
        for i in drawn:
            name = columns["name"][i]
            if "\n" in name:
                raise ValueError(f"package name with a newline: {name!r}")
            handle.write(name + "\n")
    with open(layout / "versions.txt", "w") as handle:
        for i in drawn:
            handle.write(columns["version"][i].replace("\n", " ") + "\n")
    with open(layout / "descriptions.txt", "w") as handle:
        for i in drawn:
            handle.write(" ".join(columns["description"][i].split()) + "\n")
    log(f"layout input: {drawn.size:,} nodes, {edges.shape[0]:,} edges -> {layout}")
    return drawn.size, int(edges.shape[0])


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--raw", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)

    log("loading")
    columns, src, dst = load(args.raw)
    n = len(columns["name"])
    snapshot = (args.raw / "SNAPSHOT").read_text().strip()
    log(f"{n:,} packages, {src.size:,} dependency edges, snapshot {snapshot}")
    dependents = np.bincount(dst, minlength=n).astype(np.int64)

    seeds_doc = json.loads(SEEDS_PATH.read_text())
    seeds, missing = resolve_seeds(columns, seeds_doc)
    if missing:
        log(f"seeds not in the snapshot: {', '.join(missing)}")
    log(f"{seeds.size} seeds")

    distance, via, seed_of = exposure_bfs(n, src.astype(np.int64), dst.astype(np.int64), seeds, dependents)
    keep = select(n, src, dst, distance, via, dependents)
    drawn_nodes, drawn_edges = write_layout_inputs(
        args.out, columns, src.astype(np.int64), dst.astype(np.int64),
        distance, via, seed_of, dependents, keep,
    )

    # Whole-graph columns, for app_data.py's search index.
    full = args.out / "full"
    full.mkdir(parents=True, exist_ok=True)
    distance.tofile(full / "distance.u8")
    via.astype(np.int64).tofile(full / "via.i64")
    dependents.astype(np.int64).tofile(full / "dependents.i64")
    np.where(keep, np.cumsum(keep) - 1, -1).astype(np.int64).tofile(full / "drawn_index.i64")

    dataset = args.out / "dataset"
    dataset.mkdir(parents=True, exist_ok=True)
    write_dataset(dataset, columns, distance, via, seed_of, dependents, keep, snapshot)
    write_edges(dataset, columns, src, dst)

    systems = columns["system"]
    stats = {"snapshot": snapshot, "packages": int(n), "dependency_edges": int(src.size),
             "drawn_nodes": drawn_nodes, "drawn_edges": drawn_edges,
             "seeds_found": int(seeds.size), "seeds_missing": missing, "by_ecosystem": {}}
    for system in ("NPM", "PYPI"):
        mask = systems == system
        exposed = mask & (distance != UNREACHED)
        stats["by_ecosystem"][SYSTEM_LABEL[system]] = {
            "packages": int(mask.sum()),
            "exposed": int(exposed.sum()),
            "drawn": int((mask & keep).sum()),
            "drawn_exposed": int((exposed & keep).sum()),
            "by_distance": {
                str(d): int((mask & (distance == d)).sum())
                for d in range(int(distance[exposed].max()) + 1 if exposed.any() else 0)
            },
        }
    (args.out / "stats.json").write_text(json.dumps(stats, indent=2) + "\n")
    log(json.dumps(stats, indent=2))


if __name__ == "__main__":
    main()
