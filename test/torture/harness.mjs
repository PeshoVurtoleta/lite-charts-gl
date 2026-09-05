// Shared torture harness for @zakkster/lite-charts-gl.
// Modeled on LiteCharts/test/torture/harness.mjs -- same gate wrappers,
// same seeded PRNG, same fail semantics -- with GL-specific additions:
// a manual rAF pump (so tiers decide exactly when draws run), a cached-rect
// event canvas (the unit-suite shim allocates a fresh rect per
// getBoundingClientRect call, which would pollute a zero-alloc window),
// and a zero-alloc shared-event dispatcher for pointer storms.
//
// Two-channel gating rationale (inherited from the LiteCharts harness):
//   - Retained plain-object heap is INVISIBLE to RULES: Node delivers 'gc'
//     PerformanceObserver entries ASYNCHRONOUSLY, so measureOps' synchronous
//     gc.major read can be 0 on an undelivered window, and a loop retaining
//     plain (non-ArrayBuffer) objects slips past maxMajor/
//     maxArrayBuffersGrowth. measureAllocs' surviving-bytes channel
//     (min-over-batches, each batch bracketed by a forced collection) is the
//     binding retention gate -- runAllocsGate wires it to ALLOC_RULES for
//     the zero-claim tiers.
//   - SCOPE LIMIT: everything here runs against the mock GL from
//     test/mock-gl.mjs (quiet mode). The gates prove the LIBRARY'S JS-side
//     allocation and retention behavior; they do not measure driver-side
//     GPU cost. Real-GPU validation is deferred (brief D5 / ROADMAP).

import {
    measureOps, checkNoGc, measureAllocs, checkAllocs
} from '@zakkster/lite-gc-profiler';
import {
    stats, createRegistry, setDefaultRegistry
} from '@zakkster/lite-signal';
import { _makeInteractiveCanvas, _installInteractiveDomShim } from '../mock-gl.mjs';

// The soak tier churns thousands of charts (3 effects + several signals
// each); give the default registry generous headroom so pool capacity is
// never the thing a gate measures.
setDefaultRegistry(createRegistry({ maxNodes: 1 << 17 }));

/** Seeded replay: TORTURE_SEED=<uint32> node --expose-gc test/torture.mjs */
export const SEED = (function () {
    const s = Number(process.env.TORTURE_SEED) >>> 0;
    return s === 0 ? 0x9e3779b9 : s;   // xorshift32 must not be seeded 0
})();

/** Deliberately-broken control mode: injects a retained allocation into T6. */
export const BREAK = process.env.CHARTS_GL_TORTURE_BREAK === '1';

/** GC-event budget for runOpsGate windows. Never widen to make a gate pass. */
export const RULES = Object.freeze({ maxMajor: 0, maxPauseMs: 4, maxArrayBuffersGrowth: 0 });

/** Retention budget for runAllocsGate windows. */
export const ALLOC_RULES = Object.freeze({ maxBytesPerCall: 0 });

/** Smallest object V8 can heap-place; the floor of any real retention regression. */
export const MIN_HEAP_OBJECT_BYTES = 16;

/** Seeded xorshift32 -> () => uint32. */
export function makePrng(seed) {
    let s = seed >>> 0;
    return function () {
        s ^= s << 13; s >>>= 0;
        s ^= s >> 17;
        s ^= s << 5;  s >>>= 0;
        return s;
    };
}

/** Hard failure: print and exit non-zero. stdout stays clean for the runner. */
export function die(msg) {
    process.stderr.write('torture: FAIL -- ' + msg + '\n');
    process.exit(1);
}

/**
 * Assertion whose message is built ONLY on failure -- a template literal
 * per hot iteration would itself fail the alloc gates.
 */
export function check(cond, msgThunk) {
    if (!cond) die(msgThunk());
}

/**
 * GC-event gate: run `fn` under measureOps and check the summary against
 * RULES. Returns { report, summary, bytesPerOp }.
 */
export function runOpsGate(fn, opts) {
    const res = measureOps(fn, {
        ops: opts.ops,
        warmup: opts.warmup === undefined ? 0 : opts.warmup,
        stabilize: 'deep'
    });
    return { report: checkNoGc(res.summary, RULES), summary: res.summary, bytesPerOp: res.bytesPerOp };
}

/**
 * Retention gate: run `fn` under measureAllocs (surviving bytes per call,
 * min over batches, each batch bracketed by a forced collection) and check
 * against ALLOC_RULES. `ok` only when the verdict is a settled pass.
 */
export function runAllocsGate(fn, opts) {
    const result = measureAllocs(fn, {
        iterations: opts.iterations,
        batches: opts.batches === undefined ? 8 : opts.batches,
        warmup: opts.warmup === undefined ? opts.iterations : opts.warmup
    });
    const report = checkAllocs(result, ALLOC_RULES);
    return {
        report: report,
        result: result,
        bytesPerCall: result.bytesPerCall,
        ok: report.verdict === 'pass' && result.settled === true
    };
}

/** One-line ops-rejection diagnostic. */
export function allocFailMsg(tag, report, summary) {
    let v = '';
    for (let i = 0; i < report.violations.length; i++) {
        const x = report.violations[i];
        v += ' ' + x.metric + ' limit=' + x.limit + ' actual=' + x.actual;
    }
    return tag + ': ops gate rejected --' + v +
        ' | major=' + summary.gc.major + ' minor=' + summary.gc.minor +
        ' maxMs=' + summary.gc.maxMs.toFixed(2);
}

/** One-line retention-rejection diagnostic. */
export function allocsFailMsg(tag, r) {
    return tag + ': retention gate rejected -- verdict=' + r.report.verdict +
        ' settled=' + r.result.settled + ' bytesPerCall=' + r.bytesPerCall;
}

/** Force a collection and let async GC entries + finalizers settle. */
export async function gcSettle(ms) {
    globalThis.gc();
    await new Promise(function (r) { setTimeout(r, ms === undefined ? 40 : ms); });
}

// -------------------------------------------------------------------
// Signal-graph instruments (lite-signal stats()).
// The executable form of "unmount() detaches from the signal graph".
// -------------------------------------------------------------------

export function graphSnapshot() {
    const s = stats();
    return { nodes: s.activeNodes, links: s.activeLinks };
}

export function graphDelta(before) {
    const s = stats();
    return { nodes: s.activeNodes - before.nodes, links: s.activeLinks - before.links };
}

// -------------------------------------------------------------------
// Torture DOM: interactive shim + a MANUAL rAF pump so tiers control
// exactly when coalesced draws run (and a hot window can exclude them).
// -------------------------------------------------------------------

const _RAF_SLOTS = 16;
const _rafQueue = new Array(_RAF_SLOTS).fill(null);
let _rafCount = 0;

/**
 * Install the interactive DOM shim wired to `mockGL`, then replace rAF
 * with a fixed-slot manual pump. Returns { pump, pending, uninstall }.
 * pump() runs every queued callback (callbacks scheduled DURING a pump
 * land in the next pump). Queue overflow dies -- it means runaway
 * scheduling, which coalesced _scheduleDraw should never produce.
 */
export function installTortureDom(mockGL) {
    _installInteractiveDomShim(mockGL);
    _rafCount = 0;
    global.requestAnimationFrame = function (fn) {
        if (_rafCount >= _RAF_SLOTS) die('manual rAF queue overflow (' + _RAF_SLOTS + ') -- runaway scheduling');
        _rafQueue[_rafCount++] = fn;
        return _rafCount;
    };
    global.cancelAnimationFrame = function () {};
    return {
        pump: function () {
            const n = _rafCount;
            _rafCount = 0;
            for (let i = 0; i < n; i++) {
                const fn = _rafQueue[i];
                _rafQueue[i] = null;
                fn();
            }
        },
        pending: function () { return _rafCount; },
        uninstall: function () {
            for (let i = 0; i < _RAF_SLOTS; i++) _rafQueue[i] = null;
            _rafCount = 0;
            delete global.document;
            delete global.window;
            delete global.HTMLCanvasElement;
            delete global.HTMLElement;
            delete global.requestAnimationFrame;
            delete global.cancelAnimationFrame;
        }
    };
}

/**
 * Event-capable canvas for gate windows: same shape as the unit suite's
 * interactive canvas, but getBoundingClientRect returns ONE cached rect
 * (the library calls it per pointer event -- a fresh mock rect per call
 * would charge the mock's allocation to the library's gate).
 */
export function makeEventCanvas(mockGL, w, h) {
    const canvas = _makeInteractiveCanvas(mockGL);
    canvas.clientWidth = w;
    canvas.clientHeight = h;
    const rect = { left: 0, top: 0, right: w, bottom: h, width: w, height: h };
    canvas.getBoundingClientRect = function () { return rect; };
    return canvas;
}

/** Count live listeners on a canvas (or the shim window's _listeners map). */
export function listenerCount(listeners) {
    let n = 0;
    for (const k in listeners) n += listeners[k].length;
    return n;
}

// -------------------------------------------------------------------
// Event dispatch, two speeds.
// -------------------------------------------------------------------

function _noopPreventDefault() {}

// Zero-alloc dispatch: MUTATE one module-level record. Hot loops only.
const _sharedEvent = {
    type: '',
    pointerId: 1,
    clientX: 0,
    clientY: 0,
    shiftKey: false,
    ctrlKey: false,
    altKey: false,
    metaKey: false,
    deltaY: 0,
    key: '',
    preventDefault: _noopPreventDefault
};

export function fireShared(canvas, type, x, y, shiftKey, deltaY) {
    _sharedEvent.type = type;
    _sharedEvent.clientX = x;
    _sharedEvent.clientY = y;
    _sharedEvent.shiftKey = shiftKey === true;
    _sharedEvent.deltaY = deltaY === undefined ? 0 : deltaY;
    canvas.dispatchEvent(_sharedEvent);
}

// Allocating event factory; correctness tiers only, never inside a gate.
export function makeEvent(type, x, y, opts) {
    const e = {
        type: type,
        pointerId: 1,
        clientX: x,
        clientY: y,
        shiftKey: false,
        ctrlKey: false,
        altKey: false,
        metaKey: false,
        deltaY: 0,
        key: '',
        preventDefault: _noopPreventDefault
    };
    if (opts) {
        for (const k in opts) e[k] = opts[k];
    }
    return e;
}

/**
 * opts.throttle factory that runs the handler synchronously -- pointer
 * storms and pan/zoom laws must not depend on rAF timing or allocate
 * timer machinery inside a gate window.
 */
export function syncThrottle() {
    return function (cb) { cb(); };
}
