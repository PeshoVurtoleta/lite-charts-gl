// T0 -- metamorphic laws over the pure surface + pan/zoom/brush math
// through the public interaction pipeline. No gates here, only
// falsifiable invariants; a pin that documents shipped fail-open
// behavior says so in its message (documented, not endorsed).

import {
    createLineChartGL,
    computeDomainInto,
    createLinearScale,
    linearTicks,
    formatTickNumber,
    parseColorInto,
    decimateLTTB,
    attachInteractions
} from '../../ChartsGL.js';
import { makeMockGL } from '../mock-gl.mjs';
import {
    SEED, makePrng, die, check,
    installTortureDom, makeEventCanvas, makeEvent, syncThrottle
} from './harness.mjs';

const EPS_REL = 1e-9;

function relClose(a, b, eps) {
    const scale = Math.max(Math.abs(a), Math.abs(b), 1);
    return Math.abs(a - b) <= scale * (eps === undefined ? EPS_REL : eps);
}

/**
 * The LTTB endpoint law as a standalone checker so t9 can prove it bites
 * on a deliberately broken decimator. Returns null on pass, a message on
 * violation.
 */
export function checkLttbEndpoints(decimateFn, inXY, inCount, targetCount, outXY) {
    const n = decimateFn(inXY, inCount, targetCount, outXY);
    if (n < 2) return 'wrote ' + n + ' points, cannot check endpoints';
    if (outXY[0] !== inXY[0] || outXY[1] !== inXY[1]) {
        return 'first output point (' + outXY[0] + ',' + outXY[1] +
            ') != first input point (' + inXY[0] + ',' + inXY[1] + ')';
    }
    const lo = (n - 1) * 2;
    const li = (inCount - 1) * 2;
    if (outXY[lo] !== inXY[li] || outXY[lo + 1] !== inXY[li + 1]) {
        return 'last output point (' + outXY[lo] + ',' + outXY[lo + 1] +
            ') != last input point (' + inXY[li] + ',' + inXY[li + 1] + ')';
    }
    return null;
}

// ---- computeDomainInto ------------------------------------------------

function lawsDomainFold(prng) {
    const N = 257;
    const xy = new Float32Array(N * 2);
    for (let i = 0; i < N * 2; i++) xy[i] = ((prng() % 20000) - 10000) / 37;
    const domA = new Float64Array(4);
    computeDomainInto(xy, N * 2, domA);

    // Permutation invariance: shuffle point pairs, refold, identical result.
    const shuffled = new Float32Array(xy);
    for (let i = N - 1; i > 0; i--) {
        const j = prng() % (i + 1);
        const tx = shuffled[i * 2], ty = shuffled[i * 2 + 1];
        shuffled[i * 2] = shuffled[j * 2]; shuffled[i * 2 + 1] = shuffled[j * 2 + 1];
        shuffled[j * 2] = tx; shuffled[j * 2 + 1] = ty;
    }
    const domB = new Float64Array(4);
    computeDomainInto(shuffled, N * 2, domB);
    for (let k = 0; k < 4; k++) {
        check(domA[k] === domB[k], () => 'T0.domain: permutation changed fold [' + k + '] ' + domA[k] + ' -> ' + domB[k]);
    }

    // Envelope extension: folding a prefix yields a domain contained in the full fold.
    const domP = new Float64Array(4);
    computeDomainInto(xy, (N - 64) * 2, domP);
    check(domP[0] >= domA[0] && domP[1] >= domA[1] && domP[2] <= domA[2] && domP[3] <= domA[3],
        () => 'T0.domain: prefix fold escapes the full envelope');

    // Empty pin.
    const domE = new Float64Array(4);
    computeDomainInto(xy, 0, domE);
    check(domE[0] === 0 && domE[1] === 0 && domE[2] === 1 && domE[3] === 1,
        () => 'T0.domain: empty fold pin broke: [' + domE.join(',') + '] != [0,0,1,1]');

    // Zero-width pad pin: single point (5, 7) pads +-0.5 on both axes.
    const one = new Float32Array([5, 7]);
    const domO = new Float64Array(4);
    computeDomainInto(one, 2, domO);
    check(domO[0] === 4.5 && domO[1] === 6.5 && domO[2] === 5.5 && domO[3] === 7.5,
        () => 'T0.domain: zero-width pad pin broke: [' + domO.join(',') + ']');

    // Interior-NaN pin (shipped behavior, documented): NaN points after the
    // first are skipped by the < / > fold and the domain stays finite.
    const withNan = new Float32Array([1, 1, NaN, NaN, 3, 5]);
    const domN = new Float64Array(4);
    computeDomainInto(withNan, 6, domN);
    check(domN[0] === 1 && domN[1] === 1 && domN[2] === 3 && domN[3] === 5,
        () => 'T0.domain: interior-NaN pin broke: [' + domN.join(',') + ']');
}

// ---- createLinearScale ------------------------------------------------

function lawsLinearScale(prng) {
    for (let t = 0; t < 200; t++) {
        const dMin = ((prng() % 2000) - 1000) / 7;
        const dMax = dMin + 1 + (prng() % 1000) / 13;
        const rMin = (prng() % 100);
        const rMax = rMin + 10 + (prng() % 1000);
        const s = createLinearScale(dMin, dMax, rMin, rMax);
        check(s.map(dMin) === rMin && s.map(dMax) === rMax,
            () => 'T0.scale: endpoints not pinned: map(' + dMin + ')=' + s.map(dMin) + ' map(' + dMax + ')=' + s.map(dMax));
        for (let k = 0; k < 8; k++) {
            const v = dMin + (dMax - dMin) * ((prng() % 10001) / 10000);
            check(relClose(s.invert(s.map(v)), v), () => 'T0.scale: round-trip broke at v=' + v + ' got ' + s.invert(s.map(v)));
        }
        const v1 = dMin + (dMax - dMin) * 0.25;
        const v2 = dMin + (dMax - dMin) * 0.75;
        check(s.map(v1) < s.map(v2), () => 'T0.scale: not monotone');
    }
    // Degenerate pins.
    const flat = createLinearScale(3, 3, 0, 100);
    check(flat.map(999) === 0, () => 'T0.scale: zero-span map pin broke (expected rMin)');
    const flatR = createLinearScale(0, 10, 50, 50);
    check(flatR.invert(999) === 0, () => 'T0.scale: zero-range invert pin broke (expected dMin)');
}

// ---- linearTicks ------------------------------------------------------

function lawsLinearTicks(prng) {
    const out = new Float64Array(64);
    for (let t = 0; t < 300; t++) {
        const min = ((prng() % 20000) - 10000) / 11;
        const max = min + 0.001 + (prng() % 100000) / 17;
        const target = 2 + (prng() % 10);
        const n = linearTicks(min, max, target, out);
        check(n >= 1 && n <= out.length, () => 'T0.ticks: count out of bounds: ' + n);
        if (n >= 2) {
            const step = out[1] - out[0];
            check(step > 0, () => 'T0.ticks: non-positive step');
            for (let i = 1; i < n; i++) {
                check(out[i] > out[i - 1], () => 'T0.ticks: not strictly ascending at ' + i);
                check(relClose(out[i] - out[i - 1], step, 1e-6), () => 'T0.ticks: non-uniform spacing at ' + i);
            }
            // Nice-step law: step / 10^floor(log10) is one of {1, 2, 2.5, 5, 10}.
            const mag = Math.pow(10, Math.floor(Math.log10(step)));
            const norm = step / mag;
            check([1, 2, 2.5, 5, 10].some((m) => relClose(norm, m, 1e-6)),
                () => 'T0.ticks: step ' + step + ' not a nice multiple (norm=' + norm + ')');
            check(out[0] >= min - step * 1e-9, () => 'T0.ticks: first tick ' + out[0] + ' below min ' + min);
            // Shipped bound: the loop admits v <= max + step * 0.5.
            check(out[n - 1] <= max + step * 0.5 + step * 1e-9, () => 'T0.ticks: last tick ' + out[n - 1] + ' beyond shipped bound');
        }
    }
    // Degenerate + fail-closed pins.
    check(linearTicks(5, 5, 4, out) === 1 && out[0] === 5, () => 'T0.ticks: max<=min pin broke');
    let threw = false;
    try { linearTicks(0, 1, 5, [0, 0, 0]); } catch (e) { threw = e instanceof TypeError; }
    check(threw, () => 'T0.ticks: non-Float64Array outTicks did not throw TypeError (fail-closed pin)');
}

// ---- formatTickNumber -------------------------------------------------

function lawsFormat(prng) {
    check(formatTickNumber(0) === '0', () => 'T0.fmt: 0 pin broke');
    for (let t = 0; t < 500; t++) {
        const v = (((prng() % 2000001) - 1000000) / 997) * Math.pow(10, (prng() % 9) - 4);
        const a = formatTickNumber(v);
        const b = formatTickNumber(v);
        check(a === b, () => 'T0.fmt: nondeterministic for ' + v);
        for (let i = 0; i < a.length; i++) {
            check(a.charCodeAt(i) < 128, () => 'T0.fmt: non-ASCII output for ' + v + ': ' + a);
        }
        check(a.length > 0 && a[a.length - 1] !== '.', () => 'T0.fmt: dangling dot for ' + v + ': ' + a);
    }
    check(formatTickNumber(Infinity) === 'Infinity', () => 'T0.fmt: Infinity pin broke');
    check(formatTickNumber(NaN) === 'NaN', () => 'T0.fmt: NaN pin broke');
}

// ---- parseColorInto ---------------------------------------------------

function lawsParseColor() {
    const out = new Float32Array(4);
    parseColorInto('#fff', out);
    check(out[0] === 1 && out[1] === 1 && out[2] === 1 && out[3] === 1, () => 'T0.color: #fff pin broke');
    parseColorInto('#3b82f6', out);
    check(relClose(out[0], 0x3b / 255, 1e-6) && relClose(out[1], 0x82 / 255, 1e-6) && relClose(out[2], 0xf6 / 255, 1e-6),
        () => 'T0.color: #3b82f6 pin broke');
    parseColorInto('rgb(255, 0, 128)', out);
    check(out[0] === 1 && out[1] === 0 && relClose(out[2], 128 / 255, 1e-6), () => 'T0.color: rgb() pin broke');
    // Shipped behavior pins (documented, not endorsed):
    parseColorInto('rgba(10, 20, 30, 0.25)', out);
    check(out[3] === 1, () => 'T0.color: rgba() alpha is documented-ignored; expected a=1, got ' + out[3]);
    parseColorInto('oklch(0.7 0.1 200)', out);
    check(out[0] === 0 && out[1] === 0 && out[2] === 0 && out[3] === 1,
        () => 'T0.color: unparseable string must fall back to opaque black (documented)');
    parseColorInto(null, out);
    check(out[0] === 0 && out[1] === 0 && out[2] === 0 && out[3] === 1, () => 'T0.color: non-string fallback pin broke');
}

// ---- decimateLTTB -----------------------------------------------------

function lawsLttb(prng) {
    const CAP = 512;
    const inXY = new Float64Array(CAP * 2);
    const outXY = new Float64Array(CAP * 2);
    const outXY2 = new Float64Array(CAP * 2);

    function fill(n) {
        let x = 0;
        for (let i = 0; i < n; i++) {
            x += 0.5 + (prng() % 100) / 100;
            inXY[i * 2] = x;
            inXY[i * 2 + 1] = ((prng() % 20000) - 10000) / 53;
        }
    }

    // Pass-through identity.
    fill(37);
    const nPass = decimateLTTB(inXY, 37, 37, outXY);
    check(nPass === 37, () => 'T0.lttb: pass-through count ' + nPass);
    for (let i = 0; i < 74; i++) check(outXY[i] === inXY[i], () => 'T0.lttb: pass-through mutated data at ' + i);

    // Main laws over a sweep -- including targetCount == inCount - 1, the
    // tightest decimation, which is where a division-by-empty-bucket NaN
    // would surface if it were reachable.
    for (let inCount = 3; inCount <= 48; inCount++) {
        fill(inCount);
        for (let target = 3; target < inCount; target++) {
            const n = decimateLTTB(inXY, inCount, target, outXY);
            check(n === target, () => 'T0.lttb: count law broke: in=' + inCount + ' target=' + target + ' -> ' + n);
            const em = checkLttbEndpoints(decimateLTTB, inXY, inCount, target, outXY2);
            check(em === null, () => 'T0.lttb: ' + em + ' (in=' + inCount + ' target=' + target + ')');
            let prevX = -Infinity;
            for (let i = 0; i < n; i++) {
                const ox = outXY[i * 2], oy = outXY[i * 2 + 1];
                check(Number.isFinite(ox) && Number.isFinite(oy),
                    () => 'T0.lttb: non-finite output at ' + i + ' (in=' + inCount + ' target=' + target + ')');
                check(ox > prevX, () => 'T0.lttb: x-monotonicity broke at ' + i + ' (in=' + inCount + ' target=' + target + ')');
                prevX = ox;
                // Membership: the output point must be an input point.
                let found = false;
                for (let j = 0; j < inCount; j++) {
                    if (inXY[j * 2] === ox && inXY[j * 2 + 1] === oy) { found = true; break; }
                }
                check(found, () => 'T0.lttb: output point not in input (in=' + inCount + ' target=' + target + ' i=' + i + ')');
            }
            // Determinism.
            for (let i = 0; i < n * 2; i++) {
                check(outXY[i] === outXY2[i], () => 'T0.lttb: nondeterministic at float ' + i);
            }
        }
    }

    // A large tight case for the same NaN probe at scale.
    const BIG = 8192;
    const bigIn = new Float64Array(BIG * 2);
    const bigOut = new Float64Array(BIG * 2);
    let bx = 0;
    for (let i = 0; i < BIG; i++) {
        bx += 1;
        bigIn[i * 2] = bx;
        bigIn[i * 2 + 1] = Math.sin(i * 0.37) * 100 + ((prng() % 100) / 10);
    }
    for (const target of [BIG - 1, BIG - 2, BIG >> 1, 517, 3]) {
        const n = decimateLTTB(bigIn, BIG, target, bigOut);
        check(n === target, () => 'T0.lttb: big count law broke at target=' + target);
        for (let i = 0; i < n * 2; i++) {
            check(Number.isFinite(bigOut[i]), () => 'T0.lttb: big non-finite at ' + i + ' target=' + target);
        }
    }

    // Degenerate pins (shipped behavior).
    fill(10);
    const n2 = decimateLTTB(inXY, 10, 2, outXY);
    check(n2 === 2 && outXY[0] === inXY[0] && outXY[2] === inXY[18],
        () => 'T0.lttb: target=2 pin broke (first + last expected)');
    const n1 = decimateLTTB(inXY, 10, 1, outXY);
    check(n1 === 1 && outXY[0] === inXY[0], () => 'T0.lttb: target=1 pin broke');
    const n0 = decimateLTTB(inXY, 10, 0, outXY);
    check(n0 === 0, () => 'T0.lttb: target=0 pin broke, returned ' + n0);
}

// ---- pan / zoom / brush / hover math through the public pipeline ------

function lawsInteractions() {
    const gl = makeMockGL({ quiet: true });
    const dom = installTortureDom(gl);
    try {
        const canvas = makeEventCanvas(gl, 400, 200);
        const chart = createLineChartGL({
            data: [{ x: 0, y: 0 }, { x: 100, y: 50 }],
            width: 400, height: 200
        });
        chart.mount(canvas);
        const handle = attachInteractions(chart, {
            pan: true, zoom: true, brush: true, hover: false, throttle: syncThrottle
        });

        const d0 = chart.activeDomain;
        const startDom = [d0[0], d0[1], d0[2], d0[3]];

        // Pan invertibility: drag out and back to the anchor -> original domain.
        canvas.dispatchEvent(makeEvent('pointerdown', 100, 100));
        canvas.dispatchEvent(makeEvent('pointermove', 163, 137));
        canvas.dispatchEvent(makeEvent('pointermove', 100, 100));
        canvas.dispatchEvent(makeEvent('pointerup', 100, 100));
        const vPan = chart.view.peek();
        check(vPan !== null, () => 'T0.pan: view not set by drag');
        check(relClose(vPan.xMin, startDom[0], 1e-9) && relClose(vPan.xMax, startDom[2], 1e-9) &&
              relClose(vPan.yMin, startDom[1], 1e-9) && relClose(vPan.yMax, startDom[3], 1e-9),
            () => 'T0.pan: round-trip drag did not restore the domain: ' + JSON.stringify(vPan) + ' vs ' + startDom.join(','));
        chart.view.set(null);

        // Zoom anchor invariance: the data coordinate under the cursor is a
        // fixed point of the wheel transform. The handler reads the
        // Float32Array activeDomain and writes exact f64 into view, so the
        // before-state comes from a COPY of activeDomain and the after-state
        // from view.peek() -- reading activeDomain back would round the
        // observation to f32 and fail the law spuriously.
        const cx = 130, cy = 60;
        const a = chart.activeDomain;
        const aX0 = a[0], aY0 = a[1], aX1 = a[2], aY1 = a[3];
        const beforeX = aX0 + (cx / 400) * (aX1 - aX0);
        const beforeY = aY0 + ((200 - cy) / 200) * (aY1 - aY0);
        canvas.dispatchEvent(makeEvent('wheel', cx, cy, { deltaY: -300 }));
        const zv = chart.view.peek();
        check(zv !== null, () => 'T0.zoom: wheel did not set view');
        const afterX = zv.xMin + (cx / 400) * (zv.xMax - zv.xMin);
        const afterY = zv.yMin + ((200 - cy) / 200) * (zv.yMax - zv.yMin);
        check(relClose(beforeX, afterX, 1e-9) && relClose(beforeY, afterY, 1e-9),
            () => 'T0.zoom: anchor moved: (' + beforeX + ',' + beforeY + ') -> (' + afterX + ',' + afterY + ')');
        check(zv.xMax - zv.xMin < aX1 - aX0, () => 'T0.zoom: negative deltaY did not shrink the x span');

        // Zoom invertibility: equal and opposite wheel at the same cursor.
        canvas.dispatchEvent(makeEvent('wheel', cx, cy, { deltaY: 300 }));
        const c = chart.view.peek();
        check(relClose(c.xMin, startDom[0], 1e-6) && relClose(c.xMax, startDom[2], 1e-6) &&
              relClose(c.yMin, startDom[1], 1e-6) && relClose(c.yMax, startDom[3], 1e-6),
            () => 'T0.zoom: in+out did not restore the domain: ' + JSON.stringify(c));
        chart.view.set(null);

        // Brush ordering: any drag direction yields xMin<=xMax, yMin<=yMax;
        // pointerup commits.
        canvas.dispatchEvent(makeEvent('pointerdown', 300, 150, { shiftKey: true }));
        canvas.dispatchEvent(makeEvent('pointermove', 80, 40, { shiftKey: true }));
        canvas.dispatchEvent(makeEvent('pointerup', 80, 40, { shiftKey: true }));
        const br = chart.brush.peek();
        check(br !== null && br.committed === true, () => 'T0.brush: no committed brush after drag');
        check(br.xMin <= br.xMax && br.yMin <= br.yMax, () => 'T0.brush: rect not ordered: ' + JSON.stringify(br));
        chart.brush.set(null);

        // Escape cancels; the following pointerup must NOT commit.
        canvas.dispatchEvent(makeEvent('pointerdown', 100, 100, { shiftKey: true }));
        canvas.dispatchEvent(makeEvent('pointermove', 150, 120, { shiftKey: true }));
        global.window.dispatch(makeEvent('keydown', 0, 0, { key: 'Escape' }));
        check(chart.brush.peek() === null, () => 'T0.brush: Escape did not cancel');
        canvas.dispatchEvent(makeEvent('pointerup', 150, 120, { shiftKey: true }));
        check(chart.brush.peek() === null, () => 'T0.brush: pointerup after Escape committed a brush');

        handle.detach();

        // Hover: default hit test finds the near point, clears when far.
        const handle2 = attachInteractions(chart, {
            pan: false, zoom: false, brush: false, hover: true, throttle: syncThrottle
        });
        canvas.dispatchEvent(makeEvent('pointermove', 5, 195));
        const hv = chart.hover.peek();
        check(hv !== null && hv.dataIndex === 0, () => 'T0.hover: near point not hit: ' + JSON.stringify(hv));
        canvas.dispatchEvent(makeEvent('pointermove', 200, 60));
        check(chart.hover.peek() === null, () => 'T0.hover: far cursor did not clear hover');
        handle2.detach();

        chart.unmount();
    } finally {
        dom.uninstall();
    }
}

export function run() {
    const prng = makePrng(SEED);
    lawsDomainFold(prng);
    lawsLinearScale(prng);
    lawsLinearTicks(prng);
    lawsFormat(prng);
    lawsParseColor();
    lawsLttb(prng);
    lawsInteractions();
}
