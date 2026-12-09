import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { serve } from '../scripts/serve.mjs';
import { root } from '../scripts/build.mjs';

const chromium = [
  process.env.CHROMIUM_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/chromium'
].find(file => file && existsSync(file));
if (!chromium) throw new Error('Set CHROMIUM_PATH to a local Chromium browser executable');

async function poll(check, description, timeout = 20000) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    await pause(60);
  }
  throw new Error('Timed out waiting for ' + description, { cause: last });
}

class Protocol {
  constructor(socket) {
    this.socket = socket;
    this.sequence = 0;
    this.pending = new Map();
    socket.addEventListener('message', event => {
      const message = JSON.parse(event.data);
      const waiter = this.pending.get(message.id);
      if (!waiter) return;
      this.pending.delete(message.id);
      if (message.error) waiter.reject(new Error(message.error.message));
      else waiter.resolve(message.result);
    });
    socket.addEventListener('close', () => {
      for (const waiter of this.pending.values()) waiter.reject(new Error('Chromium disconnected'));
      this.pending.clear();
    });
  }

  async send(method, params = {}) {
    const id = ++this.sequence;
    const [promise, expire] = this.waiter(id, method);
    this.socket.send(JSON.stringify({ id, method, params }));
    try {
      return await promise;
    } finally {
      clearTimeout(expire);
      this.pending.delete(id);
    }
  }

  waiter(id, method) {
    let expire;
    const promise = new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      expire = setTimeout(() => reject(new Error('Chromium command timed out: ' + method)), 15000);
    });
    return [promise, expire];
  }

  async value(expression) {
    const result = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    }
    return result.result.value;
  }
}

async function sampleTab(port, origin, disabled = false) {
  const created = await fetch('http://127.0.0.1:' + port + '/json/new?about:blank', { method: 'PUT' });
  assert.equal(created.ok, true);
  const { webSocketDebuggerUrl } = await created.json();
  const socket = new WebSocket(webSocketDebuggerUrl);
  try {
    await Promise.race([once(socket, 'open'), pause(8000, null, { ref: false }).then(() => {
      throw Error('Debug socket did not open');
    })]);
    const protocol = new Protocol(socket);
    await protocol.send('Page.enable');
    if (disabled) {
      await protocol.send('Page.addScriptToEvaluateOnNewDocument', {
        source: 'Object.defineProperty(globalThis, "WebAssembly", { value: undefined, configurable: true });'
      });
    }
    await protocol.send('Page.navigate', { url: origin });
    await poll(() => protocol.value('Boolean(document.querySelector("#desk:not([hidden])"))'), 'workbench page');
    return protocol;
  } catch (error) {
    socket.close();
    throw error;
  }
}

const verify = `(async () => {
  const { workbench } = await import('/ui/app.js');
  const app = workbench;
  const enginePaths = () => performance.getEntriesByType('resource').map(row => new URL(row.name).pathname)
    .filter(path => /\\.wasm$/.test(path) || path.startsWith('/compat/') || /^\\/assets\\/(dot|peak|residual)\\.json$/.test(path));
  const lazy = enginePaths();
  const form = document.querySelector('#compute-form');
  form.elements.mode.value = 'native';
  form.requestSubmit();
  const deadline = performance.now() + 12000;
  while (document.querySelector('#compute').disabled && performance.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  const ui = document.querySelector('#activity').textContent;
  const coverage = document.querySelector('#trace .coverage-view');
  document.querySelector('#trace .reference-review > summary')?.click();
  await new Promise(resolve => setTimeout(resolve, 70));
  const browserUi = { coverage: Boolean(coverage), reference: document.querySelector('#trace .reference-review')?.textContent.includes('Independent scalar reference'), forecast: document.querySelector('#route-forecast')?.textContent.includes('Route evidence at current binding state') };
  const cold = app.history.list().at(-1);
  const afterCold = enginePaths();
  const base = { kernel: 'dot', points: 8192, seed: 17, shape: 'harmonic' };
  const warm = await app.execute({ ...base, mode: 'immediate' });
  const compatible = await app.execute({ ...base, mode: 'compat' });
  const comparison = await app.compare({ ...base, start: 23, end: 4121 });
  const prep = await app.prepareBatch(['residual', 'peak'], 2147483647);
  const residual = await app.execute({ ...base, kernel: 'residual', mode: 'immediate' });
  const peak = await app.execute({ ...base, kernel: 'peak', mode: 'native' });
  const { referenceReview } = await import('/desk/review.js');
  const inventory = app.resourceInventory();
  const worksheetForm = document.querySelector('#worksheet-form');
  worksheetForm.requestSubmit();
  const sheetDeadline = performance.now() + 12000;
  while (worksheetForm.querySelector('button[type=submit]').disabled && performance.now() < sheetDeadline) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  const worksheetStatus = document.querySelector('#activity').textContent;
  return { browser: app.caps, lazy, afterCold, cold, warm, compatible,
    comparison: comparison.verdict, prep, residual, peak, ui, browserUi,
    independent: referenceReview(app, residual.trace.id).assessment,
    inventory, worksheetStatus, log: app.exportSession()
  };
})()`;

const verifyCompact = `(async () => {
  const { workbench } = await import('/ui/app.js');
  const { referenceReview } = await import('/desk/review.js');
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const waitFor = async (fn, description, timeout = 12000) => {
    const deadline = performance.now() + timeout;
    let last;
    while (performance.now() < deadline) {
      try { const value = await fn(); if (value) return value; } catch (error) { last = error; }
      await sleep(25);
    }
    throw new Error('Timed out waiting for ' + description + (last ? ': ' + last.message : ''));
  };
  const resourcePaths = () => performance.getEntriesByType('resource').map(row => new URL(row.name).pathname);
  const COMPACT_ARTIFACT = '/assets/dot-compact.wasm';
  const compactPaths = () => resourcePaths().filter(path => path === COMPACT_ARTIFACT);
  const form = document.querySelector('#compute-form');
  const setField = (name, value) => { form.elements[name].value = String(value); };
  const latest = () => workbench.history.list().at(-1);
  const waitRun = async previousId => waitFor(() => {
    const run = latest();
    return run && run.trace.id !== previousId && run.trace.outcome === 'ok' ? run : null;
  }, 'run completion');
  const submitForm = async () => {
    const previousId = latest()?.trace.id ?? null;
    form.requestSubmit();
    await waitFor(() => document.querySelector('#compute').disabled === false, 'compute button re-enabled');
    await sleep(80);
    return waitRun(previousId);
  };

  const startResources = resourcePaths();

  // S4: the first computation in this fresh page is a strict cancellation
  // window known to fail the compact f32 bound. The form field wiring is
  // exercised exactly like a user submitting the workbench.
  const n = 2048;
  const left = new Float64Array(n);
  const right = new Float64Array(n);
  for (let k = 0; k < n / 2; k++) {
    const magnitude = 1 + (k % 7) * 0.13;
    left[2 * k] = magnitude;
    left[2 * k + 1] = magnitude;
    right[2 * k] = 1;
    right[2 * k + 1] = -1;
  }
  workbench.waveforms.items.set('harmonic/2048/99001', {
    spec: { shape: 'harmonic', points: n, seed: 99001 }, left, right
  });
  setField('shape', 'harmonic');
  setField('seed', 99001);
  setField('points', n);
  setField('start', 0);
  setField('end', n);
  setField('kernel', 'dot');
  setField('mode', 'auto');
  setField('tolerance', '0.000000001');
  const s4 = await submitForm();
  const s4Paths = resourcePaths();
  const s4Review = referenceReview(workbench, s4.trace.id);
  const s4Facts = {
    route: s4.route, decision: s4.decision,
    screen: s4.compactScreen ? {
      admitted: s4.compactScreen.admitted, reason: s4.compactScreen.reason,
      bound: s4.compactScreen.bound, required: s4.compactScreen.required
    } : null,
    compactRan: Boolean(s4.compact),
    activity: document.querySelector('#activity').textContent,
    resultText: document.querySelector('#result').textContent,
    compactResources: s4Paths.filter(path => path === COMPACT_ARTIFACT),
    reviewFirst: s4Review.assessment.first.matches,
    reviewFinal: s4Review.assessment.final.matches,
    value: s4.value, reference: s4Review.reference.value
  };

  // S1: a loose cap on the chirp window covers the prospective f32 bound, so
  // the auto call must fetch and run the on-demand compact artifact.
  setField('shape', 'chirp');
  setField('seed', 77);
  setField('points', 3200);
  setField('start', 731);
  setField('end', 2624);
  setField('tolerance', '1');
  const s1 = await submitForm();
  await sleep(150);
  const s1Review = referenceReview(workbench, s1.trace.id);
  const s1Facts = {
    route: s1.route, decision: s1.decision,
    screenReason: s1.compactScreen ? s1.compactScreen.reason : null,
    compact: s1.compact ? {
      ran: s1.compact.ran, accepted: s1.compact.accepted,
      difference: s1.compact.difference, allowed: s1.compact.allowed
    } : null,
    activity: document.querySelector('#activity').textContent,
    resultText: document.querySelector('#result').textContent,
    forecastText: document.querySelector('#route-forecast').textContent,
    compactResourceCount: compactPaths().length,
    reviewFirst: s1Review.assessment.first.matches,
    reviewFinal: s1Review.assessment.final.matches
  };

  // S3: the same window/session tightens the cap; the warm compact binding
  // must not be reused and the exact f64 path must return the reference value.
  const s3 = await workbench.execute({
    kernel: 'dot', shape: 'chirp', points: 3200, start: 731, end: 2624, seed: 77, tolerance: 1e-9
  });
  const s3Review = referenceReview(workbench, s3.trace.id);
  const inspectAfterS3 = workbench.inspect('dot');
  const s3Facts = {
    route: s3.route, decision: s3.decision,
    screenReason: s3.compactScreen ? s3.compactScreen.reason : null,
    compactState: inspectAfterS3.compact, compactCalls: inspectAfterS3.compactCalls,
    compactResourceCount: compactPaths().length,
    reviewFirst: s3Review.assessment.first.matches,
    reviewFinal: s3Review.assessment.final.matches,
    differenceToReference: Math.abs(s3.value - s3Review.reference.value)
  };

  // S2 safety net: corrupt the compact fold once; the post-run reference
  // guard must reject it and transparently rerun the exact native path.
  const originalAcquire = workbench.loader.acquire.bind(workbench.loader);
  let sabotaged = false;
  workbench.loader.acquire = async (kernel, route, trace) => {
    const binding = await originalAcquire(kernel, route, trace);
    if (route === 'compact' && !sabotaged) {
      sabotaged = true;
      const originalFold = binding.fold;
      binding.fold = (pairs, count, carry) => originalFold(pairs, count, carry) + 1000;
    }
    return binding;
  };
  const s2 = await workbench.execute({
    kernel: 'dot', shape: 'chirp', points: 3200, start: 731, end: 2624, seed: 77, tolerance: 1
  });
  const s2Review = referenceReview(workbench, s2.trace.id);
  const s2Facts = {
    route: s2.route, decision: s2.decision,
    compactAccepted: s2.compact ? s2.compact.accepted : null,
    compactDifference: s2.compact ? s2.compact.difference : null,
    fallback: s2.fallback ? { from: s2.fallback.from, to: s2.fallback.to } : null,
    events: s2.trace.events.map(event => event.name + ':' + event.detail),
    reviewFinal: s2Review.assessment.final.matches,
    differenceToReference: Math.abs(s2.value - s2Review.reference.value),
    compactCalls: workbench.inspect('dot').compactCalls,
    nativeCalls: workbench.inspect('dot').nativeCalls
  };

  return { startResources: startResources.filter(path => path === COMPACT_ARTIFACT), s4: s4Facts, s1: s1Facts, s3: s3Facts, s2: s2Facts };
})()`;

const server = await serve();
const profile = await mkdtemp(path.join(root, '.browser-'));
let browser;
let stopped;
let failure = '';
let main;
let alternate;
let compactTab;
try {
  browser = spawn(chromium, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--disable-background-networking',
    '--disable-component-update', '--no-default-browser-check',
    // Containers run Chromium as an unprivileged user without a usable user
    // namespace sandbox; the flags below keep the CDP harness booting there.
    '--no-sandbox', '--disable-dev-shm-usage',
    '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
    '--user-data-dir=' + profile, 'about:blank'
  ], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  stopped = new Promise(resolve => {
    browser.once('exit', resolve);
    browser.once('error', error => { failure += error.message; resolve(); });
  });
  browser.stderr.on('data', data => { failure = (failure + String(data)).slice(-2400); });
  const port = await poll(async () => {
    const text = await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8');
    return Number(text.trim().split(/\r?\n/)[0]);
  }, 'local Chrome debug endpoint');
  const version = await (await fetch('http://127.0.0.1:' + port + '/json/version')).json();
  main = await sampleTab(port, server.url);
  const data = await main.value(verify);
  assert.match(data.ui, /Computed .* native/);
  assert.deepEqual(data.browserUi, { coverage: true, reference: true, forecast: true });
  assert.deepEqual(data.lazy, []);
  assert.deepEqual(data.afterCold.slice().sort(), ['/assets/dot.json', '/assets/dot.wasm']);
  assert.equal(data.browser.native, true);
  assert.equal(data.cold.route, 'native');
  assert.equal(data.cold.wasReady, false);
  for (const stage of ['wasm-resource', 'calibration-resource', 'compiler-queue', 'compile', 'instantiate', 'compute']) {
    assert.ok(data.cold.trace.phases.some(phase => phase.stage === stage && phase.status === 'ok'), stage);
  }
  const event = name => data.cold.trace.events.find(row => row.name === name).at;
  assert.ok(event('resources-ready') <= event('first-block'));
  const resource = data.cold.resources.find(row => row.path === '/assets/dot.wasm');
  assert.ok(resource?.transferBytes > 0);
  assert.ok(resource.end <= data.cold.trace.end);
  assert.equal(data.warm.resources.length, 0);
  assert.ok(data.warm.trace.events.some(row => row.name === 'binding-reused'));
  assert.ok(data.compatible.resources.some(row => row.path === '/compat/dot.js'));
  assert.equal(data.warm.value, data.compatible.value);
  assert.equal(data.comparison.matches, true);
  assert.equal(data.prep.prepared, 2);
  assert.equal(data.inventory.requestedAssets, 7);
  assert.match(data.worksheetStatus, /Completed 3 of 3 worksheet windows/);
  assert.equal(data.inventory.rows.find(row => row.path === '/assets/dot.wasm').requests, 1);
  assert.equal(data.residual.wasReady, true);
  assert.equal(data.peak.wasReady, true);
  assert.equal(data.independent.final.matches, true);
  alternate = await sampleTab(port, server.url, true);
  const noWasm = await alternate.value(`(async () => {
    const { workbench } = await import('/ui/app.js');
    const run = await workbench.execute({ kernel: 'peak', points: 8192 });
    return { caps: workbench.caps, run };
  })()`);
  assert.equal(noWasm.caps.native, false);
  assert.equal(noWasm.run.route, 'compat');
  assert.equal(noWasm.run.decision, 'native-unavailable');
  assert.ok(noWasm.run.resources.every(resource => !resource.path.endsWith('.wasm')));

  // Compact float32 dot acceptance scenarios in a brand-new page/workbench.
  compactTab = await sampleTab(port, server.url);
  const compactMark = server.requests.length;
  const compactData = await compactTab.value(verifyCompact);
  assert.deepEqual(compactData.startResources, []);
  // S4: strict cancellation window first -> exact compat path, no compact fetch.
  assert.equal(compactData.s4.route, 'compat');
  assert.equal(compactData.s4.screen.admitted, false);
  assert.equal(compactData.s4.screen.reason, 'compact-bound-exceeds-tolerance');
  assert.equal(compactData.s4.compactRan, false);
  assert.deepEqual(compactData.s4.compactResources, []);
  assert.match(compactData.s4.activity, /using the compat engine/);
  assert.ok(compactData.s4.resultText.includes('compact-bound-exceeds-tolerance'));
  assert.equal(compactData.s4.reviewFirst, true);
  assert.equal(compactData.s4.reviewFinal, true);
  assert.ok(Math.abs(compactData.s4.value - compactData.s4.reference) < 1e-8);
  // S1: loose cap -> real compact artifact run, accepted by the reference audit.
  assert.equal(compactData.s1.route, 'compact');
  assert.equal(compactData.s1.decision, 'compact-error-bound');
  assert.equal(compactData.s1.compact.accepted, true);
  assert.ok(compactData.s1.compact.difference <= compactData.s1.compact.allowed);
  assert.match(compactData.s1.activity, /using the compact engine/);
  assert.ok(compactData.s1.resultText.includes('Compact verification'));
  assert.ok(compactData.s1.resultText.includes('accepted'));
  assert.ok(compactData.s1.forecastText.includes('Compact f32 error bound'));
  assert.equal(compactData.s1.compactResourceCount, 1);
  assert.equal(compactData.s1.reviewFirst, true);
  assert.equal(compactData.s1.reviewFinal, true);
  // S3: tightened cap on the warm window -> exact compat result, compact stays warm.
  assert.equal(compactData.s3.route, 'compat');
  assert.equal(compactData.s3.screenReason, 'compact-bound-exceeds-tolerance');
  assert.equal(compactData.s3.compactState, 'ready');
  assert.equal(compactData.s3.compactCalls, 1);
  assert.equal(compactData.s3.compactResourceCount, 1);
  assert.equal(compactData.s3.reviewFinal, true);
  assert.ok(compactData.s3.differenceToReference < 1e-8);
  // S2: rejected compact answer -> real exact native rerun with reference agreement.
  assert.equal(compactData.s2.route, 'native');
  assert.equal(compactData.s2.decision, 'compact-accuracy-fallback');
  assert.equal(compactData.s2.compactAccepted, false);
  assert.equal(compactData.s2.fallback.from, 'compact');
  assert.equal(compactData.s2.fallback.to, 'native');
  assert.ok(compactData.s2.events.includes('compact-verification:rejected'));
  assert.ok(compactData.s2.events.includes('compact-fallback:native'));
  assert.equal(compactData.s2.reviewFinal, true);
  assert.ok(compactData.s2.differenceToReference < 1e-9);
  // S1 already consumed the compact binding once; the sabotaged S2 call is the
  // second compact use and the fallback adds the first exact-native use.
  assert.equal(compactData.s2.compactCalls, 2);
  assert.equal(compactData.s2.nativeCalls, 1);
  // HTTP-level proof: the compact artifact was downloaded exactly once in the
  // compact tab's scenario (the S1 call), never during the S4 strict submit.
  const compactServerHits = server.requests.slice(compactMark).filter(row => row.path === '/assets/dot-compact.wasm');
  assert.deepEqual(compactServerHits.map(row => row.path), ['/assets/dot-compact.wasm']);

  const evidence = {
    measuredAt: new Date().toISOString(), platform: process.platform, chromium,
    product: version.Browser, origin: server.url, ...data, noWasm, compact: compactData,
    requests: server.requests.filter(row => row.path.startsWith('/assets/') || row.path.startsWith('/compat/'))
  };
  const output = process.argv.indexOf('--out');
  if (output >= 0) await writeFile(process.argv[output + 1], JSON.stringify(evidence, null, 2) + '\n');
  console.log(JSON.stringify({
    product: evidence.product,
    coldNativeMs: data.cold.trace.ms,
    compileMs: data.cold.trace.phases.find(phase => phase.stage === 'compile').ms,
    instantiateMs: data.cold.trace.phases.find(phase => phase.stage === 'instantiate').ms,
    coldFirstBlockMs: event('first-block') - data.cold.trace.start,
    warmNativeMs: data.warm.trace.ms,
    wasmBodyBytes: resource.decodedBytes,
    wasmTransferBytes: resource.transferBytes,
    enginesAtInitialPaint: data.lazy,
    compatibilityWithoutWasm: noWasm.run.route
  }, null, 2));
} catch (error) {
  console.error(failure);
  throw error;
} finally {
  main?.socket.close();
  alternate?.socket.close();
  compactTab?.socket.close();
  browser?.kill();
  if (stopped) await stopped;
  await server.close();
  await rm(profile, { recursive: true, force: true, maxRetries: 12, retryDelay: 100 });
}
