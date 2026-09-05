// Torture runner for @zakkster/lite-charts-gl.
//
// The DONE-WHEN of the stress work is a single command:
//
//     node --expose-gc test/torture.mjs        -> prints exactly "ok", exit 0
//     npm run torture
//
// Tiers run STRICTLY SEQUENTIALLY -- the gc-profiler allows one
// measurement at a time (all lanes share one heap), so tiers are never
// nested or concurrent. Any tier failure exits non-zero with a replay
// line carrying the seed.
//
// Seeded replay:  TORTURE_SEED=<uint32> node --expose-gc test/torture.mjs
//
// Whole-suite control: `CHARTS_GL_TORTURE_BREAK=1 node --expose-gc
// test/torture.mjs` injects retained allocations into the first T6 hot
// body, so the alloc gate must reject and the process must exit
// non-zero. A gate that cannot fail is decorative; if the control run
// ever prints "ok", the backstop below refuses it first.

import { SEED, BREAK } from './torture/harness.mjs';
import { run as t0 } from './torture/t0-laws.mjs';
import { run as t6 } from './torture/t6-alloc.mjs';
import { run as t7 } from './torture/t7-soak.mjs';
import { run as t9 } from './torture/t9-controls.mjs';

const TIERS = [
    ['T0 laws', t0],
    ['T6 alloc', t6],
    ['T7 soak', t7],
    ['T9 controls', t9]
];

async function main() {
    if (typeof globalThis.gc !== 'function') {
        process.stderr.write(
            'torture: FAIL -- run with --expose-gc:  node --expose-gc test/torture.mjs\n');
        process.exit(1);
    }

    for (let i = 0; i < TIERS.length; i++) {
        const name = TIERS[i][0];
        const run = TIERS[i][1];
        try {
            await run();
        } catch (err) {
            process.stderr.write(
                'torture: FAIL -- ' + name + ' threw: ' + ((err && err.stack) || err) +
                '\n  replay: TORTURE_SEED=' + SEED + ' node --expose-gc test/torture.mjs\n');
            process.exit(1);
        }
    }

    // Reaching here in BREAK mode means T6's control did not trip -- a fault.
    if (BREAK) {
        process.stderr.write('torture: FAIL -- CHARTS_GL_TORTURE_BREAK set but the gates still passed\n');
        process.exit(1);
    }

    process.stdout.write('ok\n');
}

await main();
