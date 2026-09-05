# @zakkster/lite-charts-gl

WebGL2 chart companion to `@zakkster/lite-charts`. GPU-projected data series
for the 100k-1M point range where Canvas2D falls off a cliff.

- **Single-file ESM**, zero-GC render path, ~2400 lines
- **Peer dependency**: `@zakkster/lite-signal >= 1.0.0`
- **Sibling model**: config-shape parity with lite-charts. Swap
  `createLineChart` for `createLineChartGL` when you hit the CPU ceiling —
  nothing else changes.
- **117 tests** pass under `node:test` with `--expose-gc`.

## When to reach for this

You have a working `@zakkster/lite-charts` deployment. You hit any of these:

- Scatter chart tanking below 60fps around 50k points.
- Line series with 100k+ samples where pan/zoom feels sluggish.
- Real-time telemetry pushing 500+ points/second into a rolling window.
- Heatmap grids larger than ~200×200 causing visible paint latency.

Swap the import, keep everything else. The GPU handles the geometry from
here.

## Install

```
npm install @zakkster/lite-charts-gl
```

You also need the peer:

```
npm install @zakkster/lite-signal
```

## Quickstart

### Line chart

```js
import { createLineChartGL } from '@zakkster/lite-charts-gl';

const chart = createLineChartGL({
    data: [
        { t: 0, v: 0 },
        { t: 1, v: 3.2 },
        { t: 2, v: 4.7 }
        // ...100,000 more rows
    ],
    x: 't',
    y: 'v',
    width: 800,
    height: 400,
    color: '#3b82f6'
});

chart.mount(document.getElementById('plot'));
```

### Scatter chart

```js
import { createScatterChartGL } from '@zakkster/lite-charts-gl';

const chart = createScatterChartGL({
    data: points,
    x: 'x', y: 'y',
    pointSize: 4,
    pointShape: 'circle',   // 'circle' | 'square' | 'diamond'
    color: '#22c55e'
});
chart.mount(container);
```

### Heatmap

```js
import { createHeatmapChartGL } from '@zakkster/lite-charts-gl';

const chart = createHeatmapChartGL({
    values: matrix,           // number[][] or Float32Array + rows/cols
    colors: ['#000000', '#3b82f6'],   // two-stop gradient
    width: 800,
    height: 400
});
chart.mount(container);
```

## Axes

`attachAxes` overlays tick + label divs on top of the canvas. It reads
directly from `chart.activeDomain` and re-renders when `chart.domainVersion`
bumps — so pan/zoom/resize/append updates the axes automatically.

```js
import { attachAxes, formatTickNumber } from '@zakkster/lite-charts-gl';

const axes = attachAxes(chart, {
    xAxis: true,
    yAxis: true,
    tickCount: 5,
    formatX: v => v.toFixed(1) + 's',   // or use formatTickNumber
    formatY: v => v.toFixed(2)
});

// Later:
axes.detach();
```

For advanced tick generation (log scales, time scales, locale formatting), 
plug in `@zakkster/lite-axis`:

```js
import { logTicks, timeTicks, formatTime } from '@zakkster/lite-axis';
// custom formatX / tickCount adaptation using those primitives
```

## Interactions

Pan, zoom, brush, hover on a single call:

```js
import { attachInteractions } from '@zakkster/lite-charts-gl';

const int = attachInteractions(chart, {
    pan: true,          // pointer drag
    zoom: true,         // wheel, anchored on cursor
    brush: true,        // shift+drag by default
    brushModifier: 'shift',
    hover: true,        // nearest-point tooltip signal
    hoverThresholdPx: 20
});
```

Reactive result surface:

```js
import { effect } from '@zakkster/lite-signal';

effect(() => {
    const b = chart.brush();
    if (b && b.committed) {
        console.log('Selection:', b);   // {xMin, xMax, yMin, yMax}
    }
});

effect(() => {
    const h = chart.hover();
    if (h) tooltip.showAt(h.dataIndex, h.x, h.y);
    else   tooltip.hide();
});
```

For 1M+ scatter with expensive per-vertex hit-tests, plug in a spatial index
via `opts.hitTest`:

```js
import { queryBVH } from '@zakkster/lite-bvh';

attachInteractions(chart, {
    hitTest: (cursorPx, chart, out, thresholdPx) => {
        // Fill out[0..2] with [dataX, dataY, dataIndex]; return true on hit.
        return queryBVH(myBvh, cursorPx, thresholdPx, out);
    }
});
```

## Streaming

Fixed-capacity ring buffer with `appendPoints`. The line chart draws as two
`LINE_STRIP` segments when the ring has wrapped, so a scrolling display 
never shows a diagonal jump between newest and oldest points.

```js
const chart = createLineChartGL({ data: [], color: '#22c55e' });
chart.mount(container);
chart.setCapacity(10_000);   // 10k-point rolling window

// From any async source:
const scratch = new Float32Array(2000);
for await (const batch of stream) {
    chart.appendPoints(batch);   // interleaved xy Float32Array
}
```

Decimate huge batches before appending:

```js
import { decimateLTTB } from '@zakkster/lite-charts-gl';

if (batch.length > 2000) {
    const n = decimateLTTB(batch, batch.length >> 1, 500, scratch);
    chart.appendPoints(scratch.subarray(0, n * 2));
} else {
    chart.appendPoints(batch);
}
```

First `appendPoints` call disposes the reactive `cfg.data` path. Streaming
mode is sticky — the ring buffer is authoritative from that point forward.

## Composition (documented, not enforced)

Every peer is optional. This library never hard-imports anything except
`@zakkster/lite-signal`.

| Package | Role |
|---|---|
| `@zakkster/lite-signal` | Peer (required). Reactive `view` / `brush` / `hover` / `domainVersion` signals. |
| `@zakkster/lite-charts` | Peer (optional). Config-shape parity; scale objects interoperate; users switch between the two paths at the same call site. |
| `@zakkster/lite-axis` | Peer (optional). Log / time tick generators; locale-aware formatting. Pass as `opts.formatX` / `opts.formatY`. |
| `@zakkster/lite-color-engine`, `@zakkster/lite-hueforge` | Peer (optional). Perceptually-uniform palettes; feed `Uint8Array` into `heatmap.palette`. |
| `@zakkster/lite-aabb`, `@zakkster/lite-bvh` | Peer (optional). Spatial indexing for hit-tests. Pass via `opts.hitTest`. |
| `@zakkster/lite-throttle` | Peer (optional). Custom pointer-event coalescer. Pass via `opts.throttle`. |
| `@zakkster/lite-stream`, `@zakkster/lite-await` | Peer (optional). Streaming data sources feeding `appendPoints`. |

## API surface

18 exports. See `llms.txt` for signatures + one-line descriptions, or
`ChartsGL.js` for full JSDoc.

Core:
- `createLineChartGL(config)`
- `createScatterChartGL(config)`
- `createHeatmapChartGL(config)`

Axes:
- `attachAxes(chart, opts?)` → `{ refresh, detach }`
- `linearTicks(min, max, targetCount, outFloat64Array)` → count
- `formatTickNumber(v)` → string
- `createLinearScale(dMin, dMax, rMin, rMax)`

Interactions:
- `attachInteractions(chart, opts?)` → `{ detach }`

Streaming + decimation:
- `chart.setCapacity(n)`, `chart.appendPoints(xy)`, `chart.clearPoints()`
- `decimateLTTB(inXY, inCount, targetCount, outXY)` → count

Palette + texture:
- `paletteFromGradient(startRgba, endRgba)` → Uint8Array
- `createPaletteTexture(gl, rgba)` → WebGLTexture

Primitives:
- `HAS_WEBGL2`, `compileShader`, `compileProgram`,
  `cacheUniformLocations`, `createStreamingBuffer`, `computeDomainInto`,
  `parseColorInto`

## Development

```
npm test          # node:test, 117 tests
npm run test:gc   # node:test with --expose-gc, same 117 tests
```

Tests use a mocked WebGL2 context (see `test/ChartsGL.test.js`) — they
verify the exact sequence of GL calls, not pixel output. Real GL
validation is done in the demo (see roadmap).

## Design principles

- **Zero-GC render path.** All hot loops (draw, appendPoints, pan/zoom,
  brush, hover, axes refresh) use pre-allocated scratch buffers and
  in-place mutation. Signal-notification allocations are the only heap
  churn, and they fire once per rAF at most.
- **GPU projection.** The vertex shader takes `uDomain: vec4` 
  `(dMinX, dMinY, dMaxX, dMaxY)` and maps data to clip space in parallel.
  No matrix; no per-vertex CPU work.
- **Config-shape parity with lite-charts.** Same config keys, same
  accessors, same `chart.view` / `chart.brush` / `chart.hover` signals.
- **HTML overlay for text.** Axes are DOM. Legibility, a11y, i18n all
  come for free.
- **Sibling model.** No hard dependency on lite-charts. Users compose
  either path; scale objects duck-type.
- **Reactive change notification without polling.** `chart.domainVersion`
  bumps once per resolved-domain change; axes subscribe once, react once.

## License

MIT © Zahary Shinikchiev <shinikchiev@yahoo.com>
