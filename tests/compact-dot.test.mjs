import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { serve } from '../scripts/serve.mjs';
import { emitCompactDot } from '../scripts/wasm.mjs';
import { Workbench } from '../desk/workbench.js';
import { referenceReview } from '../desk/review.js';
import { parseWindows, runWorksheet } from '../desk/worksheet.js';
import { synthesize, windowOf } from '../signal/wave.js';
import { calibrationFor } from '../signal/calibration.js';
import {
  compactAdmission,
  compactWindowModel,
  resolveRunTolerance
} from '../signal/compact.js';
import { chooseRoute } from '../schedule/router.js';

let server;
before(async () => { server = await serve(); });
after(async () => { await server.close(); });

const CHIRP = { kernel: 'dot', shape: 'chirp', points: 3200, start: 731, end: 2624, seed: 77 };
const CHIRP_LENGTH = 1893;
const LOOSE_CAP = 1;
const TIGHT_CAP = 1e-9;
const COMPACT_URL = '/assets/dot-compact.wasm';

// A deterministic cancellation window: calibrated products cancel in pairs
// (sum ~ -6 while sum of absolute products is ~ 11.6k for n=8192).
function cancellationWave(n, seed = 99001) {
  const left = new Float64Array(n);
  const right = new Float64Array(n);
  for (let k = 0; k < n / 2; k++) {
    const magnitude = 1 + (k % 7) * 0.13;
    left[2 * k] = magnitude;
    left[2 * k + 1] = magnitude;
    right[2 * k] = 1;
    right[2 * k + 1] = -1;
  }
  return { spec: Object.freeze({ shape: 'harmonic', points: n, seed }), left, right };
}

// Workbench whose fetcher records every HTTP path it requests (catalog,
// calibration and wasm binaries). The compat JS path goes through importer.
function recordedWorkbench(records = []) {
  return Workbench.open({
    origin: server.url,
    fetcher: path => {
      records.push(path);
      return fetch(server.url + path);
    },
    importer: path => import(new URL('../runtime/' + path.split('/').at(-1), import.meta.url))
  });
}

async function dotCalibration() {
  const document = await (await fetch(server.url + '/assets/dot.json')).json();
  return calibrationFor({ id: 'dot' }, document);
}

test('the build registers and serves the compact float32 dot artifact', async () => {
  const bench = await recordedWorkbench();
  const kernel = bench.catalog.get('dot');
  assert.ok(kernel.compact, 'dot catalog row carries a compact descriptor');
  assert.equal(kernel.compact.url, COMPACT_URL);
  assert.equal(kernel.compact.entry, 'fold_dot_compact');
  assert.equal(kernel.compact.precision, 'float32');
  assert.equal(kernel.compact.epsilon, 2 ** -23);

  const response = await fetch(server.url + COMPACT_URL);
  assert.equal(response.headers.get('content-type'), 'application/wasm');
  const bytes = await response.arrayBuffer();
  assert.equal(bytes.byteLength, kernel.compact.bytes);
  assert.ok(WebAssembly.validate(bytes));
  const module = await WebAssembly.compile(bytes);
  assert.deepEqual(
    WebAssembly.Module.exports(module).map(row => row.name).sort(),
    ['fold_dot_compact', 'memory']
  );

  // The served artifact is exactly the bytes the emitter produces.
  const built = readFileSync(new URL('../dist/assets/dot-compact.wasm', import.meta.url));
  assert.deepEqual(Buffer.from(emitCompactDot()), built);
});

test('run tolerance resolution covers scalar, string, object and alias forms', () => {
  assert.equal(resolveRunTolerance({ tolerance: 1 }).absoluteTolerance, 1);
  assert.equal(resolveRunTolerance({ tolerance: '0.5' }).absoluteTolerance, 0.5);
  assert.equal(resolveRunTolerance({ tolerance: '' }).absoluteTolerance, 1e-10);
  const calibration = { absoluteTolerance: 0.002, relativeTolerance: 0.0001 };
  assert.equal(resolveRunTolerance({}, calibration).absoluteTolerance, 0.002);
  assert.equal(resolveRunTolerance({ tolerance: '' }, calibration).relativeTolerance, 0.0001);
  const object = resolveRunTolerance({ tolerance: { absolute: 0.2, relative: 0.01 } });
  assert.equal(object.absoluteTolerance, 0.2);
  assert.equal(object.relativeTolerance, 0.01);
  assert.equal(resolveRunTolerance({ maxError: 3 }).absoluteTolerance, 3);
  assert.equal(
    resolveRunTolerance({ tolerance: { errorTolerance: '0.07' } }).absoluteTolerance,
    0.07
  );
  assert.throws(() => resolveRunTolerance({ tolerance: -1 }), /non-negative/);
  assert.throws(() => resolveRunTolerance({ tolerance: 'not-a-number' }), /non-negative/);
});

test('compact admission is a pure numeric screen with a conservative f32 bound', async () => {
  const calibration = await dotCalibration();
  const wave = synthesize(CHIRP);
  const window = windowOf(wave, CHIRP.start, CHIRP.end);
  assert.equal(window.length, CHIRP_LENGTH);
  const model = compactWindowModel(window, calibration);
  assert.equal(model.points, CHIRP_LENGTH);
  assert.ok(model.bound > 0.3 && model.bound < 0.5, 'chirp bound measured ~0.395, got ' + model.bound);
  assert.ok(model.cancellation < 0.01, 'the chirp window is not a cancellation case');

  const lenient = resolveRunTolerance({ tolerance: LOOSE_CAP }, calibration);
  const admitted = compactAdmission({ kernel: { compact: { url: COMPACT_URL } }, window, calibration, tolerance: lenient, caps: { native: true } });
  assert.equal(admitted.admitted, true);
  assert.equal(admitted.reason, 'compact-bound-covers-window');
  assert.equal(admitted.artifactUrl, COMPACT_URL);
  assert.ok(admitted.bound <= admitted.required, 'gate invariant: bound <= effective cap');

  const tight = resolveRunTolerance({ tolerance: TIGHT_CAP }, calibration);
  const rejected = compactAdmission({ kernel: { compact: { url: COMPACT_URL } }, window, calibration, tolerance: tight, caps: { native: true } });
  assert.equal(rejected.admitted, false);
  assert.equal(rejected.reason, 'compact-bound-exceeds-tolerance');
  assert.ok(rejected.required < rejected.bound);

  assert.equal(
    compactAdmission({ kernel: {}, window, calibration, tolerance: lenient, caps: { native: true } }).reason,
    'no-compact-artifact'
  );
  assert.equal(
    compactAdmission({ kernel: { compact: { url: COMPACT_URL } }, window, calibration, tolerance: lenient, caps: { native: false } }).reason,
    'compact-unavailable'
  );

  const state = { native: 'cold', compat: 'cold', compact: 'cold' };
  const history = { estimate: () => null };
  const kernel = (await recordedWorkbench()).catalog.get('dot');
  const compactChoice = chooseRoute({ kernel, mode: 'auto', points: window.length, caps: { native: true }, state, history, compact: admitted });
  assert.equal(compactChoice.route, 'compact');
  assert.equal(compactChoice.reason, 'compact-error-bound');
  const legacyChoice = chooseRoute({ kernel, mode: 'auto', points: window.length, caps: { native: true }, state, history, compact: rejected });
  assert.equal(legacyChoice.route, 'compat');
  assert.equal(legacyChoice.reason, 'short-window');
  const explicit = chooseRoute({ kernel, mode: 'compact', points: window.length, caps: { native: true }, state, history });
  assert.equal(explicit.route, 'compact');
  assert.equal(explicit.reason, 'explicit-compact');
});

test('S1: a cap covering the f32 bound really runs the fetched compact artifact and passes audit', async () => {
  const records = [];
  const bench = await recordedWorkbench(records);
  const run = await bench.execute({ ...CHIRP, tolerance: LOOSE_CAP });

  assert.equal(run.route, 'compact');
  assert.equal(run.decision, 'compact-error-bound');
  assert.equal(run.compactScreen.admitted, true);
  assert.equal(run.compactScreen.reason, 'compact-bound-covers-window');
  assert.ok(run.compactScreen.bound <= run.compactScreen.required);

  // The on-demand artifact was fetched exactly once, after catalog/calibration.
  assert.ok(records.includes('/assets/catalog.json'));
  assert.ok(records.includes('/assets/dot.json'));
  assert.ok(records.includes(COMPACT_URL));
  assert.equal(records.filter(path => path === COMPACT_URL).length, 1);
  const compactResource = run.resources.find(row => row.path === COMPACT_URL);
  assert.ok(compactResource, 'compact artifact appears in the run resource log');

  // The compact kernel genuinely ran and its answer is numerically qualified.
  assert.equal(run.compact.ran, true);
  assert.equal(run.compact.accepted, true);
  assert.equal(run.fallback, null);
  assert.ok(Number.isFinite(run.compact.difference));
  assert.ok(run.compact.difference < 1e-2, 'compact f32 error should be ~2e-4, got ' + run.compact.difference);
  assert.ok(run.compact.difference <= run.compact.allowed);
  assert.equal(run.compact.actual, run.value, 'the archived value is the audited compact result');

  const inspect = bench.inspect('dot');
  assert.equal(inspect.compact, 'ready');
  assert.equal(inspect.compactAttempts, 1);
  assert.equal(inspect.compactCalls, 1);
  assert.equal(inspect.native, 'cold');
  assert.ok(run.trace.phases.some(phase => phase.stage === 'compile' && phase.detail === COMPACT_URL));
  assert.ok(run.trace.phases.some(phase => phase.stage === 'instantiate' && phase.detail === 'fold_dot_compact'));

  // Independent full-precision reference review of both block checkpoints.
  const review = referenceReview(bench, run.trace.id);
  assert.equal(review.assessment.first.matches, true);
  assert.equal(review.assessment.final.matches, true);
  assert.ok(Math.abs(run.value - review.reference.value) < 1e-2);

  // Session export (UI JSON download) must clone the compact diagnostics.
  const exported = bench.exportSession();
  assert.equal(exported.runs.length, 1);
  assert.equal(exported.runs[0].route, 'compact');
  assert.equal(exported.runs[0].compact.accepted, true);
  assert.equal(exported.runs[0].tolerance.absoluteTolerance, LOOSE_CAP);
});

test('S4: the first strict cancellation submission in a fresh workbench never downloads compact', async () => {
  const records = [];
  const bench = await recordedWorkbench(records);
  const n = 2048;
  bench.waveforms.items.set(`harmonic/${n}/99001`, cancellationWave(n, 99001));

  const run = await bench.execute({
    kernel: 'dot', shape: 'harmonic', points: n, start: 0, end: n, seed: 99001,
    tolerance: 1e-9
  });

  assert.notEqual(run.route, 'compact');
  assert.equal(run.route, 'compat', 'window below the dot crossover with cold native');
  assert.equal(run.compactScreen.admitted, false);
  assert.equal(run.compactScreen.reason, 'compact-bound-exceeds-tolerance');
  assert.ok(run.compactScreen.bound > run.compactScreen.required);
  assert.equal(run.compact, null, 'the compact kernel must not execute');
  assert.equal(run.fallback, null);

  // No compact artifact request anywhere for this fresh workbench session.
  assert.equal(records.some(path => path.includes('compact')), false, records.join(', '));
  assert.equal(bench.inspect('dot').compact, 'cold');
  assert.equal(bench.inspect('dot').compactAttempts, 0);
  assert.equal(bench.inspect('dot').compactCalls, 0);

  // The exact f64 compatible path agrees with the scalar reference.
  const review = referenceReview(bench, run.trace.id);
  assert.equal(review.assessment.first.matches, true);
  assert.equal(review.assessment.final.matches, true);
  const exactWindow = bench.window({ shape: 'harmonic', points: n, seed: 99001, start: 0, end: n });
  const reference = review.reference.value;
  assert.ok(Math.abs(run.value - reference) < 1e-8, { run: run.value, reference });
});

test('S4: a strict cap on the default 8192 harmonic window uses native and stays compact-free', async () => {
  const records = [];
  const bench = await recordedWorkbench(records);
  const run = await bench.execute({
    kernel: 'dot', shape: 'harmonic', points: 8192, seed: 17, start: 0, end: 8192,
    tolerance: 1e-12
  });

  assert.notEqual(run.route, 'compact');
  assert.equal(run.route, 'native', 'full 8192 window crosses the dot crossover');
  assert.equal(run.compactScreen.admitted, false);
  assert.equal(run.compactScreen.reason, 'compact-bound-exceeds-tolerance');
  assert.equal(records.some(path => path.includes('compact')), false);
  assert.ok(records.includes('/assets/dot.wasm'));
  assert.equal(bench.inspect('dot').compactAttempts, 0);

  const review = referenceReview(bench, run.trace.id);
  assert.equal(review.assessment.final.matches, true);
});

test('S3: tightening the cap on the same warm window re-screens and takes the exact result', async () => {
  const records = [];
  const bench = await recordedWorkbench(records);

  const lenient = await bench.execute({ ...CHIRP, tolerance: LOOSE_CAP });
  assert.equal(lenient.route, 'compact');
  assert.equal(lenient.compact.accepted, true);
  assert.equal(records.filter(path => path === COMPACT_URL).length, 1);

  const tight = await bench.execute({ ...CHIRP, tolerance: TIGHT_CAP });
  assert.notEqual(tight.route, 'compact');
  assert.equal(tight.route, 'compat', 'cold native + 1893 < crossover 4096 selects JS f64');
  assert.equal(tight.decision, 'short-window');
  assert.equal(tight.compactScreen.admitted, false);
  assert.equal(tight.compactScreen.reason, 'compact-bound-exceeds-tolerance');
  assert.equal(tight.compact, null);

  // Warmth of the compact binding must not force its reuse or re-download.
  const inspect = bench.inspect('dot');
  assert.equal(inspect.compact, 'ready');
  assert.equal(inspect.compactCalls, 1);
  assert.equal(inspect.compactAttempts, 1);
  assert.equal(records.filter(path => path === COMPACT_URL).length, 1);
  assert.equal(inspect.compatCalls, 1);

  const review = referenceReview(bench, tight.trace.id);
  assert.equal(review.assessment.first.matches, true);
  assert.equal(review.assessment.final.matches, true);
  assert.ok(Math.abs(tight.value - review.reference.value) < 1e-8);
  // The two calls are distinct history records with their own caps.
  assert.notEqual(lenient.trace.id, tight.trace.id);
  assert.equal(lenient.tolerance.absoluteTolerance, LOOSE_CAP);
  assert.equal(tight.tolerance.absoluteTolerance, TIGHT_CAP);
});

test('S2 safety net: a compact result that fails the cap is rejected and rerun on the exact path', async () => {
  const records = [];
  const bench = await recordedWorkbench(records);
  const originalAcquire = bench.loader.acquire.bind(bench.loader);
  let sabotaged = false;
  bench.loader.acquire = async (kernel, route, trace) => {
    const binding = await originalAcquire(kernel, route, trace);
    if (route === 'compact' && !sabotaged) {
      sabotaged = true;
      const originalFold = binding.fold;
      binding.fold = (pairs, count, carry) => originalFold(pairs, count, carry) + 1000;
    }
    return binding;
  };

  const run = await bench.execute({ ...CHIRP, tolerance: LOOSE_CAP });

  // The compact artifact ran, its answer was audited and rejected, and the
  // call transparently completed on the exact f64 native kernel.
  assert.equal(run.route, 'native');
  assert.equal(run.decision, 'compact-accuracy-fallback');
  assert.equal(run.compact.ran, true);
  assert.equal(run.compact.accepted, false);
  assert.equal(run.compact.reason, 'compact-result-outside-tolerance');
  assert.ok(run.compact.difference > run.compact.allowed);
  assert.equal(run.fallback.kind, 'accuracy');
  assert.equal(run.fallback.from, 'compact');
  assert.equal(run.fallback.to, 'native');
  assert.ok(run.trace.events.some(event => event.name === 'compact-verification' && event.detail === 'rejected'));
  assert.ok(run.trace.events.some(event => event.name === 'compact-fallback' && event.detail === 'native'));
  assert.equal(records.filter(path => path === COMPACT_URL).length, 1);
  assert.equal(records.filter(path => path === '/assets/dot.wasm').length, 1);

  const inspect = bench.inspect('dot');
  assert.equal(inspect.compactCalls, 1);
  assert.equal(inspect.nativeCalls, 1);

  // The returned value is the exact full-precision answer, not the sabotaged one.
  const review = referenceReview(bench, run.trace.id);
  assert.equal(review.assessment.final.matches, true);
  assert.ok(Math.abs(run.value - review.reference.value) < 1e-9);
  assert.notEqual(run.value, run.compact.actual);
});

test('worksheet sixth column routes a loose compact row and a tight exact row in order', async () => {
  const records = [];
  const bench = await recordedWorkbench(records);
  const text = [
    'Loose chirp, dot, 731, 2624, auto, 1',
    'Tight chirp, dot, 731, 2624, auto, 1e-9'
  ].join('\n');
  const rows = parseWindows(text);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].tolerance, '1');
  assert.equal(rows[1].tolerance, '1e-9');

  const sheet = await runWorksheet(
    bench,
    { name: 'Compact cap sweep', wave: { shape: 'chirp', points: 3200, seed: 77 }, rows },
    () => {}
  );
  assert.equal(sheet.summary.completed, 2);
  assert.equal(sheet.summary.attempted, 2);
  assert.deepEqual(sheet.rows.map(row => row.run?.route), ['compact', 'compat']);
  assert.equal(sheet.rows[0].run.compact.accepted, true);
  assert.equal(sheet.rows[1].run.compactScreen.reason, 'compact-bound-exceeds-tolerance');
  assert.equal(records.filter(path => path === COMPACT_URL).length, 1);
  for (const row of sheet.rows) {
    const review = referenceReview(bench, row.run.trace.id);
    assert.equal(review.assessment.final.matches, true, row.label);
  }
});
