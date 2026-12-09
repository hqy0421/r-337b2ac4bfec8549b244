import { KernelCatalog } from '../catalog/manifest.js';
import { engineAvailability, inspectBrowser } from '../catalog/capabilities.js';
import { WaveLibrary, windowOf } from '../signal/wave.js';
import { compareValues } from '../signal/calibration.js';
import { compactAdmission, resolveRunTolerance, verifyCompactResult } from '../signal/compact.js';
import { EngineLoader } from '../runtime/loader.js';
import { AssetLibrary } from '../runtime/assets.js';
import { computeWindow } from '../runtime/binding.js';
import { CompileLane } from '../schedule/lane.js';
import { canRecover, chooseRoute, recoveryRoute } from '../schedule/router.js';
import { applyPreparation, planPreparation } from '../schedule/preparation.js';
import { RunHistory } from '../evidence/history.js';
import { inventoryResources, ResourceLog } from '../evidence/resources.js';
import { Trace } from '../evidence/timeline.js';

export class Workbench {
  constructor(catalog, options = {}) {
    this.catalog = catalog;
    this.clock = options.clock ?? performance;
    this.caps = options.caps ?? inspectBrowser();
    this.waveforms = new WaveLibrary();
    this.history = new RunHistory(options.historyCapacity);
    this.resources = new ResourceLog(this.clock, options.origin ?? location.origin);
    this.assets = new AssetLibrary(options.fetcher, options.importer);
    this.lane = new CompileLane(options.compilerSlots);
    this.loader = new EngineLoader(this.assets, this.lane, options.wasm);
    this.active = new Map();
  }

  static async open(options = {}) {
    return new Workbench(await KernelCatalog.load(options.fetcher), options);
  }

  inspect(id) {
    this.catalog.get(id);
    return this.loader.residency.inspect(id);
  }

  status() {
    return {
      release: this.catalog.release,
      kernels: this.catalog.list().map(kernel => ({
        id: kernel.id,
        availability: engineAvailability(kernel, this.caps),
        ...this.inspect(kernel.id)
      })),
      lane: this.lane.snapshot(),
      assets: this.assets.snapshot(),
      active: [...this.active.values()]
    };
  }

  window(input) {
    const wave = this.waveforms.get(input);
    return windowOf(wave, input.start, input.end);
  }

  trace(operation, kernel) {
    return new Trace(this.history.nextId(), operation, kernel.id, this.clock);
  }

  archive(trace, kernel, outcome, fields, error) {
    const snapshot = trace.finish(outcome, error);
    return this.history.append({
      kernel: kernel.id,
      label: kernel.label,
      unit: kernel.unit,
      trace: snapshot,
      resources: this.resources.forTrace(snapshot, kernel),
      ...fields
    });
  }

  select(kernel, mode, points, compact = null) {
    return chooseRoute({
      kernel,
      mode,
      points,
      caps: this.caps,
      state: this.inspect(kernel.id),
      history: this.history,
      compact
    });
  }

  async execute(input) {
    const kernel = this.catalog.get(input.kernel);
    const mode = input.mode ?? 'auto';
    const window = this.window(input);
    const trace = this.trace(input.operation ?? 'execute', kernel);
    const row = {
      points: window.length,
      wave: window.wave.spec,
      start: window.start,
      end: window.end,
      mode,
      route: null,
      decision: null,
      wasReady: false,
      recovery: null,
      fallback: null,
      compactScreen: null,
      compact: null
    };
    this.active.set(trace.id, { id: trace.id, type: 'compute', kernel: kernel.id });
    try {
      // The compact screen needs the calibrated sample transform. The
      // calibration table is required by every route anyway, so load it once
      // up front for dot calls that may consider the compact artifact.
      let calibration = null;
      if (kernel.compact && (mode === 'auto' || mode === 'compact')) {
        calibration = await this.assets.calibration(kernel, trace);
      }
      const tolerance = resolveRunTolerance(input, calibration);
      const screen = kernel.compact && (mode === 'auto' || mode === 'compact')
        ? compactAdmission({ kernel, window, calibration, tolerance, caps: this.caps })
        : null;
      row.compactScreen = screen ? {
        admitted: screen.admitted,
        reason: screen.reason,
        bound: screen.bound,
        required: screen.required,
        scale: screen.scale,
        artifactUrl: screen.artifactUrl
      } : null;

      const decision = this.select(kernel, mode, window.length, screen);
      row.route = decision.route;
      row.decision = decision.reason;
      row.candidates = decision.candidates;
      row.wasReady = this.inspect(kernel.id)[row.route] === 'ready';
      let binding;
      try {
        binding = await this.loader.acquire(kernel, row.route, trace);
      } catch (error) {
        const recovery = recoveryRoute(mode, row.route, decision.availability)
          ?? (canRecover(mode, row.route, decision.availability) ? 'compat' : null);
        if (!recovery) throw error;
        row.recovery = { from: row.route, to: recovery, error: error.message };
        const failedRoute = row.route;
        row.route = recovery;
        row.wasReady = this.inspect(kernel.id)[row.route] === 'ready';
        trace.mark(failedRoute === 'compact' ? 'compact-recovery' : 'compat-recovery', error.message);
        binding = await this.loader.acquire(kernel, row.route, trace);
      }
      let result = trace.measureSync('compute', () => computeWindow(binding, window, trace), row.route);
      this.loader.residency.used(kernel.id, row.route);

      // Compact result guard: independently audit the float32 answer against
      // the full-precision scalar reference. If cancellation or an overly
      // tight cap makes the compact result unacceptable, rerun the window on
      // the exact f64 path and return that result instead.
      if (row.route === 'compact' && mode === 'auto') {
        const audit = verifyCompactResult({
          kernel,
          window,
          calibration: binding.calibration,
          value: result.value,
          tolerance
        });
        row.compact = {
          ran: true,
          accepted: audit.matches,
          reason: audit.matches ? 'compact-verified' : 'compact-result-outside-tolerance',
          bound: audit.bound,
          difference: audit.difference,
          allowed: audit.tolerance,
          expected: audit.expected,
          actual: audit.actual,
          cancellation: audit.cancellation
        };
        trace.mark('compact-verification', audit.matches ? 'accepted' : 'rejected');
        if (!audit.matches) {
          const exactRoute = decision.availability.native ? 'native' : 'compat';
          row.fallback = {
            kind: 'accuracy',
            from: 'compact',
            to: exactRoute,
            reason: row.compact.reason,
            difference: audit.difference,
            tolerance: audit.tolerance
          };
          trace.mark('compact-fallback', exactRoute);
          row.route = exactRoute;
          row.decision = 'compact-accuracy-fallback';
          row.wasReady = this.inspect(kernel.id)[exactRoute] === 'ready';
          binding = await this.loader.acquire(kernel, exactRoute, trace);
          result = trace.measureSync('compute', () => computeWindow(binding, window, trace), exactRoute);
          this.loader.residency.used(kernel.id, exactRoute);
        }
      }

      return this.archive(trace, kernel, 'ok', {
        ...row,
        ...result,
        lot: binding.calibration.lot,
        calibration: binding.calibration,
        tolerance: {
          absoluteTolerance: tolerance.absoluteTolerance,
          relativeTolerance: tolerance.relativeTolerance
        }
      });
    } catch (error) {
      this.archive(trace, kernel, 'failed', row, error);
      throw error;
    } finally {
      this.active.delete(trace.id);
    }
  }

  async prepare(id) {
    const kernel = this.catalog.get(id);
    const trace = this.trace('prepare', kernel);
    const row = {
      route: 'native',
      points: 0,
      wasReady: this.inspect(id).native === 'ready'
    };
    this.active.set(trace.id, { id: trace.id, type: 'prepare', kernel: kernel.id });
    try {
      this.select(kernel, 'native', 1);
      const binding = await this.loader.acquire(kernel, 'native', trace);
      return this.archive(trace, kernel, 'ok', { ...row, lot: binding.calibration.lot });
    } catch (error) {
      this.archive(trace, kernel, 'failed', row, error);
      throw error;
    } finally {
      this.active.delete(trace.id);
    }
  }

  previewPreparation(ids, budget) {
    return planPreparation({
      catalog: this.catalog,
      caps: this.caps,
      inspect: id => this.inspect(id),
      ids,
      budget
    });
  }

  prepareBatch(ids, budget) {
    return applyPreparation(this.previewPreparation(ids, budget), id => this.prepare(id));
  }

  async compare(input) {
    const native = await this.execute({ ...input, mode: 'native', operation: 'compare' });
    const compat = await this.execute({ ...input, mode: 'compat', operation: 'compare' });
    return {
      kernel: native.kernel,
      lot: native.lot,
      points: native.points,
      native,
      compat,
      verdict: compareValues(native.value, compat.value, native.tolerance)
    };
  }

  release(id) {
    this.catalog.get(id);
    if ([...this.active.values()].some(action => action.kernel === id)) {
      throw new Error('Wait for active operations on ' + id);
    }
    return this.loader.residency.release(id);
  }

  resourceInventory() {
    return inventoryResources(this.resources.since(0, this.clock.now()), this.catalog);
  }

  exportSession() {
    return this.history.export(this.catalog.release, this.caps);
  }
}
