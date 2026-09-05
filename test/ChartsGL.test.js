import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    createLineChartGL,
    createScatterChartGL,
    createHeatmapChartGL,
    compileShader,
    compileProgram,
    cacheUniformLocations,
    createStreamingBuffer,
    createPaletteTexture,
    paletteFromGradient,
    computeDomainInto,
    parseColorInto,
    linearTicks,
    formatTickNumber,
    createLinearScale,
    attachAxes,
    attachInteractions,
    decimateLTTB,
    HAS_WEBGL2
} from '../ChartsGL.js';

// -------------------------------------------------------------------
// Mock WebGL2 context -- records the call sequence, returns sentinel
// values that pass shape checks. Enough surface for Session 1's line
// series render path.
// -------------------------------------------------------------------

function makeMockGL(options) {
    options = options || {};
    const calls = [];
    const record = function (name) {
        return function () {
            const args = new Array(arguments.length);
            for (let i = 0; i < args.length; i++) args[i] = arguments[i];
            calls.push({ name: name, args: args });
        };
    };
    let bufferCounter = 0, programCounter = 0, shaderCounter = 0, vaoCounter = 0, textureCounter = 0;
    const gl = {
        // Constants (subset -- enough for Session 1 + 2)
        VERTEX_SHADER:   0x8B31,
        FRAGMENT_SHADER: 0x8B30,
        COMPILE_STATUS:  0x8B81,
        LINK_STATUS:     0x8B82,
        ARRAY_BUFFER:    0x8892,
        STATIC_DRAW:     0x88E4,
        DYNAMIC_DRAW:    0x88E8,
        FLOAT:           0x1406,
        LINE_STRIP:      0x0003,
        TRIANGLE_STRIP:  0x0005,
        TRIANGLES:       0x0004,
        BLEND:           0x0BE2,
        SRC_ALPHA:       0x0302,
        ONE_MINUS_SRC_ALPHA: 0x0303,
        COLOR_BUFFER_BIT: 0x00004000,
        TEXTURE_2D:      0x0DE1,
        TEXTURE0:        0x84C0,
        RGBA:            0x1908,
        UNSIGNED_BYTE:   0x1401,
        UNPACK_ALIGNMENT: 0x0CF5,
        TEXTURE_MIN_FILTER: 0x2801,
        TEXTURE_MAG_FILTER: 0x2800,
        TEXTURE_WRAP_S:  0x2802,
        TEXTURE_WRAP_T:  0x2803,
        LINEAR:          0x2601,
        CLAMP_TO_EDGE:   0x812F,

        // Object factories
        createShader: function (type) { return { __shader: true, id: ++shaderCounter, type: type }; },
        createProgram: function () { return { __program: true, id: ++programCounter }; },
        createBuffer: function () { return { __buffer: true, id: ++bufferCounter }; },
        createVertexArray: function () { return { __vao: true, id: ++vaoCounter }; },
        createTexture: function () { return { __texture: true, id: ++textureCounter }; },

        // Shader compile + link
        shaderSource: record('shaderSource'),
        compileShader: record('compileShader'),
        getShaderParameter: function (_shader, pname) {
            if (pname === gl.COMPILE_STATUS) return !options.compileFail;
            return null;
        },
        getShaderInfoLog: function () { return options.compileFail || ''; },
        attachShader: record('attachShader'),
        linkProgram: record('linkProgram'),
        getProgramParameter: function (_prog, pname) {
            if (pname === gl.LINK_STATUS) return !options.linkFail;
            return null;
        },
        getProgramInfoLog: function () { return options.linkFail || ''; },
        deleteShader: record('deleteShader'),
        deleteProgram: record('deleteProgram'),
        deleteBuffer: record('deleteBuffer'),
        deleteVertexArray: record('deleteVertexArray'),
        deleteTexture: record('deleteTexture'),
        getUniformLocation: function (_prog, name) { return { __uniform: true, name: name }; },

        // Draw path
        useProgram: record('useProgram'),
        bindBuffer: record('bindBuffer'),
        bufferData: record('bufferData'),
        bufferSubData: record('bufferSubData'),
        bindVertexArray: record('bindVertexArray'),
        enableVertexAttribArray: record('enableVertexAttribArray'),
        vertexAttribPointer: record('vertexAttribPointer'),
        vertexAttribDivisor: record('vertexAttribDivisor'),
        uniform1f: record('uniform1f'),
        uniform1i: record('uniform1i'),
        uniform2f: record('uniform2f'),
        uniform4f: record('uniform4f'),
        viewport: record('viewport'),
        clearColor: record('clearColor'),
        clear: record('clear'),
        drawArrays: record('drawArrays'),
        drawArraysInstanced: record('drawArraysInstanced'),
        enable: record('enable'),
        blendFunc: record('blendFunc'),

        // Texture path
        bindTexture: record('bindTexture'),
        texImage2D: record('texImage2D'),
        texParameteri: record('texParameteri'),
        activeTexture: record('activeTexture'),
        pixelStorei: record('pixelStorei'),

        // Test-only
        __calls: calls
    };
    return gl;
}

// Minimal DOM shims -- enough for mount to succeed against the mock GL.
function installDomShim(mockGL) {
    global.document = {
        createElement: function (tag) {
            if (tag === 'canvas') {
                return _makeCanvas(mockGL);
            }
            return { tagName: tag.toUpperCase(), _children: [], appendChild: function (c) { this._children.push(c); c.parentNode = this; } };
        }
    };
    global.window = {
        devicePixelRatio: 1,
        addEventListener: function () {},
        removeEventListener: function () {}
    };
    global.HTMLCanvasElement = _CanvasCtor;
    global.HTMLElement = _ElementCtor;
    global.requestAnimationFrame = function (fn) { setTimeout(fn, 0); return 1; };
    global.cancelAnimationFrame = function () {};
}

function uninstallDomShim() {
    delete global.document;
    delete global.window;
    delete global.HTMLCanvasElement;
    delete global.HTMLElement;
    delete global.requestAnimationFrame;
    delete global.cancelAnimationFrame;
}

// Constructor stubs so `instanceof` works.
function _CanvasCtor() {}
function _ElementCtor() {}

function _makeCanvas(mockGL) {
    const canvas = Object.create(_CanvasCtor.prototype);
    canvas.width = 0;
    canvas.height = 0;
    canvas.style = {};
    canvas._children = [];
    canvas.parentNode = null;
    canvas.getContext = function (kind) {
        if (kind === 'webgl2') return mockGL;
        return null;
    };
    return canvas;
}

function makeContainer() {
    const el = Object.create(_ElementCtor.prototype);
    el._children = [];
    el.appendChild = function (child) {
        el._children.push(child);
        child.parentNode = el;
    };
    el.removeChild = function (child) {
        const idx = el._children.indexOf(child);
        if (idx >= 0) el._children.splice(idx, 1);
        child.parentNode = null;
    };
    return el;
}

async function flushRaf() {
    return new Promise(function (r) { setTimeout(r, 5); });
}

// -------------------------------------------------------------------
// Low-level primitives
// -------------------------------------------------------------------

test('HAS_WEBGL2 is false in Node', function () {
    assert.equal(HAS_WEBGL2, false);
});

test('compileShader: rejects on compile failure', function () {
    const gl = makeMockGL({ compileFail: 'syntax error at line 3' });
    assert.throws(function () {
        compileShader(gl, gl.VERTEX_SHADER, 'void main() {}');
    }, /syntax error/);
});

test('compileShader: success path returns the shader', function () {
    const gl = makeMockGL();
    const shader = compileShader(gl, gl.VERTEX_SHADER, 'void main() {}');
    assert.ok(shader);
    assert.equal(shader.__shader, true);
});

test('compileProgram: rejects on link failure', function () {
    const gl = makeMockGL({ linkFail: 'undefined varying' });
    assert.throws(function () {
        compileProgram(gl, 'vsrc', 'fsrc');
    }, /undefined varying/);
});

test('compileProgram: success path attaches + links + deletes shaders', function () {
    const gl = makeMockGL();
    const program = compileProgram(gl, 'vsrc', 'fsrc');
    assert.ok(program);
    const attaches = gl.__calls.filter(function (c) { return c.name === 'attachShader'; });
    const links = gl.__calls.filter(function (c) { return c.name === 'linkProgram'; });
    const deletes = gl.__calls.filter(function (c) { return c.name === 'deleteShader'; });
    assert.equal(attaches.length, 2);
    assert.equal(links.length, 1);
    assert.equal(deletes.length, 2);
});

test('cacheUniformLocations: returns dict keyed by name', function () {
    const gl = makeMockGL();
    const prog = compileProgram(gl, 'vsrc', 'fsrc');
    const uniforms = cacheUniformLocations(gl, prog, ['uA', 'uB']);
    assert.ok(uniforms.uA);
    assert.equal(uniforms.uA.name, 'uA');
    assert.equal(uniforms.uB.name, 'uB');
});

// -------------------------------------------------------------------
// Streaming buffer
// -------------------------------------------------------------------

test('createStreamingBuffer: initial state', function () {
    const gl = makeMockGL();
    const buf = createStreamingBuffer(gl, 8);
    assert.equal(buf.capacityFloats, 8);
    assert.equal(buf.usedFloats, 0);
    assert.equal(buf.dirty, false);
    assert.equal(buf.cpuData.length, 8);
});

test('createStreamingBuffer: minimum capacity is 4 floats', function () {
    const gl = makeMockGL();
    const buf = createStreamingBuffer(gl, 1);
    assert.equal(buf.capacityFloats, 4);
});

test('createStreamingBuffer: ensureCapacity grows to next pow2', function () {
    const gl = makeMockGL();
    const buf = createStreamingBuffer(gl, 4);
    buf.usedFloats = 2;
    buf.cpuData[0] = 1.5;
    buf.cpuData[1] = 2.5;
    buf.ensureCapacity(10);
    assert.ok(buf.capacityFloats >= 10);
    assert.equal(buf.capacityFloats & (buf.capacityFloats - 1), 0, 'capacity should be power of 2');
    // Contents preserved
    assert.equal(buf.cpuData[0], 1.5);
    assert.equal(buf.cpuData[1], 2.5);
    // Dirty flag set -- new GL buffer needs upload
    assert.equal(buf.dirty, true);
});

test('createStreamingBuffer: upload no-op when clean', function () {
    const gl = makeMockGL();
    const buf = createStreamingBuffer(gl, 4);
    buf.usedFloats = 2;
    // dirty is false
    const before = gl.__calls.filter(function (c) { return c.name === 'bufferSubData'; }).length;
    buf.upload(gl);
    const after = gl.__calls.filter(function (c) { return c.name === 'bufferSubData'; }).length;
    assert.equal(before, after, 'clean upload should not call bufferSubData');
});

test('createStreamingBuffer: upload calls bufferSubData when dirty', function () {
    const gl = makeMockGL();
    const buf = createStreamingBuffer(gl, 4);
    buf.usedFloats = 2;
    buf.dirty = true;
    buf.upload(gl);
    assert.equal(buf.dirty, false, 'flag should clear after upload');
    const sub = gl.__calls.filter(function (c) { return c.name === 'bufferSubData'; });
    assert.equal(sub.length, 1);
});

test('createStreamingBuffer: destroy deletes the GL buffer', function () {
    const gl = makeMockGL();
    const buf = createStreamingBuffer(gl, 4);
    buf.destroy(gl);
    const deletes = gl.__calls.filter(function (c) { return c.name === 'deleteBuffer'; });
    assert.equal(deletes.length, 1);
    assert.equal(buf.glBuffer, null);
});

// -------------------------------------------------------------------
// Domain computation
// -------------------------------------------------------------------

test('computeDomainInto: empty data -> [0, 0, 1, 1]', function () {
    const domain = new Float64Array(4);
    computeDomainInto(new Float32Array(0), 0, domain);
    assert.deepEqual(Array.from(domain), [0, 0, 1, 1]);
});

test('computeDomainInto: interleaved xy -> tight bounds', function () {
    const xy = new Float32Array([0, 10, 5, 20, 10, 15, 3, 8]);
    const domain = new Float64Array(4);
    computeDomainInto(xy, xy.length, domain);
    assert.equal(domain[0], 0);
    assert.equal(domain[1], 8);
    assert.equal(domain[2], 10);
    assert.equal(domain[3], 20);
});

test('computeDomainInto: zero-width axis padded to prevent divide-by-zero', function () {
    const xy = new Float32Array([5, 3, 5, 7, 5, 5]);   // all x = 5
    const domain = new Float64Array(4);
    computeDomainInto(xy, xy.length, domain);
    assert.ok(domain[0] < 5, 'minX should be padded below data');
    assert.ok(domain[2] > 5, 'maxX should be padded above data');
});

// -------------------------------------------------------------------
// Color parsing
// -------------------------------------------------------------------

test('parseColorInto: hex-3 form', function () {
    const out = new Float32Array(4);
    parseColorInto('#f00', out);
    assert.equal(out[0], 1);
    assert.equal(out[1], 0);
    assert.equal(out[2], 0);
    assert.equal(out[3], 1);
});

test('parseColorInto: hex-6 form', function () {
    const out = new Float32Array(4);
    parseColorInto('#3b82f6', out);
    assert.ok(Math.abs(out[0] - 0x3b / 255) < 1e-4);
    assert.ok(Math.abs(out[1] - 0x82 / 255) < 1e-4);
    assert.ok(Math.abs(out[2] - 0xf6 / 255) < 1e-4);
    assert.equal(out[3], 1);
});

test('parseColorInto: rgb() form', function () {
    const out = new Float32Array(4);
    parseColorInto('rgb(255, 128, 64)', out);
    assert.equal(out[0], 1);
    assert.ok(Math.abs(out[1] - 128 / 255) < 1e-4);
    assert.ok(Math.abs(out[2] - 64 / 255) < 1e-4);
});

test('parseColorInto: bad input falls back to black', function () {
    const out = new Float32Array(4);
    parseColorInto('not a color', out);
    assert.equal(out[0], 0);
    assert.equal(out[1], 0);
    assert.equal(out[2], 0);
    assert.equal(out[3], 1);
});

// -------------------------------------------------------------------
// createLineChartGL -- high-level integration (using mock GL)
// -------------------------------------------------------------------

test('createLineChartGL: throws when config missing', function () {
    assert.throws(function () { createLineChartGL(); }, TypeError);
});

test('createLineChartGL: throws when data missing', function () {
    assert.throws(function () { createLineChartGL({}); }, /data required/);
});

test('createLineChartGL: mount + unmount lifecycle', async function () {
    const mockGL = makeMockGL();
    installDomShim(mockGL);
    try {
        const chart = createLineChartGL({
            data: [{ x: 0, y: 0 }, { x: 1, y: 1 }, { x: 2, y: 4 }],
            width: 400, height: 200
        });
        const container = makeContainer();
        chart.mount(container);
        assert.equal(container._children.length, 1, 'canvas appended to container');
        assert.equal(chart.pointCount, 3);
        await flushRaf();
        // Draw arrays should have been issued
        const draws = mockGL.__calls.filter(function (c) { return c.name === 'drawArrays'; });
        assert.ok(draws.length >= 1, 'at least one drawArrays call after mount');
        chart.unmount();
        assert.equal(container._children.length, 0, 'canvas removed from container on unmount');
    } finally {
        uninstallDomShim();
    }
});

test('createLineChartGL: mount is idempotent', function () {
    const mockGL = makeMockGL();
    installDomShim(mockGL);
    try {
        const chart = createLineChartGL({ data: [{ x: 0, y: 0 }, { x: 1, y: 1 }] });
        const container = makeContainer();
        chart.mount(container);
        chart.mount(container);   // second call should be no-op
        assert.equal(container._children.length, 1, 'only one canvas created');
        chart.unmount();
    } finally {
        uninstallDomShim();
    }
});

test('createLineChartGL: draw issues LINE_STRIP with correct point count', async function () {
    const mockGL = makeMockGL();
    installDomShim(mockGL);
    try {
        const chart = createLineChartGL({ data: [{ x: 0, y: 0 }, { x: 1, y: 1 }, { x: 2, y: 2 }] });
        chart.mount(makeContainer());
        await flushRaf();
        const draws = mockGL.__calls.filter(function (c) { return c.name === 'drawArrays'; });
        const lastDraw = draws[draws.length - 1];
        assert.equal(lastDraw.args[0], mockGL.LINE_STRIP);
        assert.equal(lastDraw.args[1], 0);
        assert.equal(lastDraw.args[2], 3);
        chart.unmount();
    } finally {
        uninstallDomShim();
    }
});

test('createLineChartGL: draw uploads uDomain uniform', async function () {
    const mockGL = makeMockGL();
    installDomShim(mockGL);
    try {
        const chart = createLineChartGL({
            data: [{ x: 0, y: 0 }, { x: 10, y: 20 }]
        });
        chart.mount(makeContainer());
        await flushRaf();
        const uniforms = mockGL.__calls.filter(function (c) { return c.name === 'uniform4f'; });
        // Should see at least uDomain + uColor
        assert.ok(uniforms.length >= 2);
        chart.unmount();
    } finally {
        uninstallDomShim();
    }
});

test('createLineChartGL: view signal mutates the projection', async function () {
    const mockGL = makeMockGL();
    installDomShim(mockGL);
    try {
        const chart = createLineChartGL({
            data: [{ x: 0, y: 0 }, { x: 100, y: 100 }]
        });
        chart.mount(makeContainer());
        await flushRaf();
        const before = mockGL.__calls.filter(function (c) { return c.name === 'uniform4f'; }).length;
        chart.view.set({ xMin: 20, xMax: 40, yMin: 30, yMax: 50 });
        await flushRaf();
        const after = mockGL.__calls.filter(function (c) { return c.name === 'uniform4f'; }).length;
        assert.ok(after > before, 'view update should trigger a new uniform upload');
        chart.unmount();
    } finally {
        uninstallDomShim();
    }
});

test('createLineChartGL: setColor triggers redraw', async function () {
    const mockGL = makeMockGL();
    installDomShim(mockGL);
    try {
        const chart = createLineChartGL({
            data: [{ x: 0, y: 0 }, { x: 1, y: 1 }],
            color: '#000000'
        });
        chart.mount(makeContainer());
        await flushRaf();
        const before = mockGL.__calls.filter(function (c) { return c.name === 'drawArrays'; }).length;
        chart.setColor('#ff0000');
        await flushRaf();
        const after = mockGL.__calls.filter(function (c) { return c.name === 'drawArrays'; }).length;
        assert.ok(after > before, 'color change should cause a redraw');
        chart.unmount();
    } finally {
        uninstallDomShim();
    }
});

test('createLineChartGL: unmount is idempotent', function () {
    const mockGL = makeMockGL();
    installDomShim(mockGL);
    try {
        const chart = createLineChartGL({ data: [{ x: 0, y: 0 }, { x: 1, y: 1 }] });
        chart.mount(makeContainer());
        chart.unmount();
        assert.doesNotThrow(function () { chart.unmount(); });
    } finally {
        uninstallDomShim();
    }
});

test('createLineChartGL: mount after unmount throws', function () {
    const mockGL = makeMockGL();
    installDomShim(mockGL);
    try {
        const chart = createLineChartGL({ data: [{ x: 0, y: 0 }, { x: 1, y: 1 }] });
        chart.mount(makeContainer());
        chart.unmount();
        assert.throws(function () { chart.mount(makeContainer()); }, /disposed/);
    } finally {
        uninstallDomShim();
    }
});

test('createLineChartGL: fewer than 2 points -> no drawArrays', async function () {
    const mockGL = makeMockGL();
    installDomShim(mockGL);
    try {
        const chart = createLineChartGL({ data: [{ x: 0, y: 0 }] });
        chart.mount(makeContainer());
        await flushRaf();
        const draws = mockGL.__calls.filter(function (c) { return c.name === 'drawArrays'; });
        assert.equal(draws.length, 0);
        chart.unmount();
    } finally {
        uninstallDomShim();
    }
});

test('createLineChartGL: SoA {xs, ys} input works zero-copy', async function () {
    const mockGL = makeMockGL();
    installDomShim(mockGL);
    try {
        const xs = new Float32Array([0, 1, 2, 3]);
        const ys = new Float32Array([10, 20, 30, 40]);
        const chart = createLineChartGL({ data: { xs: xs, ys: ys } });
        chart.mount(makeContainer());
        assert.equal(chart.pointCount, 4);
        await flushRaf();
        const draws = mockGL.__calls.filter(function (c) { return c.name === 'drawArrays'; });
        assert.ok(draws.length >= 1);
        assert.equal(draws[draws.length - 1].args[2], 4);
        chart.unmount();
    } finally {
        uninstallDomShim();
    }
});

// -------------------------------------------------------------------
// Session 2 -- paletteFromGradient
// -------------------------------------------------------------------

test('paletteFromGradient: produces 256 RGBA stops', function () {
    const start = new Float32Array([0, 0, 0, 1]);
    const end = new Float32Array([1, 1, 1, 1]);
    const p = paletteFromGradient(start, end);
    assert.equal(p.length, 256 * 4);
    // First stop: black
    assert.equal(p[0], 0);
    assert.equal(p[1], 0);
    assert.equal(p[2], 0);
    assert.equal(p[3], 255);
    // Last stop: white
    assert.equal(p[(256 - 1) * 4],     255);
    assert.equal(p[(256 - 1) * 4 + 1], 255);
    assert.equal(p[(256 - 1) * 4 + 2], 255);
    assert.equal(p[(256 - 1) * 4 + 3], 255);
});

test('paletteFromGradient: interpolates smoothly at midpoint', function () {
    const start = new Float32Array([0, 0, 0, 0]);
    const end = new Float32Array([1, 0, 0, 1]);
    const p = paletteFromGradient(start, end);
    // Midpoint ~= red 127, alpha 127
    const midR = p[128 * 4];
    const midA = p[128 * 4 + 3];
    assert.ok(midR >= 125 && midR <= 130, 'mid R ~= 127, got ' + midR);
    assert.ok(midA >= 125 && midA <= 130, 'mid A ~= 127, got ' + midA);
});

// -------------------------------------------------------------------
// Session 2 -- createPaletteTexture
// -------------------------------------------------------------------

test('createPaletteTexture: uploads RGBA to an Nx1 2D texture', function () {
    const gl = makeMockGL();
    const rgba = new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255]);   // 2 stops
    const tex = createPaletteTexture(gl, rgba);
    assert.ok(tex);
    const uploads = gl.__calls.filter(function (c) { return c.name === 'texImage2D'; });
    assert.equal(uploads.length, 1);
    // Width should be 2 (stops), height 1
    assert.equal(uploads[0].args[3], 2);
    assert.equal(uploads[0].args[4], 1);
    const filters = gl.__calls.filter(function (c) { return c.name === 'texParameteri'; });
    assert.equal(filters.length, 4);   // MIN/MAG filter + WRAP_S/T
});

test('createPaletteTexture: rejects non-Uint8Array or wrong length', function () {
    const gl = makeMockGL();
    assert.throws(function () { createPaletteTexture(gl, [1, 2, 3, 4]); }, TypeError);
    assert.throws(function () { createPaletteTexture(gl, new Uint8Array([1, 2, 3])); }, TypeError);
});

// -------------------------------------------------------------------
// Session 2 -- createScatterChartGL
// -------------------------------------------------------------------

test('createScatterChartGL: throws when config missing', function () {
    assert.throws(function () { createScatterChartGL(); }, TypeError);
    assert.throws(function () { createScatterChartGL({}); }, /data required/);
});

test('createScatterChartGL: mount uses instanced draw with correct instance count', async function () {
    const mockGL = makeMockGL();
    installDomShim(mockGL);
    try {
        const chart = createScatterChartGL({
            data: [{ x: 0, y: 0 }, { x: 1, y: 1 }, { x: 2, y: 3 }, { x: 3, y: 2 }],
            width: 400, height: 200
        });
        chart.mount(makeContainer());
        await flushRaf();
        const draws = mockGL.__calls.filter(function (c) { return c.name === 'drawArraysInstanced'; });
        assert.ok(draws.length >= 1, 'expected drawArraysInstanced call');
        const lastDraw = draws[draws.length - 1];
        // TRIANGLE_STRIP mode, 0 offset, 4 vertices per instance, 4 instances
        assert.equal(lastDraw.args[0], mockGL.TRIANGLE_STRIP);
        assert.equal(lastDraw.args[1], 0);
        assert.equal(lastDraw.args[2], 4);
        assert.equal(lastDraw.args[3], 4);
        chart.unmount();
    } finally {
        uninstallDomShim();
    }
});

test('createScatterChartGL: vertexAttribDivisor set for per-instance data', async function () {
    const mockGL = makeMockGL();
    installDomShim(mockGL);
    try {
        const chart = createScatterChartGL({ data: [{ x: 0, y: 0 }, { x: 1, y: 1 }] });
        chart.mount(makeContainer());
        await flushRaf();
        const divisors = mockGL.__calls.filter(function (c) { return c.name === 'vertexAttribDivisor'; });
        // Location 0 -> divisor 1 (per-instance data)
        // Location 1 -> divisor 0 (per-vertex quad corner)
        const div0 = divisors.find(function (c) { return c.args[0] === 0; });
        const div1 = divisors.find(function (c) { return c.args[0] === 1; });
        assert.equal(div0.args[1], 1, 'aData attribute must be per-instance (divisor=1)');
        assert.equal(div1.args[1], 0, 'aCorner attribute must be per-vertex (divisor=0)');
        chart.unmount();
    } finally {
        uninstallDomShim();
    }
});

test('createScatterChartGL: shape codes uploaded via uniform1i', async function () {
    const mockGL = makeMockGL();
    installDomShim(mockGL);
    try {
        const chart = createScatterChartGL({
            data: [{ x: 0, y: 0 }, { x: 1, y: 1 }],
            pointShape: 'square'
        });
        chart.mount(makeContainer());
        await flushRaf();
        const shapeUniforms = mockGL.__calls.filter(function (c) {
            return c.name === 'uniform1i' && c.args[1] === 1;   // 1 = square
        });
        assert.ok(shapeUniforms.length >= 1, 'expected uniform1i(uShape, 1) for square');
        chart.unmount();
    } finally {
        uninstallDomShim();
    }
});

test('createScatterChartGL: unknown shape falls back to circle (code 0)', async function () {
    const mockGL = makeMockGL();
    installDomShim(mockGL);
    try {
        const chart = createScatterChartGL({
            data: [{ x: 0, y: 0 }, { x: 1, y: 1 }],
            pointShape: 'triangle'   // not supported
        });
        chart.mount(makeContainer());
        await flushRaf();
        const shapeUniforms = mockGL.__calls.filter(function (c) {
            return c.name === 'uniform1i' && c.args[1] === 0;   // 0 = circle
        });
        assert.ok(shapeUniforms.length >= 1);
        chart.unmount();
    } finally {
        uninstallDomShim();
    }
});

test('createScatterChartGL: setPointSize triggers redraw', async function () {
    const mockGL = makeMockGL();
    installDomShim(mockGL);
    try {
        const chart = createScatterChartGL({ data: [{ x: 0, y: 0 }, { x: 1, y: 1 }] });
        chart.mount(makeContainer());
        await flushRaf();
        const before = mockGL.__calls.filter(function (c) { return c.name === 'drawArraysInstanced'; }).length;
        chart.setPointSize(12);
        await flushRaf();
        const after = mockGL.__calls.filter(function (c) { return c.name === 'drawArraysInstanced'; }).length;
        assert.ok(after > before);
        chart.unmount();
    } finally {
        uninstallDomShim();
    }
});

test('createScatterChartGL: view signal changes update the projection domain', async function () {
    const mockGL = makeMockGL();
    installDomShim(mockGL);
    try {
        const chart = createScatterChartGL({
            data: [{ x: 0, y: 0 }, { x: 100, y: 100 }]
        });
        chart.mount(makeContainer());
        await flushRaf();
        const before = mockGL.__calls.filter(function (c) { return c.name === 'uniform4f'; }).length;
        chart.view.set({ xMin: 20, xMax: 40, yMin: 30, yMax: 50 });
        await flushRaf();
        const after = mockGL.__calls.filter(function (c) { return c.name === 'uniform4f'; }).length;
        assert.ok(after > before);
        chart.unmount();
    } finally {
        uninstallDomShim();
    }
});

test('createScatterChartGL: unmount cleans up VAO + buffer', function () {
    const mockGL = makeMockGL();
    installDomShim(mockGL);
    try {
        const chart = createScatterChartGL({ data: [{ x: 0, y: 0 }, { x: 1, y: 1 }] });
        chart.mount(makeContainer());
        chart.unmount();
        const bufferDeletes = mockGL.__calls.filter(function (c) { return c.name === 'deleteBuffer'; }).length;
        const vaoDeletes    = mockGL.__calls.filter(function (c) { return c.name === 'deleteVertexArray'; }).length;
        assert.equal(bufferDeletes, 1);   // data buffer (quad buffer is cached)
        assert.equal(vaoDeletes, 1);
    } finally {
        uninstallDomShim();
    }
});

// -------------------------------------------------------------------
// Session 2 -- createHeatmapChartGL
// -------------------------------------------------------------------

test('createHeatmapChartGL: throws when config missing', function () {
    assert.throws(function () { createHeatmapChartGL(); }, TypeError);
    assert.throws(function () { createHeatmapChartGL({}); }, /values required/);
});

test('createHeatmapChartGL: accepts 2D array input, infers rows/cols', async function () {
    const mockGL = makeMockGL();
    installDomShim(mockGL);
    try {
        const chart = createHeatmapChartGL({
            values: [[1, 2, 3], [4, 5, 6]]   // 2 rows x 3 cols
        });
        assert.equal(chart.rows, 2);
        assert.equal(chart.cols, 3);
        assert.equal(chart.cellCount, 6);
        chart.mount(makeContainer());
        await flushRaf();
        const draws = mockGL.__calls.filter(function (c) { return c.name === 'drawArraysInstanced'; });
        assert.ok(draws.length >= 1);
        assert.equal(draws[draws.length - 1].args[3], 6, 'instance count = rows * cols');
        chart.unmount();
    } finally {
        uninstallDomShim();
    }
});

test('createHeatmapChartGL: accepts Float32Array + rows/cols', async function () {
    const mockGL = makeMockGL();
    installDomShim(mockGL);
    try {
        const chart = createHeatmapChartGL({
            values: new Float32Array([1, 2, 3, 4, 5, 6, 7, 8]),
            rows: 2, cols: 4
        });
        assert.equal(chart.rows, 2);
        assert.equal(chart.cols, 4);
        assert.equal(chart.cellCount, 8);
        chart.mount(makeContainer());
        await flushRaf();
        chart.unmount();
    } finally {
        uninstallDomShim();
    }
});

test('createHeatmapChartGL: Float32Array without rows/cols throws', function () {
    assert.throws(function () {
        createHeatmapChartGL({ values: new Float32Array([1, 2, 3, 4]) });
    }, /rows and config.cols/);
});

test('createHeatmapChartGL: dimension mismatch throws', function () {
    assert.throws(function () {
        createHeatmapChartGL({
            values: new Float32Array([1, 2, 3]),
            rows: 2, cols: 4   // 8 cells but only 3 values
        });
    }, RangeError);
});

test('createHeatmapChartGL: mount uploads palette texture', async function () {
    const mockGL = makeMockGL();
    installDomShim(mockGL);
    try {
        const chart = createHeatmapChartGL({
            values: [[1, 2], [3, 4]],
            colors: ['#000000', '#ff0000']
        });
        chart.mount(makeContainer());
        await flushRaf();
        const uploads = mockGL.__calls.filter(function (c) { return c.name === 'texImage2D'; });
        assert.equal(uploads.length, 1);
        // Palette is 256 stops
        assert.equal(uploads[0].args[3], 256);
        chart.unmount();
    } finally {
        uninstallDomShim();
    }
});

test('createHeatmapChartGL: setPalette replaces texture + triggers redraw', async function () {
    const mockGL = makeMockGL();
    installDomShim(mockGL);
    try {
        const chart = createHeatmapChartGL({
            values: [[0, 1], [2, 3]]
        });
        chart.mount(makeContainer());
        await flushRaf();
        const uploadsBefore = mockGL.__calls.filter(function (c) { return c.name === 'texImage2D'; }).length;
        chart.setPalette(new Uint8Array([0, 0, 255, 255, 255, 0, 0, 255]));
        await flushRaf();
        const uploadsAfter = mockGL.__calls.filter(function (c) { return c.name === 'texImage2D'; }).length;
        const deletes = mockGL.__calls.filter(function (c) { return c.name === 'deleteTexture'; }).length;
        assert.ok(uploadsAfter > uploadsBefore);
        assert.equal(deletes, 1);   // old palette texture disposed
        chart.unmount();
    } finally {
        uninstallDomShim();
    }
});

test('createHeatmapChartGL: view signal updates the projection domain', async function () {
    const mockGL = makeMockGL();
    installDomShim(mockGL);
    try {
        const chart = createHeatmapChartGL({
            values: [[1, 2, 3], [4, 5, 6]]
        });
        chart.mount(makeContainer());
        await flushRaf();
        const before = mockGL.__calls.filter(function (c) { return c.name === 'uniform4f'; }).length;
        chart.view.set({ xMin: 0.5, xMax: 2.5, yMin: 0.5, yMax: 1.5 });
        await flushRaf();
        const after = mockGL.__calls.filter(function (c) { return c.name === 'uniform4f'; }).length;
        assert.ok(after > before);
        chart.unmount();
    } finally {
        uninstallDomShim();
    }
});

test('createHeatmapChartGL: setValueRange triggers redraw', async function () {
    const mockGL = makeMockGL();
    installDomShim(mockGL);
    try {
        const chart = createHeatmapChartGL({
            values: [[1, 2], [3, 4]]
        });
        chart.mount(makeContainer());
        await flushRaf();
        const before = mockGL.__calls.filter(function (c) { return c.name === 'drawArraysInstanced'; }).length;
        chart.setValueRange(0, 10);
        await flushRaf();
        const after = mockGL.__calls.filter(function (c) { return c.name === 'drawArraysInstanced'; }).length;
        assert.ok(after > before);
        chart.unmount();
    } finally {
        uninstallDomShim();
    }
});

test('createHeatmapChartGL: unmount cleans up buffers, VAO, and palette texture', function () {
    const mockGL = makeMockGL();
    installDomShim(mockGL);
    try {
        const chart = createHeatmapChartGL({ values: [[0, 1], [2, 3]] });
        chart.mount(makeContainer());
        chart.unmount();
        const bufferDeletes  = mockGL.__calls.filter(function (c) { return c.name === 'deleteBuffer'; }).length;
        const vaoDeletes     = mockGL.__calls.filter(function (c) { return c.name === 'deleteVertexArray'; }).length;
        const textureDeletes = mockGL.__calls.filter(function (c) { return c.name === 'deleteTexture'; }).length;
        assert.equal(bufferDeletes, 2);   // centers + values (quad is cached)
        assert.equal(vaoDeletes, 1);
        assert.equal(textureDeletes, 1);
    } finally {
        uninstallDomShim();
    }
});

test('createHeatmapChartGL: computes value range from data when not provided', async function () {
    const mockGL = makeMockGL();
    installDomShim(mockGL);
    try {
        const chart = createHeatmapChartGL({
            values: [[10, 20], [30, 40]]
        });
        chart.mount(makeContainer());
        await flushRaf();
        // uValueRange uniform should be (10, 40)
        const rangeUniforms = mockGL.__calls.filter(function (c) {
            return c.name === 'uniform2f' && c.args[1] === 10 && c.args[2] === 40;
        });
        assert.ok(rangeUniforms.length >= 1, 'expected uniform2f(uValueRange, 10, 40)');
        chart.unmount();
    } finally {
        uninstallDomShim();
    }
});

// -------------------------------------------------------------------
// Session 3 -- linearTicks
// -------------------------------------------------------------------

test('linearTicks: rejects non-Float64Array', function () {
    assert.throws(function () { linearTicks(0, 100, 5, []); }, TypeError);
    assert.throws(function () { linearTicks(0, 100, 5, new Float32Array(16)); }, TypeError);
});

test('linearTicks: produces nice round ticks for [0, 100]', function () {
    const buf = new Float64Array(32);
    const n = linearTicks(0, 100, 5, buf);
    assert.ok(n >= 4 && n <= 7, 'expected ~5 ticks, got ' + n);
    assert.equal(buf[0], 0);
    assert.equal(buf[n - 1] % 25, 0, 'last tick should be multiple of nice step');
});

test('linearTicks: handles fractional ranges', function () {
    const buf = new Float64Array(32);
    const n = linearTicks(0, 1, 5, buf);
    assert.ok(n >= 3);
    for (let i = 1; i < n; i++) {
        assert.ok(buf[i] > buf[i - 1], 'ticks must be monotonically increasing');
    }
});

test('linearTicks: snaps epsilon errors around zero', function () {
    const buf = new Float64Array(32);
    const n = linearTicks(-1, 1, 4, buf);
    // Verify zero appears as exact 0, not 3.7e-17 or similar
    let sawZero = false;
    for (let i = 0; i < n; i++) {
        if (Math.abs(buf[i]) < 1e-10 && buf[i] !== 0) {
            assert.fail('expected snap to exact 0, got ' + buf[i]);
        }
        if (buf[i] === 0) sawZero = true;
    }
    assert.ok(sawZero, 'zero should be included in ticks for [-1, 1]');
});

test('linearTicks: handles zero-span (max === min)', function () {
    const buf = new Float64Array(4);
    const n = linearTicks(5, 5, 5, buf);
    assert.equal(n, 1);
    assert.equal(buf[0], 5);
});

test('linearTicks: negative range', function () {
    const buf = new Float64Array(32);
    const n = linearTicks(-100, -20, 5, buf);
    assert.ok(n >= 4);
    for (let i = 0; i < n; i++) {
        assert.ok(buf[i] < 0);
    }
});

// -------------------------------------------------------------------
// Session 3 -- formatTickNumber
// -------------------------------------------------------------------

test('formatTickNumber: zero returns "0"', function () {
    assert.equal(formatTickNumber(0), '0');
});

test('formatTickNumber: integers under 1k', function () {
    assert.equal(formatTickNumber(42), '42');
    assert.equal(formatTickNumber(500), '500');
});

test('formatTickNumber: uses k/M/G suffix for large values', function () {
    assert.equal(formatTickNumber(1000), '1k');
    assert.equal(formatTickNumber(1500), '1.5k');
    assert.equal(formatTickNumber(1000000), '1M');
    assert.equal(formatTickNumber(3200000), '3.2M');
    assert.equal(formatTickNumber(4000000000), '4G');
});

test('formatTickNumber: small decimals', function () {
    assert.equal(formatTickNumber(0.5), '0.5');
    assert.equal(formatTickNumber(0.125), '0.125');
});

test('formatTickNumber: strips trailing zeros', function () {
    assert.doesNotMatch(formatTickNumber(2.5), /\.?50$/);
});

test('formatTickNumber: negative values', function () {
    assert.equal(formatTickNumber(-1000), '-1k');
    assert.equal(formatTickNumber(-42), '-42');
});

// -------------------------------------------------------------------
// Session 3 -- createLinearScale
// -------------------------------------------------------------------

test('createLinearScale: shape matches lite-charts', function () {
    const s = createLinearScale(0, 100, 0, 500);
    assert.equal(s.type, 'linear');
    assert.equal(s.dMin, 0);
    assert.equal(s.dMax, 100);
    assert.equal(s.rMin, 0);
    assert.equal(s.rMax, 500);
    assert.equal(typeof s.map, 'function');
    assert.equal(typeof s.invert, 'function');
});

test('createLinearScale: map projects data to range', function () {
    const s = createLinearScale(0, 100, 0, 500);
    assert.equal(s.map(0), 0);
    assert.equal(s.map(50), 250);
    assert.equal(s.map(100), 500);
});

test('createLinearScale: invert is inverse of map', function () {
    const s = createLinearScale(-10, 10, 0, 400);
    for (const v of [-10, -5, 0, 3.14, 10]) {
        const round = s.invert(s.map(v));
        assert.ok(Math.abs(round - v) < 1e-9, 'invert(map(' + v + ')) = ' + round);
    }
});

test('createLinearScale: Y-flipped scale (rMin > rMax) works', function () {
    // Y axis: data min at bottom (high pixel), data max at top (low pixel)
    const s = createLinearScale(0, 100, 400, 0);
    assert.equal(s.map(0), 400);   // dMin -> bottom
    assert.equal(s.map(100), 0);   // dMax -> top
    assert.equal(s.map(50), 200);
});

test('createLinearScale: zero data span degrades gracefully', function () {
    const s = createLinearScale(5, 5, 0, 100);
    assert.equal(s.map(5), 0);   // pins to rMin
    // invert of any pixel returns dMin
    assert.equal(s.invert(50), 5);
});

// -------------------------------------------------------------------
// Session 3 -- attachAxes (with DOM shim)
// -------------------------------------------------------------------

test('attachAxes: throws when chart is not mounted', function () {
    assert.throws(function () {
        attachAxes({ canvas: null, domainVersion: () => 0 });
    }, /must be mounted/);
});

test('attachAxes: throws when chart lacks domainVersion', function () {
    // Use a dummy element (avoid canvas.getContext requirement).
    const dummyEl = { parentNode: { style: {} } };
    assert.throws(function () {
        attachAxes({ canvas: dummyEl });
    }, /domainVersion/);
});

// Extended DOM shim: append/remove children + style dictionary tracking.
function _installAxisDomShim(mockGL) {
    const created = [];
    global.document = {
        createElement: function (tag) {
            if (tag === 'canvas') return _makeCanvas(mockGL);
            const el = {
                tagName: tag.toUpperCase(),
                _children: [],
                style: {},
                textContent: '',
                setAttribute: function (k, v) { this[k] = v; },
                appendChild: function (c) { this._children.push(c); c.parentNode = this; },
                removeChild: function (c) {
                    const i = this._children.indexOf(c);
                    if (i >= 0) this._children.splice(i, 1);
                    c.parentNode = null;
                }
            };
            created.push(el);
            return el;
        }
    };
    global.window = { devicePixelRatio: 1 };
    global.HTMLCanvasElement = _CanvasCtor;
    global.HTMLElement = _ElementCtor;
    global.requestAnimationFrame = function (fn) { setTimeout(fn, 0); return 1; };
    global.cancelAnimationFrame = function () {};
    return created;
}

function _makeContainerWithSize() {
    const el = Object.create(_ElementCtor.prototype);
    el._children = [];
    el.style = {};
    el.appendChild = function (c) { el._children.push(c); c.parentNode = el; };
    el.removeChild = function (c) {
        const i = el._children.indexOf(c);
        if (i >= 0) el._children.splice(i, 1);
        c.parentNode = null;
    };
    return el;
}

test('attachAxes: renders tick + label DOM for both axes', async function () {
    const mockGL = makeMockGL();
    const createdEls = _installAxisDomShim(mockGL);
    try {
        const chart = createLineChartGL({
            data: [{ x: 0, y: 0 }, { x: 100, y: 100 }],
            width: 400, height: 200
        });
        const container = _makeContainerWithSize();
        chart.mount(container);
        // Shim canvas clientWidth/Height for axis measurement
        chart.canvas.clientWidth = 400;
        chart.canvas.clientHeight = 200;
        await flushRaf();

        const handle = attachAxes(chart, { tickCount: 5 });
        await flushRaf();
        handle.refresh();   // force a synchronous render

        // Expect at least a few tick + label elements were created
        const ticks = createdEls.filter(function (e) {
            return e.tagName === 'DIV' && e.style.height === '4px';
        });
        const labels = createdEls.filter(function (e) {
            return e.tagName === 'DIV' && typeof e.textContent === 'string' && e.textContent.length > 0;
        });
        assert.ok(ticks.length >= 4, 'expected some tick nodes, got ' + ticks.length);
        assert.ok(labels.length >= 4, 'expected some label nodes, got ' + labels.length);

        handle.detach();
        chart.unmount();
    } finally {
        uninstallDomShim();
    }
});

test('attachAxes: detach removes DOM nodes from parent', async function () {
    const mockGL = makeMockGL();
    _installAxisDomShim(mockGL);
    try {
        const chart = createLineChartGL({ data: [{ x: 0, y: 0 }, { x: 10, y: 10 }] });
        const container = _makeContainerWithSize();
        chart.mount(container);
        chart.canvas.clientWidth = 400;
        chart.canvas.clientHeight = 200;
        await flushRaf();
        const handle = attachAxes(chart);
        handle.refresh();
        const parent = chart.canvas.parentNode;
        const childCountBefore = parent._children.length;
        assert.ok(childCountBefore > 1, 'parent should hold canvas + axis nodes');
        handle.detach();
        // Only the canvas should remain
        assert.equal(parent._children.length, 1);
        chart.unmount();
    } finally {
        uninstallDomShim();
    }
});

test('attachAxes: xAxis:false skips X ticks', async function () {
    const mockGL = makeMockGL();
    _installAxisDomShim(mockGL);
    try {
        const chart = createLineChartGL({ data: [{ x: 0, y: 0 }, { x: 10, y: 10 }] });
        const container = _makeContainerWithSize();
        chart.mount(container);
        chart.canvas.clientWidth = 400;
        chart.canvas.clientHeight = 200;
        await flushRaf();
        const handle = attachAxes(chart, { xAxis: false });
        handle.refresh();
        // All rendered ticks should be Y ticks (width:4px style, not height:4px)
        const parent = chart.canvas.parentNode;
        const xTicks = parent._children.filter(function (e) {
            return e && e.style && e.style.height === '4px';
        });
        assert.equal(xTicks.length, 0);
        handle.detach();
        chart.unmount();
    } finally {
        uninstallDomShim();
    }
});

test('attachAxes: sets parent.style.position=relative when static', async function () {
    const mockGL = makeMockGL();
    _installAxisDomShim(mockGL);
    try {
        const chart = createLineChartGL({ data: [{ x: 0, y: 0 }, { x: 10, y: 10 }] });
        const container = _makeContainerWithSize();
        assert.equal(container.style.position || 'static', 'static');
        chart.mount(container);
        chart.canvas.clientWidth = 400;
        chart.canvas.clientHeight = 200;
        await flushRaf();
        const handle = attachAxes(chart);
        assert.equal(chart.canvas.parentNode.style.position, 'relative');
        handle.detach();
        chart.unmount();
    } finally {
        uninstallDomShim();
    }
});

test('attachAxes: view signal changes trigger a re-render', async function () {
    const mockGL = makeMockGL();
    const createdEls = _installAxisDomShim(mockGL);
    try {
        const chart = createLineChartGL({
            data: [{ x: 0, y: 0 }, { x: 100, y: 100 }]
        });
        chart.mount(_makeContainerWithSize());
        chart.canvas.clientWidth = 400;
        chart.canvas.clientHeight = 200;
        await flushRaf();
        const handle = attachAxes(chart);
        handle.refresh();
        // Capture the label text set for X axis after first render.
        const parent = chart.canvas.parentNode;
        const firstXLabels = parent._children
            .filter(function (e) { return e && e.textContent && e.style && e.style.top === '200px'; })
            .map(function (e) { return e.textContent; });
        // Change view to a much smaller domain.
        chart.view.set({ xMin: 0, xMax: 10 });
        await flushRaf();
        handle.refresh();
        const secondXLabels = parent._children
            .filter(function (e) { return e && e.textContent && e.style && e.style.top === '200px'; })
            .map(function (e) { return e.textContent; });
        // Should have different labels now (10 vs 100 domain)
        assert.notDeepEqual(firstXLabels, secondXLabels);
        handle.detach();
        chart.unmount();
    } finally {
        uninstallDomShim();
    }
});

test('attachAxes: works with scatter chart too', async function () {
    const mockGL = makeMockGL();
    _installAxisDomShim(mockGL);
    try {
        const chart = createScatterChartGL({
            data: [{ x: 0, y: 0 }, { x: 50, y: 25 }, { x: 100, y: 75 }]
        });
        chart.mount(_makeContainerWithSize());
        chart.canvas.clientWidth = 400;
        chart.canvas.clientHeight = 200;
        await flushRaf();
        const handle = attachAxes(chart);
        handle.refresh();
        const parent = chart.canvas.parentNode;
        const nodeCount = parent._children.length;
        assert.ok(nodeCount > 1, 'axes should have added nodes');
        handle.detach();
        chart.unmount();
    } finally {
        uninstallDomShim();
    }
});

test('attachAxes: label pool reused on refresh (no unbounded DOM growth)', async function () {
    const mockGL = makeMockGL();
    const createdEls = _installAxisDomShim(mockGL);
    try {
        const chart = createLineChartGL({ data: [{ x: 0, y: 0 }, { x: 100, y: 100 }] });
        chart.mount(_makeContainerWithSize());
        chart.canvas.clientWidth = 400;
        chart.canvas.clientHeight = 200;
        await flushRaf();
        const handle = attachAxes(chart);
        handle.refresh();
        const firstCount = createdEls.length;
        // Refresh multiple times -- pool should reuse, not recreate.
        for (let i = 0; i < 10; i++) handle.refresh();
        const finalCount = createdEls.length;
        assert.equal(firstCount, finalCount,
            'DOM node count should stabilize (pool reuse): started=' + firstCount + ' after 10 refreshes=' + finalCount);
        handle.detach();
        chart.unmount();
    } finally {
        uninstallDomShim();
    }
});

test('attachAxes: custom formatX / formatY are called', async function () {
    const mockGL = makeMockGL();
    const createdEls = _installAxisDomShim(mockGL);
    let xFormatCalls = 0, yFormatCalls = 0;
    try {
        const chart = createLineChartGL({ data: [{ x: 0, y: 0 }, { x: 10, y: 10 }] });
        chart.mount(_makeContainerWithSize());
        chart.canvas.clientWidth = 400;
        chart.canvas.clientHeight = 200;
        await flushRaf();
        const handle = attachAxes(chart, {
            formatX: function (v) { xFormatCalls++; return 'X' + v; },
            formatY: function (v) { yFormatCalls++; return 'Y' + v; }
        });
        handle.refresh();
        assert.ok(xFormatCalls > 0, 'formatX should be called at least once');
        assert.ok(yFormatCalls > 0, 'formatY should be called at least once');
        // Verify at least one label uses the custom format
        const parent = chart.canvas.parentNode;
        const customLabels = parent._children.filter(function (e) {
            return e && typeof e.textContent === 'string' &&
                   (e.textContent.startsWith('X') || e.textContent.startsWith('Y'));
        });
        assert.ok(customLabels.length > 0);
        handle.detach();
        chart.unmount();
    } finally {
        uninstallDomShim();
    }
});

test('attachAxes: hide-not-detach -- appendChild/removeChild only fire once per node', async function () {
    // Regression: an earlier version detached+reattached pool nodes on every
    // refresh, causing 60Hz DOM churn and layout thrashing. Fix: each pool
    // node is appended ONCE at creation and cycled via display:'none'/''.
    const mockGL = makeMockGL();
    const createdEls = _installAxisDomShim(mockGL);
    try {
        const chart = createLineChartGL({ data: [{ x: 0, y: 0 }, { x: 100, y: 100 }] });
        const container = _makeContainerWithSize();
        // Wrap container to count appendChild/removeChild calls on the parent
        // that actually holds the axis nodes.
        let appendCount = 0, removeCount = 0;
        const origAppend = container.appendChild;
        const origRemove = container.removeChild;
        container.appendChild = function (c) { appendCount++; return origAppend.call(this, c); };
        container.removeChild = function (c) { removeCount++; return origRemove.call(this, c); };
        chart.mount(container);
        chart.canvas.clientWidth = 400;
        chart.canvas.clientHeight = 200;
        await flushRaf();
        const handle = attachAxes(chart);
        handle.refresh();
        const appendsAfterFirst = appendCount;
        const removesAfterFirst = removeCount;

        // Refresh 20 more times -- should NOT append or remove any more nodes.
        for (let i = 0; i < 20; i++) handle.refresh();
        assert.equal(appendCount, appendsAfterFirst,
            'appendChild must fire only on node creation, not per refresh');
        assert.equal(removeCount, removesAfterFirst,
            'removeChild must never fire during refresh (hide via display:none)');

        // Detach should remove everything it created (in one batch).
        handle.detach();
        assert.ok(removeCount > removesAfterFirst,
            'detach should remove pooled nodes from DOM');
        chart.unmount();
    } finally {
        uninstallDomShim();
    }
});

// -------------------------------------------------------------------
// Session 4 -- attachInteractions
// -------------------------------------------------------------------

// Extended canvas shim with getBoundingClientRect, pointer/wheel listeners,
// setPointerCapture stubs. Records listeners for programmatic firing.
function _makeInteractiveCanvas(mockGL) {
    const canvas = Object.create(_CanvasCtor.prototype);
    canvas.width = 0;
    canvas.height = 0;
    canvas.style = {};
    canvas.clientWidth = 400;
    canvas.clientHeight = 200;
    canvas._children = [];
    canvas.parentNode = null;
    canvas._listeners = {};
    canvas.getContext = function (kind) { return kind === 'webgl2' ? mockGL : null; };
    canvas.getBoundingClientRect = function () {
        return { left: 0, top: 0, right: this.clientWidth, bottom: this.clientHeight,
                 width: this.clientWidth, height: this.clientHeight };
    };
    canvas.setPointerCapture = function () {};
    canvas.releasePointerCapture = function () {};
    canvas.addEventListener = function (evt, cb, _opts) {
        if (!this._listeners[evt]) this._listeners[evt] = [];
        this._listeners[evt].push(cb);
    };
    canvas.removeEventListener = function (evt, cb) {
        const list = this._listeners[evt] || [];
        const i = list.indexOf(cb);
        if (i >= 0) list.splice(i, 1);
    };
    canvas.dispatchEvent = function (evt) {
        const list = this._listeners[evt.type] || [];
        for (let i = 0; i < list.length; i++) list[i].call(this, evt);
    };
    return canvas;
}

function _installInteractiveDomShim(mockGL) {
    global.document = {
        createElement: function (tag) {
            if (tag === 'canvas') return _makeInteractiveCanvas(mockGL);
            return {
                tagName: tag.toUpperCase(),
                _children: [],
                style: {},
                textContent: '',
                setAttribute: function (k, v) { this[k] = v; },
                appendChild: function (c) { this._children.push(c); c.parentNode = this; },
                removeChild: function (c) {
                    const i = this._children.indexOf(c);
                    if (i >= 0) this._children.splice(i, 1);
                    c.parentNode = null;
                }
            };
        }
    };
    const winListeners = {};
    global.window = {
        devicePixelRatio: 1,
        _listeners: winListeners,
        addEventListener: function (evt, cb) {
            if (!winListeners[evt]) winListeners[evt] = [];
            winListeners[evt].push(cb);
        },
        removeEventListener: function (evt, cb) {
            const list = winListeners[evt] || [];
            const i = list.indexOf(cb);
            if (i >= 0) list.splice(i, 1);
        },
        dispatch: function (evt) {
            const list = winListeners[evt.type] || [];
            for (let i = 0; i < list.length; i++) list[i](evt);
        }
    };
    global.HTMLCanvasElement = _CanvasCtor;
    global.HTMLElement = _ElementCtor;
    // rAF fires synchronously in tests to make signal updates observable
    // without awaiting.
    global.requestAnimationFrame = function (fn) { fn(); return 1; };
    global.cancelAnimationFrame = function () {};
}

test('attachInteractions: throws when chart is not mounted', function () {
    assert.throws(function () {
        attachInteractions({ canvas: null, view: function () {} });
    }, /must be mounted/);
});

test('attachInteractions: throws when chart lacks view signal', function () {
    const dummy = { canvas: { parentNode: {} } };
    assert.throws(function () { attachInteractions(dummy); }, /view/);
});

test('attachInteractions: pan updates chart.view on pointer drag', function () {
    const mockGL = makeMockGL();
    _installInteractiveDomShim(mockGL);
    try {
        const chart = createLineChartGL({
            data: [{ x: 0, y: 0 }, { x: 100, y: 100 }],
            width: 400, height: 200
        });
        const container = makeContainer();
        chart.mount(container);
        const before = chart.view.peek();
        assert.equal(before, null, 'view is null before pan');
        const handle = attachInteractions(chart, { pan: true, zoom: false, hover: false });
        // Drag from (100,100) to (200,100) => 100px rightward
        // Data span x = 100, canvas w = 400, so dxData = 100 * 100/400 = 25.
        // View should shift left by 25 -> xMin=-25, xMax=75.
        chart.canvas.dispatchEvent({
            type: 'pointerdown', pointerId: 1,
            clientX: 100, clientY: 100, shiftKey: false,
            preventDefault: function () {}
        });
        chart.canvas.dispatchEvent({
            type: 'pointermove', pointerId: 1,
            clientX: 200, clientY: 100
        });
        const after = chart.view.peek();
        assert.ok(after, 'view should be set after pan');
        assert.ok(Math.abs(after.xMin - (-25)) < 0.5, 'xMin ~= -25, got ' + after.xMin);
        assert.ok(Math.abs(after.xMax - 75) < 0.5, 'xMax ~= 75, got ' + after.xMax);
        chart.canvas.dispatchEvent({ type: 'pointerup', pointerId: 1 });
        handle.detach();
        chart.unmount();
    } finally {
        uninstallDomShim();
    }
});

test('attachInteractions: wheel zoom updates view centered on cursor', function () {
    const mockGL = makeMockGL();
    _installInteractiveDomShim(mockGL);
    try {
        const chart = createLineChartGL({
            data: [{ x: 0, y: 0 }, { x: 100, y: 100 }]
        });
        chart.mount(makeContainer());
        const handle = attachInteractions(chart, { zoom: true });
        // Wheel event at center of canvas (200, 100) with negative deltaY = zoom in
        chart.canvas.dispatchEvent({
            type: 'wheel',
            clientX: 200, clientY: 100,
            deltaY: -300,
            preventDefault: function () {}
        });
        const after = chart.view.peek();
        assert.ok(after, 'view should be set after zoom');
        // Zoom in should have shrunk the domain
        assert.ok(after.xMax - after.xMin < 100, 'x span should shrink');
        assert.ok(after.yMax - after.yMin < 100, 'y span should shrink');
        handle.detach();
        chart.unmount();
    } finally {
        uninstallDomShim();
    }
});

test('attachInteractions: brush emits chart.brush on drag (with shift modifier)', function () {
    const mockGL = makeMockGL();
    _installInteractiveDomShim(mockGL);
    try {
        const chart = createLineChartGL({
            data: [{ x: 0, y: 0 }, { x: 100, y: 100 }]
        });
        chart.mount(makeContainer());
        const handle = attachInteractions(chart, { brush: true, pan: true, zoom: false });
        // Shift-drag => brush mode
        chart.canvas.dispatchEvent({
            type: 'pointerdown', pointerId: 1,
            clientX: 40, clientY: 40, shiftKey: true,
            preventDefault: function () {}
        });
        chart.canvas.dispatchEvent({
            type: 'pointermove', pointerId: 1,
            clientX: 240, clientY: 140
        });
        const drag = chart.brush.peek();
        assert.ok(drag, 'chart.brush should emit during drag');
        assert.equal(drag.committed, false);
        chart.canvas.dispatchEvent({
            type: 'pointerup', pointerId: 1,
            clientX: 240, clientY: 140
        });
        const committed = chart.brush.peek();
        assert.equal(committed.committed, true, 'brush should commit on pointerup');
        handle.detach();
        chart.unmount();
    } finally {
        uninstallDomShim();
    }
});

test('attachInteractions: pan (no modifier) NOT brush when brush enabled', function () {
    const mockGL = makeMockGL();
    _installInteractiveDomShim(mockGL);
    try {
        const chart = createLineChartGL({
            data: [{ x: 0, y: 0 }, { x: 100, y: 100 }]
        });
        chart.mount(makeContainer());
        const handle = attachInteractions(chart, { pan: true, brush: true });
        // Drag WITHOUT shift => pan mode
        chart.canvas.dispatchEvent({
            type: 'pointerdown', pointerId: 1,
            clientX: 100, clientY: 100, shiftKey: false,
            preventDefault: function () {}
        });
        chart.canvas.dispatchEvent({
            type: 'pointermove', pointerId: 1,
            clientX: 200, clientY: 100
        });
        assert.equal(chart.brush.peek(), null, 'brush should NOT fire without modifier');
        assert.ok(chart.view.peek(), 'view should update (pan mode)');
        chart.canvas.dispatchEvent({ type: 'pointerup', pointerId: 1 });
        handle.detach();
        chart.unmount();
    } finally {
        uninstallDomShim();
    }
});

test('attachInteractions: Escape cancels active brush', function () {
    const mockGL = makeMockGL();
    _installInteractiveDomShim(mockGL);
    try {
        const chart = createLineChartGL({
            data: [{ x: 0, y: 0 }, { x: 100, y: 100 }]
        });
        chart.mount(makeContainer());
        const handle = attachInteractions(chart, { brush: true });
        chart.canvas.dispatchEvent({
            type: 'pointerdown', pointerId: 1,
            clientX: 40, clientY: 40, shiftKey: true,
            preventDefault: function () {}
        });
        chart.canvas.dispatchEvent({
            type: 'pointermove', pointerId: 1,
            clientX: 200, clientY: 100
        });
        assert.ok(chart.brush.peek(), 'brush emitted during drag');
        // Escape should cancel
        global.window.dispatch({ type: 'keydown', key: 'Escape' });
        assert.equal(chart.brush.peek(), null, 'Escape must clear brush');
        handle.detach();
        chart.unmount();
    } finally {
        uninstallDomShim();
    }
});

test('attachInteractions: hover emits chart.hover with dataIndex when near a point', function () {
    const mockGL = makeMockGL();
    _installInteractiveDomShim(mockGL);
    try {
        const chart = createLineChartGL({
            data: [{ x: 0, y: 0 }, { x: 50, y: 50 }, { x: 100, y: 100 }]
        });
        chart.mount(makeContainer());
        const handle = attachInteractions(chart, { hover: true, hoverThresholdPx: 40 });
        // Data point (50, 50) with default domain [0..100] in x, [0..100] in y,
        // canvas 400x200:
        //   sx = 50/100 * 400 = 200
        //   sy = 200 - 50/100 * 200 = 100
        // So (200, 100) should hit index 1.
        chart.canvas.dispatchEvent({
            type: 'pointermove', pointerId: 0,
            clientX: 200, clientY: 100
        });
        const h = chart.hover.peek();
        assert.ok(h, 'hover should emit');
        assert.equal(h.dataIndex, 1);
        assert.equal(h.x, 50);
        assert.equal(h.y, 50);
        handle.detach();
        chart.unmount();
    } finally {
        uninstallDomShim();
    }
});

test('attachInteractions: hover clears when cursor moves far from any point', function () {
    const mockGL = makeMockGL();
    _installInteractiveDomShim(mockGL);
    try {
        const chart = createLineChartGL({
            data: [{ x: 0, y: 0 }, { x: 100, y: 100 }]
        });
        chart.mount(makeContainer());
        const handle = attachInteractions(chart, { hover: true, hoverThresholdPx: 10 });
        // Hover in the middle of nowhere
        chart.canvas.dispatchEvent({
            type: 'pointermove', pointerId: 0,
            clientX: 200, clientY: 100
        });
        // Both endpoints are far (>10px) from (200, 100) at 400x200 canvas
        assert.equal(chart.hover.peek(), null, 'hover should be null with no nearby point');
        handle.detach();
        chart.unmount();
    } finally {
        uninstallDomShim();
    }
});

test('attachInteractions: custom hitTest overrides default', function () {
    const mockGL = makeMockGL();
    _installInteractiveDomShim(mockGL);
    let hitTestCalls = 0;
    try {
        const chart = createLineChartGL({
            data: [{ x: 0, y: 0 }, { x: 100, y: 100 }]
        });
        chart.mount(makeContainer());
        const customHit = function (cursorPx, chartRef, out, thr) {
            hitTestCalls++;
            out[0] = 42; out[1] = 84; out[2] = 7;
            return true;
        };
        const handle = attachInteractions(chart, { hover: true, hitTest: customHit });
        chart.canvas.dispatchEvent({
            type: 'pointermove', pointerId: 0,
            clientX: 10, clientY: 10
        });
        assert.ok(hitTestCalls > 0);
        assert.deepEqual(chart.hover.peek(), { x: 42, y: 84, dataIndex: 7 });
        handle.detach();
        chart.unmount();
    } finally {
        uninstallDomShim();
    }
});

test('attachInteractions: detach removes all pointer + wheel + key listeners', function () {
    const mockGL = makeMockGL();
    _installInteractiveDomShim(mockGL);
    try {
        const chart = createLineChartGL({
            data: [{ x: 0, y: 0 }, { x: 10, y: 10 }]
        });
        chart.mount(makeContainer());
        const canvas = chart.canvas;
        const handle = attachInteractions(chart, { pan: true, zoom: true, brush: true });
        // Verify listeners were installed
        assert.ok(canvas._listeners.pointerdown.length > 0);
        assert.ok(canvas._listeners.wheel.length > 0);
        assert.ok(global.window._listeners.keydown.length > 0);
        handle.detach();
        // After detach, all listeners should be gone
        assert.equal(canvas._listeners.pointerdown.length, 0);
        assert.equal(canvas._listeners.pointermove.length, 0);
        assert.equal(canvas._listeners.pointerup.length, 0);
        assert.equal(canvas._listeners.wheel.length, 0);
        assert.equal(global.window._listeners.keydown.length, 0);
        chart.unmount();
    } finally {
        uninstallDomShim();
    }
});

test('attachInteractions: works with scatter chart hit-test', function () {
    const mockGL = makeMockGL();
    _installInteractiveDomShim(mockGL);
    try {
        const chart = createScatterChartGL({
            data: [{ x: 25, y: 25 }, { x: 50, y: 50 }, { x: 75, y: 75 }]
        });
        chart.mount(makeContainer());
        const handle = attachInteractions(chart, { hover: true, hoverThresholdPx: 40 });
        // Auto-fit domain: [25..75] on both axes. Canvas 400x200:
        //   (50, 50) -> sx = (50-25)/50 * 400 = 200
        //              sy = 200 - (50-25)/50 * 200 = 100
        // Firing at (200, 100) hits point index 1 with distance 0.
        chart.canvas.dispatchEvent({
            type: 'pointermove', pointerId: 0,
            clientX: 200, clientY: 100
        });
        const h = chart.hover.peek();
        assert.ok(h, 'scatter hover should hit index 1');
        assert.equal(h.dataIndex, 1);
        handle.detach();
        chart.unmount();
    } finally {
        uninstallDomShim();
    }
});

test('attachInteractions: pan: false disables pan behavior', function () {
    const mockGL = makeMockGL();
    _installInteractiveDomShim(mockGL);
    try {
        const chart = createLineChartGL({
            data: [{ x: 0, y: 0 }, { x: 100, y: 100 }]
        });
        chart.mount(makeContainer());
        const handle = attachInteractions(chart, { pan: false, zoom: false, hover: false });
        chart.canvas.dispatchEvent({
            type: 'pointerdown', pointerId: 1,
            clientX: 100, clientY: 100, shiftKey: false,
            preventDefault: function () {}
        });
        chart.canvas.dispatchEvent({
            type: 'pointermove', pointerId: 1,
            clientX: 300, clientY: 150
        });
        assert.equal(chart.view.peek(), null, 'view should not change when pan disabled');
        chart.canvas.dispatchEvent({ type: 'pointerup', pointerId: 1 });
        handle.detach();
        chart.unmount();
    } finally {
        uninstallDomShim();
    }
});

// -------------------------------------------------------------------
// Session 4 -- Mobile / multi-touch / event-lifetime regression tests
// -------------------------------------------------------------------

test('attachInteractions: sets touch-action:none on canvas when gestures enabled', function () {
    const mockGL = makeMockGL();
    _installInteractiveDomShim(mockGL);
    try {
        const chart = createLineChartGL({ data: [{ x: 0, y: 0 }, { x: 10, y: 10 }] });
        chart.mount(makeContainer());
        // Ensure baseline is empty (or whatever the shim uses).
        chart.canvas.style.touchAction = 'auto';
        const handle = attachInteractions(chart, { pan: true });
        assert.equal(chart.canvas.style.touchAction, 'none',
            'canvas must set touch-action:none to prevent mobile page scroll during pan');
        handle.detach();
        assert.equal(chart.canvas.style.touchAction, 'auto',
            'detach must restore the original touch-action');
        chart.unmount();
    } finally {
        uninstallDomShim();
    }
});

test('attachInteractions: no touch-action override when all gestures disabled', function () {
    const mockGL = makeMockGL();
    _installInteractiveDomShim(mockGL);
    try {
        const chart = createLineChartGL({ data: [{ x: 0, y: 0 }, { x: 10, y: 10 }] });
        chart.mount(makeContainer());
        chart.canvas.style.touchAction = 'pan-y';   // user's own choice
        const handle = attachInteractions(chart, { pan: false, brush: false, zoom: false, hover: true });
        assert.equal(chart.canvas.style.touchAction, 'pan-y',
            'touch-action must not be overridden when no gesture handler is attached');
        handle.detach();
        chart.unmount();
    } finally {
        uninstallDomShim();
    }
});

test('attachInteractions: secondary touch pointerdown does NOT reset drag anchor', function () {
    const mockGL = makeMockGL();
    _installInteractiveDomShim(mockGL);
    try {
        const chart = createLineChartGL({
            data: [{ x: 0, y: 0 }, { x: 100, y: 100 }]
        });
        chart.mount(makeContainer());
        const handle = attachInteractions(chart, { pan: true, zoom: false, hover: false });
        // Primary finger starts a pan at (100, 100)
        chart.canvas.dispatchEvent({
            type: 'pointerdown', pointerId: 1,
            clientX: 100, clientY: 100, shiftKey: false,
            preventDefault: function () {}
        });
        // Move to (200, 100): xMin should shift by -25
        chart.canvas.dispatchEvent({
            type: 'pointermove', pointerId: 1,
            clientX: 200, clientY: 100
        });
        const afterFirstMove = chart.view.peek();
        // A second finger touches at a totally different position -- MUST BE IGNORED
        chart.canvas.dispatchEvent({
            type: 'pointerdown', pointerId: 2,
            clientX: 300, clientY: 50, shiftKey: false,
            preventDefault: function () {}
        });
        // Primary finger moves further to (300, 100)
        chart.canvas.dispatchEvent({
            type: 'pointermove', pointerId: 1,
            clientX: 300, clientY: 100
        });
        const afterSecondPointerDown = chart.view.peek();
        // The second pointerdown should NOT have reset the anchor.
        // Total drag from anchor (100, 100) to (300, 100) = 200px = -50 data.
        assert.ok(Math.abs(afterSecondPointerDown.xMin - (-50)) < 0.5,
            'secondary pointerdown must not reset drag anchor; expected xMin ~= -50, got ' + afterSecondPointerDown.xMin);
        chart.canvas.dispatchEvent({ type: 'pointerup', pointerId: 1 });
        handle.detach();
        chart.unmount();
    } finally {
        uninstallDomShim();
    }
});

test('attachInteractions: secondary pointer move during drag is ignored', function () {
    const mockGL = makeMockGL();
    _installInteractiveDomShim(mockGL);
    try {
        const chart = createLineChartGL({
            data: [{ x: 0, y: 0 }, { x: 100, y: 100 }]
        });
        chart.mount(makeContainer());
        const handle = attachInteractions(chart, { pan: true, zoom: false, hover: false });
        // Start a pan with pointer 1
        chart.canvas.dispatchEvent({
            type: 'pointerdown', pointerId: 1,
            clientX: 100, clientY: 100, shiftKey: false,
            preventDefault: function () {}
        });
        chart.canvas.dispatchEvent({
            type: 'pointermove', pointerId: 1,
            clientX: 150, clientY: 100
        });
        const afterValidMove = chart.view.peek();
        // Stray move from pointer 2 -- must not affect view
        chart.canvas.dispatchEvent({
            type: 'pointermove', pointerId: 2,
            clientX: 400, clientY: 200
        });
        const afterStrayMove = chart.view.peek();
        assert.deepEqual(afterStrayMove, afterValidMove,
            'move from a non-active pointer must not change the view');
        chart.canvas.dispatchEvent({ type: 'pointerup', pointerId: 1 });
        handle.detach();
        chart.unmount();
    } finally {
        uninstallDomShim();
    }
});

test('attachInteractions: secondary pointerup does NOT end an active drag', function () {
    const mockGL = makeMockGL();
    _installInteractiveDomShim(mockGL);
    try {
        const chart = createLineChartGL({
            data: [{ x: 0, y: 0 }, { x: 100, y: 100 }]
        });
        chart.mount(makeContainer());
        const handle = attachInteractions(chart, { pan: true, zoom: false, hover: false });
        // Primary drag begins
        chart.canvas.dispatchEvent({
            type: 'pointerdown', pointerId: 1,
            clientX: 100, clientY: 100, shiftKey: false,
            preventDefault: function () {}
        });
        chart.canvas.dispatchEvent({
            type: 'pointermove', pointerId: 1,
            clientX: 150, clientY: 100
        });
        // Stray finger releases (pointer 2 never went down, but a phantom
        // pointerup can still fire on some devices; must not end the drag)
        chart.canvas.dispatchEvent({ type: 'pointerup', pointerId: 2 });
        // Primary should still be able to continue the drag
        chart.canvas.dispatchEvent({
            type: 'pointermove', pointerId: 1,
            clientX: 250, clientY: 100
        });
        const view = chart.view.peek();
        // Full drag from anchor (100) to (250) = 150px = -37.5 data
        assert.ok(Math.abs(view.xMin - (-37.5)) < 0.5,
            'primary drag must continue past a phantom secondary pointerup; got xMin=' + view.xMin);
        handle.detach();
        chart.unmount();
    } finally {
        uninstallDomShim();
    }
});

test('attachInteractions: synchronous coord extraction survives event mutation post-handler', function () {
    // Simulates the "recycled event" behavior: after the handler returns,
    // we blank out the event's coordinates. If the pan math had held an
    // event reference across rAF, it would now read garbage. With the
    // fix, coords are extracted synchronously into _nextCursor and copied
    // into _cursor at throttled tick time.
    const mockGL = makeMockGL();
    _installInteractiveDomShim(mockGL);

    // Override rAF to defer, so we can mutate the event between handler
    // return and the throttled callback.
    const rafQueue = [];
    global.requestAnimationFrame = function (fn) { rafQueue.push(fn); return rafQueue.length; };

    try {
        const chart = createLineChartGL({
            data: [{ x: 0, y: 0 }, { x: 100, y: 100 }]
        });
        chart.mount(makeContainer());
        const handle = attachInteractions(chart, { pan: true, zoom: false, hover: false });

        chart.canvas.dispatchEvent({
            type: 'pointerdown', pointerId: 1,
            clientX: 100, clientY: 100, shiftKey: false,
            preventDefault: function () {}
        });

        const moveEvt = {
            type: 'pointermove', pointerId: 1,
            clientX: 200, clientY: 100
        };
        chart.canvas.dispatchEvent(moveEvt);

        // Simulate the browser recycling the event object AFTER the
        // handler returns but BEFORE the rAF tick.
        moveEvt.clientX = NaN;
        moveEvt.clientY = NaN;

        // Now flush the rAF queue -- the throttled callback runs.
        while (rafQueue.length > 0) rafQueue.shift()();

        const view = chart.view.peek();
        assert.ok(view, 'view should be set from the synchronously-captured coords');
        assert.ok(isFinite(view.xMin) && isFinite(view.xMax),
            'view must not contain NaN from a recycled event');
        assert.ok(Math.abs(view.xMin - (-25)) < 0.5,
            'xMin ~= -25 (from the coords captured before event was mutated)');
        chart.canvas.dispatchEvent({ type: 'pointerup', pointerId: 1 });
        handle.detach();
        chart.unmount();
    } finally {
        uninstallDomShim();
        // Restore synchronous rAF for other tests
        global.requestAnimationFrame = function (fn) { fn(); return 1; };
    }
});

// -------------------------------------------------------------------
// Session 5 -- decimateLTTB
// -------------------------------------------------------------------

test('decimateLTTB: pass-through when target >= input', function () {
    const inp = new Float32Array([0, 0, 1, 1, 2, 2, 3, 3]);
    const out = new Float32Array(20);
    const n = decimateLTTB(inp, 4, 10, out);
    assert.equal(n, 4);
    for (let i = 0; i < 8; i++) assert.equal(out[i], inp[i]);
});

test('decimateLTTB: preserves first and last points', function () {
    const inp = new Float32Array(200);
    for (let i = 0; i < 100; i++) {
        inp[i * 2]     = i;
        inp[i * 2 + 1] = Math.sin(i * 0.1);
    }
    const out = new Float32Array(40);
    const n = decimateLTTB(inp, 100, 20, out);
    assert.equal(n, 20);
    // First
    assert.equal(out[0], 0);
    assert.equal(out[1], inp[1]);
    // Last
    assert.equal(out[(20 - 1) * 2],     99);
    assert.equal(out[(20 - 1) * 2 + 1], inp[199]);
});

test('decimateLTTB: preserves peaks in signal', function () {
    // Create a signal with a sharp spike; LTTB should keep the spike.
    const inp = new Float32Array(200);
    for (let i = 0; i < 100; i++) {
        inp[i * 2]     = i;
        inp[i * 2 + 1] = i === 50 ? 100 : 0;   // spike at index 50
    }
    const out = new Float32Array(40);
    const n = decimateLTTB(inp, 100, 20, out);
    // Look for the spike in the output
    let sawSpike = false;
    for (let i = 0; i < n; i++) {
        if (out[i * 2 + 1] === 100) { sawSpike = true; break; }
    }
    assert.ok(sawSpike, 'LTTB must preserve prominent peaks');
});

test('decimateLTTB: degenerate cases', function () {
    const inp = new Float32Array([1, 2, 3, 4]);
    const out = new Float32Array(4);
    // target < 3 with inCount 2 -> take both
    const n = decimateLTTB(inp, 2, 2, out);
    assert.equal(n, 2);
});

// -------------------------------------------------------------------
// Session 5 -- Line chart streaming (appendPoints / setCapacity / clearPoints)
// -------------------------------------------------------------------

test('appendPoints (line): grows pointCount and marks buffer dirty', async function () {
    const mockGL = makeMockGL();
    installDomShim(mockGL);
    try {
        const chart = createLineChartGL({ data: [{ x: 0, y: 0 }, { x: 1, y: 1 }] });
        chart.mount(makeContainer());
        await flushRaf();
        assert.equal(chart.pointCount, 2);
        chart.appendPoints(new Float32Array([2, 4, 3, 9, 4, 16]));
        assert.equal(chart.pointCount, 5, 'pointCount should reflect the ring after append');
        await flushRaf();
        chart.unmount();
    } finally {
        uninstallDomShim();
    }
});

test('appendPoints (line): first append switches off reactive data path', async function () {
    const mockGL = makeMockGL();
    installDomShim(mockGL);
    try {
        // Signal-driven data
        const { signal: sig } = await import('@zakkster/lite-signal');
        const dataSig = sig([{ x: 0, y: 0 }, { x: 1, y: 1 }]);
        const chart = createLineChartGL({ data: dataSig });
        chart.mount(makeContainer());
        await flushRaf();
        assert.equal(chart.pointCount, 2);
        // Append via streaming
        chart.appendPoints(new Float32Array([10, 10]));
        assert.equal(chart.pointCount, 3);
        await flushRaf();
        // Now mutating the data signal must NOT overwrite the ring buffer.
        dataSig.set([{ x: 100, y: 100 }]);
        await flushRaf();
        // pointCount should be unchanged (streaming mode is sticky).
        assert.equal(chart.pointCount, 3,
            'reactive data updates must be inert after appendPoints');
        chart.unmount();
    } finally {
        uninstallDomShim();
    }
});

test('appendPoints (line): ring buffer wraps and pointCount saturates at capacity', async function () {
    const mockGL = makeMockGL();
    installDomShim(mockGL);
    try {
        const chart = createLineChartGL({ data: [] });
        chart.mount(makeContainer());
        chart.setCapacity(10);
        // Append 15 points -- ring should wrap, keeping the newest 10.
        const chunk = new Float32Array(30);
        for (let i = 0; i < 15; i++) {
            chunk[i * 2]     = i;
            chunk[i * 2 + 1] = i * i;
        }
        chart.appendPoints(chunk);
        assert.equal(chart.pointCount, 10);
        // Buffer's cpuData should contain 10 xy pairs in ring layout
        assert.equal(chart._xyCount, 10);
        await flushRaf();
        chart.unmount();
    } finally {
        uninstallDomShim();
    }
});

test('appendPoints (line): wrapped ring draws as TWO LINE_STRIP segments', async function () {
    const mockGL = makeMockGL();
    installDomShim(mockGL);
    try {
        const chart = createLineChartGL({ data: [] });
        chart.mount(makeContainer());
        chart.setCapacity(6);
        // Non-wrapped: 4 points -> ONE drawArrays call
        chart.appendPoints(new Float32Array([0, 0, 1, 1, 2, 4, 3, 9]));
        await flushRaf();
        const drawsBeforeWrap = mockGL.__calls.filter(function (c) { return c.name === 'drawArrays'; });
        const drawsCountBeforeWrap = drawsBeforeWrap.length;
        // Now wrap: append 5 more points (total 9 > capacity 6 -> wraps)
        chart.appendPoints(new Float32Array([4, 16, 5, 25, 6, 36, 7, 49, 8, 64]));
        await flushRaf();
        const drawsAfter = mockGL.__calls.filter(function (c) { return c.name === 'drawArrays'; });
        // The most recent draw call sequence should have TWO drawArrays for LINE_STRIP.
        // Find the last ordinal of draw calls, check the last two are both LINE_STRIP
        const drawsSinceWrap = drawsAfter.length - drawsCountBeforeWrap;
        assert.ok(drawsSinceWrap >= 2, 'wrapped ring should emit two segments, got ' + drawsSinceWrap);
        chart.unmount();
    } finally {
        uninstallDomShim();
    }
});

test('appendPoints (line): domain expands as new points arrive', async function () {
    const mockGL = makeMockGL();
    installDomShim(mockGL);
    try {
        const chart = createLineChartGL({ data: [{ x: 0, y: 0 }, { x: 1, y: 1 }] });
        chart.mount(makeContainer());
        await flushRaf();
        const domBefore = Array.from(chart.activeDomain);
        chart.appendPoints(new Float32Array([100, 200]));
        // xMax should now be at least 100 (matches new data)
        assert.ok(chart.activeDomain[2] >= 100, 'xMax should include the new point');
        assert.ok(chart.activeDomain[3] >= 200, 'yMax should include the new point');
        chart.unmount();
    } finally {
        uninstallDomShim();
    }
});

test('appendPoints (line): domainVersion bumps after each append', async function () {
    const mockGL = makeMockGL();
    installDomShim(mockGL);
    try {
        const chart = createLineChartGL({ data: [{ x: 0, y: 0 }, { x: 1, y: 1 }] });
        chart.mount(makeContainer());
        await flushRaf();
        const v0 = chart.domainVersion.peek();
        chart.appendPoints(new Float32Array([2, 2]));
        assert.ok(chart.domainVersion.peek() > v0, 'domainVersion must bump on append');
        chart.unmount();
    } finally {
        uninstallDomShim();
    }
});

test('clearPoints (line): resets pointCount and marks dirty', async function () {
    const mockGL = makeMockGL();
    installDomShim(mockGL);
    try {
        const chart = createLineChartGL({ data: [] });
        chart.mount(makeContainer());
        chart.setCapacity(10);
        chart.appendPoints(new Float32Array([1, 1, 2, 2, 3, 3]));
        assert.equal(chart.pointCount, 3);
        chart.clearPoints();
        assert.equal(chart.pointCount, 0);
        await flushRaf();
        chart.unmount();
    } finally {
        uninstallDomShim();
    }
});

test('setCapacity (line): shrinking drops OLDEST points, keeping newest', async function () {
    const mockGL = makeMockGL();
    installDomShim(mockGL);
    try {
        const chart = createLineChartGL({ data: [] });
        chart.mount(makeContainer());
        chart.setCapacity(20);
        const chunk = new Float32Array(20);
        for (let i = 0; i < 10; i++) {
            chunk[i * 2]     = i;
            chunk[i * 2 + 1] = i;
        }
        chart.appendPoints(chunk);
        assert.equal(chart.pointCount, 10);
        // Shrink to 5 -- oldest 5 (0..4) should go, newest 5 (5..9) should remain.
        chart.setCapacity(5);
        assert.equal(chart.pointCount, 5);
        // Verify buffer contains the newest 5 points
        const cpu = chart._xy;
        // Expect (5,5), (6,6), (7,7), (8,8), (9,9) at start of buffer after repack.
        assert.equal(cpu[0], 5);
        assert.equal(cpu[1], 5);
        assert.equal(cpu[8], 9);
        assert.equal(cpu[9], 9);
        chart.unmount();
    } finally {
        uninstallDomShim();
    }
});

// -------------------------------------------------------------------
// Session 5 -- Scatter chart streaming
// -------------------------------------------------------------------

test('appendPoints (scatter): appends and updates instance count on draw', async function () {
    const mockGL = makeMockGL();
    installDomShim(mockGL);
    try {
        const chart = createScatterChartGL({ data: [{ x: 0, y: 0 }, { x: 1, y: 1 }] });
        chart.mount(makeContainer());
        await flushRaf();
        chart.appendPoints(new Float32Array([5, 5, 10, 10]));
        assert.equal(chart.pointCount, 4);
        await flushRaf();
        const draws = mockGL.__calls.filter(function (c) { return c.name === 'drawArraysInstanced'; });
        const lastDraw = draws[draws.length - 1];
        assert.equal(lastDraw.args[3], 4, 'instance count should reflect new pointCount');
        chart.unmount();
    } finally {
        uninstallDomShim();
    }
});

test('appendPoints (scatter): ring wraps and pointCount saturates', async function () {
    const mockGL = makeMockGL();
    installDomShim(mockGL);
    try {
        const chart = createScatterChartGL({ data: [] });
        chart.mount(makeContainer());
        chart.setCapacity(8);
        const chunk = new Float32Array(24);
        for (let i = 0; i < 12; i++) {
            chunk[i * 2]     = i;
            chunk[i * 2 + 1] = i;
        }
        chart.appendPoints(chunk);
        assert.equal(chart.pointCount, 8);
        chart.unmount();
    } finally {
        uninstallDomShim();
    }
});

test('appendPoints: empty batch is a no-op', async function () {
    const mockGL = makeMockGL();
    installDomShim(mockGL);
    try {
        const chart = createLineChartGL({ data: [{ x: 0, y: 0 }, { x: 1, y: 1 }] });
        chart.mount(makeContainer());
        await flushRaf();
        const v0 = chart.domainVersion.peek();
        chart.appendPoints(new Float32Array(0));
        assert.equal(chart.domainVersion.peek(), v0, 'no-op should not bump domainVersion');
        assert.equal(chart.pointCount, 2);
        chart.unmount();
    } finally {
        uninstallDomShim();
    }
});

test('resize: sizeEffect bumps domainVersion so axes re-render on canvas resize', async function () {
    // Regression: previously the sizeEffect updated canvas.style.width/Height
    // but did not bump domainVersion. attachAxes subscribes to domainVersion
    // for re-render, so tick labels stayed pinned at the OLD canvas size and
    // ended up hanging outside the resized canvas bounds.
    const mockGL = makeMockGL();
    _installAxisDomShim(mockGL);
    try {
        const { signal: sig } = await import('@zakkster/lite-signal');
        const widthSig = sig(400);
        const chart = createLineChartGL({
            data: [{ x: 0, y: 0 }, { x: 10, y: 10 }],
            width: widthSig,
            height: 200
        });
        chart.mount(_makeContainerWithSize());
        chart.canvas.clientWidth = 400;
        chart.canvas.clientHeight = 200;
        await flushRaf();
        const handle = attachAxes(chart);
        handle.refresh();
        const versionBefore = chart.domainVersion.peek();
        // Trigger a resize
        widthSig.set(800);
        chart.canvas.clientWidth = 800;
        await flushRaf();
        const versionAfter = chart.domainVersion.peek();
        assert.ok(versionAfter > versionBefore,
            'domainVersion must bump when width changes so axes recalculate their pixel mapping');
        handle.detach();
        chart.unmount();
    } finally {
        uninstallDomShim();
    }
});
