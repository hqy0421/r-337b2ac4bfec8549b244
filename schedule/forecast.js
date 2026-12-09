import { engineAvailability } from '../catalog/capabilities.js';
import { RouteUnavailable } from './router.js';
import { compactAdmission, resolveRunTolerance } from '../signal/compact.js';

function stateLabel(state) {
  switch (state) {
    case 'ready':
      return 'Bound instance ready';
    case 'loading':
      return 'Binding in progress';
    case 'failed':
      return 'Previous load failed';
    default:
      return 'No bound instance';
  }
}

function observations(history, id, route, ready) {
  let successes = 0;
  let smallest = null;
  let largest = null;
  let latest = null;
  for (const run of history.samples(id, route)) {
    if (run.wasReady !== ready) continue;
    successes++;
    smallest = Math.min(smallest ?? Infinity, run.points);
    largest = Math.max(largest ?? 0, run.points);
    latest = run.trace.id;
  }
  return { successes, smallest, largest, latest };
}

export function forecastExecution(workbench, input) {
  const kernel = workbench.catalog.get(input.kernel);
  const points = workbench.window(input).length;
  const state = workbench.inspect(kernel.id);
  const available = engineAvailability(kernel, workbench.caps);
  const mode = input.mode ?? 'auto';
  const calibration = workbench.assets.resolvedCalibrations?.get(kernel.id) ?? null;
  const tolerance = resolveRunTolerance(input, calibration);
  const compactScreen = kernel.compact && (mode === 'auto' || mode === 'compact')
    ? compactAdmission({ kernel, window: workbench.window(input), calibration, tolerance, caps: workbench.caps })
    : null;
  const engines = ['native', 'compat', 'compact'].map(route => {
    const ready = state[route] === 'ready';
    const history = observations(workbench.history, kernel.id, route, ready);
    return {
      route,
      available: available[route],
      state: stateLabel(state[route]),
      expectedMs: workbench.history.estimate(kernel.id, route, ready, points),
      history,
      outsideSampleRange: history.successes > 0 && (points < history.smallest || points > history.largest)
    };
  });
  try {
    const decision = workbench.select(kernel, mode, points, compactScreen);
    return { decision, engines, points, tolerance, compactScreen, issue: null };
  } catch (error) {
    if (!(error instanceof RouteUnavailable)) throw error;
    return { decision: null, engines, points, tolerance, compactScreen, issue: error.reason };
  }
}
