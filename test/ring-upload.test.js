// Partial ring uploads: a draw after appendPoints sends only the points
// written since the last upload. The oracle is a shadow GL that really
// stores the floats, compared word by word with the CPU ring.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createLineChartGL, createScatterChartGL } from '../ChartsGL.js';
import { makeMockGL, installDomShim, uninstallDomShim, _makeCanvas } from './mock-gl.mjs';

const CHARTS = {
    line: { make: createLineChartGL, minDraw: 2 },
    scatter: { make: createScatterChartGL, minDraw: 1 }
};
const KINDS = ['line', 'scatter'];

// sha256 of runScript(kind, GOLDEN_OPTS), cut on the c684f09 build: this
// file run there prints the hash as the `actual` of the failed assertion.
const GOLDEN = {
    line: '4d1693808905fa8b0a762a3e92b82e7eabcd61499773a103d0bdd1a66b35f632',
    scatter: '42fccb837dd5e81a09e19f09959d486f71a2943191966e52dd16bb8f51bcf4bf'
};

// Never a value the tests write: an unsent slot can not match by luck.
const POISON = 0xDEADBEEF;

// -------------------------------------------------------------------
// Shadow GL
// -------------------------------------------------------------------

function makeShadow(dropSecond) {
    const gl = makeMockGL();
    const stores = new Map();
    let bound = null;
    const shadow = { gl: gl, uploads: [], floats: 0, draws: 0, data: null };

    function wrap(name, before) {
        const rec = gl[name];
        gl[name] = function () {
            before.apply(null, arguments);
            rec.apply(null, arguments);
        };
    }
    wrap('bindBuffer', function (_target, buf) { bound = buf; });
    wrap('bufferData', function (_target, src) {
        if (typeof src === 'number') {
            stores.set(bound, new Uint32Array(src / 4).fill(POISON));
        } else {
            stores.set(bound, new Uint32Array(src.buffer, src.byteOffset, src.length).slice());
        }
    });
    wrap('vertexAttribPointer', function (loc) {
        if (loc === 0) shadow.data = bound;
    });
    wrap('bufferSubData', function (_target, dstByte, src, srcOffset, length) {
        const store = stores.get(bound);
        const ints = [dstByte, srcOffset, length];
        for (let i = 0; i < 3; i++) {
            if (!Number.isInteger(ints[i]) || ints[i] < 0) {
                throw new RangeError('bufferSubData: bad argument in ' + ints.join(', '));
            }
        }
        const n = length === 0 ? src.length - srcOffset : length;   // WebGL2: 0 = the rest
        const dst = dstByte / 4;
        if (!Number.isInteger(dst) || dst + n > store.length || srcOffset + n > src.length) {
            throw new RangeError('bufferSubData: out of range: ' + ints.join(', '));
        }
        shadow.uploads.push([dstByte, n * 4]);
        shadow.floats += n;
        if (dropSecond && shadow.uploads.length === 2) return;
        store.set(new Uint32Array(src.buffer, src.byteOffset + srcOffset * 4, n), dst);
    });
    wrap('drawArrays', function () { shadow.draws++; });
    wrap('drawArraysInstanced', function () { shadow.draws++; });

    // Words of the live range where the stored buffer differs from the ring.
    shadow.mismatches = function (chart) {
        const store = stores.get(shadow.data);
        const words = wordsOf(chart._xy);
        let bad = 0;
        for (let i = 0; i < chart._xyCount * 2; i++) if (store[i] !== words[i]) bad++;
        return bad;
    };
    return shadow;
}

function wordsOf(f32) {
    return new Uint32Array(f32.buffer, f32.byteOffset, f32.length);
}

function openRig(kind, opts) {
    const shadow = makeShadow(opts.dropSecond === true);
    const queue = [];
    installDomShim(shadow.gl);
    global.requestAnimationFrame = function (fn) { queue.push(fn); return queue.length; };
    const chart = CHARTS[kind].make({ data: ramp(opts.start || 0), width: 400, height: 200 });
    if (opts.capacity) chart.setCapacity(opts.capacity);
    chart.mount(_makeCanvas(shadow.gl));
    return {
        chart: chart,
        shadow: shadow,
        // Run the queued draw; the upload counters then describe this frame.
        frame: function () {
            shadow.uploads.length = 0;
            shadow.floats = 0;
            shadow.draws = 0;
            const run = queue.splice(0);
            for (let i = 0; i < run.length; i++) run[i]();
            return shadow;
        },
        close: function () {
            chart.unmount();
            uninstallDomShim();
        }
    };
}

function withRig(kind, opts, body) {
    const rig = openRig(kind, opts);
    try { body(rig, rig.chart); } finally { rig.close(); }
}

function ramp(n) {
    const xs = new Float32Array(n);
    const ys = new Float32Array(n);
    for (let i = 0; i < n; i++) { xs[i] = -i - 1; ys[i] = (i * 13) & 511; }
    return { xs: xs, ys: ys };
}

let _tick = 1;
function points(n) {
    const out = new Float32Array(n * 2);
    for (let i = 0; i < n; i++) { out[i * 2] = _tick; out[i * 2 + 1] = _tick + 0.5; _tick++; }
    return out;
}

/** `good` whole points, then one whose x throws on conversion, then two more. */
function throwingPoints(good) {
    const out = Array.from(points(good + 3));
    out[good * 2] = { valueOf: function () { throw new Error('boom'); } };
    return out;
}

// -------------------------------------------------------------------
// Seeded script (fuzz + golden)
// -------------------------------------------------------------------

function makePrng(seed) {
    let s = seed >>> 0;
    return function (n) {
        s ^= s << 13; s >>>= 0;
        s ^= s >>> 17;
        s ^= s << 5; s >>>= 0;
        return s % n;
    };
}

function randomBatch(rnd, floats) {
    const plain = rnd(3) === 0;
    const out = plain ? new Array(floats) : new Float32Array(floats);
    for (let i = 0; i < floats; i++) {
        out[i] = (rnd(200000) - 100000) / 64;
        if (plain && rnd(16) === 0) out[i] = rnd(2) === 0 ? NaN : undefined;
    }
    return out;
}

function hashFrame(hash, rig) {
    const chart = rig.chart;
    const calls = rig.shadow.gl.__calls;
    hash.update('#' + chart._xyCount + ':');
    hash.update(wordsOf(chart._xy).subarray(0, chart._xyCount * 2));
    hash.update(wordsOf(chart.activeDomain));
    for (let i = 0; i < calls.length; i++) {
        if (calls[i].name === 'bufferSubData') continue;
        hash.update(calls[i].name + '(');
        for (let k = 0; k < calls[i].args.length; k++) {
            const a = calls[i].args[k];
            hash.update((ArrayBuffer.isView(a) ? Array.from(a).join() : JSON.stringify(a)) + ',');
        }
        hash.update(')');
    }
}

/**
 * Drive `opts.charts` charts through random frames, next to a model of the
 * ring that knows how many floats and calls each frame may cost.
 */
function runScript(kind, opts) {
    const rnd = makePrng(opts.seed);
    const minDraw = CHARTS[kind].minDraw;
    const hash = opts.hash ? createHash('sha256') : null;
    const res = {
        drawn: 0, mismatched: 0, whole: 0, oneRange: 0, twoRange: 0, silent: 0,
        clear: 0, setCapacity: 0, growth: 0, dataErrors: [], lawErrors: [], hash: ''
    };

    for (let c = 0; c < opts.charts; c++) {
        // Every fifth chart runs at, or grows past, the default 2,048 ring.
        const big = c % 5 === 4;
        const bigKind = ((c / 5) | 0) % 4;
        const small = 4 + rnd(67);
        const start = !big ? rnd(3) * rnd(small) : [0, 2048, 3000, 2][bigKind];
        const preCap = !big ? small : bigKind === 3 ? 2049 + rnd(300) : 0;
        const rig = openRig(kind, { start: start, capacity: preCap, dropSecond: opts.dropSecond });
        const chart = rig.chart;

        let cap = preCap || 2048;
        let head = start, count = start, wrapped = false;
        let since = 0, whole = true;
        let pool = chart._xy;

        const append = function () {
            const span = rnd(2) === 0 ? 2 * cap + 4 : (cap >> 2) + 2;
            const n = rnd(span);
            const batch = randomBatch(rnd, n * 2 + rnd(2));
            if (n > 0 && chart._xy.length < cap * 2) whole = true;
            chart.appendPoints(batch);
            for (let i = 0; i < n; i++) {
                if (++head >= cap) { head = 0; wrapped = true; }
            }
            if (n > 0) count = wrapped ? cap : head;
            since += n;
        };
        const setCapacity = function () {
            const pick = rnd(8);
            const n = pick === 0 ? cap : pick === 1 ? 2049 + rnd(1000) : 4 + rnd(67);
            const noop = n === cap && chart._xy.length >= n * 2;
            chart.setCapacity(n);
            if (noop) return;
            if (count > n) count = n;
            cap = n;
            wrapped = count >= n;
            head = wrapped ? 0 : count;
            whole = true;
            res.setCapacity++;
        };
        const clear = function () {
            chart.clearPoints();
            head = 0; count = 0; wrapped = false; whole = true;
            res.clear++;
        };

        const frames = big ? 24 : 60;
        for (let f = 0; f < frames; f++) {
            const op = rnd(12);
            if (op === 0) {
                chart.redraw();
            } else {
                const appends = 1 + rnd(4);
                const at = rnd(appends + 1);
                for (let a = 0; a <= appends; a++) {
                    if (a === at && op === 1) clear();
                    if (a === at && op === 2) setCapacity();
                    if (a < appends) append();
                }
            }
            if (chart._xy !== pool) { pool = chart._xy; res.growth++; }

            const shadow = rig.frame();
            const where = kind + ' seed ' + opts.seed + ' chart ' + c + ' frame ' + f;
            if (chart._xyCount !== count) res.dataErrors.push(where + ': count ' + chart._xyCount + ', model ' + count);
            if (hash) hashFrame(hash, rig);
            shadow.gl.__calls.length = 0;
            if (shadow.draws === 0) {
                if (shadow.floats !== 0) res.lawErrors.push(where + ': upload without a draw');
                continue;
            }

            res.drawn++;
            const bad = shadow.mismatches(chart);
            if (bad > 0) {
                res.mismatched += bad;
                res.dataErrors.push(where + ': ' + bad + ' words differ');
            }
            if (count < minDraw) res.dataErrors.push(where + ': drew ' + count + ' points');
            const all = whole || since >= cap;
            const floats = all ? 2 * count : 2 * Math.min(since, count);
            const calls = floats === 0 ? 0 : (all || head >= since || head === 0) ? 1 : 2;
            if (shadow.floats !== floats || shadow.uploads.length !== calls) {
                res.lawErrors.push(where + ': ' + shadow.floats + ' floats in ' + shadow.uploads.length +
                    ' calls, want ' + floats + ' in ' + calls);
            }
            if (all) res.whole++;
            else if (calls === 0) res.silent++;
            else if (calls === 1) res.oneRange++;
            else res.twoRange++;
            since = 0;
            whole = false;
        }
        rig.close();
    }
    if (hash) res.hash = hash.digest('hex');
    return res;
}

const FUZZ_OPTS = { seed: 0x51ab7e, charts: 60 };
const GOLDEN_OPTS = { seed: 0x2c0de, charts: 20, hash: true };

const _fuzzed = {};
function fuzz(kind) {
    return _fuzzed[kind] || (_fuzzed[kind] = runScript(kind, FUZZ_OPTS));
}

// -------------------------------------------------------------------
// Tests, once per chart
// -------------------------------------------------------------------

const CAP = 4096;

/** A chart with a full, drawn 4,096-point ring whose head sits at `head`. */
function withFullRing(kind, head, body) {
    withRig(kind, { capacity: CAP }, function (rig, chart) {
        chart.appendPoints(points(CAP + head));
        const s = rig.frame();
        assert.deepEqual(s.uploads, [[0, CAP * 8]]);
        assert.equal(s.mismatches(chart), 0);
        body(rig, chart);
    });
}

for (const kind of KINDS) {
    const name = 'ring upload (' + kind + '): ';

    test(name + 'one point into a full ring sends 8 bytes', function () {
        withFullRing(kind, 0, function (rig, chart) {
            let bytes = 0;
            for (let i = 0; i < 1000; i++) {
                chart.appendPoints(points(1));
                const s = rig.frame();
                assert.deepEqual(s.uploads, [[i * 8, 8]]);
                bytes += s.floats * 4;
            }
            assert.equal(bytes, 8000);
            assert.equal(rig.shadow.mismatches(chart), 0);
        });
    });

    test(name + 'a wrap sends two ranges, ending on the last slot sends one', function () {
        withFullRing(kind, CAP - 1, function (rig, chart) {
            chart.appendPoints(points(3));
            const s = rig.frame();
            assert.deepEqual(s.uploads, [[32760, 8], [0, 16]]);
            assert.equal(s.mismatches(chart), 0);
        });
        withFullRing(kind, CAP - 1, function (rig, chart) {
            chart.appendPoints(points(1));
            const s = rig.frame();
            assert.deepEqual(s.uploads, [[32760, 8]]);
            assert.equal(s.mismatches(chart), 0);
        });
    });

    test(name + 'a full ring or more pending goes up whole, in one call', function () {
        const cases = [[CAP], [CAP + 1], [2000, 2096], [3 * CAP], [CAP, CAP, CAP], [CAP + 5, 7]];
        for (const sizes of cases) {
            withFullRing(kind, 100, function (rig, chart) {
                for (const n of sizes) chart.appendPoints(points(n));
                const s = rig.frame();
                assert.deepEqual(s.uploads, [[0, 32768]], 'batches ' + sizes);
                assert.equal(s.mismatches(chart), 0);
                chart.appendPoints(points(1));
                assert.equal(rig.frame().floats, 2, 'the frame after batches ' + sizes);
                assert.equal(rig.shadow.mismatches(chart), 0);
            });
        }
    });

    test(name + 'a batch that throws midway is covered by a later upload', function () {
        for (const drawBetween of [false, true]) {
            withFullRing(kind, 100, function (rig, chart) {
                assert.throws(function () { chart.appendPoints(throwingPoints(3)); }, /boom/);
                if (drawBetween) { chart.redraw(); rig.frame(); }
                chart.appendPoints(points(2));
                const s = rig.frame();
                assert.equal(s.mismatches(chart), 0, 'draw between: ' + drawBetween);
                assert.ok(s.floats < 2 * CAP, 'still a partial upload');
            });
        }
    });

    test(name + 'a throw followed by a whole upload leaves no gap', function () {
        // The mount upload is still due when the batch throws. It covers the
        // 10 live points only, not the 3 the batch left past them.
        withRig(kind, { start: 10 }, function (rig, chart) {
            assert.throws(function () { chart.appendPoints(throwingPoints(3)); }, /boom/);
            assert.deepEqual(rig.frame().uploads, [[0, 80]]);
            chart.appendPoints(points(2));
            const s = rig.frame();
            assert.equal(chart._xyCount, 15);
            assert.equal(s.mismatches(chart), 0);
        });
    });

    test(name + 'a buffer that grows inside an append goes up whole', function () {
        // Mounted at 2,048 points, so the first append must grow the buffer.
        // The mount upload is already done: only the growth can ask for a whole one.
        withRig(kind, { start: 10, capacity: 3000 }, function (rig, chart) {
            assert.deepEqual(rig.frame().uploads, [[0, 80]]);
            const pool = chart._xy;
            chart.appendPoints(points(2));
            assert.notEqual(chart._xy, pool);
            const s = rig.frame();
            assert.deepEqual(s.uploads, [[0, 96]]);
            assert.equal(s.mismatches(chart), 0);
        });
    });

    test(name + 'a throw past the wrap, then a whole upload, leaves no gap', function () {
        // Slots 10, 11 and 0 are written before the throw; the mount upload
        // that is still due covers slots 0..9 only.
        withRig(kind, { start: 10, capacity: 12 }, function (rig, chart) {
            assert.throws(function () { chart.appendPoints(throwingPoints(3)); }, /boom/);
            assert.deepEqual(rig.frame().uploads, [[0, 80]]);
            chart.appendPoints(points(1));
            const s = rig.frame();
            assert.equal(chart._xyCount, 12);
            assert.equal(s.mismatches(chart), 0);
        });
    });

    test(name + 'a negative length is ignored', function () {
        withFullRing(kind, 100, function (rig, chart) {
            chart.appendPoints({ length: -4 });
            assert.equal(rig.frame().floats, 0);
            chart.appendPoints(points(3));
            const s = rig.frame();
            assert.deepEqual(s.uploads, [[800, 24]]);
            assert.equal(s.mismatches(chart), 0);
        });
    });

    test(name + 'fuzz: the GL buffer equals the ring on every drawn frame', function () {
        const r = fuzz(kind);
        assert.deepEqual(r.dataErrors.slice(0, 5), []);
        assert.equal(r.mismatched, 0);
        assert.ok(r.drawn >= 2000, 'drawn frames: ' + r.drawn);
        for (const k of ['whole', 'oneRange', 'twoRange', 'silent', 'clear', 'setCapacity', 'growth']) {
            assert.ok(r[k] > 0, 'the script never reached a "' + k + '" frame');
        }
    });

    test(name + 'fuzz: a frame sends exactly the points appended since the last', function () {
        assert.deepEqual(fuzz(kind).lawErrors.slice(0, 5), []);
    });

    test(name + 'control: dropping the second range of a wrap is caught', function () {
        const r = runScript(kind, Object.assign({}, FUZZ_OPTS, { dropSecond: true }));
        assert.ok(r.twoRange > 0);
        assert.ok(r.mismatched > 0, 'the shadow compare can not fail');
    });

    test(name + 'golden: ring, domain and every other GL call are unchanged', function () {
        const r = runScript(kind, GOLDEN_OPTS);
        assert.ok(r.drawn > 500, 'drawn frames: ' + r.drawn);
        assert.equal(r.hash, GOLDEN[kind]);
    });
}
