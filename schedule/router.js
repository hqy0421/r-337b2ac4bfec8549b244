import { engineAvailability } from '../catalog/capabilities.js';

export const MODES = ['auto', 'immediate', 'native', 'compat', 'compact'];

export class RouteUnavailable extends Error {
  constructor(kernel, mode, reason) {
    super(kernel + ' (' + mode + '): ' + reason);
    this.name = 'RouteUnavailable';
    this.reason = reason;
  }
}

function choice(route, reason, availability, candidates = null) {
  return { route, reason, availability, candidates };
}

/**
 * Choose an execution route.
 *
 * `compact` is an optional prospective admission screen produced by
 * `compactAdmission` for the current window and this call's error cap. In
 * `auto` mode an admitted compact screen routes to the on-demand float32 dot
 * artifact before the measured-cost heuristic; a rejected screen simply falls
 * through to the native/compat decision, so the compact artifact is never
 * downloaded for a window its error bound cannot cover.
 */
export function chooseRoute({ kernel, mode, points, caps, state, history, compact = null }) {
  if (!MODES.includes(mode)) throw new RangeError('Unknown routing mode');
  const available = engineAvailability(kernel, caps);
  if (mode === 'compact') {
    if (!available.compact) throw new RouteUnavailable(kernel.id, mode, 'compact artifact or capability unavailable');
    return choice('compact', 'explicit-compact', available);
  }
  if (mode === 'native' || mode === 'compat') {
    if (!available[mode]) throw new RouteUnavailable(kernel.id, mode, 'artifact or capability unavailable');
    return choice(mode, 'explicit-engine', available);
  }
  if (mode === 'auto' && compact?.admitted && available.compact) {
    return choice('compact', compact.reason === 'compact-bound-covers-window'
      ? 'compact-error-bound'
      : 'compact-admitted', available, {
        compact: {
          reason: compact.reason,
          bound: compact.bound,
          required: compact.required,
          scale: compact.scale,
          tolerance: compact.tolerance,
          artifactUrl: compact.artifactUrl
        }
      });
  }
  if (!available.native) {
    if (available.compat) return choice('compat', 'native-unavailable', available);
    if (available.compact) return choice('compact', 'compact-only-available', available);
    throw new RouteUnavailable(kernel.id, mode, 'no executable engine');
  }
  if (mode === 'immediate') {
    if (state.native === 'ready') return choice('native', 'resident-instance', available);
    if (available.compat) return choice('compat', 'avoid-compiler-wait', available);
    throw new RouteUnavailable(kernel.id, mode, 'native engine is cold and no compatible path exists');
  }
  if (!available.compat) return choice('native', 'only-native-artifact', available);
  const nativeMs = history.estimate(kernel.id, 'native', state.native === 'ready', points);
  const compatMs = history.estimate(kernel.id, 'compat', state.compat === 'ready', points);
  if (nativeMs !== null && compatMs !== null) {
    const route = nativeMs <= compatMs ? 'native' : 'compat';
    return choice(route, 'measured-cost', available, { nativeMs, compatMs });
  }
  if (state.native === 'ready') return choice('native', 'resident-instance', available);
  if (points < kernel.crossover) return choice('compat', 'short-window', available);
  return choice('native', 'large-window', available);
}

export function canRecover(mode, route, availability) {
  return route === 'native' && mode === 'auto' && availability.compat;
}

/**
 * Route an automatic call can fall back to after the selected artifact fails
 * to load (or, for compact, after numeric verification rejects its result).
 * The exact f64 native kernel is preferred; the independent JS compatibility
 * fold is the full-precision fallback when Wasm is unusable.
 */
export function recoveryRoute(mode, route, availability) {
  if (mode !== 'auto') return null;
  if (route === 'native' && availability.compat) return 'compat';
  if (route === 'compact') {
    if (availability.native) return 'native';
    if (availability.compat) return 'compat';
  }
  return null;
}
