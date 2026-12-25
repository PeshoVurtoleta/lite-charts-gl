# @zakkster/lite-charts-gl

> WebGL2 chart companion to `@zakkster/lite-charts` for the 100k-1M point range where Canvas2D falls off a cliff. GPU-projected line / scatter / heatmap series, ring-buffer streaming, zero-alloc LTTB decimation, pan/zoom/brush/hover -- single-file ESM, zero runtime dependencies beyond a `lite-signal` peer, and a torture gate that proves the zero-GC claims instead of asserting them.

[![npm version](https://img.shields.io/npm/v/@zakkster/lite-charts-gl.svg?style=for-the-badge&color=latest)](https://www.npmjs.com/package/@zakkster/lite-charts-gl)
[![sponsor](https://img.shields.io/badge/sponsor-PeshoVurtoleta-ea4aaa.svg?logo=github)](https://github.com/sponsors/PeshoVurtoleta)
![Zero-GC](https://img.shields.io/badge/Zero--GC-Engine-00C853?style=for-the-badge&logo=leaf&logoColor=white)
[![npm bundle size](https://img.shields.io/bundlephobia/minzip/@zakkster/lite-charts-gl?style=for-the-badge)](https://bundlephobia.com/result?p=@zakkster/lite-charts-gl)
[![npm downloads](https://img.shields.io/npm/dm/@zakkster/lite-charts-gl?style=for-the-badge&color=blue)](https://www.npmjs.com/package/@zakkster/lite-charts-gl)
[![npm total downloads](https://img.shields.io/npm/dt/@zakkster/lite-charts-gl?style=for-the-badge&color=blue)](https://www.npmjs.com/package/@zakkster/lite-charts-gl)
![Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)
[![license](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](./LICENSE.txt)

## The GPU escape hatch lite-charts was missing

`@zakkster/lite-charts` draws with Canvas2D and is the right tool up to a few
tens of thousands of points. Past that, per-point Canvas2D issue cost eats the
frame budget no matter how clean the JS is. This package is the same chart
model -- identical config shape, identical `chart.view` signal, identical
Scale duck-type -- with the render path moved to WebGL2: the vertex buffer
lives on the GPU, four scalar uniforms carry the data-space envelope, and the
vertex shader projects every point in parallel. You swap `createLineChart`
for `createLineChartGL` when you hit the ceiling; nothing else changes.

```bash
npm install @zakkster/lite-charts-gl @zakkster/lite-signal
```

```js
import { createLineChartGL, attachAxes, attachInteractions } from '@zakkster/lite-charts-gl';

const chart = createLineChartGL({
    data: { xs, ys },          // SoA Float32Arrays -- zero-copy
    width: 800, height: 400,
    color: '#34fdb0'
});
chart.mount(document.getElementById('host'));   // container or <canvas>
attachAxes(chart, { tickCount: 5 });
attachInteractions(chart);                       // pan + wheel zoom + hover
```

## Table of contents

- [Why this exists](#why-this-exists)
- [What you get](#what-you-get)
- [API reference](#api-reference)
- [Streaming](#streaming)
- [Composability with the ecosystem](#composability-with-the-ecosystem)
- [Zero-GC design notes](#zero-gc-design-notes)
- [Benchmarks](#benchmarks)
- [Design decisions worth knowing](#design-decisions-worth-knowing)
- [Testing](#testing)
- [What this is not](#what-this-is-not)
- [Ecosystem](#ecosystem)
- [License](#license)

## Why this exists

Real telemetry does not stop at 10k points. Scrubbing a day of sensor data,
plotting a 500k-sample capture, or streaming a live feed into a scrolling
window all land in the 100k-1M range, where the bottleneck stops being your
code and becomes the renderer. The usual answers are a heavyweight charting
framework or hand-rolled WebGL. This package is the third answer: the
lite-charts model you already use, on a GL render path small enough to audit
-- one file, one peer, every hot path gated for zero allocation.

## What you get

- **Three GL series**: `createLineChartGL` (LINE_STRIP), `createScatterChartGL`
  (instanced quads, circle/square/diamond carved in the fragment shader),
  `createHeatmapChartGL` (instanced cells sampling a 1D palette texture).
- **The lite-charts handle**: `mount` / `unmount` / `redraw`, reactive
  `view`, `brush`, `hover` signals, `domainVersion` for overlay re-renders.
- **Streaming**: a pre-allocated ring buffer behind `appendPoints`, wrap-aware
  drawing (two LINE_STRIP segments, no diagonal seam), `setCapacity`,
  `clearPoints`.
- **Decimation**: `decimateLTTB` -- O(N), zero-alloc, caller-owned buffers.
- **DOM axes**: `attachAxes` overlays pooled, absolutely-positioned labels;
  no per-refresh DOM churn.
- **Interactions**: `attachInteractions` wires pan, cursor-anchored wheel
  zoom, modifier brush, and hover hit-testing onto the chart's signals, with
  rAF-coalesced pointer handling and persistent scratch buffers.
- **Palette utilities**: `paletteFromGradient`, `createPaletteTexture`.
- **Primitives**: the shader/buffer layer (`compileShader`, `compileProgram`,
  `cacheUniformLocations`, `createStreamingBuffer`, `computeDomainInto`,
  `parseColorInto`, `linearTicks`, `formatTickNumber`, `createLinearScale`)
  is exported for advanced composition.

<details>
<summary>The chart handle, in full.</summary>

```
chart.canvas             HTMLCanvasElement
chart.gl                 WebGL2RenderingContext
chart.mount(target)      HTMLElement | HTMLCanvasElement -> chart (chainable)
chart.unmount()          teardown: effects, handle signals, GL resources
chart.redraw()           schedule a coalesced draw
chart.activeDomain       Float32Array(4) [xMin, yMin, xMax, yMax] (read-only)
chart.domainVersion      signal(number), bumps on domain OR resize
chart.view               signal({xMin, xMax, yMin, yMax} | null)
chart.brush              signal({xMin, xMax, yMin, yMax, committed} | null)
chart.hover              signal({x, y, dataIndex} | null)

line/scatter:  pointCount, setColor, setCapacity(n), appendPoints(xy), clearPoints
scatter:       setPointSize(px), setPointShape('circle'|'square'|'diamond')
heatmap:       rows, cols, cellCount, setValueRange(mn, mx), setPalette(rgba)
```

`config.data` accepts a row array (with `x`/`y` accessors), a `{ xs, ys }`
SoA pair (zero-copy for typed arrays), a lite-signal, or any `() => data`
function. `width`/`height` accept numbers or signals.

</details>

## API reference

### Constructors

```js
createLineChartGL(config)     -> chart
createScatterChartGL(config)  -> chart   // + pointSize, pointShape
createHeatmapChartGL(config)  -> chart   // values + rows/cols, palette | colors | color
```

### Overlays and interactions

```js
attachAxes(chart, opts?)         -> { refresh, detach }
  // opts: xAxis, yAxis, tickCount, formatX, formatY
attachInteractions(chart, opts?) -> { detach }
  // opts: pan, zoom, brush, hover, brushModifier ('shift'|'ctrl'|'alt'|'meta'|null),
  //       zoomFactor, hoverThresholdPx, hitTest(cursorPx, chart, out, thr),
  //       throttle (custom coalescer factory)
```

### Streaming and decimation

```js
chart.setCapacity(n)                                  // ring capacity in points
chart.appendPoints(xy)                                // interleaved typed array or number[]
chart.clearPoints()
decimateLTTB(inXY, inCount, targetCount, outXY) -> n  // caller-owned buffers
```

`setCapacity` takes at most 2^29 points (never tested at that size: 4 GiB in
memory and again in GL); above that it throws a `RangeError` and nothing changes.
`config.data` over the same limit throws from `mount()`: call `unmount()` and
build a new chart, do not retry `mount()`. On a mounted chart whose `data` is a
signal, `set()` throws and the chart keeps its old data.

### Primitives (advanced)

```js
compileShader(gl, type, src)                 -> WebGLShader  (throws with info log)
compileProgram(gl, vs, fs)                   -> WebGLProgram
cacheUniformLocations(gl, program, names[])  -> Record<name, location>
createStreamingBuffer(gl, capacityFloats)    -> { glBuffer, cpuData, ensureCapacity, upload, destroy, ... }
computeDomainInto(xy, usedFloats, outF64x4)  -> void
parseColorInto(colorString, outF32x4)        -> void  ('#rgb', '#rrggbb', 'rgb()'; falls back to opaque black)
linearTicks(min, max, target, outF64)        -> count (throws TypeError on a non-Float64Array out)
formatTickNumber(v)                          -> string
createLinearScale(dMin, dMax, rMin, rMax)    -> { type, dMin, dMax, rMin, rMax, map, invert }
paletteFromGradient(startRgba, endRgba)      -> Uint8Array(256*4)
createPaletteTexture(gl, rgba)               -> WebGLTexture
```

### Constants

| Constant     | Value                                             |
| ------------ | ------------------------------------------------- |
| `VERSION`    | The package version; string-equal to package.json |
| `HAS_WEBGL2` | `true` iff a WebGL2 context is creatable here     |

## Streaming

```js
const chart = createLineChartGL({ data: [], width: 800, height: 400 });
chart.mount(host);
chart.setCapacity(10000);            // ring size in points

// per batch of incoming telemetry:
const scratch = new Float32Array(2000);   // allocated ONCE, outside the loop
const out     = new Float32Array(800);
function onBatch(xy, count) {
    // decimate dense batches before appending -- charts never decimate implicitly
    const kept = decimateLTTB(xy, count, 400, out);
    chart.appendPoints(out.subarray(0, kept * 2));
}
```

The first `appendPoints` call switches the chart to streaming mode and
disposes the reactive `config.data` path so a stale data signal cannot
clobber the ring. When the ring wraps, the line chart draws two strip
segments so a scrolling display never shows a diagonal jump; scatter does
not care about vertex order. The domain refolds over the live ring on every
append -- O(capacity) arithmetic, zero allocation (see the design notes).

A draw uploads only the points appended since the last upload: one point into
a full 4,096-point ring sends 8 bytes, not 32 KiB. The whole live range still
goes up after mount, a `config.data` change, `setCapacity`, `clearPoints` and a
buffer growth, and when a full ring or more of new points is waiting.

## Composability with the ecosystem

The full pipeline -- reactive source, decimation, GL chart, axes,
interactions, and a chartforge-designed palette:

```js
import { signal, effect } from '@zakkster/lite-signal';
import {
    createLineChartGL, createHeatmapChartGL,
    attachAxes, attachInteractions, decimateLTTB, parseColorInto
} from '@zakkster/lite-charts-gl';
import { createSequentialRamp } from '@zakkster/lite-chartforge';
import { toHexArray } from '@zakkster/lite-chartforge/vendor';

// 1. A reactive window over a stream
const feed = signal({ xs: new Float32Array(0), ys: new Float32Array(0) });
const chart = createLineChartGL({ data: feed, width: 900, height: 420 });
chart.mount(host);
attachAxes(chart, { tickCount: 6 });
attachInteractions(chart, { brush: true });

// 2. React to a brush selection elsewhere in the app
effect(() => {
    const b = chart.brush();
    if (b && b.committed) inspectRange(b.xMin, b.xMax);
});

// 3. A perceptually-uniform heatmap palette, designed in chartforge
const ramp  = createSequentialRamp({ from: { l: 0.25, c: 0.12, h: 240 },
                                     to:   { l: 0.95, c: 0.12, h: 80 }, steps: 256 });
const hexes = toHexArray(ramp);
const rgba  = new Uint8Array(256 * 4);
const c     = new Float32Array(4);
for (let i = 0; i < 256; i++) {
    parseColorInto(hexes[i], c);
    rgba[i * 4] = c[0] * 255; rgba[i * 4 + 1] = c[1] * 255;
    rgba[i * 4 + 2] = c[2] * 255; rgba[i * 4 + 3] = 255;
}
heatmap.setPalette(rgba);
```

Scales interoperate both ways: `createLinearScale` returns the
`{ type, dMin, dMax, rMin, rMax, map, invert }` shape `@zakkster/lite-charts`
uses, so a scale built by either package can drive the other.

## Zero-GC design notes

<details>
<summary>What each hot path allocates (nothing retained), and how that is proven.</summary>

The claims below are gates, not aspirations: `npm run torture` fails the
build if any of them regresses. Every gated body runs under BOTH
lite-gc-profiler channels -- `measureOps` + `checkNoGc` with
`{ maxMajor: 0, maxPauseMs: 4, maxArrayBuffersGrowth: 0 }` across the
window, and `measureAllocs` + `checkAllocs` with `{ maxBytesPerCall: 0 }`
(retained bytes surviving a forced collection, min over batches).

| Hot path                       | Retained/call | AB growth | Transient (young-gen, disclosed)          |
| ------------------------------ | ------------- | --------- | ----------------------------------------- |
| `appendPoints` (line, scatter) | 0 B           | 0 B       | none in steady state                      |
| `decimateLTTB`                 | 0 B           | 0 B       | none                                      |
| append + draw, redraw (both)   | 0 B           | 0 B       | 1 rAF closure per frame                   |
| redraw (heatmap)               | 0 B           | 0 B       | 1 rAF closure per frame                   |
| pointer storm (hover/pan/wheel)| 0 B           | 0 B       | 1 options object per processed event      |

Structural pins back the numbers: the ring's `Float32Array` identity and
`byteLength` are asserted unchanged across steady-state append windows, the
append + draw window must upload exactly the floats it appended, and
the pointer path's scratch is a set of persistent `Float64Array`s written in
place (the zero-AB-growth rule proves no typed array is born per event).

The two disclosed transients are design debt, not accidents: `view.set({...})`
allocates one short-lived options object per processed pointer event (the
lite-charts sibling contract for the `view` signal), and each coalesced draw
schedules one rAF closure. Both die young -- the retention gate stays at
exactly 0 B/call -- and both are queued for removal in [ROADMAP.md](./ROADMAP.md).
The pointer path also calls `getBoundingClientRect()` per event; cache-aware
rect handling is a v0.2 candidate.
`background` is parsed when the chart is created, and so is the line / scatter
`color` (`setColor` parses it again). The heatmap `color` is parsed in `mount()`.
No draw parses a color. `test/background.test.js` gates the background, because
T6 measures retained bytes and can not see short-lived garbage.

Lifecycle is gated by a 4096-cycle mount/unmount + attach/detach soak with
independent witnesses: lite-signal graph delta 0 after every cycle (unmount
disposes the three effects AND the four handle signals), canvas and window
listener counts back to 0, a per-cycle GL resource ledger (buffers, VAOs,
textures created == deleted; the per-context program + quad-VBO cache is
WeakMap-scoped and exempt), and a WeakRef census proving dead contexts,
canvases, and charts actually collect. Negative controls (tier T9 plus a
`CHARTS_GL_TORTURE_BREAK=1` whole-process control) prove every gate can
fail; a gate that cannot fail is decorative.

</details>

## Benchmarks

The stress scene in the demo (`node demo/serve.js` -> scene `05 - Stress`)
is the benchmark: one scatter series redrawn every frame under continuous
rAF while you pan and zoom, with a masked fps / frame-time readout measured
in the browser -- real GPU paint included, which a Node bench cannot see.

**Know what the number measures.** The 0.1.0 scatter path draws every point
as an instanced, alpha-blended 4-vertex quad covering `(pointSize x dpr)^2`
device fragments, through a shape shader that uses `discard` (which
disables hidden-surface removal on tile-based GPUs). At 1M points the
bottleneck is therefore FILL RATE, not JavaScript: on an Apple-silicon
laptop at dpr 2, 2px points (16 fragments/point, ~16M blended fragments per
frame) fall well under 60fps, while 1px points cost a quarter of that. The
scene's point-size toggle exposes the curve on purpose. This is the honest
shape of the current render core; the `gl.POINTS` sink path that removes
the wall (one vertex per point, no discard) is the deliberate 1.0.0
decision recorded in [ROADMAP.md](./ROADMAP.md).

Numbers vary with GPU, DPR, and compositor load; reproduce on your own
hardware and quote the capture environment (browser, chip, dpr, point
size) next to any figure. The CPU-side allocation claims are gated
separately and hardware-independently by `npm run torture` (see the design
notes above).

## Design decisions worth knowing

- **Sibling, not dependency.** Config parity with `@zakkster/lite-charts` is
  a documented contract (same config shape, same signal names, same Scale
  duck-type) with no hard import in either direction.
- **Own shader layer, for now.** The render core (program cache, streaming
  VBO, GLSL) is hand-rolled inside the module and entirely internal.
  `@zakkster/lite-gl` 2.0 has since shipped point/quad/line sinks that could
  replace it; that fork in the road is deliberately deferred to 1.0.0 and
  recorded in [ROADMAP.md](./ROADMAP.md). Publishing 0.1.0 forecloses
  nothing -- no shader detail leaks into the API.
- **O(capacity) domain refold per append.** `appendPoints` refolds min/max
  over the live ring each call: arithmetic, not allocation. A running
  min/max approximation is the v0.2 fix for extreme append rates.
- **Uploads follow the append, not the ring.** Line and scatter send only the
  appended range, in two pieces when it wraps. The claim is bytes sent, counted
  against the mock GL context; frame time on a real GPU was not measured.
- **Heatmap values upload once** (STATIC_DRAW): `setValueRange` and
  `setPalette` re-style the same cells; live per-cell value updates are out
  of scope for 0.1.x.
- **Signals are disposed on unmount.** lite-signal reclaims a node only on
  explicit `dispose()`, never via GC -- so `unmount()` disposes the four
  handle signals along with the effects. Reading `chart.view` after
  `unmount()` surfaces a stale handle (`undefined`), which is the fail-closed
  behavior you want from a torn-down chart.
- **Fail closed at the edges.** `mount` without WebGL2 throws;
  `attachAxes`/`attachInteractions` on an unmounted chart throw; `setCapacity`
  over 2^29 points throws a `RangeError`;
  `linearTicks` rejects a non-Float64Array out buffer; `parseColorInto`
  falls back to opaque black (documented) rather than NaN colors.

## Testing

**175 deterministic tests, all pass**, plus the torture gate.

```bash
npm test          # 175 node:test cases against a recording mock-GL context
npm run torture   # T0 laws, T6 zero-alloc gates, T7 lifecycle soak, T9 controls -> "ok"
npm run verify    # test + torture, the publish gate
```

The mock WebGL2 context records the full call sequence, so tests assert
exact draw modes, uniform values, and buffer operations without a browser;
the torture tiers drive the same mock in quiet mode so the gates measure
the library, not the fixture. Replay any torture failure with the printed
`TORTURE_SEED`. **No gate output is a FAIL.**

## What this is not

- **Not SSR-safe rendering.** Everything needs a DOM and a WebGL2 context;
  `HAS_WEBGL2` is the feature gate.
- **Not real-GPU-verified in CI.** The suite proves JS-side behavior against
  a mock GL; browser/GPU validation is the demo's job (and a 1.0.0-lane
  item).
- **Not multi-series.** One series per chart in 0.1.x; compose charts or
  wait for the v0.2 candidate.
- **Not a live heatmap.** Cell values are static after construction.
- **Not typed.** No `.d.ts` ships in 0.1.0 (the earlier `types` field
  pointed at a file that did not exist; it was removed rather than shipped
  as a lie). Types are 1.0.0-lane work.
- **Not thick-line rendering.** Lines draw as 1px strips; `lineWidth` above
  hairline is a GL limitation this package does not paper over yet.
- **Not a 1M@60fps guarantee.** The instanced-quad scatter path is
  fill-rate-bound: 1M points hold 60fps only at small point sizes on strong
  GPUs (measured, see Benchmarks). The `gl.POINTS` sink rewrite that makes
  the 1M headline defensible is the 1.0.0 decision gate in ROADMAP.md.

## Ecosystem

| Package                       | Relationship                                        |
| ----------------------------- | --------------------------------------------------- |
| `@zakkster/lite-signal`       | Required peer (>=1.5.0): reactivity core            |
| `@zakkster/lite-charts`       | Canvas2D sibling; identical config, swap per chart  |
| `@zakkster/lite-chartforge`   | Palette design -> `setPalette` (demo scene 04)      |
| `@zakkster/lite-axis`         | Log/time ticks + formatters for `attachAxes` opts   |
| `@zakkster/lite-color-engine`, `lite-hueforge` | Perceptual palettes -> `Uint8Array` |
| `@zakkster/lite-aabb`, `lite-bvh` | Spatial `opts.hitTest` for 1M-point hover       |
| `@zakkster/lite-throttle`     | Custom `opts.throttle` coalescers                   |
| `@zakkster/lite-stream`, `lite-await` | Async feeds for `appendPoints`              |
| `@zakkster/lite-leak`, `lite-gc-profiler` | Dev-only: the torture gate              |
| `@zakkster/lite-layout-profiler` | Dev-only: demo forced-reflow audit (`#profile`)  |

## License

MIT (c) Zahary Shinikchiev <shinikchiev@yahoo.com>
