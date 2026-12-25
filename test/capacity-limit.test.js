// Ring capacity limit: past 2^29 points (2^30 floats) the doubling loop would
// overflow int32, so setCapacity and ensureCapacity throw before they change
// anything. On c684f09 + 281fa139 the same calls wrap silently or never return.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { signal } from '@zakkster/lite-signal';
import { createLineChartGL, createScatterChartGL, createStreamingBuffer } from '../ChartsGL.js';
import {
    makeMockGL, installDomShim, uninstallDomShim, makeContainer, _makeCanvas
} from './mock-gl.mjs';

const CHARTS = { line: createLineChartGL, scatter: createScatterChartGL };
const MAX_POINTS = 2 ** 29;
const MAX_FLOATS = 2 ** 30;
const CAP = 10;

const RealF32 = Float32Array;
const REAL_FLOATS_MAX = 1 << 20;

// -------------------------------------------------------------------
// Guard: no test here may hang or allocate gigabytes, on any build
// -------------------------------------------------------------------

/**
 * Run `fn` with a 10 s stop and a Float32Array that logs every length. A huge
 * one gets 64 real floats that claim the full byteLength. `failAt` makes the
 * n-th allocation (from 1) throw.
 */
function guarded(fn, failAt) {
    const res = { value: undefined, error: null, requests: [] };
    globalThis.Float32Array = new Proxy(RealF32, {
        construct: function (target, args) {
            const n = args[0];
            if (typeof n !== 'number') return Reflect.construct(target, args);
            res.requests.push(n);
            if (res.requests.length === failAt) throw new Error('no memory');
            if (n <= REAL_FLOATS_MAX) return new RealF32(n);
            return Object.defineProperty(new RealF32(64), 'byteLength', { value: n * 4 });
        }
    });
    globalThis.__guarded = fn;
    try {
        res.value = new vm.Script('__guarded()').runInThisContext({ timeout: 10000 });
    } catch (err) {
        res.error = err;
    } finally {
        delete globalThis.__guarded;
        globalThis.Float32Array = RealF32;
    }
    return res;
}

/** 'limit' only for OUR RangeError: the engine has its own for typed arrays. */
function outcome(res, limit) {
    const err = res.error;
    if (err === null) return 'no throw';
    if (err.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') return 'hang';
    const ours = err instanceof RangeError && err.message.includes(String(limit)) &&
        !err.message.startsWith('Invalid typed array length');
    return ours ? 'limit' : String(err);
}

// -------------------------------------------------------------------
// Rig: one chart, a manual rAF queue, and the floats the GL buffer holds
// -------------------------------------------------------------------

function withRig(kind, data, body) {
    const gl = makeMockGL();
    const rig = { gl: gl, queue: [], store: null, uploads: [], chart: null };
    const bufferData = gl.bufferData;
    gl.bufferData = function (target, src, usage) {
        bufferData(target, src, usage);
        // Only the ring is sized by a number. NaN: never a value we append.
        if (typeof src === 'number' && src <= REAL_FLOATS_MAX * 4) rig.store = new RealF32(src / 4).fill(NaN);
    };
    gl.bufferSubData = function (_target, dstByte, src, srcOffset, length) {
        rig.uploads.push([dstByte, length * 4]);
        rig.store.set(src.subarray(srcOffset, srcOffset + length), dstByte / 4);
    };
    installDomShim(gl);
    try {
        global.requestAnimationFrame = function (fn) { rig.queue.push(fn); return rig.queue.length; };
        rig.chart = CHARTS[kind]({ data: data || { xs: [], ys: [] }, width: 400, height: 200 });
        rig.mount = function (target) { rig.chart.mount(target || _makeCanvas(gl)); };
        rig.frame = function () {
            rig.uploads.length = 0;
            const run = rig.queue.splice(0);
            for (let i = 0; i < run.length; i++) run[i]();
        };
        body(rig, rig.chart);
    } finally {
        if (rig.chart) rig.chart.unmount();
        uninstallDomShim();
    }
}

/** Points first..first+n-1; point k is (k, k + 0.5). */
function points(first, n) {
    const out = [];
    for (let k = first; k < first + n; k++) out.push(k, k + 0.5);
    return out;
}

/** A ring of CAP slots after `total` points: slot i holds the newest k = i mod CAP. */
function ringAfter(total) {
    const out = new RealF32(CAP * 2);
    for (let k = total - CAP; k < total; k++) {
        out[(k % CAP) * 2] = k;
        out[(k % CAP) * 2 + 1] = k + 0.5;
    }
    return out;
}

function live(floats) {
    return floats.slice(0, CAP * 2);
}

/** The capacity a chart really has: append 25 points and see how many stay. */
function measureCapacity(kind, n, mountFirst) {
    let kept;
    withRig(kind, null, function (rig, chart) {
        const res = guarded(function () {
            if (mountFirst) rig.mount();
            chart.setCapacity(n);
            if (!mountFirst) rig.mount();
            chart.appendPoints(points(0, 25));
            return chart._xyCount;
        });
        kept = res.error ? outcome(res, MAX_POINTS) : res.value;
    });
    return kept;
}

const OVER = [MAX_POINTS + 1, 2 ** 31, 2 ** 32 + 10, Infinity, '1e10'];

for (const kind of Object.keys(CHARTS)) {
    const name = 'capacity limit (' + kind + '): ';

    test(name + 'over the limit throws before mount and keeps the old capacity', function () {
        const got = OVER.map(function (n) {
            const row = { n: n, outcome: '', requests: null, kept: 0 };
            withRig(kind, null, function (rig, chart) {
                chart.setCapacity(CAP);
                const res = guarded(function () { chart.setCapacity(n); });
                row.outcome = outcome(res, MAX_POINTS);
                row.requests = res.requests;
                if (row.outcome !== 'limit') return;   // a wrapped ring may be huge
                rig.mount();
                chart.appendPoints(points(0, 25));
                row.kept = chart._xyCount;
            });
            return row;
        });
        assert.deepEqual(got, OVER.map(function (n) {
            return { n: n, outcome: 'limit', requests: [], kept: CAP };
        }));
    });

    test(name + 'over the limit throws after mount and changes nothing', function () {
        const got = OVER.map(function (n) {
            const row = { n: n, outcome: '', requests: null, glCalls: 0, queued: 0, sameArray: false, kept: 0 };
            withRig(kind, null, function (rig, chart) {
                chart.setCapacity(CAP);
                rig.mount();
                chart.appendPoints(points(0, 25));
                rig.frame();
                const xy = chart._xy;
                rig.gl.__calls.length = 0;
                const res = guarded(function () { chart.setCapacity(n); });
                row.outcome = outcome(res, MAX_POINTS);
                row.requests = res.requests;
                row.glCalls = rig.gl.__calls.length;
                row.queued = rig.queue.length;
                row.sameArray = chart._xy === xy;
                if (row.outcome !== 'limit') return;
                chart.appendPoints(points(25, 3));
                row.kept = chart._xyCount;
                assert.deepEqual(live(chart._xy), ringAfter(28));
            });
            return row;
        });
        assert.deepEqual(got, OVER.map(function (n) {
            return { n: n, outcome: 'limit', requests: [], glCalls: 0, queued: 0, sameArray: true, kept: CAP };
        }));
    });

    test(name + 'config.data over the limit throws from mount, unmount cleans up', function () {
        withRig(kind, { xs: { length: MAX_POINTS + 1 }, ys: {} }, function (rig, chart) {
            const buffers = [];
            const vaos = [];
            const createBuffer = rig.gl.createBuffer;
            const createVertexArray = rig.gl.createVertexArray;
            rig.gl.createBuffer = function () { const b = createBuffer(); buffers.push(b); return b; };
            rig.gl.createVertexArray = function () { const v = createVertexArray(); vaos.push(v); return v; };
            const box = makeContainer();

            const res = guarded(function () { rig.mount(box); });
            assert.equal(outcome(res, MAX_FLOATS), 'limit');
            assert.deepEqual(res.requests, [4096], 'only the initial buffer');
            assert.equal(chart.pointCount, 0);
            assert.equal(rig.queue.length, 0);
            assert.equal(box._children.length, 1);
            assert.equal(vaos.length, 1);

            rig.gl.__calls.length = 0;
            chart.unmount();
            assert.equal(box._children.length, 0);
            const deleted = function (name) {
                return rig.gl.__calls.filter(function (c) { return c.name === name; })
                    .map(function (c) { return c.args[0]; });
            };
            assert.ok(deleted('deleteVertexArray').includes(vaos[0]), 'VAO deleted');
            // The ring is the first buffer a mount creates.
            assert.ok(deleted('deleteBuffer').includes(buffers[0]), 'ring buffer deleted');
        });
    });

    test(name + 'a data signal over the limit throws from set() and keeps the old data', function () {
        const data = signal({ xs: [1, 2, 3], ys: [5, 4, 6] });
        withRig(kind, data, function (rig, chart) {
            rig.mount();
            rig.frame();
            const xy = chart._xy;
            const old = xy.slice(0, 6);
            rig.gl.__calls.length = 0;

            const res = guarded(function () {
                data.set({ xs: { length: MAX_POINTS + 1 }, ys: {} });
            });
            assert.equal(outcome(res, MAX_FLOATS), 'limit');
            assert.deepEqual(res.requests, []);
            assert.equal(chart._xy, xy);
            assert.deepEqual(chart._xy.slice(0, 6), old);
            assert.equal(chart.pointCount, 3);
            assert.equal(rig.gl.__calls.length, 0);
            assert.equal(rig.queue.length, 0);
            chart.redraw();
            rig.frame();
            assert.deepEqual(rig.uploads, []);

            data.set({ xs: [7, 8], ys: [9, 10] });
            assert.equal(chart.pointCount, 2);
            assert.deepEqual(Array.from(chart._xy.subarray(0, 4)), [7, 9, 8, 10]);
            assert.equal(rig.queue.length, 1);
            rig.frame();
        });
    });

    test(name + 'exactly at the limit asks for 2^30 floats', function () {
        withRig(kind, null, function (rig, chart) {
            rig.mount();
            rig.gl.__calls.length = 0;
            const res = guarded(function () { chart.setCapacity(MAX_POINTS); });
            assert.equal(res.error, null);
            assert.deepEqual(res.requests, [1073741824]);
            const sizes = rig.gl.__calls.filter(function (c) { return c.name === 'bufferData'; });
            assert.deepEqual(sizes.map(function (c) { return c.args[1]; }), [4294967296]);
        });
    });

    test(name + 'small and non-numeric capacities clamp to 4, fractions round down', function () {
        const cases = [[NaN, 4], [0, 4], [-1, 4], [-Infinity, 4], [null, 4], [10.9, 10]];
        for (const [n, want] of cases) {
            assert.equal(measureCapacity(kind, n, false), want, n + ' before mount');
            assert.equal(measureCapacity(kind, n, true), want, n + ' after mount');
        }
    });

    test(name + 'a huge negative capacity clamps to 4 and does not wrap', function () {
        const ns = [-(2 ** 32) + 10, -(2 ** 31) - 1];
        const got = ns.map(function (n) {
            return [measureCapacity(kind, n, false), measureCapacity(kind, n, true)];
        });
        assert.deepEqual(got, [[4, 4], [4, 4]]);
    });

    // setCapacity(3000) on a wrapped ring allocates twice: the grown ring,
    // then the scratch copy. The ring must survive losing either one.
    const failures = [
        { at: 1, what: 'ring', requests: [8192], uploads: [[5 * 8, 24]] },
        { at: 2, what: 'scratch', requests: [8192, 20], uploads: [[0, CAP * 8]] }
    ];
    for (const f of failures) {
        test(name + 'a failed ' + f.what + ' allocation leaves a working ring', function () {
            withRig(kind, null, function (rig, chart) {
                chart.setCapacity(CAP);
                rig.mount();
                chart.appendPoints(points(0, 25));
                rig.frame();

                const res = guarded(function () { chart.setCapacity(3000); }, f.at);
                assert.equal(String(res.error), 'Error: no memory');
                assert.deepEqual(res.requests, f.requests);

                chart.appendPoints(points(25, 3));
                rig.frame();
                assert.equal(chart._xyCount, CAP);
                assert.deepEqual(live(chart._xy), ringAfter(28));
                assert.deepEqual(live(rig.store), ringAfter(28));
                assert.deepEqual(rig.uploads, f.uploads);

                chart.setCapacity(3000);   // memory is back
                chart.appendPoints(points(28, 5));
                assert.equal(chart._xyCount, CAP + 5);
            });
        });
    }
}

test('capacity limit: ensureCapacity over the limit throws and changes nothing', function () {
    const over = [MAX_FLOATS + 1, 2 ** 31, 2 ** 32 + 10, Infinity];
    const got = over.map(function (needed) {
        const gl = makeMockGL();
        const buf = createStreamingBuffer(gl, 6);
        const cpu = buf.cpuData;
        gl.__calls.length = 0;
        const res = guarded(function () { buf.ensureCapacity(needed); });
        return {
            needed: needed, outcome: outcome(res, MAX_FLOATS), requests: res.requests,
            glCalls: gl.__calls.length, sameArray: buf.cpuData === cpu,
            capacity: buf.capacityFloats, dirty: buf.dirty
        };
    });
    assert.deepEqual(got, over.map(function (needed) {
        return {
            needed: needed, outcome: 'limit', requests: [],
            glCalls: 0, sameArray: true, capacity: 6, dirty: false
        };
    }));
});

test('capacity limit: ensureCapacity(2^30) doubles from 6 without overflow', function () {
    const gl = makeMockGL();
    const buf = createStreamingBuffer(gl, 6);
    gl.__calls.length = 0;
    const res = guarded(function () { buf.ensureCapacity(MAX_FLOATS); });
    assert.equal(res.error, null);
    assert.deepEqual(res.requests, [1610612736]);
    assert.equal(buf.capacityFloats, 1610612736);
    const sizes = gl.__calls.filter(function (c) { return c.name === 'bufferData'; });
    assert.deepEqual(sizes.map(function (c) { return c.args[1]; }), [6442450944]);
});
