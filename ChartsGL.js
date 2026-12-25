// @zakkster/lite-charts-gl v0.1.0
// -------------------------------------------------------------------
// WebGL2 chart companion to @zakkster/lite-charts. GPU-projected data
// series for the 100k-1M point range where Canvas2D chokes. Zero-GC
// render path: streaming vertex buffer with dirty-flag uploads (only the
// appended range after appendPoints), four scalar uniforms drive per-frame
// projection in the vertex shader, program cache compiles shaders exactly
// once per chart-type/kernel.
//
// Sibling to @zakkster/lite-charts (v1.16.0): identical config shape,
// identical `chart.view` signal, identical Scale duck-type. Users
// swap createLineChart -> createLineChartGL when they need the GPU
// path. No hard dep between the two packages.
//
// Copyright (c) 2026 Zahary Shinikchiev <shinikchiev@yahoo.com>
// MIT License.
// -------------------------------------------------------------------

import { signal, computed, effect, dispose } from '@zakkster/lite-signal';

/** Package version; string-equal to package.json (gated by the test suite). */
export const VERSION = '0.1.0';

// -------------------------------------------------------------------
// Feature detection
// -------------------------------------------------------------------

/**
 * `true` when WebGL2 is available. In Node / SSR / very old browsers,
 * false. Callers may branch on this to fall back to canvas-only charts.
 */
export const HAS_WEBGL2 = (function () {
    if (typeof document === 'undefined') return false;
    try {
        const canvas = document.createElement('canvas');
        const gl = canvas.getContext('webgl2');
        return gl != null;
    } catch (_) {
        return false;
    }
})();

// -------------------------------------------------------------------
// Shader sources
// -------------------------------------------------------------------
// The GPU handles data-space -> clip-space projection. Four scalar
// uniforms (uDomain: [dMinX, dMinY, dMaxX, dMaxY]) plus the plot
// dimensions fully specify the transform. No matrix required for 2D.

const _LINE_VERT_SRC = '#version 300 es\n' +
    'precision highp float;\n' +
    'layout(location = 0) in vec2 aData;\n' +
    'uniform vec4 uDomain;   // dMinX, dMinY, dMaxX, dMaxY\n' +
    'uniform vec2 uPlotSize; // plotWidth, plotHeight (pixels, unused in v0.1)\n' +
    'void main() {\n' +
    '    vec2 range = uDomain.zw - uDomain.xy;\n' +
    '    vec2 nrm = (aData - uDomain.xy) / range;   // [0..1]\n' +
    '    vec2 clip = nrm * 2.0 - 1.0;                // [-1..1]\n' +
    '    clip.y = -clip.y;                           // flip: canvas Y grows down\n' +
    '    gl_Position = vec4(clip, 0.0, 1.0);\n' +
    '}\n';

const _LINE_FRAG_SRC = '#version 300 es\n' +
    'precision highp float;\n' +
    'uniform vec4 uColor;\n' +
    'out vec4 outColor;\n' +
    'void main() {\n' +
    '    outColor = uColor;\n' +
    '}\n';

// -------------------------------------------------------------------
// Shader compilation utilities (exported for use across kernels)
// -------------------------------------------------------------------

/**
 * Compile a single GLSL shader. Throws with the info log on failure.
 * @param {WebGL2RenderingContext} gl
 * @param {number} type gl.VERTEX_SHADER or gl.FRAGMENT_SHADER
 * @param {string} source
 * @returns {WebGLShader}
 */
export function compileShader(gl, type, source) {
    const shader = gl.createShader(type);
    if (!shader) throw new Error('compileShader: createShader returned null');
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        const log = gl.getShaderInfoLog(shader) || '(no log)';
        gl.deleteShader(shader);
        throw new Error('compileShader: ' + log);
    }
    return shader;
}

/**
 * Compile and link a program from vertex + fragment source strings.
 * Attribute locations default to layout(location=N) as declared in the
 * shader. Throws with the link info log on failure.
 * @returns {WebGLProgram}
 */
export function compileProgram(gl, vertSrc, fragSrc) {
    const vs = compileShader(gl, gl.VERTEX_SHADER, vertSrc);
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, fragSrc);
    const program = gl.createProgram();
    if (!program) throw new Error('compileProgram: createProgram returned null');
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    // Shaders can be deleted after link.
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        const log = gl.getProgramInfoLog(program) || '(no log)';
        gl.deleteProgram(program);
        throw new Error('compileProgram: link failed: ' + log);
    }
    return program;
}

/**
 * Read + cache uniform locations by name. Returned object is a plain
 * dictionary of `WebGLUniformLocation` handles, safe to call
 * `gl.uniform*` on directly. Locations captured at cache time; caller
 * must invalidate the cache if the program is relinked.
 * @param {string[]} names
 * @returns {Record<string, WebGLUniformLocation | null>}
 */
export function cacheUniformLocations(gl, program, names) {
    const out = Object.create(null);
    for (let i = 0; i < names.length; i++) {
        out[names[i]] = gl.getUniformLocation(program, names[i]);
    }
    return out;
}

// -------------------------------------------------------------------
// Streaming vertex buffer
// -------------------------------------------------------------------
// A wrapper around a WebGLBuffer that owns a Float32Array view. When
// data changes, mark dirty; the render pass uploads via bufferSubData
// (not bufferData) so the GPU can keep the same GL buffer object.
// `dirty` uploads the whole live range. The line + scatter rings leave it
// unset on append and upload only the appended range (see _uploadRing).

// Growth doubles with an int32 shift, which stays positive up to this request.
const _MAX_BUFFER_FLOATS = 1 << 30;

/**
 * @typedef {Object} StreamingBuffer
 * @property {WebGLBuffer} glBuffer
 * @property {Float32Array} cpuData   the CPU-side view (may be resized on grow)
 * @property {number} capacityFloats  current CPU/GPU capacity in floats
 * @property {number} usedFloats      how many floats are logically live
 * @property {boolean} dirty          true if the CPU data has changed since last upload
 * @property {(newCapacityFloats: number) => void} ensureCapacity  RangeError above 2^30
 * @property {(gl: WebGL2RenderingContext) => void} upload
 * @property {(gl: WebGL2RenderingContext) => void} destroy
 */

/**
 * Create a streaming vertex buffer with an initial capacity.
 * Growing the buffer allocates a new Float32Array and a new WebGLBuffer;
 * this happens at attach time and on data-size changes, not per-frame.
 * @param {WebGL2RenderingContext} gl
 * @param {number} initialCapacityFloats
 * @returns {StreamingBuffer}
 */
export function createStreamingBuffer(gl, initialCapacityFloats) {
    let capacity = Math.max(4, initialCapacityFloats | 0);
    let cpuData = new Float32Array(capacity);
    let glBuffer = gl.createBuffer();
    if (!glBuffer) throw new Error('createStreamingBuffer: createBuffer returned null');
    gl.bindBuffer(gl.ARRAY_BUFFER, glBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, cpuData.byteLength, gl.DYNAMIC_DRAW);

    const state = {
        glBuffer: glBuffer,
        cpuData: cpuData,
        capacityFloats: capacity,
        usedFloats: 0,
        dirty: false,
        ensureCapacity: function (needed) {
            if (needed <= state.capacityFloats) return;
            if (needed > _MAX_BUFFER_FLOATS) {
                throw new RangeError('ensureCapacity: ' + needed +
                    ' floats is over the limit of ' + _MAX_BUFFER_FLOATS);
            }
            // Grow to next power-of-2 for amortized O(1) growth.
            let newCap = state.capacityFloats;
            while (newCap < needed) newCap <<= 1;
            const newCpu = new Float32Array(newCap);
            newCpu.set(state.cpuData.subarray(0, state.usedFloats));
            state.cpuData = newCpu;
            state.capacityFloats = newCap;
            // Reallocate the GL buffer at the new size.
            gl.bindBuffer(gl.ARRAY_BUFFER, state.glBuffer);
            gl.bufferData(gl.ARRAY_BUFFER, newCpu.byteLength, gl.DYNAMIC_DRAW);
            state.dirty = true;
        },
        upload: function (glCtx) {
            if (!state.dirty || state.usedFloats === 0) return;
            glCtx.bindBuffer(glCtx.ARRAY_BUFFER, state.glBuffer);
            // Upload only the live subarray.
            glCtx.bufferSubData(glCtx.ARRAY_BUFFER, 0,
                state.cpuData, 0, state.usedFloats);
            state.dirty = false;
        },
        destroy: function (glCtx) {
            if (state.glBuffer) {
                glCtx.deleteBuffer(state.glBuffer);
                state.glBuffer = null;
            }
            state.cpuData = null;
            state.capacityFloats = 0;
            state.usedFloats = 0;
        }
    };
    return state;
}

/**
 * Ring capacity in points for a setCapacity(n) request: an integer, at least 4.
 * @throws {RangeError} if n is over half of _MAX_BUFFER_FLOATS (2 floats per point)
 */
function _ringCapacity(n) {
    if (n > _MAX_BUFFER_FLOATS / 2) {
        throw new RangeError('setCapacity: ' + n +
            ' points is over the limit of ' + _MAX_BUFFER_FLOATS / 2);
    }
    // Clamp before |0, which would wrap a large negative n to a positive one.
    return Math.max(4, Math.max(0, n) | 0);
}

/**
 * Flush a ring buffer before a draw. A dirty buffer uploads whole;
 * otherwise only the `pending` points written before slot `head` go up,
 * in two ranges when they wrap. While the buffer is not dirty, callers
 * keep pending < cap.
 */
function _uploadRing(gl, buf, pending, head, cap) {
    if (buf.dirty) { buf.upload(gl); return; }
    if (pending === 0) return;
    gl.bindBuffer(gl.ARRAY_BUFFER, buf.glBuffer);
    const start = head - pending;
    if (start >= 0) {
        gl.bufferSubData(gl.ARRAY_BUFFER, start * 8, buf.cpuData, start * 2, pending * 2);
        return;
    }
    const tail = start + cap;
    gl.bufferSubData(gl.ARRAY_BUFFER, tail * 8, buf.cpuData, tail * 2, -start * 2);
    // Length 0 means "to the end of the array" in WebGL2, not "nothing".
    if (head > 0) gl.bufferSubData(gl.ARRAY_BUFFER, 0, buf.cpuData, 0, head * 2);
}

// -------------------------------------------------------------------
// Domain fit helpers
// -------------------------------------------------------------------
// Fold points into a min/max domain in one pass. Zero-alloc -- writes
// into a caller-owned Float64Array(4) laid out [dMinX, dMinY, dMaxX, dMaxY].

/**
 * Compute the tight [dMin, dMax] envelope of packed xy floats.
 * Writes into `outDomain` which must be a Float64Array of length 4:
 *   [dMinX, dMinY, dMaxX, dMaxY].
 * @param {Float32Array} xy  interleaved [x0, y0, x1, y1, ...]
 * @param {number} usedFloats  how many floats are valid (2 * pointCount)
 * @param {Float64Array} outDomain
 */
export function computeDomainInto(xy, usedFloats, outDomain) {
    if (usedFloats === 0) {
        outDomain[0] = 0; outDomain[1] = 0;
        outDomain[2] = 1; outDomain[3] = 1;
        return;
    }
    let minX = xy[0], minY = xy[1], maxX = xy[0], maxY = xy[1];
    for (let i = 2; i < usedFloats; i += 2) {
        const x = xy[i], y = xy[i + 1];
        if (x < minX) minX = x; else if (x > maxX) maxX = x;
        if (y < minY) minY = y; else if (y > maxY) maxY = y;
    }
    // Pad zero-width axes so the projection doesn't divide by zero.
    if (minX === maxX) { minX -= 0.5; maxX += 0.5; }
    if (minY === maxY) { minY -= 0.5; maxY += 0.5; }
    outDomain[0] = minX; outDomain[1] = minY;
    outDomain[2] = maxX; outDomain[3] = maxY;
}

// -------------------------------------------------------------------
// Config normalization
// -------------------------------------------------------------------
// Mirrors lite-charts's config surface: values can be static or a
// signal-accessor. Every value is wrapped as `() => value` so the
// engine always calls a function.

function _asAccessor(value) {
    if (typeof value === 'function') return value;
    return function constAccessor() { return value; };
}

function _extractXY(data, xKey, yKey) {
    // Accept either { xs, ys } SoA (zero-copy Float32Array) or row array.
    if (data && data.xs && data.ys && typeof data.xs.length === 'number') {
        return { xs: data.xs, ys: data.ys, count: data.xs.length };
    }
    if (!Array.isArray(data)) return { xs: new Float32Array(0), ys: new Float32Array(0), count: 0 };
    const n = data.length;
    const xs = new Float32Array(n);
    const ys = new Float32Array(n);
    const xAccess = typeof xKey === 'function' ? xKey :
                    typeof xKey === 'number' ? function (row) { return row[xKey]; } :
                                               function (row) { return row[xKey]; };
    const yAccess = typeof yKey === 'function' ? yKey :
                    typeof yKey === 'number' ? function (row) { return row[yKey]; } :
                                               function (row) { return row[yKey]; };
    for (let i = 0; i < n; i++) {
        const row = data[i];
        const xv = xAccess(row, i);
        const yv = yAccess(row, i);
        // Coerce Date -> ms (mirrors lite-charts convention).
        xs[i] = xv instanceof Date ? +xv : +xv;
        ys[i] = yv instanceof Date ? +yv : +yv;
    }
    return { xs: xs, ys: ys, count: n };
}

/**
 * Pack xs + ys arrays into a single interleaved xy Float32Array.
 * The result is what the vertex buffer holds: [x0, y0, x1, y1, ...].
 * Writes into `outXY`; caller ensures capacity.
 */
function _packInterleaved(xs, ys, count, outXY) {
    for (let i = 0; i < count; i++) {
        outXY[i * 2]     = xs[i];
        outXY[i * 2 + 1] = ys[i];
    }
}

// -------------------------------------------------------------------
// Color parsing
// -------------------------------------------------------------------
// Accept #rgb, #rrggbb, or rgb(r, g, b) strings; write RGBA [0..1] into
// caller-owned Float32Array(4). Alpha defaults to 1.

const _HEX_SHORT_RE = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i;
const _HEX_LONG_RE  = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i;
const _RGB_FUNC_RE  = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/;

/**
 * Parse a color string into a Float32Array(4) [r, g, b, a] in [0..1].
 * Writes into `out`. Falls back to opaque black on parse failure.
 */
export function parseColorInto(color, out) {
    out[3] = 1;
    if (typeof color !== 'string') { out[0] = 0; out[1] = 0; out[2] = 0; return; }
    const m3 = _HEX_SHORT_RE.exec(color);
    if (m3) {
        out[0] = parseInt(m3[1] + m3[1], 16) / 255;
        out[1] = parseInt(m3[2] + m3[2], 16) / 255;
        out[2] = parseInt(m3[3] + m3[3], 16) / 255;
        return;
    }
    const m6 = _HEX_LONG_RE.exec(color);
    if (m6) {
        out[0] = parseInt(m6[1], 16) / 255;
        out[1] = parseInt(m6[2], 16) / 255;
        out[2] = parseInt(m6[3], 16) / 255;
        return;
    }
    const mf = _RGB_FUNC_RE.exec(color);
    if (mf) {
        out[0] = (+mf[1]) / 255;
        out[1] = (+mf[2]) / 255;
        out[2] = (+mf[3]) / 255;
        return;
    }
    out[0] = 0; out[1] = 0; out[2] = 0;
}

// -------------------------------------------------------------------
// Program cache (module-scope, shared across all chart instances that
// use the same GL context)
// -------------------------------------------------------------------

const _PROGRAM_CACHE = new WeakMap();  // WebGL2RenderingContext -> { line: { program, uniforms } }

function _getLineProgram(gl) {
    let cache = _PROGRAM_CACHE.get(gl);
    if (!cache) {
        cache = Object.create(null);
        _PROGRAM_CACHE.set(gl, cache);
    }
    if (!cache.line) {
        const program = compileProgram(gl, _LINE_VERT_SRC, _LINE_FRAG_SRC);
        const uniforms = cacheUniformLocations(gl, program,
            ['uDomain', 'uPlotSize', 'uColor']);
        cache.line = { program: program, uniforms: uniforms };
    }
    return cache.line;
}

// -------------------------------------------------------------------
// createLineChartGL -- the primary export
// -------------------------------------------------------------------

const _DEFAULT_CONFIG = Object.freeze({
    width: 800,
    height: 400,
    color: '#3b82f6',
    lineWidth: 1.5,
    background: null,
    x: 'x',
    y: 'y'
});

/**
 * Build a WebGL2 line chart. Config surface mirrors lite-charts's
 * `createLineChart` -- swap the import when you hit the Canvas2D
 * ceiling and everything else stays the same.
 *
 * @param {Object} config
 * @param {Array|Object|Function} config.data  row[] / signal / SoA {xs, ys}
 * @param {string|number|Function} [config.x='x']
 * @param {string|number|Function} [config.y='y']
 * @param {number|Function} [config.width=800]
 * @param {number|Function} [config.height=400]
 * @param {string} [config.color='#3b82f6']
 * @param {number} [config.lineWidth=1.5]  currently draws as a strip (thin lines only)
 * @param {string|null} [config.background=null]
 * @returns {LineChartGL}
 */
export function createLineChartGL(config) {
    if (!config) throw new TypeError('createLineChartGL: config required');
    const cfg = Object.assign({}, _DEFAULT_CONFIG, config);
    if (cfg.data == null) throw new TypeError('createLineChartGL: config.data required');

    // Accessors -- same convention as lite-charts.
    const dataAccess   = _asAccessor(cfg.data);
    const widthAccess  = _asAccessor(cfg.width);
    const heightAccess = _asAccessor(cfg.height);

    // View signal -- the {xMin, xMax, yMin, yMax} envelope that governs
    // GPU projection. null on any axis means "follow the data domain."
    // Matches lite-charts's `chart.view` shape verbatim.
    const view = signal(null);

    // Runtime state (populated at mount).
    let gl = null;
    let canvas = null;
    let ownsCanvas = false;
    let programEntry = null;  // { program, uniforms }
    let vao = null;
    let buffer = null;
    // Pre-allocated scratch buffers (module-scope-lifetime, per-instance).
    const dataDomain = new Float64Array(4);   // dMinX, dMinY, dMaxX, dMaxY (from data)
    const activeDomain = new Float32Array(4); // dMinX, dMinY, dMaxX, dMaxY (uploaded to shader)
    const colorRgba = new Float32Array(4);
    const plotSize = new Float32Array(2);
    let pointCount = 0;
    // Ring buffer state (Session 5 streaming). ringHead is the next write
    // slot; ringCapacity caps writes before wrapping. `streaming` flips
    // true on the first appendPoints() and disposes the reactive data
    // effect so incoming stream chunks aren't clobbered by cfg.data.
    let ringHead = 0;
    let ringCapacity = 2048;
    let ringWrapped = false;
    let pendingPoints = 0;   // appended since the last upload
    let streaming = false;
    let disposed = false;
    const disposers = [];
    let drawScheduled = false;

    // Merge dataDomain + user view into activeDomain. Used by viewEffect
    // (subscribed to view + dataEffect chain) and by appendPoints (which
    // updates dataDomain synchronously without going through signals).
    function _updateActiveDomain() {
        const v = view.peek ? view.peek() : view();
        activeDomain[0] = (v && v.xMin != null) ? v.xMin : dataDomain[0];
        activeDomain[1] = (v && v.yMin != null) ? v.yMin : dataDomain[1];
        activeDomain[2] = (v && v.xMax != null) ? v.xMax : dataDomain[2];
        activeDomain[3] = (v && v.yMax != null) ? v.yMax : dataDomain[3];
    }

    // Reactive graph.
    // 1) Data effect: extract data, pack into streaming buffer, compute domain.
    // Signals are read BEFORE the guard check so lite-signal establishes
    // subscriptions on the initial pre-mount run. Otherwise a signal-based
    // `data`/`width`/`height` never re-fires this effect after mount.
    const dataEffect = effect(function updateData() {
        const raw = dataAccess();
        if (disposed || !buffer) return;
        const extracted = _extractXY(raw, cfg.x, cfg.y);
        const need = extracted.count * 2;
        buffer.ensureCapacity(need);
        _packInterleaved(extracted.xs, extracted.ys, extracted.count, buffer.cpuData);
        buffer.usedFloats = need;
        buffer.dirty = true;
        pointCount = extracted.count;
        // Static (non-streaming) mode: reset ring markers.
        ringHead = extracted.count;
        ringWrapped = false;
        computeDomainInto(buffer.cpuData, need, dataDomain);
        _scheduleDraw();
    });
    const _dataEffectDisposer = function () { dataEffect(); };
    _dataEffectDisposer._isDataEffect = true;
    disposers.push(_dataEffectDisposer);

    // 2) Size effect: canvas dimensions + plot uniform.
    const sizeEffect = effect(function updateSize() {
        // Read signals FIRST so subscriptions get established on the
        // initial pre-mount run (canvas is null then).
        const w = widthAccess() | 0;
        const h = heightAccess() | 0;
        if (disposed || !canvas) return;
        const dpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
        canvas.width = w * dpr;
        canvas.height = h * dpr;
        canvas.style.width = w + 'px';
        canvas.style.height = h + 'px';
        plotSize[0] = w;
        plotSize[1] = h;
        // Force axis overlay (and any other domainVersion subscriber) to
        // recalculate its data-to-pixel mapping. Without this, tick labels
        // stay pinned at the OLD canvas.clientWidth/Height after a resize
        // and end up hanging outside the new canvas bounds.
        domainVersion.set(domainVersion.peek() + 1);
        _scheduleDraw();
    });
    disposers.push(function () { sizeEffect(); });

    // 3) View effect: merge data domain + user view into activeDomain.
    const domainVersion = signal(0);
    const viewEffect = effect(function updateView() {
        if (disposed) return;
        const v = view();
        const xMin = v && v.xMin != null ? v.xMin : dataDomain[0];
        const yMin = v && v.yMin != null ? v.yMin : dataDomain[1];
        const xMax = v && v.xMax != null ? v.xMax : dataDomain[2];
        const yMax = v && v.yMax != null ? v.yMax : dataDomain[3];
        activeDomain[0] = xMin; activeDomain[1] = yMin;
        activeDomain[2] = xMax; activeDomain[3] = yMax;
        domainVersion.set(domainVersion.peek() + 1);
        _scheduleDraw();
    });
    disposers.push(function () { viewEffect(); });

    // Colors are parsed here, never in a draw; setColor() re-parses the series
    // color. With no background, bgRgba stays transparent black.
    parseColorInto(cfg.color, colorRgba);
    const bgRgba = new Float32Array(4);
    if (cfg.background) parseColorInto(cfg.background, bgRgba);

    // Draw coalescing.
    function _scheduleDraw() {
        if (drawScheduled || !gl) return;
        drawScheduled = true;
        const raf = (typeof requestAnimationFrame === 'function')
            ? requestAnimationFrame
            : function (fn) { setTimeout(fn, 16); };
        raf(function () {
            drawScheduled = false;
            if (disposed) return;
            _draw();
        });
    }

    function _draw() {
        if (!gl || !programEntry || !buffer) return;
        const w = canvas.width;
        const h = canvas.height;
        gl.viewport(0, 0, w, h);
        gl.clearColor(bgRgba[0], bgRgba[1], bgRgba[2], bgRgba[3]);
        gl.clear(gl.COLOR_BUFFER_BIT);
        if (pointCount < 2) return;   // nothing to draw

        gl.useProgram(programEntry.program);
        gl.bindVertexArray(vao);
        // Flush any pending buffer changes.
        _uploadRing(gl, buffer, pendingPoints, ringHead, ringCapacity);
        pendingPoints = 0;
        // Uniforms.
        gl.uniform4f(programEntry.uniforms.uDomain,
            activeDomain[0], activeDomain[1], activeDomain[2], activeDomain[3]);
        gl.uniform2f(programEntry.uniforms.uPlotSize, plotSize[0], plotSize[1]);
        gl.uniform4f(programEntry.uniforms.uColor,
            colorRgba[0], colorRgba[1], colorRgba[2], colorRgba[3]);
        if (!ringWrapped) {
            // Simple case: contiguous points from index 0 to pointCount.
            gl.drawArrays(gl.LINE_STRIP, 0, pointCount);
        } else {
            // Ring has wrapped. Draw two segments so LINE_STRIP doesn't
            // draw a diagonal jump between the newest and oldest points.
            // The visual "seam" between segments sits where the newest
            // meets the oldest -- exactly where a scrolling display expects.
            const seg1Count = ringCapacity - ringHead;
            if (seg1Count >= 2) {
                gl.drawArrays(gl.LINE_STRIP, ringHead, seg1Count);
            }
            if (ringHead >= 2) {
                gl.drawArrays(gl.LINE_STRIP, 0, ringHead);
            }
        }
    }

    // The chart handle returned to the caller.
    const chart = {
        // Public state
        get canvas() { return canvas; },
        get gl() { return gl; },
        get pointCount() { return pointCount; },
        get activeDomain() { return activeDomain; },
        get _xy() { return buffer ? buffer.cpuData : null; },
        get _xyCount() { return pointCount; },
        domainVersion: domainVersion,
        view: view,
        brush: signal(null),
        hover: signal(null),

        /**
         * Mount the chart. `target` may be a container HTMLElement
         * (a canvas will be created inside) or an existing
         * HTMLCanvasElement. Returns `chart` for chaining.
         */
        mount: function (target) {
            if (disposed) throw new Error('mount: chart is disposed');
            if (canvas) return chart;   // idempotent
            if (target instanceof HTMLCanvasElement) {
                canvas = target;
                ownsCanvas = false;
            } else if (target && typeof target.appendChild === 'function') {
                canvas = document.createElement('canvas');
                target.appendChild(canvas);
                ownsCanvas = true;
            } else {
                throw new TypeError('mount: target must be an HTMLElement or HTMLCanvasElement');
            }
            gl = canvas.getContext('webgl2', { antialias: true, premultipliedAlpha: true });
            if (!gl) throw new Error('mount: WebGL2 context not available');
            gl.enable(gl.BLEND);
            gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

            programEntry = _getLineProgram(gl);

            // VAO: bind the buffer to attribute 0 (aData: vec2).
            buffer = createStreamingBuffer(gl, 4096);
            vao = gl.createVertexArray();
            gl.bindVertexArray(vao);
            gl.bindBuffer(gl.ARRAY_BUFFER, buffer.glBuffer);
            gl.enableVertexAttribArray(0);
            gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
            gl.bindVertexArray(null);

            // Prime the reactive graph -- the effects didn't have `gl`
            // when they first ran; trigger a re-run now.
            const raw = dataAccess();
            const extracted = _extractXY(raw, cfg.x, cfg.y);
            const need = extracted.count * 2;
            buffer.ensureCapacity(need);
            _packInterleaved(extracted.xs, extracted.ys, extracted.count, buffer.cpuData);
            buffer.usedFloats = need;
            buffer.dirty = true;
            pointCount = extracted.count;
            ringHead = extracted.count;
            ringWrapped = false;
            computeDomainInto(buffer.cpuData, need, dataDomain);
            const v = view();
            activeDomain[0] = (v && v.xMin != null) ? v.xMin : dataDomain[0];
            activeDomain[1] = (v && v.yMin != null) ? v.yMin : dataDomain[1];
            activeDomain[2] = (v && v.xMax != null) ? v.xMax : dataDomain[2];
            activeDomain[3] = (v && v.yMax != null) ? v.yMax : dataDomain[3];
            domainVersion.set(domainVersion.peek() + 1);
            const w = widthAccess() | 0;
            const h = heightAccess() | 0;
            const dpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
            canvas.width = w * dpr;
            canvas.height = h * dpr;
            canvas.style.width = w + 'px';
            canvas.style.height = h + 'px';
            plotSize[0] = w;
            plotSize[1] = h;

            _scheduleDraw();
            return chart;
        },

        /**
         * Force a redraw without changing data.
         */
        redraw: function () { _scheduleDraw(); },

        /**
         * Update the fill color of the line series. Accepts the same
         * color-string forms as `config.color`. Triggers a redraw.
         */
        setColor: function (color) {
            parseColorInto(color, colorRgba);
            cfg.color = color;
            _scheduleDraw();
        },

        /**
         * Set the ring buffer capacity in points. Existing live data is
         * repacked to chronological order at positions [0, pointCount).
         * If the new capacity is smaller than the current point count, the
         * OLDEST points are dropped. Safe to call before or after mount,
         * and safe to call mid-stream (existing data is preserved intact).
         * @throws {RangeError} if n is over 536870912 (2^29); nothing changes
         */
        setCapacity: function (n) {
            const newCap = _ringCapacity(n);
            // No-op if capacity unchanged AND buffer already has room.
            if (newCap === ringCapacity && buffer && buffer.capacityFloats >= newCap * 2) {
                return;
            }
            if (!buffer) {
                // Before mount: just record the target capacity.
                ringCapacity = newCap;
                return;
            }
            buffer.ensureCapacity(newCap * 2);
            // Repack: bring live data to chronological order at [0, pointCount).
            // A wrapped ring stores data as [ringHead, oldCap) then [0, ringHead);
            // an unwrapped ring already has [0, pointCount).
            if (pointCount > 0 && ringWrapped) {
                const cpu = buffer.cpuData;
                const tmp = new Float32Array(pointCount * 2);
                const oldCap = ringCapacity;
                let readIdx = ringHead;
                for (let i = 0; i < pointCount; i++) {
                    tmp[i * 2]     = cpu[readIdx * 2];
                    tmp[i * 2 + 1] = cpu[readIdx * 2 + 1];
                    readIdx++;
                    if (readIdx >= oldCap) readIdx = 0;
                }
                for (let i = 0; i < pointCount * 2; i++) cpu[i] = tmp[i];
            }
            // Shrinking: drop oldest points to fit new capacity.
            if (pointCount > newCap) {
                const cpu = buffer.cpuData;
                const drop = pointCount - newCap;
                for (let i = 0; i < newCap * 2; i++) cpu[i] = cpu[(drop * 2) + i];
                pointCount = newCap;
            }
            ringCapacity = newCap;
            // Reset ring state to the repacked layout.
            if (pointCount >= newCap) {
                // Exactly full: next write wraps to position 0.
                ringHead = 0;
                ringWrapped = true;
            } else {
                // Room to grow: next write appends at pointCount.
                ringHead = pointCount;
                ringWrapped = false;
            }
            buffer.usedFloats = pointCount * 2;
            buffer.dirty = true;
            // Re-fold domain over the repacked live points (dropping the
            // uninitialized zeros that were causing the diagonal-to-origin
            // artifact) and notify subscribers.
            if (pointCount > 0) {
                computeDomainInto(buffer.cpuData, pointCount * 2, dataDomain);
                _updateActiveDomain();
                domainVersion.set(domainVersion.peek() + 1);
            }
            _scheduleDraw();
        },

        /**
         * Append points to the ring buffer. Input is interleaved xy
         * (either as a typed array or a regular array). On first call,
         * the chart switches to streaming mode: the reactive data effect
         * bound to config.data is disposed so it can't overwrite the ring.
         * Wraps when the ring is full (oldest points discarded).
         */
        appendPoints: function (xy) {
            if (!buffer || xy == null) return;
            const src = xy.length !== undefined ? xy : null;
            if (!src) return;
            const nNew = src.length >> 1;
            if (nNew <= 0) return;
            // Switch to streaming mode on first append.
            if (!streaming) {
                streaming = true;
                // Dispose the reactive data path so cfg.data changes can't
                // clobber the ring buffer.
                for (let i = 0; i < disposers.length; i++) {
                    if (disposers[i]._isDataEffect) {
                        try { disposers[i](); } catch (_) {}
                        disposers.splice(i, 1);
                        break;
                    }
                }
            }
            // Ensure buffer has room for the ring capacity.
            if (buffer.capacityFloats < ringCapacity * 2) {
                buffer.ensureCapacity(ringCapacity * 2);
            }
            // A batch that threw midway left ringHead past the live range,
            // out of reach of any whole upload since: go whole again.
            if (pointCount !== (ringWrapped ? ringCapacity : ringHead)) buffer.dirty = true;
            // Counted before the writes, so a batch that throws is covered.
            pendingPoints += nNew;
            if (pendingPoints >= ringCapacity) { buffer.dirty = true; pendingPoints = 0; }
            const cpu = buffer.cpuData;
            for (let i = 0; i < nNew; i++) {
                cpu[ringHead * 2]     = src[i * 2];
                cpu[ringHead * 2 + 1] = src[i * 2 + 1];
                ringHead++;
                if (ringHead >= ringCapacity) {
                    ringHead = 0;
                    ringWrapped = true;
                }
            }
            pointCount = ringWrapped ? ringCapacity : ringHead;
            buffer.usedFloats = pointCount * 2;
            // Re-fold domain from the whole live ring. O(N) per append is
            // fine for typical stream batches; for extremely hot loops a
            // running min/max approximation lives in the v1.1 roadmap.
            computeDomainInto(cpu, pointCount * 2, dataDomain);
            _updateActiveDomain();
            domainVersion.set(domainVersion.peek() + 1);
            _scheduleDraw();
        },

        /**
         * Reset the ring buffer to empty. The chart stays in streaming
         * mode -- to return to the reactive data path, users need to
         * create a new chart.
         */
        clearPoints: function () {
            ringHead = 0;
            ringWrapped = false;
            pointCount = 0;
            if (buffer) {
                buffer.usedFloats = 0;
                buffer.dirty = true;
            }
            _scheduleDraw();
        },

        /**
         * Tear down the chart. Disposes effects, deletes GL resources,
         * removes the canvas from the DOM if we created it.
         */
        unmount: function () {
            if (disposed) return;
            disposed = true;
            for (let i = 0; i < disposers.length; i++) {
                try { disposers[i](); } catch (_) { /* swallow */ }
            }
            disposers.length = 0;
            // Release the handle's signal nodes -- the registry reclaims a
            // signal only on explicit dispose(), never via GC.
            dispose(view);
            dispose(domainVersion);
            dispose(chart.brush);
            dispose(chart.hover);
            if (buffer && gl) buffer.destroy(gl);
            buffer = null;
            if (vao && gl) {
                gl.deleteVertexArray(vao);
                vao = null;
            }
            // Note: program is NOT deleted here -- it's cached per-GL-context
            // in _PROGRAM_CACHE and shared across all chart instances.
            if (ownsCanvas && canvas && canvas.parentNode) {
                canvas.parentNode.removeChild(canvas);
            }
            canvas = null;
            gl = null;
        }
    };

    return chart;
}

// -------------------------------------------------------------------
// Session 2 -- Scatter + Heatmap series
// -------------------------------------------------------------------
// Scatter uses instanced quads: one 4-vertex triangle strip is the base
// mesh; per-instance attributes carry the point position. N points ==
// N instances == 1 draw call. Fragment shader carves circle/square/
// diamond from the quad via a shape enum.
//
// Heatmap uses instanced quads on a regular grid: one instance per cell.
// The value at each cell samples a 1D palette texture in the fragment
// shader. Palette can come from user (Uint8Array RGBA), from a two-color
// gradient spec, or default to a single-color linear gradient.

// ----- Scatter shader sources ----------------------------------------

const _SCATTER_VERT_SRC = '#version 300 es\n' +
    'precision highp float;\n' +
    'layout(location = 0) in vec2 aData;         // per-instance point position\n' +
    'layout(location = 1) in vec2 aCorner;       // quad corner (-1..1)\n' +
    'uniform vec4 uDomain;                       // dMinX, dMinY, dMaxX, dMaxY\n' +
    'uniform vec2 uPlotSize;                     // pixels (device)\n' +
    'uniform float uPointHalfPx;                 // half point size in device pixels\n' +
    'out vec2 vCorner;\n' +
    'void main() {\n' +
    '    vec2 range = uDomain.zw - uDomain.xy;\n' +
    '    vec2 nrm = (aData - uDomain.xy) / range;\n' +
    '    vec2 clip = nrm * 2.0 - 1.0;\n' +
    '    clip.y = -clip.y;\n' +
    '    vec2 pixelOffset = aCorner * uPointHalfPx;\n' +
    '    vec2 clipOffset = (pixelOffset / uPlotSize) * 2.0;\n' +
    '    clipOffset.y = -clipOffset.y;\n' +
    '    gl_Position = vec4(clip + clipOffset, 0.0, 1.0);\n' +
    '    vCorner = aCorner;\n' +
    '}\n';

const _SCATTER_FRAG_SRC = '#version 300 es\n' +
    'precision highp float;\n' +
    'uniform vec4 uColor;\n' +
    'uniform int uShape;   // 0=circle, 1=square, 2=diamond\n' +
    'in vec2 vCorner;\n' +
    'out vec4 outColor;\n' +
    'void main() {\n' +
    '    if (uShape == 0) {\n' +
    '        float r = length(vCorner);\n' +
    '        if (r > 1.0) discard;\n' +
    '        float alpha = smoothstep(1.0, 0.85, r);\n' +
    '        outColor = vec4(uColor.rgb, uColor.a * alpha);\n' +
    '    } else if (uShape == 1) {\n' +
    '        float d = max(abs(vCorner.x), abs(vCorner.y));\n' +
    '        if (d > 1.0) discard;\n' +
    '        outColor = uColor;\n' +
    '    } else {\n' +
    '        float d = abs(vCorner.x) + abs(vCorner.y);\n' +
    '        if (d > 1.0) discard;\n' +
    '        outColor = uColor;\n' +
    '    }\n' +
    '}\n';

// ----- Heatmap shader sources ----------------------------------------

const _HEATMAP_VERT_SRC = '#version 300 es\n' +
    'precision highp float;\n' +
    'layout(location = 0) in vec2 aCorner;       // quad corner in [0..1]\n' +
    'layout(location = 1) in vec2 aCellCenter;   // per-instance cell center in data space\n' +
    'layout(location = 2) in float aValue;       // per-instance scalar value\n' +
    'uniform vec4 uDomain;                       // dMinX, dMinY, dMaxX, dMaxY\n' +
    'uniform vec2 uCellHalfSize;                 // half width/height of a cell in data space\n' +
    'out float vValue;\n' +
    'void main() {\n' +
    '    vec2 range = uDomain.zw - uDomain.xy;\n' +
    '    vec2 corner01 = aCorner * 2.0 - 1.0;\n' +
    '    vec2 dataPos = aCellCenter + corner01 * uCellHalfSize;\n' +
    '    vec2 nrm = (dataPos - uDomain.xy) / range;\n' +
    '    vec2 clip = nrm * 2.0 - 1.0;\n' +
    '    clip.y = -clip.y;\n' +
    '    gl_Position = vec4(clip, 0.0, 1.0);\n' +
    '    vValue = aValue;\n' +
    '}\n';

const _HEATMAP_FRAG_SRC = '#version 300 es\n' +
    'precision highp float;\n' +
    'uniform sampler2D uPalette;\n' +
    'uniform vec2 uValueRange;   // vMin, vMax\n' +
    'in float vValue;\n' +
    'out vec4 outColor;\n' +
    'void main() {\n' +
    '    float span = uValueRange.y - uValueRange.x;\n' +
    '    float t = span > 0.0 ? (vValue - uValueRange.x) / span : 0.0;\n' +
    '    t = clamp(t, 0.0, 1.0);\n' +
    '    outColor = texture(uPalette, vec2(t, 0.5));\n' +
    '}\n';

// ----- Unit-quad geometry (shared across scatter + heatmap) ----------
// Triangle strip: bottom-left, bottom-right, top-left, top-right.

const _QUAD_STRIP_CORNERS = new Float32Array([
    -1, -1,
     1, -1,
    -1,  1,
     1,  1
]);
const _QUAD_STRIP_CORNERS_01 = new Float32Array([
    0, 0,
    1, 0,
    0, 1,
    1, 1
]);

// ----- Program cache extension ---------------------------------------

function _getScatterProgram(gl) {
    let cache = _PROGRAM_CACHE.get(gl);
    if (!cache) { cache = Object.create(null); _PROGRAM_CACHE.set(gl, cache); }
    if (!cache.scatter) {
        const program = compileProgram(gl, _SCATTER_VERT_SRC, _SCATTER_FRAG_SRC);
        const uniforms = cacheUniformLocations(gl, program,
            ['uDomain', 'uPlotSize', 'uPointHalfPx', 'uColor', 'uShape']);
        cache.scatter = { program: program, uniforms: uniforms };
    }
    return cache.scatter;
}

function _getHeatmapProgram(gl) {
    let cache = _PROGRAM_CACHE.get(gl);
    if (!cache) { cache = Object.create(null); _PROGRAM_CACHE.set(gl, cache); }
    if (!cache.heatmap) {
        const program = compileProgram(gl, _HEATMAP_VERT_SRC, _HEATMAP_FRAG_SRC);
        const uniforms = cacheUniformLocations(gl, program,
            ['uDomain', 'uCellHalfSize', 'uPalette', 'uValueRange']);
        cache.heatmap = { program: program, uniforms: uniforms };
    }
    return cache.heatmap;
}

// ----- Palette generation --------------------------------------------
// Users can pass any of:
//   palette:  Uint8Array of RGBA (N*4 bytes, N stops)
//   colors:   ['#rgb', '#rgb', ...] to interpolate between (linear RGB)
//   color:    single color -> linear gradient from transparent to color
// The generated palette is 256 stops for smooth sampling.

const _PALETTE_STOPS = 256;

/**
 * Generate a Uint8Array(_PALETTE_STOPS * 4) RGBA palette from a two-color
 * gradient. Interpolates in sRGB space (fast, good enough for most cases;
 * for perceptually-uniform palettes, use `@zakkster/lite-color-engine`).
 * @param {Float32Array} startRgba
 * @param {Float32Array} endRgba
 * @returns {Uint8Array}
 */
export function paletteFromGradient(startRgba, endRgba) {
    const out = new Uint8Array(_PALETTE_STOPS * 4);
    for (let i = 0; i < _PALETTE_STOPS; i++) {
        const t = i / (_PALETTE_STOPS - 1);
        const r = startRgba[0] + (endRgba[0] - startRgba[0]) * t;
        const g = startRgba[1] + (endRgba[1] - startRgba[1]) * t;
        const b = startRgba[2] + (endRgba[2] - startRgba[2]) * t;
        const a = startRgba[3] + (endRgba[3] - startRgba[3]) * t;
        out[i * 4]     = Math.max(0, Math.min(255, Math.round(r * 255)));
        out[i * 4 + 1] = Math.max(0, Math.min(255, Math.round(g * 255)));
        out[i * 4 + 2] = Math.max(0, Math.min(255, Math.round(b * 255)));
        out[i * 4 + 3] = Math.max(0, Math.min(255, Math.round(a * 255)));
    }
    return out;
}

function _resolvePalette(cfg) {
    if (cfg.palette instanceof Uint8Array) return cfg.palette;
    if (Array.isArray(cfg.colors) && cfg.colors.length >= 2) {
        const start = new Float32Array(4);
        const end = new Float32Array(4);
        parseColorInto(cfg.colors[0], start);
        parseColorInto(cfg.colors[cfg.colors.length - 1], end);
        return paletteFromGradient(start, end);
    }
    // Fall back to transparent -> config.color gradient.
    const start = new Float32Array([0, 0, 0, 0]);
    const end = new Float32Array(4);
    parseColorInto(cfg.color || '#3b82f6', end);
    return paletteFromGradient(start, end);
}

// ----- Palette texture upload ----------------------------------------

/**
 * Upload an RGBA palette as a 1D texture (implemented as `Nx1` 2D).
 * The result binds to `gl.TEXTURE_2D`, unit 0 by default. Caller is
 * responsible for `gl.deleteTexture(...)` on cleanup.
 * @param {WebGL2RenderingContext} gl
 * @param {Uint8Array} rgba  length must be a multiple of 4
 * @returns {WebGLTexture}
 */
export function createPaletteTexture(gl, rgba) {
    if (!(rgba instanceof Uint8Array) || rgba.length % 4 !== 0) {
        throw new TypeError('createPaletteTexture: rgba must be a Uint8Array of length divisible by 4');
    }
    const stops = rgba.length / 4;
    const tex = gl.createTexture();
    if (!tex) throw new Error('createPaletteTexture: createTexture returned null');
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, stops, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S,     gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T,     gl.CLAMP_TO_EDGE);
    return tex;
}

// ----- Shared static-quad VBO (module-scope, per-GL-context) ---------
// A static 4-vertex triangle strip used by both scatter and heatmap.
// Uploaded once per GL context. Cached alongside programs.

function _getQuadStripBuffer(gl, corners) {
    let cache = _PROGRAM_CACHE.get(gl);
    if (!cache) { cache = Object.create(null); _PROGRAM_CACHE.set(gl, cache); }
    // Two variants: -1..1 corners (scatter) and 0..1 corners (heatmap).
    const key = corners === _QUAD_STRIP_CORNERS ? 'quadPm1' : 'quad01';
    if (!cache[key]) {
        const buf = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, buf);
        gl.bufferData(gl.ARRAY_BUFFER, corners, gl.STATIC_DRAW);
        cache[key] = buf;
    }
    return cache[key];
}

// -------------------------------------------------------------------
// createScatterChartGL
// -------------------------------------------------------------------

const _SHAPE_CODES = Object.freeze({ circle: 0, square: 1, diamond: 2 });
const _DEFAULT_SCATTER_CONFIG = Object.freeze({
    width: 800,
    height: 400,
    color: '#3b82f6',
    pointSize: 4,
    pointShape: 'circle',
    background: null,
    x: 'x',
    y: 'y'
});

/**
 * Build a WebGL2 scatter chart. Config mirrors lite-charts's
 * `createScatterChart`: `data` (rows / signal / `{xs, ys}`), `x` / `y`
 * accessors, `color`, `pointSize`, `pointShape`.
 *
 * At high point counts (>50k) this is where you swap in the GL path;
 * Canvas2D scatter falls off a cliff around that scale.
 */
export function createScatterChartGL(config) {
    if (!config) throw new TypeError('createScatterChartGL: config required');
    const cfg = Object.assign({}, _DEFAULT_SCATTER_CONFIG, config);
    if (cfg.data == null) throw new TypeError('createScatterChartGL: config.data required');

    const dataAccess   = _asAccessor(cfg.data);
    const widthAccess  = _asAccessor(cfg.width);
    const heightAccess = _asAccessor(cfg.height);
    const view = signal(null);

    let gl = null, canvas = null, ownsCanvas = false;
    let programEntry = null;
    let vao = null;
    let dataBuffer = null;   // streaming: per-instance xy
    let quadBuffer = null;   // static: 4-vertex corners
    const dataDomain = new Float64Array(4);
    const activeDomain = new Float32Array(4);
    const colorRgba = new Float32Array(4);
    const plotSize = new Float32Array(2);
    let pointCount = 0;
    // Ring buffer state (Session 5).
    let ringHead = 0;
    let ringCapacity = 2048;
    let ringWrapped = false;
    let pendingPoints = 0;   // appended since the last upload
    let streaming = false;
    let disposed = false;
    const disposers = [];
    let drawScheduled = false;

    function _updateActiveDomain() {
        const v = view.peek ? view.peek() : view();
        activeDomain[0] = (v && v.xMin != null) ? v.xMin : dataDomain[0];
        activeDomain[1] = (v && v.yMin != null) ? v.yMin : dataDomain[1];
        activeDomain[2] = (v && v.xMax != null) ? v.xMax : dataDomain[2];
        activeDomain[3] = (v && v.yMax != null) ? v.yMax : dataDomain[3];
    }

    // Parsed here, never in a draw. No background stays transparent black.
    parseColorInto(cfg.color, colorRgba);
    const bgRgba = new Float32Array(4);
    if (cfg.background) parseColorInto(cfg.background, bgRgba);

    const dataEffect = effect(function () {
        const raw = dataAccess();
        if (disposed || !dataBuffer) return;
        const extracted = _extractXY(raw, cfg.x, cfg.y);
        const need = extracted.count * 2;
        dataBuffer.ensureCapacity(need);
        _packInterleaved(extracted.xs, extracted.ys, extracted.count, dataBuffer.cpuData);
        dataBuffer.usedFloats = need;
        dataBuffer.dirty = true;
        pointCount = extracted.count;
        ringHead = extracted.count;
        ringWrapped = false;
        computeDomainInto(dataBuffer.cpuData, need, dataDomain);
        _scheduleDraw();
    });
    const _scatterDataEffectDisposer = function () { dataEffect(); };
    _scatterDataEffectDisposer._isDataEffect = true;
    disposers.push(_scatterDataEffectDisposer);

    const sizeEffect = effect(function () {
        const w = widthAccess() | 0;
        const h = heightAccess() | 0;
        if (disposed || !canvas) return;
        const dpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
        canvas.width = w * dpr;
        canvas.height = h * dpr;
        canvas.style.width = w + 'px';
        canvas.style.height = h + 'px';
        plotSize[0] = w * dpr;
        plotSize[1] = h * dpr;
        domainVersion.set(domainVersion.peek() + 1);
        _scheduleDraw();
    });
    disposers.push(function () { sizeEffect(); });

    const domainVersion = signal(0);
    const viewEffect = effect(function () {
        if (disposed) return;
        const v = view();
        activeDomain[0] = (v && v.xMin != null) ? v.xMin : dataDomain[0];
        activeDomain[1] = (v && v.yMin != null) ? v.yMin : dataDomain[1];
        activeDomain[2] = (v && v.xMax != null) ? v.xMax : dataDomain[2];
        activeDomain[3] = (v && v.yMax != null) ? v.yMax : dataDomain[3];
        domainVersion.set(domainVersion.peek() + 1);
        _scheduleDraw();
    });
    disposers.push(function () { viewEffect(); });

    function _scheduleDraw() {
        if (drawScheduled || !gl) return;
        drawScheduled = true;
        const raf = (typeof requestAnimationFrame === 'function')
            ? requestAnimationFrame
            : function (fn) { setTimeout(fn, 16); };
        raf(function () {
            drawScheduled = false;
            if (disposed) return;
            _draw();
        });
    }

    function _draw() {
        if (!gl || !programEntry || !dataBuffer) return;
        gl.viewport(0, 0, canvas.width, canvas.height);
        gl.clearColor(bgRgba[0], bgRgba[1], bgRgba[2], bgRgba[3]);
        gl.clear(gl.COLOR_BUFFER_BIT);
        if (pointCount < 1) return;

        gl.useProgram(programEntry.program);
        gl.bindVertexArray(vao);
        _uploadRing(gl, dataBuffer, pendingPoints, ringHead, ringCapacity);
        pendingPoints = 0;

        const dpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
        const halfPx = (cfg.pointSize || 4) * 0.5 * dpr;
        const shapeCode = _SHAPE_CODES[cfg.pointShape] != null
            ? _SHAPE_CODES[cfg.pointShape] : 0;

        gl.uniform4f(programEntry.uniforms.uDomain,
            activeDomain[0], activeDomain[1], activeDomain[2], activeDomain[3]);
        gl.uniform2f(programEntry.uniforms.uPlotSize, plotSize[0], plotSize[1]);
        gl.uniform1f(programEntry.uniforms.uPointHalfPx, halfPx);
        gl.uniform4f(programEntry.uniforms.uColor,
            colorRgba[0], colorRgba[1], colorRgba[2], colorRgba[3]);
        gl.uniform1i(programEntry.uniforms.uShape, shapeCode);
        // Triangle strip: 4 vertices per instance, `pointCount` instances.
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, pointCount);
    }

    const chart = {
        get canvas() { return canvas; },
        get gl() { return gl; },
        get pointCount() { return pointCount; },
        get activeDomain() { return activeDomain; },
        get _xy() { return dataBuffer ? dataBuffer.cpuData : null; },
        get _xyCount() { return pointCount; },
        domainVersion: domainVersion,
        view: view,
        brush: signal(null),
        hover: signal(null),

        mount: function (target) {
            if (disposed) throw new Error('mount: chart is disposed');
            if (canvas) return chart;
            if (target instanceof HTMLCanvasElement) {
                canvas = target;
                ownsCanvas = false;
            } else if (target && typeof target.appendChild === 'function') {
                canvas = document.createElement('canvas');
                target.appendChild(canvas);
                ownsCanvas = true;
            } else {
                throw new TypeError('mount: target must be an HTMLElement or HTMLCanvasElement');
            }
            gl = canvas.getContext('webgl2', { antialias: true, premultipliedAlpha: true });
            if (!gl) throw new Error('mount: WebGL2 context not available');
            gl.enable(gl.BLEND);
            gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

            programEntry = _getScatterProgram(gl);
            dataBuffer = createStreamingBuffer(gl, 4096);
            quadBuffer = _getQuadStripBuffer(gl, _QUAD_STRIP_CORNERS);

            vao = gl.createVertexArray();
            gl.bindVertexArray(vao);
            // Location 0: per-instance data (x, y)
            gl.bindBuffer(gl.ARRAY_BUFFER, dataBuffer.glBuffer);
            gl.enableVertexAttribArray(0);
            gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
            gl.vertexAttribDivisor(0, 1);
            // Location 1: static quad corners (per-vertex)
            gl.bindBuffer(gl.ARRAY_BUFFER, quadBuffer);
            gl.enableVertexAttribArray(1);
            gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 0, 0);
            gl.vertexAttribDivisor(1, 0);
            gl.bindVertexArray(null);

            // Prime domain + size + draw
            const raw = dataAccess();
            const extracted = _extractXY(raw, cfg.x, cfg.y);
            const need = extracted.count * 2;
            dataBuffer.ensureCapacity(need);
            _packInterleaved(extracted.xs, extracted.ys, extracted.count, dataBuffer.cpuData);
            dataBuffer.usedFloats = need;
            dataBuffer.dirty = true;
            pointCount = extracted.count;
            ringHead = extracted.count;
            ringWrapped = false;
            computeDomainInto(dataBuffer.cpuData, need, dataDomain);
            const v = view();
            activeDomain[0] = (v && v.xMin != null) ? v.xMin : dataDomain[0];
            activeDomain[1] = (v && v.yMin != null) ? v.yMin : dataDomain[1];
            activeDomain[2] = (v && v.xMax != null) ? v.xMax : dataDomain[2];
            activeDomain[3] = (v && v.yMax != null) ? v.yMax : dataDomain[3];
            domainVersion.set(domainVersion.peek() + 1);
            const w = widthAccess() | 0;
            const h = heightAccess() | 0;
            const dpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
            canvas.width = w * dpr; canvas.height = h * dpr;
            canvas.style.width = w + 'px'; canvas.style.height = h + 'px';
            plotSize[0] = w * dpr; plotSize[1] = h * dpr;

            _scheduleDraw();
            return chart;
        },
        redraw: function () { _scheduleDraw(); },
        setColor: function (color) {
            parseColorInto(color, colorRgba);
            cfg.color = color;
            _scheduleDraw();
        },
        setPointSize: function (px) { cfg.pointSize = +px || 4; _scheduleDraw(); },
        setPointShape: function (shape) { cfg.pointShape = shape; _scheduleDraw(); },
        /** @throws {RangeError} if n is over 536870912 (2^29); nothing changes */
        setCapacity: function (n) {
            const newCap = _ringCapacity(n);
            if (newCap === ringCapacity && dataBuffer && dataBuffer.capacityFloats >= newCap * 2) return;
            if (!dataBuffer) {
                ringCapacity = newCap;
                return;
            }
            dataBuffer.ensureCapacity(newCap * 2);
            if (pointCount > 0 && ringWrapped) {
                const cpu = dataBuffer.cpuData;
                const tmp = new Float32Array(pointCount * 2);
                const oldCap = ringCapacity;
                let readIdx = ringHead;
                for (let i = 0; i < pointCount; i++) {
                    tmp[i * 2]     = cpu[readIdx * 2];
                    tmp[i * 2 + 1] = cpu[readIdx * 2 + 1];
                    readIdx++;
                    if (readIdx >= oldCap) readIdx = 0;
                }
                for (let i = 0; i < pointCount * 2; i++) cpu[i] = tmp[i];
            }
            if (pointCount > newCap) {
                const cpu = dataBuffer.cpuData;
                const drop = pointCount - newCap;
                for (let i = 0; i < newCap * 2; i++) cpu[i] = cpu[(drop * 2) + i];
                pointCount = newCap;
            }
            ringCapacity = newCap;
            if (pointCount >= newCap) {
                ringHead = 0;
                ringWrapped = true;
            } else {
                ringHead = pointCount;
                ringWrapped = false;
            }
            dataBuffer.usedFloats = pointCount * 2;
            dataBuffer.dirty = true;
            if (pointCount > 0) {
                computeDomainInto(dataBuffer.cpuData, pointCount * 2, dataDomain);
                _updateActiveDomain();
                domainVersion.set(domainVersion.peek() + 1);
            }
            _scheduleDraw();
        },
        appendPoints: function (xy) {
            if (!dataBuffer || xy == null || xy.length === 0) return;
            const nNew = xy.length >> 1;
            if (nNew <= 0) return;
            if (!streaming) {
                streaming = true;
                for (let i = 0; i < disposers.length; i++) {
                    if (disposers[i]._isDataEffect) {
                        try { disposers[i](); } catch (_) {}
                        disposers.splice(i, 1);
                        break;
                    }
                }
            }
            if (dataBuffer.capacityFloats < ringCapacity * 2) {
                dataBuffer.ensureCapacity(ringCapacity * 2);
            }
            // A batch that threw midway left ringHead past the live range,
            // out of reach of any whole upload since: go whole again.
            if (pointCount !== (ringWrapped ? ringCapacity : ringHead)) dataBuffer.dirty = true;
            // Counted before the writes, so a batch that throws is covered.
            pendingPoints += nNew;
            if (pendingPoints >= ringCapacity) { dataBuffer.dirty = true; pendingPoints = 0; }
            const cpu = dataBuffer.cpuData;
            for (let i = 0; i < nNew; i++) {
                cpu[ringHead * 2]     = xy[i * 2];
                cpu[ringHead * 2 + 1] = xy[i * 2 + 1];
                ringHead++;
                if (ringHead >= ringCapacity) {
                    ringHead = 0;
                    ringWrapped = true;
                }
            }
            pointCount = ringWrapped ? ringCapacity : ringHead;
            dataBuffer.usedFloats = pointCount * 2;
            computeDomainInto(cpu, pointCount * 2, dataDomain);
            _updateActiveDomain();
            domainVersion.set(domainVersion.peek() + 1);
            _scheduleDraw();
        },
        clearPoints: function () {
            ringHead = 0;
            ringWrapped = false;
            pointCount = 0;
            if (dataBuffer) {
                dataBuffer.usedFloats = 0;
                dataBuffer.dirty = true;
            }
            _scheduleDraw();
        },
        unmount: function () {
            if (disposed) return;
            disposed = true;
            for (let i = 0; i < disposers.length; i++) {
                try { disposers[i](); } catch (_) {}
            }
            disposers.length = 0;
            // Release the handle's signal nodes -- the registry reclaims a
            // signal only on explicit dispose(), never via GC.
            dispose(view);
            dispose(domainVersion);
            dispose(chart.brush);
            dispose(chart.hover);
            if (dataBuffer && gl) dataBuffer.destroy(gl);
            dataBuffer = null;
            if (vao && gl) { gl.deleteVertexArray(vao); vao = null; }
            // Quad buffer + program cached at module scope; do not delete.
            if (ownsCanvas && canvas && canvas.parentNode) {
                canvas.parentNode.removeChild(canvas);
            }
            canvas = null; gl = null;
        }
    };
    return chart;
}

// -------------------------------------------------------------------
// createHeatmapChartGL
// -------------------------------------------------------------------

const _DEFAULT_HEATMAP_CONFIG = Object.freeze({
    width: 800,
    height: 400,
    color: '#3b82f6',
    background: null,
    valueMin: null,
    valueMax: null
});

/**
 * Build a WebGL2 heatmap chart. Data shape:
 *
 *   config.values -- one of:
 *     - Float32Array (flat, row-major): needs `config.cols` and `config.rows`
 *     - number[][]   (2D array):        rows/cols inferred
 *
 * Palette selection (in priority order):
 *   config.palette  Uint8Array of RGBA (any number of stops * 4 bytes)
 *   config.colors   ['#rgb', '#rgb'] two-color gradient
 *   config.color    single color -> transparent-to-color gradient
 */
export function createHeatmapChartGL(config) {
    if (!config) throw new TypeError('createHeatmapChartGL: config required');
    const cfg = Object.assign({}, _DEFAULT_HEATMAP_CONFIG, config);
    if (cfg.values == null) throw new TypeError('createHeatmapChartGL: config.values required');

    // Extract into flat Float32Array + rows/cols.
    let flatValues, rows, cols;
    if (cfg.values instanceof Float32Array) {
        if (cfg.rows == null || cfg.cols == null) {
            throw new TypeError('createHeatmapChartGL: flat Float32Array needs config.rows and config.cols');
        }
        flatValues = cfg.values;
        rows = cfg.rows | 0;
        cols = cfg.cols | 0;
    } else if (Array.isArray(cfg.values) && Array.isArray(cfg.values[0])) {
        rows = cfg.values.length;
        cols = cfg.values[0].length;
        flatValues = new Float32Array(rows * cols);
        for (let r = 0; r < rows; r++) {
            const row = cfg.values[r];
            for (let c = 0; c < cols; c++) flatValues[r * cols + c] = +row[c];
        }
    } else {
        throw new TypeError('createHeatmapChartGL: values must be Float32Array + rows/cols, or number[][]');
    }
    if (flatValues.length !== rows * cols) {
        throw new RangeError('createHeatmapChartGL: values.length must equal rows * cols');
    }

    const widthAccess = _asAccessor(cfg.width);
    const heightAccess = _asAccessor(cfg.height);
    const view = signal(null);

    // Compute value range from data if not provided.
    let vMin = cfg.valueMin, vMax = cfg.valueMax;
    if (vMin == null || vMax == null) {
        let mn = flatValues[0], mx = flatValues[0];
        for (let i = 1; i < flatValues.length; i++) {
            const v = flatValues[i];
            if (v < mn) mn = v; else if (v > mx) mx = v;
        }
        if (vMin == null) vMin = mn;
        if (vMax == null) vMax = mx;
    }

    let gl = null, canvas = null, ownsCanvas = false;
    let programEntry = null;
    let vao = null;
    let quadBuffer = null;
    let centersBuffer = null;   // per-instance cell centers (2 floats each)
    let valuesBuffer = null;    // per-instance scalar values (1 float each)
    let paletteTex = null;
    const activeDomain = new Float32Array(4);
    const plotSize = new Float32Array(2);
    let disposed = false;
    const disposers = [];
    let drawScheduled = false;

    // Fill per-cell centers + values into typed arrays.
    const centers = new Float32Array(rows * cols * 2);
    for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
            const idx = r * cols + c;
            centers[idx * 2]     = c + 0.5;   // x (column center)
            centers[idx * 2 + 1] = r + 0.5;   // y (row center)
        }
    }
    // Cell half-size in data space is 0.5 (each cell is 1x1 unit).
    const cellHalf = new Float32Array([0.5, 0.5]);
    // Default domain: [0, 0] to [cols, rows]
    activeDomain[0] = 0; activeDomain[1] = 0;
    activeDomain[2] = cols; activeDomain[3] = rows;

    // Parsed here, never in a draw. No background stays transparent black.
    const bgRgba = new Float32Array(4);
    if (cfg.background) parseColorInto(cfg.background, bgRgba);

    const sizeEffect = effect(function () {
        const w = widthAccess() | 0;
        const h = heightAccess() | 0;
        if (disposed || !canvas) return;
        const dpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
        canvas.width = w * dpr; canvas.height = h * dpr;
        canvas.style.width = w + 'px'; canvas.style.height = h + 'px';
        plotSize[0] = w * dpr; plotSize[1] = h * dpr;
        domainVersion.set(domainVersion.peek() + 1);
        _scheduleDraw();
    });
    disposers.push(function () { sizeEffect(); });

    const domainVersion = signal(0);
    const viewEffect = effect(function () {
        if (disposed) return;
        const v = view();
        if (v) {
            if (v.xMin != null) activeDomain[0] = v.xMin;
            if (v.yMin != null) activeDomain[1] = v.yMin;
            if (v.xMax != null) activeDomain[2] = v.xMax;
            if (v.yMax != null) activeDomain[3] = v.yMax;
        }
        domainVersion.set(domainVersion.peek() + 1);
        _scheduleDraw();
    });
    disposers.push(function () { viewEffect(); });

    function _scheduleDraw() {
        if (drawScheduled || !gl) return;
        drawScheduled = true;
        const raf = (typeof requestAnimationFrame === 'function')
            ? requestAnimationFrame
            : function (fn) { setTimeout(fn, 16); };
        raf(function () {
            drawScheduled = false;
            if (disposed) return;
            _draw();
        });
    }

    function _draw() {
        if (!gl || !programEntry || !centersBuffer) return;
        gl.viewport(0, 0, canvas.width, canvas.height);
        gl.clearColor(bgRgba[0], bgRgba[1], bgRgba[2], bgRgba[3]);
        gl.clear(gl.COLOR_BUFFER_BIT);

        gl.useProgram(programEntry.program);
        gl.bindVertexArray(vao);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, paletteTex);

        gl.uniform4f(programEntry.uniforms.uDomain,
            activeDomain[0], activeDomain[1], activeDomain[2], activeDomain[3]);
        gl.uniform2f(programEntry.uniforms.uCellHalfSize, cellHalf[0], cellHalf[1]);
        gl.uniform1i(programEntry.uniforms.uPalette, 0);
        gl.uniform2f(programEntry.uniforms.uValueRange, vMin, vMax);

        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, rows * cols);
    }

    const chart = {
        get canvas() { return canvas; },
        get gl() { return gl; },
        get rows() { return rows; },
        get cols() { return cols; },
        get cellCount() { return rows * cols; },
        get activeDomain() { return activeDomain; },
        domainVersion: domainVersion,
        view: view,
        brush: signal(null),
        hover: signal(null),

        mount: function (target) {
            if (disposed) throw new Error('mount: chart is disposed');
            if (canvas) return chart;
            if (target instanceof HTMLCanvasElement) {
                canvas = target;
                ownsCanvas = false;
            } else if (target && typeof target.appendChild === 'function') {
                canvas = document.createElement('canvas');
                target.appendChild(canvas);
                ownsCanvas = true;
            } else {
                throw new TypeError('mount: target must be an HTMLElement or HTMLCanvasElement');
            }
            gl = canvas.getContext('webgl2', { antialias: true, premultipliedAlpha: true });
            if (!gl) throw new Error('mount: WebGL2 context not available');
            gl.enable(gl.BLEND);
            gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

            programEntry = _getHeatmapProgram(gl);
            quadBuffer = _getQuadStripBuffer(gl, _QUAD_STRIP_CORNERS_01);

            // Per-instance centers (static -- cells never move)
            centersBuffer = gl.createBuffer();
            gl.bindBuffer(gl.ARRAY_BUFFER, centersBuffer);
            gl.bufferData(gl.ARRAY_BUFFER, centers, gl.STATIC_DRAW);
            // Per-instance values (static in v0.1 -- resample requires new heatmap)
            valuesBuffer = gl.createBuffer();
            gl.bindBuffer(gl.ARRAY_BUFFER, valuesBuffer);
            gl.bufferData(gl.ARRAY_BUFFER, flatValues, gl.STATIC_DRAW);

            vao = gl.createVertexArray();
            gl.bindVertexArray(vao);
            // Location 0: static quad corners (per-vertex)
            gl.bindBuffer(gl.ARRAY_BUFFER, quadBuffer);
            gl.enableVertexAttribArray(0);
            gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
            gl.vertexAttribDivisor(0, 0);
            // Location 1: per-instance cell centers
            gl.bindBuffer(gl.ARRAY_BUFFER, centersBuffer);
            gl.enableVertexAttribArray(1);
            gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 0, 0);
            gl.vertexAttribDivisor(1, 1);
            // Location 2: per-instance value
            gl.bindBuffer(gl.ARRAY_BUFFER, valuesBuffer);
            gl.enableVertexAttribArray(2);
            gl.vertexAttribPointer(2, 1, gl.FLOAT, false, 0, 0);
            gl.vertexAttribDivisor(2, 1);
            gl.bindVertexArray(null);

            // Palette texture (once -- palette is currently static)
            const paletteRgba = _resolvePalette(cfg);
            paletteTex = createPaletteTexture(gl, paletteRgba);

            const w = widthAccess() | 0;
            const h = heightAccess() | 0;
            const dpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
            canvas.width = w * dpr; canvas.height = h * dpr;
            canvas.style.width = w + 'px'; canvas.style.height = h + 'px';
            plotSize[0] = w * dpr; plotSize[1] = h * dpr;

            _scheduleDraw();
            return chart;
        },
        redraw: function () { _scheduleDraw(); },
        setValueRange: function (mn, mx) {
            vMin = +mn; vMax = +mx;
            _scheduleDraw();
        },
        setPalette: function (rgba) {
            if (paletteTex && gl) gl.deleteTexture(paletteTex);
            paletteTex = createPaletteTexture(gl, rgba);
            _scheduleDraw();
        },
        unmount: function () {
            if (disposed) return;
            disposed = true;
            for (let i = 0; i < disposers.length; i++) {
                try { disposers[i](); } catch (_) {}
            }
            disposers.length = 0;
            // Release the handle's signal nodes -- the registry reclaims a
            // signal only on explicit dispose(), never via GC.
            dispose(view);
            dispose(domainVersion);
            dispose(chart.brush);
            dispose(chart.hover);
            if (centersBuffer && gl) gl.deleteBuffer(centersBuffer);
            if (valuesBuffer  && gl) gl.deleteBuffer(valuesBuffer);
            if (paletteTex    && gl) gl.deleteTexture(paletteTex);
            centersBuffer = null; valuesBuffer = null; paletteTex = null;
            if (vao && gl) { gl.deleteVertexArray(vao); vao = null; }
            if (ownsCanvas && canvas && canvas.parentNode) {
                canvas.parentNode.removeChild(canvas);
            }
            canvas = null; gl = null;
        }
    };
    return chart;
}

// -------------------------------------------------------------------
// Session 3 -- Axes, labels, and scale abstraction
// -------------------------------------------------------------------
// Text on WebGL is hard (aliasing, DPR handling, a11y, i18n) so axes
// live in the DOM: absolutely-positioned <div>s over the chart's canvas
// parent. Ticks come from an inline linear tick generator; log/time
// ticks can be plugged in later via a custom `tickGenerator` option or
// by composing with `@zakkster/lite-axis`.
//
// The Scale factory matches the shape used by @zakkster/lite-charts
// verbatim: `{ type, dMin, dMax, rMin, rMax, map, invert }`. That means
// user code can pass the same scale objects to CPU and GPU chart paths.

// ---- Inline tick generation (linear) ------------------------------------
// Produces "nice" ticks -- multiples of 1, 2, 2.5, or 5 times 10^n.
// Writes into caller-owned Float64Array; returns tick count.

const _NICE_MULTIPLIERS = [1, 2, 2.5, 5, 10];

/**
 * Fill `outTicks` (Float64Array) with "nice" tick values spanning
 * [min, max]. Aims for approximately `targetCount` ticks. Returns the
 * number of ticks written. `outTicks` should have capacity >= 20.
 *
 * @param {number} min
 * @param {number} max
 * @param {number} targetCount   desired approx tick count (default 5)
 * @param {Float64Array} outTicks
 * @returns {number} ticks written
 */
export function linearTicks(min, max, targetCount, outTicks) {
    if (!(outTicks instanceof Float64Array)) {
        throw new TypeError('linearTicks: outTicks must be a Float64Array');
    }
    if (max <= min) { outTicks[0] = min; return 1; }
    const target = Math.max(2, (targetCount | 0) || 5);
    const range = max - min;
    const roughStep = range / target;
    // Round the step up to the nearest "nice" multiple.
    const magnitude = Math.pow(10, Math.floor(Math.log10(roughStep)));
    const normalized = roughStep / magnitude;
    let niceMul = _NICE_MULTIPLIERS[0];
    for (let i = 0; i < _NICE_MULTIPLIERS.length; i++) {
        if (normalized <= _NICE_MULTIPLIERS[i]) { niceMul = _NICE_MULTIPLIERS[i]; break; }
    }
    const step = niceMul * magnitude;
    // First tick >= min, aligned to step.
    const first = Math.ceil(min / step) * step;
    let count = 0;
    for (let v = first; v <= max + step * 0.5 && count < outTicks.length; v += step) {
        // Snap tiny epsilon errors to zero (e.g. 3 * 0.1 = 0.30000000000000004).
        const snapped = Math.abs(v) < step * 1e-9 ? 0 : v;
        outTicks[count++] = snapped;
    }
    return count;
}

// ---- Compact number formatter -----------------------------------------

const _FMT_SUFFIXES = ['', 'k', 'M', 'G', 'T'];

/**
 * Format a numeric value for tick labels. Reasonable defaults: 3-4
 * significant digits, k/M/G/T suffix for large numbers, small negatives
 * preserved. Callers wanting locale-aware or currency formatting should
 * compose with `@zakkster/lite-axis` (formatNumber, formatTime).
 * @param {number} v
 * @returns {string}
 */
export function formatTickNumber(v) {
    if (v === 0) return '0';
    if (!isFinite(v)) return String(v);
    const abs = Math.abs(v);
    // Very small: exponential.
    if (abs < 1e-3) return v.toExponential(2).replace('e+', 'e').replace('e-0', 'e-');
    // Large: suffix.
    if (abs >= 1000) {
        let sIdx = 0;
        let val = v;
        while (Math.abs(val) >= 1000 && sIdx < _FMT_SUFFIXES.length - 1) {
            val /= 1000;
            sIdx++;
        }
        const digits = Math.abs(val) >= 100 ? 0 : Math.abs(val) >= 10 ? 1 : 2;
        return val.toFixed(digits).replace(/\.?0+$/, '') + _FMT_SUFFIXES[sIdx];
    }
    // Fractional/small: 2-3 decimals, strip trailing zeros.
    if (abs < 1) return v.toFixed(3).replace(/\.?0+$/, '');
    if (abs < 10) return v.toFixed(2).replace(/\.?0+$/, '');
    if (abs < 100) return v.toFixed(1).replace(/\.?0+$/, '');
    return String(Math.round(v));
}

// ---- Scale factory ----------------------------------------------------

/**
 * Build a linear scale with the shape used by @zakkster/lite-charts.
 * Both packages agree on `{type, dMin, dMax, rMin, rMax, map, invert}`
 * so a scale from either can be passed to the other.
 *
 * @param {number} dMin  data-space minimum
 * @param {number} dMax  data-space maximum
 * @param {number} rMin  range-space minimum (usually 0)
 * @param {number} rMax  range-space maximum (usually plot width/height)
 * @returns {{type: 'linear', dMin: number, dMax: number, rMin: number, rMax: number, map: (v: number) => number, invert: (px: number) => number}}
 */
export function createLinearScale(dMin, dMax, rMin, rMax) {
    const scale = {
        type: 'linear',
        dMin: dMin, dMax: dMax,
        rMin: rMin, rMax: rMax,
        map: function (v) {
            const dSpan = scale.dMax - scale.dMin;
            if (dSpan === 0) return scale.rMin;
            return scale.rMin + (v - scale.dMin) / dSpan * (scale.rMax - scale.rMin);
        },
        invert: function (px) {
            const rSpan = scale.rMax - scale.rMin;
            if (rSpan === 0) return scale.dMin;
            return scale.dMin + (px - scale.rMin) / rSpan * (scale.dMax - scale.dMin);
        }
    };
    return scale;
}

// ---- Axis DOM builder + updater ---------------------------------------
// We overlay <div class="chartgl-axis chartgl-axis-{x|y}">s onto the
// chart canvas's parent element. Labels are pooled -- growing on demand,
// hidden (not removed) when unused. No per-render DOM churn beyond text
// content + inline style updates on the pooled nodes.
//
// Style application uses direct camelCase property writes (el.style.left)
// rather than setAttribute('style', cssText) so browsers skip CSS-text
// parsing and mocks/JSDOM shims see individual property values.

function _styleAxisLabel(el, kind) {
    el.style.position = 'absolute';
    el.style.font = '11px system-ui, sans-serif';
    el.style.color = '#888';
    el.style.whiteSpace = 'nowrap';
    el.style.pointerEvents = 'none';
    if (kind === 'x') {
        el.style.textAlign = 'center';
        el.style.transform = 'translateX(-50%)';
    } else {
        el.style.textAlign = 'right';
        el.style.transform = 'translateY(-50%)';
    }
}
function _styleAxisTick(el, kind) {
    el.style.position = 'absolute';
    el.style.background = '#666';
    el.style.pointerEvents = 'none';
    if (kind === 'x') {
        el.style.bottom = '0';
        el.style.width = '1px';
        el.style.height = '4px';
    } else {
        el.style.left = '0';
        el.style.height = '1px';
        el.style.width = '4px';
    }
}

function _acquireLabel(pool, kind, parent) {
    let el = pool.length > 0 ? pool.pop() : null;
    if (!el) {
        el = document.createElement('div');
        _styleAxisLabel(el, kind);
        parent.appendChild(el);   // Append exactly ONCE, at creation.
    }
    el.style.display = '';        // Unhide.
    return el;
}
function _acquireTick(pool, kind, parent) {
    let el = pool.length > 0 ? pool.pop() : null;
    if (!el) {
        el = document.createElement('div');
        _styleAxisTick(el, kind);
        parent.appendChild(el);
    }
    el.style.display = '';
    return el;
}

/**
 * Attach DOM axis overlays to a chart. The chart must already be
 * mounted (chart.canvas must have a parent). Axes get positioned
 * absolutely within canvas.parentNode.
 *
 * @param {Object} chart  a chart from createLineChartGL / createScatterChartGL
 *                        / createHeatmapChartGL (must expose activeDomain + domainVersion)
 * @param {Object} [opts]
 * @param {boolean} [opts.xAxis=true]
 * @param {boolean} [opts.yAxis=true]
 * @param {number}  [opts.tickCount=5]
 * @param {(v: number) => string} [opts.formatX=formatTickNumber]
 * @param {(v: number) => string} [opts.formatY=formatTickNumber]
 * @returns {{ detach: () => void, refresh: () => void }}
 */
export function attachAxes(chart, opts) {
    if (!chart || !chart.canvas) {
        throw new TypeError('attachAxes: chart must be mounted (chart.canvas required)');
    }
    if (!chart.domainVersion || typeof chart.domainVersion !== 'function') {
        throw new TypeError('attachAxes: chart must expose domainVersion (signal)');
    }
    opts = opts || {};
    const showX = opts.xAxis !== false;
    const showY = opts.yAxis !== false;
    const tickCount = (opts.tickCount | 0) || 5;
    const formatX = typeof opts.formatX === 'function' ? opts.formatX : formatTickNumber;
    const formatY = typeof opts.formatY === 'function' ? opts.formatY : formatTickNumber;

    const parent = chart.canvas.parentNode;
    if (!parent) throw new Error('attachAxes: chart canvas has no parent element');
    // Ensure the parent is a positioning context.
    const parentPos = parent.style.position;
    if (!parentPos || parentPos === 'static') parent.style.position = 'relative';

    // Reusable pools.
    const xLabelPool = [];
    const yLabelPool = [];
    const xTickPool  = [];
    const yTickPool  = [];
    // Currently-rendered nodes (subset of pool objects appended to DOM).
    const xLabelsLive = [];
    const yLabelsLive = [];
    const xTicksLive  = [];
    const yTicksLive  = [];

    // Pre-allocated tick buffers.
    const _xTickBuf = new Float64Array(32);
    const _yTickBuf = new Float64Array(32);

    let disposed = false;

    function _clearLive(live, pool) {
        for (let i = 0; i < live.length; i++) {
            const el = live[i];
            el.style.display = 'none';   // Hide instantly, no layout thrash.
            pool.push(el);
        }
        live.length = 0;
    }

    function _renderAxes() {
        if (disposed || !chart.canvas) return;
        const dom = chart.activeDomain;
        if (!dom) return;
        const w = chart.canvas.clientWidth  || parseFloat(chart.canvas.style.width) || 0;
        const h = chart.canvas.clientHeight || parseFloat(chart.canvas.style.height) || 0;
        if (w === 0 || h === 0) return;

        if (showX) {
            const n = linearTicks(dom[0], dom[2], tickCount, _xTickBuf);
            const scale = createLinearScale(dom[0], dom[2], 0, w);
            _clearLive(xLabelsLive, xLabelPool);
            _clearLive(xTicksLive, xTickPool);
            for (let i = 0; i < n; i++) {
                const v = _xTickBuf[i];
                const x = scale.map(v);
                if (x < 0 || x > w) continue;
                const tick = _acquireTick(xTickPool, 'x', parent);
                tick.style.left = x + 'px';
                xTicksLive.push(tick);
                const label = _acquireLabel(xLabelPool, 'x', parent);
                label.textContent = formatX(v);
                label.style.left = x + 'px';
                label.style.top = h + 'px';
                xLabelsLive.push(label);
            }
        }

        if (showY) {
            const n = linearTicks(dom[1], dom[3], tickCount, _yTickBuf);
            // Y axis maps dMin to bottom pixel (h), dMax to top pixel (0).
            const scale = createLinearScale(dom[1], dom[3], h, 0);
            _clearLive(yLabelsLive, yLabelPool);
            _clearLive(yTicksLive, yTickPool);
            for (let i = 0; i < n; i++) {
                const v = _yTickBuf[i];
                const y = scale.map(v);
                if (y < 0 || y > h) continue;
                const tick = _acquireTick(yTickPool, 'y', parent);
                tick.style.top = y + 'px';
                yTicksLive.push(tick);
                const label = _acquireLabel(yLabelPool, 'y', parent);
                label.textContent = formatY(v);
                label.style.top = y + 'px';
                label.style.left = '-6px';
                yLabelsLive.push(label);
            }
        }
    }

    // Reactive: re-render whenever domainVersion bumps.
    const axesEffect = effect(function () {
        chart.domainVersion();   // subscribe
        _renderAxes();
    });

    // Removes every DOM node this handle owns (both live + pooled) from
    // the parent. Called only from detach() -- the per-frame path uses
    // display:'none' pooling so this walk happens exactly once per handle.
    function _removeAllOwnedNodes() {
        function walkList(list) {
            for (let i = 0; i < list.length; i++) {
                const el = list[i];
                if (el && el.parentNode) el.parentNode.removeChild(el);
            }
            list.length = 0;
        }
        walkList(xLabelsLive); walkList(xLabelPool);
        walkList(yLabelsLive); walkList(yLabelPool);
        walkList(xTicksLive);  walkList(xTickPool);
        walkList(yTicksLive);  walkList(yTickPool);
    }

    return {
        refresh: function () { _renderAxes(); },
        detach: function () {
            if (disposed) return;
            disposed = true;
            axesEffect();
            _removeAllOwnedNodes();
        }
    };
}

// -------------------------------------------------------------------
// Session 4 -- Interactions (pan, zoom, brush, hover)
// -------------------------------------------------------------------
// Zero-dep by design. State machine (idle -> panning|brushing -> idle)
// as integer codes, pointer state in a persistent scratch object, and
// rAF coalescing built inline (~15 LOC) so we don't need to peer on
// @zakkster/lite-throttle. Advanced consumers can pass:
//
//   opts.hitTest(canvasX, canvasY, chart, out) -> boolean
//     Custom point-picking (e.g. via @zakkster/lite-bvh for 1M+ scatter).
//     `out` is a 3-slot Float64Array [dataX, dataY, dataIndex].
//
//   opts.throttle(fn) -> throttledFn
//     Custom coalescer (e.g. @zakkster/lite-throttle with a specific
//     ms budget). Default is rAF-based.
//
// The state machine is exposed at chart.brush and chart.hover as
// signals matching lite-charts's shape:
//   chart.brush -> { xMin, yMin, xMax, yMax } | null
//   chart.hover -> { x, y, dataIndex } | null

// ---- State machine codes ---------------------------------------------
const _INT_IDLE     = 0;
const _INT_PANNING  = 1;
const _INT_BRUSHING = 2;

// ---- Default rAF coalescer ------------------------------------------
// Runs the passed function at most once per animation frame. Latest
// event wins. Zero object allocation beyond the closure.

function _makeRafThrottle() {
    let pending = false;
    let fn = null;
    function tick() {
        pending = false;
        if (fn) fn();
    }
    const raf = typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame
        : function (cb) { return setTimeout(cb, 16); };
    return function throttleImpl(callback) {
        fn = callback;
        if (pending) return;
        pending = true;
        raf(tick);
    };
}

// ---- Pointer coord -> canvas-local pixel (CSS space) -----------------

function _localXY(evt, canvas, out) {
    const rect = canvas.getBoundingClientRect();
    out[0] = evt.clientX - rect.left;
    out[1] = evt.clientY - rect.top;
}

// ---- Default linear hit-test for line/scatter data ------------------
// Nearest-neighbor via linear scan of the interleaved xy buffer. On a
// modern CPU 100k-point search is ~1-2ms; for 1M+ users should pass
// a custom `opts.hitTest` (BVH/quadtree/kd-tree).

function _defaultHitTest(cursorPx, chart, out, thresholdPx) {
    // The chart may expose `_getInterleavedXY` in future; for now, we
    // introspect known internals: `chart.canvas` + activeDomain give us
    // the screen mapping, and each chart has a data buffer. Line and
    // scatter charts hold their vertex buffer's Float32Array as
    // `chart._xy` (added below). If not present, hit-test is a no-op.
    if (!chart._xy || !chart._xyCount) { out[2] = -1; return false; }
    const xy = chart._xy;
    const count = chart._xyCount;
    const dom = chart.activeDomain;
    const w = chart.canvas.clientWidth  || parseFloat(chart.canvas.style.width) || 0;
    const h = chart.canvas.clientHeight || parseFloat(chart.canvas.style.height) || 0;
    if (w === 0 || h === 0) { out[2] = -1; return false; }
    const dxSpan = dom[2] - dom[0];
    const dySpan = dom[3] - dom[1];
    if (dxSpan === 0 || dySpan === 0) { out[2] = -1; return false; }

    const cx = cursorPx[0], cy = cursorPx[1];
    let bestI = -1;
    let bestD2 = thresholdPx * thresholdPx;
    for (let i = 0; i < count; i++) {
        const dx = xy[i * 2];
        const dy = xy[i * 2 + 1];
        // data -> screen (Y flip)
        const sx = (dx - dom[0]) / dxSpan * w;
        const sy = h - (dy - dom[1]) / dySpan * h;
        const ex = sx - cx;
        const ey = sy - cy;
        const d2 = ex * ex + ey * ey;
        if (d2 < bestD2) { bestD2 = d2; bestI = i; }
    }
    if (bestI < 0) { out[2] = -1; return false; }
    out[0] = xy[bestI * 2];
    out[1] = xy[bestI * 2 + 1];
    out[2] = bestI;
    return true;
}

// -------------------------------------------------------------------
// attachInteractions
// -------------------------------------------------------------------

const _DEFAULT_INT_OPTS = Object.freeze({
    pan: true,
    zoom: true,
    brush: false,
    hover: true,
    brushModifier: 'shift',       // 'shift' | 'ctrl' | 'alt' | 'meta' | null
    zoomFactor: 0.0015,           // per-unit wheel deltaY
    hoverThresholdPx: 20,         // hit-test radius
    hitTest: null,                // custom (cursorPx, chart, out, thr) -> bool
    throttle: null                // custom (fn) -> throttled fn factory (matches _makeRafThrottle signature)
});

/**
 * Wire up pan / zoom / brush / hover interactions on a mounted chart.
 *
 * Interactions mutate the chart's existing signals:
 *   pan / zoom  -> chart.view                { xMin, xMax, yMin, yMax }
 *   brush       -> chart.brush               { xMin, xMax, yMin, yMax } | null
 *   hover       -> chart.hover               { x, y, dataIndex }        | null
 *
 * All handlers are attached to `chart.canvas` and use `setPointerCapture`
 * so drags continue receiving events even when the pointer leaves the
 * canvas. Handlers coalesce to rAF (or a custom throttle) to keep
 * pointer-move floods off the reactive graph.
 *
 * @param {Object} chart  mounted chart with activeDomain, view, brush, hover signals
 * @param {Object} [opts]
 * @returns {{ detach: () => void }}
 */
export function attachInteractions(chart, opts) {
    if (!chart || !chart.canvas) {
        throw new TypeError('attachInteractions: chart must be mounted (chart.canvas required)');
    }
    if (!chart.view || typeof chart.view !== 'function') {
        throw new TypeError('attachInteractions: chart must expose view (signal)');
    }
    const cfg = Object.assign({}, _DEFAULT_INT_OPTS, opts || {});
    const canvas = chart.canvas;
    const throttleFactory = cfg.throttle || _makeRafThrottle;
    const throttleMove = throttleFactory();

    // Prevent mobile browsers from taking over pan/pinch gestures. This
    // has to be set on the element itself; preventDefault() on pointerdown
    // is not sufficient (touch-action is honored on the compositor thread
    // BEFORE the pointer event even reaches JS). Restored on detach.
    const _prevTouchAction = canvas.style.touchAction || '';
    if (cfg.pan || cfg.brush || cfg.zoom) {
        canvas.style.touchAction = 'none';
    }

    // Persistent scratch to avoid per-event allocation.
    const _cursor = new Float64Array(2);         // canvas-local x, y (used by _apply*)
    const _nextCursor = new Float64Array(2);     // synchronously-written from pointermove;
                                                 // copied into _cursor when the throttled tick runs
    const _cursorEnd = new Float64Array(2);
    const _hitOut = new Float64Array(3);         // [dataX, dataY, dataIndex]
    let mode = _INT_IDLE;
    let startXMin = 0, startXMax = 0, startYMin = 0, startYMax = 0;
    let startCursorX = 0, startCursorY = 0;
    let activePointerId = -1;
    let disposed = false;

    // Read the modifier from an event.
    function _hasModifier(evt) {
        const m = cfg.brushModifier;
        if (m === null || m === false) return true;
        if (m === 'shift') return !!evt.shiftKey;
        if (m === 'ctrl')  return !!evt.ctrlKey;
        if (m === 'alt')   return !!evt.altKey;
        if (m === 'meta')  return !!evt.metaKey;
        return false;
    }

    function _startDomainSnapshot() {
        const dom = chart.activeDomain;
        startXMin = dom[0]; startYMin = dom[1];
        startXMax = dom[2]; startYMax = dom[3];
    }

    // Convert cursor pixel delta into data-space delta and apply to view.
    function _applyPan() {
        const dxPx = _cursor[0] - startCursorX;
        const dyPx = _cursor[1] - startCursorY;
        const w = canvas.clientWidth  || parseFloat(canvas.style.width) || 1;
        const h = canvas.clientHeight || parseFloat(canvas.style.height) || 1;
        const dxData = dxPx * (startXMax - startXMin) / w;
        // Y is flipped -- dragging down (positive dyPx) should move data UP,
        // meaning increase yMin/yMax.
        const dyData = dyPx * (startYMax - startYMin) / h;
        chart.view.set({
            xMin: startXMin - dxData,
            xMax: startXMax - dxData,
            yMin: startYMin + dyData,
            yMax: startYMax + dyData
        });
    }

    function _applyBrush(commit) {
        const w = canvas.clientWidth  || parseFloat(canvas.style.width) || 1;
        const h = canvas.clientHeight || parseFloat(canvas.style.height) || 1;
        const dom = chart.activeDomain;
        const dxSpan = dom[2] - dom[0];
        const dySpan = dom[3] - dom[1];
        // Convert both endpoints to data space
        const x0 = dom[0] + startCursorX / w * dxSpan;
        const x1 = dom[0] + _cursor[0]  / w * dxSpan;
        const y0 = dom[1] + (h - startCursorY) / h * dySpan;
        const y1 = dom[1] + (h - _cursor[1])   / h * dySpan;
        chart.brush.set({
            xMin: Math.min(x0, x1),
            xMax: Math.max(x0, x1),
            yMin: Math.min(y0, y1),
            yMax: Math.max(y0, y1),
            committed: !!commit
        });
    }

    function _applyHover() {
        const hitTestFn = cfg.hitTest || _defaultHitTest;
        const ok = hitTestFn(_cursor, chart, _hitOut, cfg.hoverThresholdPx);
        if (ok && _hitOut[2] >= 0) {
            chart.hover.set({
                x: _hitOut[0],
                y: _hitOut[1],
                dataIndex: _hitOut[2] | 0
            });
        } else {
            if (chart.hover.peek() !== null) chart.hover.set(null);
        }
    }

    function _processMove() {
        // Coordinates were extracted synchronously in onPointerMove; here
        // we just consume them. The PointerEvent object may already be
        // recycled or reused by the browser -- never touch it after the
        // event handler returns.
        _cursor[0] = _nextCursor[0];
        _cursor[1] = _nextCursor[1];
        if (mode === _INT_PANNING) _applyPan();
        else if (mode === _INT_BRUSHING) _applyBrush(false);
        else if (cfg.hover) _applyHover();
    }

    // ---- Handlers ----
    function onPointerDown(evt) {
        if (!cfg.pan && !cfg.brush) return;
        // Lock to the FIRST pointer that engages. Secondary touches on
        // multi-touch devices would otherwise overwrite the drag anchor
        // (startCursorX/Y + startDomain) and cause the chart to teleport.
        if (activePointerId !== -1) return;
        _localXY(evt, canvas, _cursor);
        startCursorX = _cursor[0];
        startCursorY = _cursor[1];
        _startDomainSnapshot();
        const modOn = _hasModifier(evt);
        if (cfg.brush && (cfg.brushModifier == null || modOn)) {
            mode = _INT_BRUSHING;
        } else if (cfg.pan) {
            mode = _INT_PANNING;
        } else {
            return;
        }
        activePointerId = evt.pointerId != null ? evt.pointerId : 0;
        if (typeof canvas.setPointerCapture === 'function' && evt.pointerId != null) {
            try { canvas.setPointerCapture(evt.pointerId); } catch (_) {}
        }
        if (typeof evt.preventDefault === 'function') evt.preventDefault();
    }

    function onPointerMove(evt) {
        // During an active drag, only accept moves from THAT pointer.
        // Second-finger moves would otherwise corrupt the drag delta.
        if (activePointerId !== -1 && evt.pointerId !== activePointerId) return;
        // Synchronously extract coords -- do NOT hold an event reference
        // across the rAF boundary. In legacy Edge, iOS, some polyfilled
        // envs, and wrapper libraries, event objects can be pooled or
        // partially invalidated after their handler returns.
        _localXY(evt, canvas, _nextCursor);
        throttleMove(_processMove);
    }

    function onPointerUp(evt) {
        // Only respond to the pointer that started the drag; ignore
        // stray-finger releases that would otherwise end a valid pan.
        if (activePointerId !== -1 && evt.pointerId !== activePointerId) return;
        if (mode === _INT_BRUSHING) {
            _localXY(evt, canvas, _cursor);
            _applyBrush(true);
        }
        mode = _INT_IDLE;
        if (activePointerId >= 0 && typeof canvas.releasePointerCapture === 'function') {
            try { canvas.releasePointerCapture(activePointerId); } catch (_) {}
        }
        activePointerId = -1;
    }

    function onPointerCancel(evt) {
        if (activePointerId !== -1 && evt && evt.pointerId !== activePointerId) return;
        if (mode === _INT_BRUSHING) {
            chart.brush.set(null);
        }
        mode = _INT_IDLE;
        activePointerId = -1;
    }

    function onKeyDown(evt) {
        if (evt.key === 'Escape' && mode === _INT_BRUSHING) {
            chart.brush.set(null);
            mode = _INT_IDLE;
        }
    }

    function onWheel(evt) {
        if (!cfg.zoom) return;
        if (typeof evt.preventDefault === 'function') evt.preventDefault();
        _localXY(evt, canvas, _cursor);
        const w = canvas.clientWidth  || parseFloat(canvas.style.width) || 1;
        const h = canvas.clientHeight || parseFloat(canvas.style.height) || 1;
        const dom = chart.activeDomain;
        const dxSpan = dom[2] - dom[0];
        const dySpan = dom[3] - dom[1];
        // Cursor's current data coordinate
        const cx = dom[0] + _cursor[0] / w * dxSpan;
        const cy = dom[1] + (h - _cursor[1]) / h * dySpan;
        // Positive deltaY (scroll down) = zoom out; factor > 1 grows the domain.
        const factor = Math.exp(evt.deltaY * cfg.zoomFactor);
        chart.view.set({
            xMin: cx - (cx - dom[0]) * factor,
            xMax: cx + (dom[2] - cx) * factor,
            yMin: cy - (cy - dom[1]) * factor,
            yMax: cy + (dom[3] - cy) * factor
        });
    }

    // ---- Attach / detach ----
    canvas.addEventListener('pointerdown',   onPointerDown);
    canvas.addEventListener('pointermove',   onPointerMove);
    canvas.addEventListener('pointerup',     onPointerUp);
    canvas.addEventListener('pointercancel', onPointerCancel);
    if (cfg.zoom) canvas.addEventListener('wheel', onWheel, { passive: false });
    if (cfg.brush && typeof window !== 'undefined') {
        window.addEventListener('keydown', onKeyDown);
    }

    return {
        detach: function () {
            if (disposed) return;
            disposed = true;
            canvas.removeEventListener('pointerdown',   onPointerDown);
            canvas.removeEventListener('pointermove',   onPointerMove);
            canvas.removeEventListener('pointerup',     onPointerUp);
            canvas.removeEventListener('pointercancel', onPointerCancel);
            if (cfg.zoom) canvas.removeEventListener('wheel', onWheel);
            if (cfg.brush && typeof window !== 'undefined') {
                window.removeEventListener('keydown', onKeyDown);
            }
            // Restore whatever touch-action the canvas had before we took over.
            if (cfg.pan || cfg.brush || cfg.zoom) {
                canvas.style.touchAction = _prevTouchAction;
            }
        }
    };
}

// -------------------------------------------------------------------
// Session 5 -- Streaming data + decimation
// -------------------------------------------------------------------
// Ring-buffer semantics for live-updating charts. Charts pre-allocate a
// fixed-capacity buffer; appendPoints writes to the ring head and wraps
// when full (oldest points are overwritten). The line chart handles
// wrap by drawing two LINE_STRIP segments so there's no diagonal jump
// across the plot; scatter charts don't care about vertex order so a
// single instanced draw works regardless of wrap state.
//
// Composition intent (documented, not enforced):
//   @zakkster/lite-stream    -- async iterators feeding appendPoints
//   @zakkster/lite-await     -- fetch-driven feeds; commit batches on resolve
//   @zakkster/lite-signal    -- reactive data signals wrapping the stream
//
// Decimation lives as a caller-side utility: `decimateLTTB` preserves
// visual features (peaks/valleys) when the point-per-pixel ratio exceeds
// what the display can render meaningfully. Chart cores never decimate
// implicitly -- users decimate their data before appending.

// ---- LTTB decimation ------------------------------------------------
// Largest Triangle Three Buckets. Preserves visual peaks by picking, in
// each bucket, the point that forms the largest triangle with the
// previously selected point and the mean of the next bucket. Runs in
// O(N) with zero heap allocation.

/**
 * Downsample interleaved xy data via the LTTB algorithm.
 * Writes into `outXY`; caller ensures capacity of at least `targetCount * 2`
 * floats. Returns the number of points actually written (equals targetCount
 * in the normal case, equals inCount when no decimation is needed).
 *
 * @param {Float32Array | Float64Array} inXY   interleaved [x0,y0,x1,y1,...]
 * @param {number} inCount                     number of input points (not floats)
 * @param {number} targetCount                 desired output point count
 * @param {Float32Array | Float64Array} outXY  destination buffer
 * @returns {number} points written
 */
export function decimateLTTB(inXY, inCount, targetCount, outXY) {
    if (targetCount >= inCount) {
        // Pass-through: nothing to decimate.
        for (let i = 0; i < inCount * 2; i++) outXY[i] = inXY[i];
        return inCount;
    }
    if (targetCount < 3 || inCount < 3) {
        // Degenerate: just take first and last if room, else first N.
        const n = Math.min(targetCount, inCount);
        for (let i = 0; i < n; i++) {
            const srcIdx = i === 0 ? 0 : i === n - 1 ? inCount - 1 : i;
            outXY[i * 2]     = inXY[srcIdx * 2];
            outXY[i * 2 + 1] = inXY[srcIdx * 2 + 1];
        }
        return n;
    }
    const bucketSize = (inCount - 2) / (targetCount - 2);
    // First point is always included.
    outXY[0] = inXY[0];
    outXY[1] = inXY[1];
    let outIdx = 1;
    let aIdx = 0;   // index of previously selected point
    for (let i = 0; i < targetCount - 2; i++) {
        // Compute the mean of the NEXT bucket for the triangle anchor.
        const nextStart = ((i + 1) * bucketSize) + 1 | 0;
        const nextEnd = Math.min(((i + 2) * bucketSize) + 1 | 0, inCount);
        const nextLen = nextEnd - nextStart;
        let avgX = 0, avgY = 0;
        for (let j = nextStart; j < nextEnd; j++) {
            avgX += inXY[j * 2];
            avgY += inXY[j * 2 + 1];
        }
        avgX /= nextLen;
        avgY /= nextLen;
        // Range of the CURRENT bucket -- find the point with max triangle area.
        const curStart = (i * bucketSize) + 1 | 0;
        const curEnd = ((i + 1) * bucketSize) + 1 | 0;
        const aX = inXY[aIdx * 2];
        const aY = inXY[aIdx * 2 + 1];
        let maxArea = -1;
        let maxIdx = curStart;
        for (let j = curStart; j < curEnd; j++) {
            const bX = inXY[j * 2];
            const bY = inXY[j * 2 + 1];
            // Triangle area formula (unsigned; abs() suffices for comparison).
            const area = Math.abs(aX * (bY - avgY) + bX * (avgY - aY) + avgX * (aY - bY));
            if (area > maxArea) { maxArea = area; maxIdx = j; }
        }
        outXY[outIdx * 2]     = inXY[maxIdx * 2];
        outXY[outIdx * 2 + 1] = inXY[maxIdx * 2 + 1];
        outIdx++;
        aIdx = maxIdx;
    }
    // Last point is always included.
    outXY[outIdx * 2]     = inXY[(inCount - 1) * 2];
    outXY[outIdx * 2 + 1] = inXY[(inCount - 1) * 2 + 1];
    return outIdx + 1;
}

// -------------------------------------------------------------------
// End of Session 5 exports (decimation utility)
// -------------------------------------------------------------------

