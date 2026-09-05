// T7 -- mount/unmount + attach/detach soak. 4096 full chart lifecycles
// across {line, scatter, heatmap} x {container-mount, canvas-mount},
// each cycle also attaching and detaching axes + interactions and firing
// real events through the pipeline.
//
// Independent witnesses, so different leak species cannot hide behind
// each other:
//   1. lite-leak tracker: a per-cycle tracked resource, untracked before
//      teardown -- size() must return to 0 (the registration census).
//   2. Signal graph: lite-signal stats() activeNodes/activeLinks delta
//      must be 0 after every cycle (unmount detaches all effects).
//   3. Listener census: canvas + shim-window listener maps back to 0.
//   4. GL resource ledger: per-cycle created == deleted for buffers,
//      VAOs and textures -- EXEMPT: programs and the two shared quad
//      VBOs, which are cached per GL context in a WeakMap by design.
//   5. WeakRef census on sampled cycles' canvas/gl/chart: after the loop
//      and a GC settle, every sampled target must have been collected --
//      this is what proves the WeakMap caches (witness 4's exemptions)
//      retain nothing once the context is gone.
//   6. Heap + arrayBuffers trend between warmed checkpoints stays flat.

import {
    createLineChartGL,
    createScatterChartGL,
    createHeatmapChartGL,
    attachAxes,
    attachInteractions
} from '../../ChartsGL.js';
import { createLeakTracker } from '@zakkster/lite-leak';
import { makeMockGL } from '../mock-gl.mjs';
import {
    SEED, makePrng, die, check, gcSettle,
    installTortureDom, makeEventCanvas, makeEvent, listenerCount,
    graphSnapshot, graphDelta
} from './harness.mjs';

const CYCLES = 4096;
const SAMPLE_EVERY = 64;

const _NOOP = function () {};

// A canvas in a real page always has a parent; attachAxes fails closed
// without one, so canvas-mounted cycles get this minimal parent.
function makeParent() {
    return {
        style: {},
        _children: [],
        appendChild: function (c) { this._children.push(c); c.parentNode = this; },
        removeChild: function (c) {
            const i = this._children.indexOf(c);
            if (i >= 0) this._children.splice(i, 1);
            c.parentNode = null;
        }
    };
}

function buildLine() {
    return createLineChartGL({ data: [{ x: 0, y: 0 }, { x: 10, y: 5 }, { x: 20, y: 2 }], width: 320, height: 240 });
}
function buildScatter() {
    return createScatterChartGL({ data: [{ x: 0, y: 1 }, { x: 5, y: 9 }, { x: 9, y: 3 }], width: 320, height: 240 });
}
const _HEAT_VALUES = new Float32Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
function buildHeatmap() {
    return createHeatmapChartGL({ values: _HEAT_VALUES, rows: 3, cols: 4, width: 320, height: 240 });
}
const BUILDERS = [buildLine, buildScatter, buildHeatmap];
// Context-lifetime cached buffers created on FIRST use of a fresh gl:
// line 0 (no quad), scatter 1 (quadPm1), heatmap 1 (quad01).
const CACHED_QUADS = [0, 1, 1];

export async function run() {
    const prng = makePrng(SEED ^ 0x243f6a88);
    const tracker = createLeakTracker({ name: 'charts-gl-soak' });
    const census = [];   // WeakRefs on sampled cycles' {canvas, gl, chart}

    const gl0 = makeMockGL({ quiet: true });
    const dom = installTortureDom(gl0);
    let heapAtWarm = 0;
    let abAtWarm = 0;
    try {
        for (let cyc = 0; cyc < CYCLES; cyc++) {
            const kind = cyc % 3;
            const canvasMount = (cyc & 1) === 0;
            const gl = makeMockGL({ quiet: true });
            const before = graphSnapshot();

            const chart = BUILDERS[kind]();
            let canvas;
            if (canvasMount) {
                canvas = makeEventCanvas(gl, 320, 240);
                makeParent().appendChild(canvas);
                chart.mount(canvas);
            } else {
                // Container mount: the chart creates its own canvas via the
                // shim's document.createElement -> interactive canvas wired
                // to the DEFAULT shim gl; rewire createElement per cycle so
                // the fresh gl is used.
                const container = makeParent();
                const saved = global.document.createElement;
                global.document.createElement = function (tag) {
                    if (tag === 'canvas') return makeEventCanvas(gl, 320, 240);
                    return saved(tag);
                };
                try {
                    chart.mount(container);
                } finally {
                    global.document.createElement = saved;
                }
                canvas = chart.canvas;
            }

            // A tracked external resource modelling a per-cycle allocation.
            // Held-value contract: cleanup and tag close over NOTHING.
            const h = tracker.track({ cycle: cyc }, _NOOP, cyc);

            const axes = attachAxes(chart, { tickCount: 3 });
            const inter = attachInteractions(chart, { pan: true, zoom: true, brush: true, hover: kind !== 2 });

            // Drive the pipeline: a short drag, a wheel, a hover pass.
            canvas.dispatchEvent(makeEvent('pointerdown', 100, 100));
            canvas.dispatchEvent(makeEvent('pointermove', 120 + (prng() % 40), 90 + (prng() % 40)));
            dom.pump();
            canvas.dispatchEvent(makeEvent('pointerup', 120, 90));
            canvas.dispatchEvent(makeEvent('wheel', 160, 120, { deltaY: (prng() % 2) === 0 ? 60 : -60 }));
            canvas.dispatchEvent(makeEvent('pointermove', 10 + (prng() % 100), 10 + (prng() % 100)));
            dom.pump();
            chart.redraw();
            dom.pump();

            tracker.untrack(h);
            axes.detach();
            inter.detach();
            dom.pump();
            chart.unmount();

            // Witness 4: GL resource ledger.
            const rc = gl.__resourceCounts();
            check(rc.deletedBuffers === rc.createdBuffers - CACHED_QUADS[kind],
                () => 'T7 cycle ' + cyc + ': buffer ledger off -- created ' + rc.createdBuffers +
                    ', deleted ' + rc.deletedBuffers + ', cached-exempt ' + CACHED_QUADS[kind]);
            check(rc.deletedVaos === rc.createdVaos,
                () => 'T7 cycle ' + cyc + ': VAO ledger off -- ' + rc.createdVaos + '/' + rc.deletedVaos);
            check(rc.deletedTextures === rc.createdTextures,
                () => 'T7 cycle ' + cyc + ': texture ledger off -- ' + rc.createdTextures + '/' + rc.deletedTextures);
            check(rc.deletedShaders === rc.createdShaders,
                () => 'T7 cycle ' + cyc + ': shader ledger off -- ' + rc.createdShaders + '/' + rc.deletedShaders);

            // Witness 3: listener census.
            check(listenerCount(canvas._listeners) === 0,
                () => 'T7 cycle ' + cyc + ': canvas still has ' + listenerCount(canvas._listeners) + ' listeners after detach');
            check(listenerCount(global.window._listeners) === 0,
                () => 'T7 cycle ' + cyc + ': window still has ' + listenerCount(global.window._listeners) + ' listeners after detach');

            // Witness 2: signal graph delta.
            const delta = graphDelta(before);
            check(delta.nodes === 0 && delta.links === 0,
                () => 'T7 cycle ' + cyc + ': signal graph leaked -- nodes +' + delta.nodes + ', links +' + delta.links);

            // Witness 5 sampling.
            if ((cyc % SAMPLE_EVERY) === 0) {
                census.push(new WeakRef(canvas), new WeakRef(gl), new WeakRef(chart));
            }

            // Witness 6 checkpoints (settled reads at warmed points).
            if (cyc === 1023 || cyc === CYCLES - 1) {
                await gcSettle(30);
                const mu = process.memoryUsage();
                if (cyc === 1023) {
                    heapAtWarm = mu.heapUsed;
                    abAtWarm = mu.arrayBuffers;
                } else {
                    const heapGrowth = mu.heapUsed - heapAtWarm;
                    const abGrowth = mu.arrayBuffers - abAtWarm;
                    check(heapGrowth < 4 * 1024 * 1024,
                        () => 'T7: heap grew ' + heapGrowth + ' B between warmed checkpoints (cycle 1024 -> ' + CYCLES + ')');
                    check(abGrowth < 1024 * 1024,
                        () => 'T7: arrayBuffers grew ' + abGrowth + ' B between warmed checkpoints');
                }
            }
        }

        // Witness 1: registration census.
        check(tracker.size() === 0, () => 'T7: lite-leak tracker still holds ' + tracker.size() + ' registrations');

        // Attach/detach-only sub-soak on one long-lived chart.
        {
            const glL = makeMockGL({ quiet: true });
            const canvasL = makeEventCanvas(glL, 320, 240);
            makeParent().appendChild(canvasL);
            const chartL = buildLine();
            chartL.mount(canvasL);
            const before = graphSnapshot();
            for (let i = 0; i < CYCLES; i++) {
                const ax = attachAxes(chartL, { tickCount: 3 });
                const it = attachInteractions(chartL, { pan: true, zoom: true, brush: true, hover: true });
                canvasL.dispatchEvent(makeEvent('pointermove', (i & 255), 100));
                dom.pump();
                ax.detach();
                it.detach();
            }
            const delta = graphDelta(before);
            check(delta.nodes === 0 && delta.links === 0,
                () => 'T7 attach-soak: signal graph leaked -- nodes +' + delta.nodes + ', links +' + delta.links);
            check(listenerCount(canvasL._listeners) === 0,
                () => 'T7 attach-soak: ' + listenerCount(canvasL._listeners) + ' canvas listeners survived');
            check(listenerCount(global.window._listeners) === 0,
                () => 'T7 attach-soak: ' + listenerCount(global.window._listeners) + ' window listeners survived');
            chartL.unmount();
        }
    } finally {
        dom.uninstall();
    }

    // Witness 5: WeakRef census -- everything sampled must collect once the
    // sync loop's job is over and a forced GC has run.
    await gcSettle(50);
    await gcSettle(50);
    let alive = 0;
    for (let i = 0; i < census.length; i++) {
        if (census[i].deref() !== undefined) alive++;
    }
    check(alive === 0,
        () => 'T7: ' + alive + '/' + census.length + ' sampled canvas/gl/chart objects survived GC -- ' +
            'something (the WeakMap program cache?) is retaining dead contexts');
}
