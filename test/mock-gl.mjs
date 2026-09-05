// Shared test doubles for @zakkster/lite-charts-gl -- the mock WebGL2
// context and the DOM shims, extracted from ChartsGL.test.js so the
// torture harness (test/torture/) can drive the exact same GL contract
// the unit suite asserts against.
//
// Two additions over the original in-file mocks, both invisible to the
// unit suite (default behavior unchanged):
//   - makeMockGL({ quiet: true }): call recording becomes a shared no-op
//     so the mock itself cannot allocate inside a zero-alloc gate window.
//   - a create/delete resource ledger (__resourceCounts) so the soak tier
//     can assert GL resources balance across mount/unmount cycles.

// -------------------------------------------------------------------
// Mock WebGL2 context -- records the call sequence, returns sentinel
// values that pass shape checks. Enough surface for Session 1's line
// series render path.
// -------------------------------------------------------------------

const _NOOP = function () {};

export function makeMockGL(options) {
    options = options || {};
    const quiet = !!options.quiet;
    const calls = [];
    const record = quiet
        ? function () { return _NOOP; }
        : function (name) {
            return function () {
                const args = new Array(arguments.length);
                for (let i = 0; i < args.length; i++) args[i] = arguments[i];
                calls.push({ name: name, args: args });
            };
        };
    let bufferCounter = 0, programCounter = 0, shaderCounter = 0, vaoCounter = 0, textureCounter = 0;
    let bufferDeleted = 0, programDeleted = 0, shaderDeleted = 0, vaoDeleted = 0, textureDeleted = 0;
    const _recDeleteShader = record('deleteShader');
    const _recDeleteProgram = record('deleteProgram');
    const _recDeleteBuffer = record('deleteBuffer');
    const _recDeleteVertexArray = record('deleteVertexArray');
    const _recDeleteTexture = record('deleteTexture');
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
        deleteShader: function (s) { shaderDeleted++; _recDeleteShader(s); },
        deleteProgram: function (p) { programDeleted++; _recDeleteProgram(p); },
        deleteBuffer: function (b) { bufferDeleted++; _recDeleteBuffer(b); },
        deleteVertexArray: function (v) { vaoDeleted++; _recDeleteVertexArray(v); },
        deleteTexture: function (t) { textureDeleted++; _recDeleteTexture(t); },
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
        __calls: calls,
        __resourceCounts: function () {
            return {
                createdBuffers: bufferCounter,   deletedBuffers: bufferDeleted,
                createdVaos: vaoCounter,         deletedVaos: vaoDeleted,
                createdTextures: textureCounter, deletedTextures: textureDeleted,
                createdPrograms: programCounter, deletedPrograms: programDeleted,
                createdShaders: shaderCounter,   deletedShaders: shaderDeleted
            };
        }
    };
    return gl;
}

// Minimal DOM shims -- enough for mount to succeed against the mock GL.
export function installDomShim(mockGL) {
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

export function uninstallDomShim() {
    delete global.document;
    delete global.window;
    delete global.HTMLCanvasElement;
    delete global.HTMLElement;
    delete global.requestAnimationFrame;
    delete global.cancelAnimationFrame;
}

// Constructor stubs so `instanceof` works.
export function _CanvasCtor() {}
export function _ElementCtor() {}

export function _makeCanvas(mockGL) {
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

export function makeContainer() {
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

export async function flushRaf() {
    return new Promise(function (r) { setTimeout(r, 5); });
}

// -------------------------------------------------------------------
// Session 4 -- attachInteractions shims
// -------------------------------------------------------------------

// Extended canvas shim with getBoundingClientRect, pointer/wheel listeners,
// setPointerCapture stubs. Records listeners for programmatic firing.
export function _makeInteractiveCanvas(mockGL) {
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

export function _installInteractiveDomShim(mockGL) {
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
