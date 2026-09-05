// T9 -- negative controls. Every gate and witness in this harness must
// demonstrably BITE: a deliberately broken variant has to be flagged by
// the thing that claims to guard against it. A gate that cannot fail is
// decorative. These run in-process on every plain `npm run torture`;
// the whole-process CHARTS_GL_TORTURE_BREAK=1 control is the runner's
// job (see test/torture.mjs).

import { createLineChartGL, decimateLTTB, attachInteractions, attachAxes } from '../../ChartsGL.js';
import { createLeakTracker } from '@zakkster/lite-leak';
import { makeMockGL } from '../mock-gl.mjs';
import {
    SEED, makePrng, die, check, gcSettle,
    ALLOC_RULES, MIN_HEAP_OBJECT_BYTES,
    runOpsGate, runAllocsGate,
    installTortureDom, makeEventCanvas, listenerCount,
    graphSnapshot, graphDelta
} from './harness.mjs';
import { checkLttbEndpoints } from './t0-laws.mjs';

const _NOOP = function () {};

// ---- Control 1-3: the retention gate can fail, can pass, and its ------
// ---- budget stays below one heap object -------------------------------

function controlRetentionGate() {
    // (a) A body that RETAINS a fresh object per call MUST be rejected.
    const keep = [];
    let k = 0;
    const retaining = runAllocsGate(function (i) { keep[k++] = { n: i }; }, { iterations: 20000, batches: 8 });
    if (retaining.ok) {
        die('T9 control 1: a retaining hot loop (keep[k++]={n:i}) passed the zero-retention gate -- bytesPerCall=' + retaining.bytesPerCall);
    }

    // (b) Vacuity guard: a gate that rejects everything proves nothing.
    // A body that writes into a preallocated slot and retains NOTHING
    // MUST pass.
    const slot = new Float32Array(1);
    const clean = runAllocsGate(function (i) { slot[0] = i; }, { iterations: 20000, batches: 8 });
    if (!clean.ok) {
        die('T9 control 2: a non-retaining slot-write body FAILED the zero-retention gate (bytesPerCall=' +
            clean.bytesPerCall + ', settled=' + clean.result.settled + ') -- the budget floor is environmental, not the code');
    }

    // (c) Drift guard: the budget must stay strictly below one heap
    // object, or a single retained object per call could pass unseen.
    check(ALLOC_RULES.maxBytesPerCall < MIN_HEAP_OBJECT_BYTES,
        () => 'T9 control 3: ALLOC_RULES.maxBytesPerCall (' + ALLOC_RULES.maxBytesPerCall +
            ') >= MIN_HEAP_OBJECT_BYTES (' + MIN_HEAP_OBJECT_BYTES + ') -- the zero claim has drifted');
}

// ---- Control 4: the ArrayBuffer-growth channel can fail ---------------

function controlAbGrowth() {
    const sink = [];
    const { report } = runOpsGate(function () { sink.push(new Float64Array(64)); }, { ops: 2000, warmup: 0 });
    if (report.ok) {
        die('T9 control 4: a loop retaining a fresh Float64Array per op passed the ops gate -- maxArrayBuffersGrowth is not biting');
    }
}

// ---- Control 5: the soak witnesses can fail ---------------------------

async function controlSoakWitnesses() {
    const gl = makeMockGL({ quiet: true });
    const dom = installTortureDom(gl);
    try {
        const before = graphSnapshot();
        const leaked = [];   // deliberate retention: no detach, no unmount
        const census = [];
        for (let i = 0; i < 32; i++) {
            const canvas = makeEventCanvas(gl, 320, 240);
            const chart = createLineChartGL({ data: [{ x: 0, y: 0 }, { x: 1, y: 1 }], width: 320, height: 240 });
            chart.mount(canvas);
            const inter = attachInteractions(chart, { pan: true, zoom: true, brush: true, hover: true });
            leaked.push(chart, canvas, inter);
            census.push(new WeakRef(chart), new WeakRef(canvas));
            dom.pump();   // each mount schedules its own coalesced draw
        }

        // Witness: signal graph MUST report growth.
        const delta = graphDelta(before);
        check(delta.nodes > 0, () => 'T9 control 5a: 32 undisposed charts but the signal-graph witness reports zero node growth');

        // Witness: listener census MUST report survivors.
        const lastCanvas = leaked[leaked.length - 2];
        check(listenerCount(lastCanvas._listeners) > 0,
            () => 'T9 control 5b: interactions attached but the listener census reports 0');
        check(listenerCount(global.window._listeners) > 0,
            () => 'T9 control 5c: brush enabled but the window listener census reports 0');

        // Witness: WeakRef census MUST report survivors while refs are held.
        await gcSettle(30);
        let alive = 0;
        for (let i = 0; i < census.length; i++) {
            if (census[i].deref() !== undefined) alive++;
        }
        check(alive === census.length,
            () => 'T9 control 5d: retained charts but the WeakRef census sees only ' + alive + '/' + census.length + ' alive');

        // Clean teardown must bring the graph back to baseline -- the same
        // witness passing afterwards proves it measures state, not noise.
        for (let i = 0; i < leaked.length; i += 3) {
            leaked[i + 2].detach();
            leaked[i].unmount();
        }
        leaked.length = 0;
        const after = graphDelta(before);
        check(after.nodes === 0 && after.links === 0,
            () => 'T9 control 5e: teardown did not return the graph to baseline -- nodes +' + after.nodes + ', links +' + after.links);
    } finally {
        dom.uninstall();
    }
}

// ---- Control 6: the lite-leak registration census can fail ------------

function controlTracker() {
    const tracker = createLeakTracker({ name: 'charts-gl-t9-control' });
    const h = tracker.track({ control: 6 }, _NOOP, 6);
    check(tracker.size() === 1, () => 'T9 control 6: tracked resource not counted -- size()=' + tracker.size());
    tracker.untrack(h);
    check(tracker.size() === 0, () => 'T9 control 6: untrack did not release -- size()=' + tracker.size());
}

// ---- Control 7: the T0 endpoint law can fail --------------------------

function controlLttbLaw(prng) {
    // A decimator that drops the true last point (off-by-one) must be
    // caught by the endpoint checker t0 uses.
    function brokenLttb(inXY, inCount, targetCount, outXY) {
        const n = decimateLTTB(inXY, inCount, targetCount, outXY);
        outXY[(n - 1) * 2] += 1;   // corrupt the last point's x
        return n;
    }
    const N = 64;
    const inXY = new Float64Array(N * 2);
    const outXY = new Float64Array(N * 2);
    let x = 0;
    for (let i = 0; i < N; i++) {
        x += 1;
        inXY[i * 2] = x;
        inXY[i * 2 + 1] = (prng() % 1000) / 10;
    }
    const msg = checkLttbEndpoints(brokenLttb, inXY, N, 16, outXY);
    check(msg !== null, () => 'T9 control 7: an endpoint-corrupting decimator passed the endpoint law');
}

export async function run() {
    const prng = makePrng(SEED ^ 0x13198a2e);
    controlRetentionGate();
    controlAbGrowth();
    await controlSoakWitnesses();
    controlTracker();
    controlLttbLaw(prng);
}
