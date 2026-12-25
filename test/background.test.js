// The background colour is parsed once, at construction. A draw reads four
// floats: no regex, no array. The table and the golden pin the pixels: they
// pass on c684f09 + 281fa139 (which parsed inside every draw) and here.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
    createLineChartGL, createScatterChartGL, createHeatmapChartGL, parseColorInto
} from '../ChartsGL.js';
import { makeMockGL, installDomShim, uninstallDomShim, _makeCanvas } from './mock-gl.mjs';

const DATA = { xs: new Float32Array([1, 2, 3]), ys: new Float32Array([5, 4, 6]) };
const CELLS = [[0, 1], [2, 3]];

const CHARTS = {
    line: { make: createLineChartGL, config: { data: DATA } },
    scatter: { make: createScatterChartGL, config: { data: DATA } },
    heatmap: { make: createHeatmapChartGL, config: { values: CELLS } }
};

// sha256 of goldenHash(kind), cut on the c684f09 + 281fa139 build.
const GOLDEN = {
    line: '897a82884f5b48f2a91f87bf9c18da9b1c6ea4ebb7fc3446dfa35a04797984ac',
    scatter: '61811f3804826f8659d62af67d10da6386c1b3c43947a46352307a8ce75c2c0a',
    heatmap: 'def6119b73b611811ebb078222ead0ff9131584ac5d0b087365cb44942c70833'
};

/** Mount one chart on a recording GL; `frame()` runs the queued draws. */
function withChart(kind, background, body) {
    const gl = makeMockGL();
    const queue = [];
    let chart = null;
    installDomShim(gl);
    try {
        global.requestAnimationFrame = function (fn) { queue.push(fn); return queue.length; };
        const config = { width: 400, height: 200, background: background };
        chart = CHARTS[kind].make(Object.assign(config, CHARTS[kind].config));
        chart.mount(_makeCanvas(gl));
        gl.__calls.length = 0;   // keep the draws, not the mount
        body(chart, gl, function frame() {
            const run = queue.splice(0);
            for (let i = 0; i < run.length; i++) run[i]();
        });
    } finally {
        if (chart) chart.unmount();
        uninstallDomShim();
    }
}

function callsTo(gl, name) {
    return gl.__calls.filter(function (c) { return c.name === name; });
}

/** Count regex runs, parseInt calls and Float32Array constructions in `body`. */
function spy(body) {
    const seen = { exec: 0, ints: 0, arrays: 0 };
    const realExec = RegExp.prototype.exec;
    const RealF32 = globalThis.Float32Array;
    const realParseInt = globalThis.parseInt;
    RegExp.prototype.exec = function (s) { seen.exec++; return realExec.call(this, s); };
    globalThis.parseInt = function (s, radix) { seen.ints++; return realParseInt(s, radix); };
    // A Proxy, so `instanceof Float32Array` keeps working.
    globalThis.Float32Array = new Proxy(RealF32, {
        construct: function (target, args) { seen.arrays++; return Reflect.construct(target, args); }
    });
    try {
        body();
    } finally {
        RegExp.prototype.exec = realExec;
        globalThis.Float32Array = RealF32;
        globalThis.parseInt = realParseInt;
    }
    return seen;
}

// JSON would turn -0 into 0 and Infinity into null: numbers go in as bytes.
function hashCalls(hash, calls) {
    for (let i = 0; i < calls.length; i++) {
        hash.update(calls[i].name + '(');
        for (const a of calls[i].args) {
            if (typeof a === 'number') hash.update(new Float64Array([a]));
            else if (ArrayBuffer.isView(a)) hash.update(a);
            else hash.update(String(JSON.stringify(a)));
            hash.update(',');
        }
        hash.update(')');
    }
}

/** Every GL call of draw, change, draw -- with and without a background. */
function goldenHash(kind) {
    const hash = createHash('sha256');
    for (const background of ['#336699', null]) {
        withChart(kind, background, function (chart, gl, frame) {
            // Hashed per frame: the log keeps the ring by reference.
            const step = function () { frame(); hashCalls(hash, gl.__calls); gl.__calls.length = 0; };
            step();
            if (kind === 'heatmap') {
                chart.setValueRange(-1, 9);
            } else {
                chart.setColor('#ff8800');
                step();
                chart.appendPoints([4, 7, 5, -2]);
            }
            step();
            chart.redraw();
            step();
        });
    }
    return hash.digest('hex');
}

// Background, then the r, g, b (0..255) and alpha that clearColor must get.
const TABLE = [
    ['#f80', 255, 136, 0, 1],
    ['#102030', 16, 32, 48, 1],
    ['rgb(10, 20, 30)', 10, 20, 30, 1],
    ['rgb(300,0,0)', 300, 0, 0, 1],
    ['nope', 0, 0, 0, 1],
    [7, 0, 0, 0, 1],
    [{}, 0, 0, 0, 1],
    [null, 0, 0, 0, 0],
    ['', 0, 0, 0, 0],
    [undefined, 0, 0, 0, 0]
];

test('background: control: the spies see one direct parse', function () {
    const seen = spy(function () { parseColorInto('#fff', new Float32Array(4)); });
    assert.deepEqual(seen, { exec: 1, ints: 3, arrays: 1 });
});

for (const kind of Object.keys(CHARTS)) {
    const name = 'background (' + kind + '): ';

    test(name + '100 draws run no regex, parseInt or new Float32Array', function () {
        withChart(kind, '#101418', function (chart, gl, frame) {
            const seen = spy(function () {
                for (let i = 0; i < 100; i++) { chart.redraw(); frame(); }
            });
            assert.equal(callsTo(gl, 'clear').length, 100);
            assert.deepEqual(seen, { exec: 0, ints: 0, arrays: 0 });
        });
    });

    test(name + 'clearColor gets the parsed colour, or 0,0,0,0 without one', function () {
        for (const [background, r, g, b, a] of TABLE) {
            withChart(kind, background, function (chart, gl, frame) {
                frame();
                chart.redraw();
                frame();
                const want = [Math.fround(r / 255), Math.fround(g / 255), Math.fround(b / 255), a];
                const calls = callsTo(gl, 'clearColor');
                assert.equal(calls.length, 2);
                for (const call of calls) {
                    // Strict deepEqual compares numbers with Object.is.
                    assert.deepEqual(call.args, want, 'background ' + JSON.stringify(background));
                }
            });
        }
    });

    // Regression pin: fails if the parsed background is shared between charts.
    test(name + 'a second chart does not change the first one\'s colour', function () {
        withChart(kind, '#102030', function (chart, gl, frame) {
            const config = { width: 400, height: 200, background: '#ffffff' };
            const other = CHARTS[kind].make(Object.assign(config, CHARTS[kind].config));
            try {
                frame();   // the draw queued by chart one's mount
                const calls = callsTo(gl, 'clearColor');
                assert.equal(calls.length, 1);
                assert.deepEqual(calls[0].args,
                    [Math.fround(16 / 255), Math.fround(32 / 255), Math.fround(48 / 255), 1]);
            } finally {
                other.unmount();
            }
        });
    });

    test(name + 'golden: every GL call of the draws is unchanged', function () {
        assert.equal(goldenHash(kind), GOLDEN[kind]);
    });
}
