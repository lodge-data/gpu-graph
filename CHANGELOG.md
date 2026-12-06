# Changelog

All notable changes to this package are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/). Until 1.0, a minor version may
change the API.

## Unreleased

### Added

- Static tile pyramids: `buildTilePyramid`, the `.ggtile` format, and
  `loadTiledWindowSource` and `createTiledWindowSource`, which stream a
  pyramid from any static host. Without `ids`, `buildTilePyramid` numbers
  nodes by index.
- The `gpu-graph-tiles` command, which cuts a `.ggraph` into a pyramid. Its
  `--gzip` flag writes gzipped `.gz` tile files and records
  `"encoding": "gzip"` in the manifest. The tiled loader inflates them in the
  browser.
- `writeTilePyramid(pyramid, dir, { gzip })` from the new Node-only entry
  point `@lodge-labs/gpu-graph/node`, returning per-level stats.
- An optional `home` box in the tile manifest, set with `buildTilePyramid`'s
  `home` option. The tiled source's `extent()` returns it, so a viewer opens
  on it.
- `GpuGraph.fitBounds(bounds, { padding, insets })` frames a box in the part
  of the canvas that UI does not cover. `fitViewState` takes the same
  `padding` and `insets` options.
- Overlays with `GpuGraph.setOverlay`: paths, points and labeled points drawn
  in layout coordinates over whatever window is loaded.
- `LABEL_TEXT_PROPS`, the text settings shared by every label layer.

### Fixed

- A `setView` call is no longer undone by the automatic first fit, whether it
  came before the graph's extent arrived or while the canvas had no size yet.
  `fit()`, `fitBounds()` and `setView()` now share one pending fit, applied
  once at the canvas's real size.
- `.ggtile` decoding now refuses edges whose owners are out of order, which
  would otherwise drop edges silently.

### Changed

- The npm description and keywords, and the README's opening line, now name
  the category (graph visualization, network visualization) that people search
  for.

## 0.1.0

First public release.

### Added

- `GpuGraph`, a WebGL renderer on deck.gl that draws nodes, edges, arrowheads
  and decluttered labels from typed-array columns, with pan, zoom, hover and
  click.
- Viewport streaming through the `GraphWindowSource` interface: requests the
  most important nodes inside the visible area up to a node and edge budget,
  with tile quantization, an 80 ms debounce, abort of superseded requests and
  a tile cache.
- `createInMemoryWindowSource` for graphs held in the browser.
- The `.ggraph` binary format with `encodeGraph` and a zero-copy,
  bounds-checked `decodeGraph`.
- A multilevel force layout, `layoutGraph` from `@lodge-labs/gpu-graph/layout`,
  and the `gpu-graph-layout` command that turns CSV edge lists into `.ggraph`
  files.
- `syntheticGraph` for clustered test graphs of any size.
- A demo page and a browser benchmark for 100K and 1M node graphs.
