# Changelog

All notable changes to `@zakkster/lite-charts-gl` are documented in this file.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and
this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0-alpha.1] - 2026-07

### Fixed

- **`setCapacity` grow-after-wrap bug.** When called on a chart whose ring
  had already wrapped, growing capacity would leave `ringWrapped: true` and
  cause the next `appendPoints` to claim the FULL new capacity as live
  data — including uninitialized Float32Array zeros between the old data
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
  formatting. DOM label pool cycles nodes via `display: none` — no per-refresh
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
- **Decimation.** `decimateLTTB(inXY, inCount, targetCount, outXY)` — 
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
  `computeDomainInto`, `parseColorInto` — the low-level toolkit used to build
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
- `decimateLTTB` folds the whole ring on every append (O(N)). For 10k+ 
  points/batch at 60Hz a running min/max approximation is planned.
- Single series per chart. Multi-series stacking arrives in v0.2.
