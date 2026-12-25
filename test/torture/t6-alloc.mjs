// T6 -- the zero-alloc gates. Every hot body runs under BOTH channels:
// runOpsGate (GC events + ArrayBuffer growth across the window) and
// runAllocsGate (retained bytes per call, min over forced-GC batches),
// plus a structural pin where a pool could silently grow.
//
// Honesty note (brief D1 freezes the API, so this is DISCLOSED, not
// hidden): the pointer appliers allocate one TRANSIENT options object per
// processed event (chart.view.set({...}) / brush.set / hover.set), and
// _scheduleDraw allocates one closure per coalesced frame. Both are
// collected young and retain nothing -- the gates below prove ZERO
// RETENTION and ZERO ArrayBuffer growth, which is the load-bearing part
// of the zero-GC claim (the persistent Float64Array scratch). Removing
// the transients is a ROADMAP v0.2 item.
//
// T6 measures RETAINED bytes. It can not see short-lived garbage, such as a
// background colour parsed again on every draw: a draw lane that does that
// still passes. test/background.test.js is the gate for it.
//
// BREAK control: CHARTS_GL_TORTURE_BREAK=1 injects a retained Float64Array
// into the first gated body; the gate MUST reject and the process MUST
// exit non-zero. A gate that cannot fail is decorative.

import {
    createLineChartGL,
    createScatterChartGL,
    createHeatmapChartGL,
    decimateLTTB,
    attachInteractions
} from '../../ChartsGL.js';
import { makeMockGL } from '../mock-gl.mjs';
import {
    SEED, BREAK, makePrng, die, check,
    runOpsGate, runAllocsGate, allocFailMsg, allocsFailMsg,
    installTortureDom, makeEventCanvas, fireShared, makeEvent, syncThrottle,
    graphSnapshot, graphDelta
} from './harness.mjs';

/** Retained sink for the BREAK control -- survives GC so retention grows. */
const _leak = [];

function gateBoth(tag, hot, opsOpts, allocOpts, breakHost) {
    const { report, summary } = runOpsGate(hot, opsOpts);
    if (!report.ok) {
        die(allocFailMsg(tag, report, summary) +
            (breakHost && BREAK ? ' (CHARTS_GL_TORTURE_BREAK control -- expected)' : ''));
    }
    const r = runAllocsGate(hot, allocOpts);
    if (!r.ok) {
        die(allocsFailMsg(tag, r) +
            (breakHost && BREAK ? ' (CHARTS_GL_TORTURE_BREAK control -- expected)' : ''));
    }
    // In BREAK mode the host gate was SUPPOSED to reject; reaching here is a fault.
    if (breakHost && BREAK) {
        die(tag + ': CHARTS_GL_TORTURE_BREAK injected retained allocations but both gates passed');
    }
}

// ---- A1: decimateLTTB pure kernel (BREAK host) ------------------------

function gateLttbKernel(prng) {
    const N = 4096;
    const inXY = new Float32Array(N * 2);
    const outXY = new Float32Array(N * 2);
    let x = 0;
    for (let i = 0; i < N; i++) {
        x += 1;
        inXY[i * 2] = x;
        inXY[i * 2 + 1] = ((prng() % 20000) - 10000) / 53;
    }
    const targets = new Uint32Array([2048, 1027, 333, 96]);
    const hot = function (i) {
        decimateLTTB(inXY, N, targets[i & 3], outXY);
        if (BREAK) _leak.push(new Float64Array(64)); // control: retained growth
    };
    gateBoth('T6.lttb', hot, { ops: 2000, warmup: 200 }, { iterations: 2000, batches: 6 }, true);
}

// ---- A2/A3: appendPoints ring path (line + scatter) -------------------

function gateAppend(tag, makeChart) {
    const gl = makeMockGL({ quiet: true });
    const dom = installTortureDom(gl);
    try {
        const canvas = makeEventCanvas(gl, 400, 200);
        const chart = makeChart();
        chart.mount(canvas);
        const batch = new Float32Array(128);   // 64 points per append
        let tick = 0;
        const hot = function () {
            for (let k = 0; k < 128; k += 2) {
                batch[k] = tick;
                batch[k + 1] = (tick * 7) & 1023;
                tick++;
            }
            chart.appendPoints(batch);
        };
        hot(); // pre-window: streaming flip, data-effect disposal, ensureCapacity
        const pool = chart._xy;
        const poolBytes = pool.buffer.byteLength;

        gateBoth(tag, hot, { ops: 2000, warmup: 200 }, { iterations: 2000, batches: 6 }, false);

        check(chart._xy === pool, () => tag + ': ring cpuData was replaced during steady-state appends');
        check(chart._xy.buffer.byteLength === poolBytes,
            () => tag + ': ring pool grew ' + poolBytes + ' -> ' + chart._xy.buffer.byteLength);
        dom.pump();
        chart.unmount();
    } finally {
        dom.uninstall();
    }
}

// ---- A4/A5: append+draw composite and redraw steady state -------------

// Slots of the upload counter: floats sent, points appended.
const _FLOATS = 0;
const _POINTS = 1;

function gateDrawLoops(tag, makeChart) {
    const gl = makeMockGL({ quiet: true });
    const sent = new Int32Array(2);
    gl.bufferSubData = function (target, dstByte, src, srcOffset, length) {
        // WebGL2: length 0 means "to the end of the array".
        sent[_FLOATS] += length === 0 ? src.length - srcOffset : length;
    };
    const dom = installTortureDom(gl);
    try {
        const canvas = makeEventCanvas(gl, 400, 200);
        const chart = makeChart();
        chart.mount(canvas);
        const batch = new Float32Array(32);   // 16 points per append
        let tick = 0;
        const hotAppendDraw = function () {
            for (let k = 0; k < 32; k += 2) {
                batch[k] = tick;
                batch[k + 1] = (tick * 5) & 511;
                tick++;
            }
            chart.appendPoints(batch);
            sent[_POINTS] += 16;
            dom.pump();   // run the coalesced draw: upload + uniforms + drawArrays
        };
        hotAppendDraw();   // pre-window: the first draw uploads whole
        const pool = chart._xy;
        sent.fill(0);
        gateBoth(tag + '.appendDraw', hotAppendDraw, { ops: 2000, warmup: 200 }, { iterations: 2000, batches: 6 }, false);
        check(sent[_POINTS] > 0 && sent[_FLOATS] === 2 * sent[_POINTS],
            () => tag + '.appendDraw: uploaded ' + sent[_FLOATS] + ' floats for ' + sent[_POINTS] + ' appended points');
        check(chart._xy === pool, () => tag + '.appendDraw: ring cpuData was replaced during steady-state appends');

        const hotRedraw = function () {
            chart.redraw();
            dom.pump();
        };
        hotRedraw();
        sent.fill(0);
        gateBoth(tag + '.redraw', hotRedraw, { ops: 4000, warmup: 400 }, { iterations: 4000, batches: 6 }, false);
        check(sent[_FLOATS] === 0, () => tag + '.redraw: uploaded ' + sent[_FLOATS] + ' floats with no new points');

        chart.unmount();
    } finally {
        dom.uninstall();
    }
}

// ---- Heatmap redraw steady state --------------------------------------

// Slots of the redraw counter: redraws asked for, instanced draws made.
const _ASKED = 0;
const _DRAWN = 1;

function gateHeatmapRedraw(tag) {
    const gl = makeMockGL({ quiet: true });
    const count = new Int32Array(2);
    gl.drawArraysInstanced = function () { count[_DRAWN]++; };
    const dom = installTortureDom(gl);
    try {
        const chart = createHeatmapChartGL({
            values: new Float32Array(256).map(function (_v, i) { return i; }),
            rows: 16, cols: 16, width: 400, height: 200, background: '#101418'
        });
        chart.mount(makeEventCanvas(gl, 400, 200));
        dom.pump();   // pre-window: the mount draw
        count.fill(0);
        const hot = function () {
            chart.redraw();
            count[_ASKED]++;
            dom.pump();
        };
        gateBoth(tag, hot, { ops: 4000, warmup: 400 }, { iterations: 4000, batches: 6 }, false);
        // Progress pin: a lane that never draws would pass both gates.
        check(count[_ASKED] > 0 && count[_DRAWN] === count[_ASKED],
            () => tag + ': ' + count[_DRAWN] + ' draws for ' + count[_ASKED] + ' redraws');
        chart.unmount();
    } finally {
        dom.uninstall();
    }
}

// ---- A6/A7/A8: pointer storms -----------------------------------------

function gatePointerStorms(prng) {
    const gl = makeMockGL({ quiet: true });
    const dom = installTortureDom(gl);
    try {
        const canvas = makeEventCanvas(gl, 400, 200);
        const rows = [];
        for (let i = 0; i < 256; i++) {
            rows.push({ x: i, y: (prng() % 1000) / 10 });
        }
        const chart = createLineChartGL({ data: rows, width: 400, height: 200 });
        chart.mount(canvas);

        // Hover storm: hit-test + hover.set per event; cursor sweeps a band
        // so both hit and miss paths run.
        const before = graphSnapshot();
        let h = attachInteractions(chart, { pan: false, zoom: false, brush: false, hover: true, throttle: syncThrottle });
        const hotHover = function (i) {
            fireShared(canvas, 'pointermove', (i & 255) + 0.5, 90 + ((i * 7) & 63));
        };
        gateBoth('T6.hover', hotHover, { ops: 4000, warmup: 400 }, { iterations: 4000, batches: 6 }, false);
        // Progress pin: a cursor placed EXACTLY on a data point must hit --
        // proves the storm drove the real handler chain, not a silent
        // early-return that would pass the gates vacuously.
        {
            const dom = chart.activeDomain;
            const xy = chart._xy;
            const px = (xy[256] - dom[0]) / (dom[2] - dom[0]) * 400;
            const py = 200 - (xy[257] - dom[1]) / (dom[3] - dom[1]) * 200;
            fireShared(canvas, 'pointermove', px, py);
            const hv = chart.hover.peek();
            check(hv != null && (hv.dataIndex | 0) === 128,
                () => 'T6.hover: on-point probe missed (got ' + JSON.stringify(hv) + ') -- storm may be vacuous');
        }
        h.detach();

        // Pan-drag storm: anchor once outside the window, then move floods.
        h = attachInteractions(chart, { pan: true, zoom: false, brush: false, hover: false, throttle: syncThrottle });
        canvas.dispatchEvent(makeEvent('pointerdown', 200, 100));
        const hotPan = function (i) {
            fireShared(canvas, 'pointermove', 100 + (i & 127), 60 + ((i >> 1) & 63));
        };
        gateBoth('T6.pan', hotPan, { ops: 4000, warmup: 400 }, { iterations: 4000, batches: 6 }, false);
        // Progress pin: the drag storm must have applied a pan.
        check(chart.view.peek() != null, () => 'T6.pan: storm never set chart.view -- vacuous window');
        canvas.dispatchEvent(makeEvent('pointerup', 200, 100));
        chart.view.set(null);
        h.detach();

        // Wheel storm: alternating deltaY keeps the domain bounded
        // (exp(+k) * exp(-k) = 1), so the window is steady-state.
        h = attachInteractions(chart, { pan: false, zoom: true, brush: false, hover: false, throttle: syncThrottle });
        const hotWheel = function (i) {
            fireShared(canvas, 'wheel', 200, 100, false, (i & 1) === 0 ? 60 : -60);
        };
        gateBoth('T6.wheel', hotWheel, { ops: 4000, warmup: 400 }, { iterations: 4000, batches: 6 }, false);
        // Progress pin: the wheel storm must have applied a zoom.
        check(chart.view.peek() != null, () => 'T6.wheel: storm never set chart.view -- vacuous window');
        chart.view.set(null);
        h.detach();

        const delta = graphDelta(before);
        check(delta.nodes === 0 && delta.links === 0,
            () => 'T6.storms: signal graph grew across attach/detach cycles -- nodes ' + delta.nodes + ', links ' + delta.links);

        dom.pump();
        chart.unmount();
    } finally {
        dom.uninstall();
    }
}

export function run() {
    const prng = makePrng(SEED ^ 0x6a09e667);
    gateLttbKernel(prng);
    gateAppend('T6.appendLine', function () {
        return createLineChartGL({ data: [{ x: 0, y: 0 }, { x: 1, y: 1 }], width: 400, height: 200 });
    });
    gateAppend('T6.appendScatter', function () {
        return createScatterChartGL({ data: [{ x: 0, y: 0 }, { x: 1, y: 1 }], width: 400, height: 200 });
    });
    gateDrawLoops('T6.line', function () {
        return createLineChartGL({ data: [{ x: 0, y: 0 }, { x: 1, y: 1 }], width: 400, height: 200, background: '#101418' });
    });
    gateDrawLoops('T6.scatter', function () {
        return createScatterChartGL({ data: [{ x: 0, y: 0 }, { x: 1, y: 1 }], width: 400, height: 200, background: '#101418' });
    });
    gateHeatmapRedraw('T6.heatmap.redraw');
    gatePointerStorms(prng);
}
