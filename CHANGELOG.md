# Changelog

All notable changes to `@zakkster/lite-charts-gl` are documented in this file.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and
this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- **Line and scatter upload only what was appended.** A draw after
  `appendPoints` used to send the whole live ring; it now sends the points
  appended since the last upload, in two ranges when they wrap. One point into
  a full 4,096-point ring sends 8 bytes; it was 32,768. Mount, a `config.data`
  change, `setCapacity`, `clearPoints`, a buffer growth, and a full ring or
  more of waiting points still upload the whole live range. The partial upload
  does not change how the exported `createStreamingBuffer` uploads. These are
  bytes sent, counted against the mock GL context; frame time was not measured.
- **`appendPoints` ignores an array-like with a negative `length`.** On a first
  append it used to switch the chart to streaming mode and schedule a draw.
- **`background` is parsed once, when the chart is created**, in all three
  charts. It was parsed on every draw. Transient bytes per draw (Node 26.8.2,
  mock GL): line 464 -> 64, scatter 496 -> 64, heatmap 496 -> 64; the
  remaining 64 are the rAF closure, which a chart without a background
  allocates too.

### Fixed

- **Capacity limits in `setCapacity` and `ensureCapacity`.** On a mounted chart,
  `setCapacity` hung for 2^29 + 1 to 2^31 - 1 points. From 2^31 up the value
  first wrapped to 32 bits, so it gave a wrong ring (2**32 + 10 gave a ring of
  10) or hung too (1e10). It now throws a `RangeError` above 2^29 points, before
  and after mount. `config.data` over 2^29 points hung `mount()`; it now throws
  too. `createStreamingBuffer`'s `ensureCapacity` throws a `RangeError` above
  2^30 floats. A very large negative `n` now gives 4, like any other negative.
  2^29 points is 4 GiB in memory and again in GL; that size was never tested.

### Tests

- 118 -> 142: `test/ring-upload.test.js` compares a mock GL buffer that really
  stores its floats with the chart's ring after every drawn frame (seeded
  fuzz, line and scatter), pins the exact byte ranges, and pins every other
  recorded GL call to the c684f09 / d35c01b2 build by hash. All 118 earlier
  tests pass unmodified.
- Torture T6 now gates append + draw and redraw for scatter as well as line,
  and fails unless the append + draw window uploads exactly the floats appended,
  and redraw none.
- 142 -> 175: `test/background.test.js` checks that no draw parses the
  background and that `clearColor` gets the same values;
  `test/capacity-limit.test.js` checks the capacity limits.
- Torture T6 also gates heatmap redraw.

## [0.1.0] - 2026-09

First publishable release: the alpha surface, gated. No feature work -- this
release is the torture harness, a truth pass over every version string, one
proven leak fix, a demo refresh, and blueprint docs.

### Added

- **`VERSION` const**, exported and string-compared to `package.json` by the
  test suite (the release step-4 gate).
- **Torture harness** (`npm run torture` -> prints exactly `ok`), modeled on
  the lite-charts tiers: T0 metamorphic laws (domain fold, scale round-trips,
  tick laws, LTTB invariants incl. an all-finite sweep, pan/zoom/brush math
  through the public pipeline), T6 zero-alloc gates (both lite-gc-profiler
  channels per body: retained bytes/call == 0 AND
  `{maxMajor: 0, maxPauseMs: 4, maxArrayBuffersGrowth: 0}` across
  `appendPoints` line + scatter, `decimateLTTB`, append+draw, redraw, and
  hover/pan/wheel pointer storms, with structural pins on the ring's
  buffer identity), T7 lifecycle soak (4096 mount/unmount + attach/detach
  cycles over all three chart types x both mount styles; witnesses:
  lite-leak tracker to 0, signal-graph delta 0 per cycle, listener census 0,
  per-cycle GL resource ledger, WeakRef census on sampled contexts), and
  T9 negative controls. Whole-process control:
  `CHARTS_GL_TORTURE_BREAK=1 npm run torture` must exit non-zero.
- **`ROADMAP.md`** (shipped in `files[]`): v0.2 candidates and the deliberate
  1.0.0 decision gate on rewriting the render core over lite-gl 2.x sinks
  versus formally retiring the companion brief.
- Demo: new scene `05 - Stress` (100k/250k/500k/1M selector, a 1/2/4 px
  point-size toggle that exposes the quad fill-rate curve, continuous
  redraw loop, masked fps / frame-time / p95 readout measured in-browser
  with real GPU paint; 1px default -- fill cost scales with
  `(size x dpr)^2` and the instanced-quad path is fill-rate-bound at 1M),
  zero-dep `demo/serve.js` root server + `.claude/launch.json`, and a
  `#profile` hash flag arming `@zakkster/lite-layout-profiler` as a
  dev-only forced-reflow audit.

### Changed

- **`@zakkster/lite-signal` peer floor `>=1.0.0` -> `>=1.5.0`.** `unmount()`
  now calls `dispose(api)` (universal since lite-signal 1.1.0); the floor is
  set at the line the suite and harness actually test against.
- **`npm test` script** to the suite's glob form
  (`node --expose-gc --test --test-reporter=spec test/*.test.js`); adds
  `torture` and `verify` scripts; drops the redundant `test:gc`.
- **Truth pass.** `llms.txt` header no longer claims `v1.0.0` against an
  alpha package.json; the ChartsGL.js sibling note now says lite-charts
  v1.16.0 (was v1.4.0, nine minors stale); the demo header tag reads
  `VERSION` from the module instead of hardcoding a string.
- **Dangling `types` references removed** from package.json (`types`,
  `exports["."].types`, `files[]` entry for `ChartsGL.d.ts`): no `.d.ts`
  exists in 0.1.0 and a pointer to a nonexistent file is a lie. Types are
  1.0.0-lane work (see ROADMAP.md).
- Demo importmap pinned to exact jsdelivr raw-ESM versions
  (`lite-signal@1.5.0`, `lite-chartforge@1.0.0` + `/vendor`,
  `lite-ease@1.1.0`); the chartforge scene now actually calls
  `createSequentialRamp` + `toHexArray` (previously it imported chartforge
  and silently ran hand-rolled OKLCh math instead) and fails CLOSED with a
  visible badge when the pinned import is unavailable; frame-loop readouts
  cache their DOM refs and are masked to ~10Hz per demo law.
- README rewritten on the LiteSepforge blueprint spine; ASCII scrub across
  README and CHANGELOG (arrows, em dashes, (c)).

### Fixed

- **Signal-node leak on every chart lifecycle.** lite-signal reclaims a
  node only on explicit `dispose()`, never via GC -- and `unmount()`
  disposed the three effects but not the handle's four signals (`view`,
  `domainVersion`, `brush`, `hover`), permanently retaining 4 registry
  nodes per create/unmount cycle (unbounded growth in long-running apps,
  ending in lite-signal's `CapacityError`). `unmount()` now disposes all
  four on all three chart types; T7 proves graph delta 0 across 4096
  cycles. Behavior note: reading a handle signal after `unmount()` now
  surfaces a stale handle (`undefined`) instead of the last value.
- `npm test` was unrunnable on Node 26 (`node --test test/` resolves the
  directory as a module and dies with `ERR_MODULE_NOT_FOUND`); the glob
  form fixes it.

### Tests

- 117 -> 118 (`VERSION` sync gate). The mock WebGL2 context and DOM shims
  moved to `test/mock-gl.mjs`, shared with the torture harness, and gained
  a `quiet` mode (no call recording inside zero-alloc windows) plus a
  create/delete resource ledger for the soak tier. All 117 pre-existing
  tests pass unmodified.

## [0.1.0-alpha.1] - 2026-07

### Fixed

- **`setCapacity` grow-after-wrap bug.** When called on a chart whose ring
  had already wrapped, growing capacity would leave `ringWrapped: true` and
  cause the next `appendPoints` to claim the FULL new capacity as live
  data -- including uninitialized Float32Array zeros between the old data
  and the buffer end. That folded (0, 0) into the domain and rendered a
  diagonal line from the real data down to origin. Fix: `setCapacity` now
  always repacks live data to chronological order at positions `[0, N)`
  before adjusting `ringHead` / `ringWrapped`, whether growing or shrinking.
  Domain is re-folded and `domainVersion` bumped so the axes overlay
  refreshes. Applied to both line and scatter charts.

### Tests

- Five new regression tests around `setCapacity` mid-stream behavior:
  grow-after-wrap does not inflate `pointCount` or drag domain to zero;
  grow repacks live data to `[0, N)` chronologically; shrink keeps newest
  points; same-capacity call is a no-op; scatter grow-after-wrap correctly
  excludes phantom zeros from the domain fold.

## [0.1.0-alpha.0] - 2026-07

First alpha release. Sibling WebGL2 companion to `@zakkster/lite-charts` for the
100k-1M point range where Canvas2D falls off a cliff. API surface intentionally
mirrors lite-charts's config shape so users swap `createLineChart` for
`createLineChartGL` (etc.) as an in-place upgrade.

### Added

- **Series renderers.** `createLineChartGL`, `createScatterChartGL`,
  `createHeatmapChartGL`. Config shape matches lite-charts (data / signals /
  `{xs, ys}` SoA). GPU projects data-space to clip-space in the vertex shader
  from four scalar uniforms; no per-vertex CPU math.
- **Instanced draws.** Scatter uses instanced quads with per-point shape
  (`'circle' | 'square' | 'diamond'`) carved in the fragment shader. Heatmap
  uses instanced cells with a 1D palette texture (implemented as `Nx1`
  `TEXTURE_2D` with `LINEAR` filter). N points/cells = 1 draw call.
- **Axes overlay.** `attachAxes(chart, opts?)` overlays absolutely-positioned
  tick + label divs. `linearTicks` (inline zero-alloc tick generator), 
  `formatTickNumber` (k/M/G suffix), `createLinearScale` (shape-compatible with
  lite-charts's `Scale`), custom `formatX` / `formatY` for i18n or currency
  formatting. DOM label pool cycles nodes via `display: none` -- no per-refresh
  `appendChild`/`removeChild`.
- **Interactions.** `attachInteractions(chart, opts?)` wires pan (pointer
  drag), zoom (wheel, anchored on cursor data position), brush (drag with
  modifier, emits `{xMin, yMin, xMax, yMax, committed}`), hover (nearest-point
  hit-test, emits `{x, y, dataIndex}`). Handlers use `setPointerCapture`, are
  rAF-coalesced, and clean up cleanly on `detach()`.
- **Streaming.** Line + scatter charts expose `setCapacity(n)`, 
  `appendPoints(xy)`, `clearPoints()`. Ring-buffer semantics: fixed capacity,
  wraps when full (oldest points overwritten). Line chart's `LINE_STRIP` renders
  as two segments when the ring has wrapped so there's no diagonal jump across
  the plot. First `appendPoints` call switches off the reactive `data` path
  (streaming mode is sticky).
- **Decimation.** `decimateLTTB(inXY, inCount, targetCount, outXY)` -- 
  Largest Triangle Three Buckets downsampling. Preserves visual peaks. 
  Zero-alloc; writes into caller-owned buffer. Users decimate before appending;
  chart cores never decimate implicitly.
- **Reactive change notification.** Every chart exposes `chart.activeDomain` 
  (read-only `Float32Array(4)` view) and `chart.domainVersion` (monotonic counter
  signal). `attachAxes` subscribes to `domainVersion`; consumers can too.
- **Palette utilities.** `paletteFromGradient(startRgba, endRgba)` builds a 256-
  stop RGBA Uint8Array. `createPaletteTexture(gl, rgba)` uploads any RGBA
  Uint8Array as a texture. Compose with `@zakkster/lite-color-engine` or 
  `@zakkster/lite-hueforge` for perceptually-uniform palettes.
- **Primitives.** `HAS_WEBGL2` feature detection, `compileShader`, 
  `compileProgram`, `cacheUniformLocations`, `createStreamingBuffer`, 
  `computeDomainInto`, `parseColorInto` -- the low-level toolkit used to build
  the series renderers, exposed for downstream renderer authors.
- **Mobile gesture handling.** `attachInteractions` sets `touch-action: none`
  on the canvas when any gesture is enabled, restores the original value on
  detach.
- **Multi-touch safety.** Interaction state machine locks to the first pointer
  that engages; secondary touches during a drag are ignored. Prevents anchor
  teleporting on phones and touch-laptops.
- **Event-lifetime safety.** Pointer coordinates extracted synchronously into
  a persistent Float64Array scratch; no DOM `PointerEvent` references held
  across the rAF boundary.
- **Peer dependency.** `@zakkster/lite-signal >=1.0.0`. Optional peers documented
  for composition: `@zakkster/lite-axis` (advanced tick generators), 
  `@zakkster/lite-color-engine` / `@zakkster/lite-hueforge` (palettes), 
  `@zakkster/lite-aabb` / `@zakkster/lite-bvh` (custom hit-testing), 
  `@zakkster/lite-throttle` (custom coalescers), `@zakkster/lite-stream` / 
  `@zakkster/lite-await` (streaming data sources).

### Alpha caveats

- No `.d.ts` shipped yet (alpha; types come with v1.0.0).
- Heatmap does not yet support live-updating values (v0.1 uses `STATIC_DRAW`).
  For real-time heatmap streams, use `chart.setPalette` / `chart.setValueRange`
  or recreate the chart.
- `appendPoints` re-folds the whole ring domain on every append (O(N)). For 10k+ 
  points/batch at 60Hz a running min/max approximation is planned.
- Single series per chart. Multi-series stacking arrives in v0.2.
