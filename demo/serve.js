// Zero-dep static server for the demo. Serves the PROJECT ROOT so the
// importmap can reach ../ChartsGL.js plus the jsdelivr-hosted peers.
// Usage: node demo/serve.js   ->   http://localhost:8080/demo/
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, extname, dirname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const PORT = Number(process.env.PORT) || 8080;

const TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.js':   'text/javascript; charset=utf-8',
    '.mjs':  'text/javascript; charset=utf-8',
    '.css':  'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.txt':  'text/plain; charset=utf-8',
    '.md':   'text/plain; charset=utf-8',
    '.svg':  'image/svg+xml',
    '.png':  'image/png'
};

createServer(async (req, res) => {
    let path = decodeURIComponent((req.url || '/').split('?')[0]);
    if (path === '/' || path === '/demo' || path === '/demo/') path = '/demo/index.html';
    const full = resolve(ROOT, '.' + path);
    // Path-BOUNDARY check, not a prefix check: a sibling dir whose name
    // merely starts with the root's basename must not pass.
    if (full !== ROOT && !full.startsWith(ROOT + sep)) {
        res.writeHead(403);
        res.end('forbidden');
        return;
    }
    try {
        const body = await readFile(full);
        res.writeHead(200, {
            'Content-Type': TYPES[extname(full)] || 'application/octet-stream',
            'Cache-Control': 'no-store'
        });
        res.end(body);
    } catch (_) {
        res.writeHead(404);
        res.end('not found');
    }
}).listen(PORT, () => {
    console.log('lite-charts-gl demo: http://localhost:' + PORT + '/demo/');
});
