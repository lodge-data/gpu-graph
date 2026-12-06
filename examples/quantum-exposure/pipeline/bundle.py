# /// script
# requires-python = ">=3.11"
# ///
"""Assemble the downloadable dataset: data files, README, license, checksums.

    uv run bundle.py --build ../data/build

Writes <build>/dataset/ with packages.csv.gz and dependencies.csv.gz (from
build.py), quantum-exposure.ggraph (from layout.ts), seeds.json, stats.json,
README.md, LICENSE.md and SHA256SUMS.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import shutil
from pathlib import Path

HERE = Path(__file__).parent


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def readme(stats: dict, seeds: dict) -> str:
    npm = stats["by_ecosystem"]["npm"]
    pypi = stats["by_ecosystem"]["PyPI"]
    exposed = npm["exposed"] + pypi["exposed"]
    seed_lines = "\n".join(
        f"| {'npm' if s['system'] == 'NPM' else 'PyPI'} | `{s['name']}` | {s['primitives']} |"
        for s in seeds["seeds"]
    )

    def distance_rows(eco: dict) -> str:
        rows = []
        tail = 0
        for key, count in eco["by_distance"].items():
            hops = int(key)
            if hops <= 6:
                rows.append(f"| {hops} | {count:,} |")
            else:
                tail += count
        if tail:
            rows.append(f"| 7 or more | {tail:,} |")
        return "\n".join(rows)

    return f"""# Quantum-exposure graph of npm and PyPI

Which open-source packages sit on top of public-key cryptography that a large
quantum computer could break? This dataset answers that for every npm and PyPI
package in the deps.dev snapshot of {stats['snapshot']}: how many dependency
hops separate it from a library that implements RSA or elliptic-curve
cryptography, and through which packages.

It measures **exposure, not vulnerability**. A package that depends on one of
these libraries may never call its RSA or elliptic-curve code, and no package
here is broken today. Exposure means: when RSA and elliptic curves have to be
replaced, this package's dependency tree is one of the places to look.

Made by [Lodge](https://lodgelabs.ai?utm_source=dataset&utm_medium=readme&utm_campaign=quantum-graph)
with [gpu-graph](https://github.com/lodge-data/gpu-graph).

## Numbers

| | npm | PyPI |
| --- | --- | --- |
| Packages in the snapshot | {npm['packages']:,} | {pypi['packages']:,} |
| Exposed (a path to a seed exists) | {npm['exposed']:,} | {pypi['exposed']:,} |
| Drawn in the graph | {npm['drawn']:,} | {pypi['drawn']:,} |
| Drawn and exposed | {npm['drawn_exposed']:,} | {pypi['drawn_exposed']:,} |

{exposed:,} of {stats['packages']:,} packages are exposed. The drawn graph has
{stats['drawn_nodes']:,} packages and {stats['drawn_edges']:,} dependency edges.
The full dataset has {stats['dependency_edges']:,} edges.

Packages by hops to the nearest seed:

| Hops | npm |
| --- | --- |
{distance_rows(npm)}

| Hops | PyPI |
| --- | --- |
{distance_rows(pypi)}

## Files

| File | |
| --- | --- |
| `packages.csv.gz` | One row per package, described below. |
| `dependencies.csv.gz` | `package_id,depends_on_id`: one declared runtime dependency per row. |
| `quantum-exposure.ggraph` | The drawn graph with its precomputed layout, for [gpu-graph](https://github.com/lodge-data/gpu-graph). Each node's id is its `id` in `packages.csv.gz`. |
| `seeds.json` | The seed packages and why each is one. |
| `stats.json` | The numbers above, machine readable. |
| `SHA256SUMS` | Checksums. |

`packages.csv.gz` columns:

| Column | |
| --- | --- |
| `id` | Row id, used by `dependencies.csv.gz`. |
| `ecosystem` | `npm` or `PyPI`. |
| `name` | Package name. PyPI names are normalized (PEP 503). |
| `version` | The version the dependencies were read from: the newest stable release. |
| `deprecated` | 1 if the registry marks that version deprecated. |
| `exposure_distance` | Fewest dependency hops to a seed. 0 for a seed, empty when no path exists. |
| `exposed_via` | The dependency the shortest path goes through. |
| `nearest_crypto_seed` | The seed at the end of that path. |
| `path_to_seed` | The whole path, `package > dependency > ... > seed`. |
| `direct_dependents` | Packages in this dataset that declare this one as a runtime dependency. |
| `drawn` | 1 if the package is in the drawn graph. |
| `description` | The registry description, cut to 200 characters. |

## Method

1. **Versions.** For each package, the newest stable release in deps.dev
   (`PackageVersions`), skipping pre-releases.
2. **Edges.** The runtime dependencies that version declares
   (`NPMRequirements`, `PyPIRequirements`). npm: `dependencies` and
   `optionalDependencies`, with aliases followed to the real package. Dev and
   peer dependencies are left out. PyPI: requirements without an
   `extra ==` marker, so optional extras do not count. Edges are
   package to package: a dependency counts whatever version range it asks for.
3. **Seeds.** {len(seeds['seeds'])} packages that implement or bind RSA,
   elliptic-curve (ECDSA, ECDH, EdDSA, X25519) or finite-field Diffie-Hellman
   cryptography, listed in `seeds.json` with a reason each.
4. **Distance.** A breadth-first walk from the seeds to their dependents.
   Among equally short paths, the walk follows the dependency with the most
   dependents, so a path runs through packages people know.
5. **Drawn subset.** Every package that at least one other package depends
   on, plus every package on the exposure path of one of those. Leaf packages
   that nothing depends on are in the CSV but not in the drawing.
6. **Layout.** gpu-graph's multilevel force layout, computed once ahead of
   time.

## What this does not see

- **Built-in crypto.** Node's `crypto` module, Python's `ssl` and `hashlib`,
  OpenSSL and the operating system's TLS stack are not packages. Most RSA and
  elliptic-curve use goes through them, so real exposure is larger than this
  graph. `jsonwebtoken` and `express`, for example, show no path here because
  they use Node's built-in crypto.
- **Which code is called.** The graph is at package level. `cryptography`
  ships symmetric ciphers and hashes as well as RSA and elliptic curves, and a
  package that depends on it may only use the former.
- **Resolved versions.** Edges come from declared dependencies of each
  package's newest release, not from lockfiles. An old version of a package
  can have a different tree.
- **Other ecosystems.** Only npm and PyPI.

## License

Source data: [Open Source Insights (deps.dev)](https://deps.dev), (c) Google
LLC, [CC-BY 4.0](https://creativecommons.org/licenses/by/4.0/). This derived
dataset is released by Lodge Labs, Inc. under CC-BY 4.0 too. Credit both when
you reuse it: "Data: Open Source Insights (deps.dev), Google LLC, CC-BY 4.0.
Exposure analysis: Lodge Labs, CC-BY 4.0." See `LICENSE.md`.

The pipeline that made it is MIT licensed:
[gpu-graph/examples/quantum-exposure](https://github.com/lodge-data/gpu-graph/tree/main/examples/quantum-exposure).
"""


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--build", type=Path, required=True)
    args = parser.parse_args()
    dataset = args.build / "dataset"
    stats = json.loads((args.build / "stats.json").read_text())
    seeds = json.loads((HERE / "seeds.json").read_text())
    for name in ("packages.csv.gz", "dependencies.csv.gz"):
        if not (dataset / name).exists():
            raise FileNotFoundError(f"{dataset / name} is missing; run build.py first")
    graph = args.build / "quantum-exposure.ggraph"
    if not graph.exists():
        raise FileNotFoundError(f"{graph} is missing; run layout.ts first")
    shutil.copyfile(graph, dataset / graph.name)
    shutil.copyfile(HERE / "seeds.json", dataset / "seeds.json")
    shutil.copyfile(args.build / "stats.json", dataset / "stats.json")
    shutil.copyfile(HERE.parent / "DATA_LICENSE.md", dataset / "LICENSE.md")
    (dataset / "README.md").write_text(readme(stats, seeds))
    sums = [
        f"{sha256(path)}  {path.name}"
        for path in sorted(dataset.iterdir())
        if path.is_file() and path.name != "SHA256SUMS"
    ]
    (dataset / "SHA256SUMS").write_text("\n".join(sums) + "\n")
    for line in sums:
        print(line)


if __name__ == "__main__":
    main()
