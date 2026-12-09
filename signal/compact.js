// Numeric contract for the compact float32 dot artifact.
//
// The compact kernel (`/assets/dot-compact.wasm`, export `fold_dot_compact`)
// runs the same half-open interleaved-block window as the f64 native kernel,
// but every calibrated sample is stored as float32 and every product and
// accumulation step is rounded to float32. Its result is therefore a
// lower-precision approximation: the deterministic roundoff upper bound for a
// sequential f32 reduction scales with the window length and the sum of the
// absolute products, not with the (possibly cancellation-shrunk) result.
//
// The auto router only selects the compact artifact when the caller's error
// cap for this run is at least that prospective bound. A verification pass
// against the full-precision scalar reference still guards every compact
// result and transparently reruns the exact f64 path when the cap is not met.

import { evaluateReference } from './reference.js';
import { compareValues } from './calibration.js';

export const COMPACT_ROUTE = 'compact';
export const COMPACT_PRECISION = 'float32';

// Canonical float32 machine epsilon (distance from 1 to the next f32 value,
// 2**-23). This is the float32 analogue of Number.EPSILON.
export const FLOAT32_EPSILON = 2 ** -23;
// Round-to-nearest unit for float32 (half an ulp at 1, 2**-24).
export const FLOAT32_ROUND_UNIT = 2 ** -24;

// Shipped dot calibration tolerances are the strict defaults when a call does
// not override the allowed error. They mirror dist/assets/dot.json.
export const DEFAULT_TOLERANCE = Object.freeze({
  absoluteTolerance: 1e-10,
  relativeTolerance: 1e-12
});

function finiteNonNegative(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function pickNumber(source, keys) {
  if (!source || typeof source !== 'object') return undefined;
  for (const key of keys) {
    const raw = source[key];
    if (raw === undefined || raw === null || raw === '') continue;
    const value = typeof raw === 'string' ? Number(raw.trim()) : raw;
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return undefined;
}

/**
 * Resolve the error cap requested by one `execute`/worksheet call.
 *
 * Accepted forms (all optional; missing pieces fall back to the calibration
 * table or the strict shipped defaults):
 *   - `input.tolerance` as a non-negative number/string: absolute error cap;
 *   - `input.tolerance` as `{ absoluteTolerance?, relativeTolerance? }` with the
 *     short aliases `absolute`/`abs`/`maxError`/`errorTolerance` and
 *     `relative`/`rel`;
 *   - top-level `input.absoluteTolerance` / `input.relativeTolerance`;
 *   - top-level absolute aliases `input.errorTolerance`, `input.maxError`,
 *     `input.maxAbsoluteError`, `input.allowedError`.
 *
 * The returned pair always has the calibration shape consumed by
 * `compareValues`.
 */
export function resolveRunTolerance(input = {}, calibration = null) {
  const base = {
    absoluteTolerance: calibration?.absoluteTolerance ?? DEFAULT_TOLERANCE.absoluteTolerance,
    relativeTolerance: calibration?.relativeTolerance ?? DEFAULT_TOLERANCE.relativeTolerance
  };
  const tolerance = input.tolerance;
  let absolute = pickNumber(input, [
    'absoluteTolerance', 'absolute', 'abs', 'errorTolerance',
    'maxError', 'maxAbsoluteError', 'allowedError', 'errorBound'
  ]);
  let relative = pickNumber(input, ['relativeTolerance', 'relative', 'rel']);

  if (typeof tolerance === 'number') {
    if (!finiteNonNegative(tolerance)) {
      throw new RangeError('Run tolerance must be a non-negative finite number');
    }
    absolute = tolerance;
  } else if (typeof tolerance === 'string' && tolerance.trim() !== '') {
    const value = Number(tolerance.trim());
    if (!finiteNonNegative(value)) {
      throw new RangeError('Run tolerance must be a non-negative finite number');
    }
    absolute = value;
  } else if (tolerance && typeof tolerance === 'object') {
    absolute ??= pickNumber(tolerance, [
      'absoluteTolerance', 'absolute', 'abs', 'errorTolerance',
      'maxError', 'maxAbsoluteError', 'allowedError', 'errorBound'
    ]);
    relative ??= pickNumber(tolerance, ['relativeTolerance', 'relative', 'rel']);
  }

  const resolved = {
    absoluteTolerance: absolute ?? base.absoluteTolerance,
    relativeTolerance: relative ?? base.relativeTolerance
  };
  if (!finiteNonNegative(resolved.absoluteTolerance) || !finiteNonNegative(resolved.relativeTolerance)) {
    throw new RangeError('Run tolerance must be non-negative and finite');
  }
  return Object.freeze(resolved);
}

function calibratedSample(window, calibration, channel) {
  const spec = calibration?.[channel] ?? { gain: 1, bias: 0 };
  return { gain: spec.gain ?? 1, bias: spec.bias ?? 0 };
}

/**
 * Inspect one half-open window the way the compact dot kernel sees it:
 * calibrated products in the same order as `fillPairs`, plus the deterministic
 * f32 roundoff allowance.
 *
 * `bound` uses the same conservative house form as the f64 reference audit
 * (`2 * count * epsilon * sumMagnitudes`), with the float32 epsilon. It is an
 * upper bound on the compact kernel's deviation from the exact calibrated dot.
 */
export function compactWindowModel(window, calibration = null) {
  const left = calibratedSample(window, calibration, 'left');
  const right = calibratedSample(window, calibration, 'right');
  const n = window.length;
  let sumMagnitudes = 0;
  let sum = 0;
  let maxMagnitude = 0;
  for (let index = 0; index < n; index++) {
    const a = window.left[index] * left.gain + left.bias;
    const b = window.right[index] * right.gain + right.bias;
    const term = a * b;
    const magnitude = Math.abs(term);
    sumMagnitudes += magnitude;
    sum += term;
    if (magnitude > maxMagnitude) maxMagnitude = magnitude;
  }
  const bound = 2 * n * FLOAT32_EPSILON * sumMagnitudes;
  const cancellation = sumMagnitudes > 0 ? Math.max(0, 1 - Math.abs(sum) / sumMagnitudes) : 0;
  return Object.freeze({
    points: n,
    sum,
    sumMagnitudes,
    maxMagnitude,
    cancellation,
    epsilon: FLOAT32_EPSILON,
    bound
  });
}

/** Effective compare cap for a reference scale: abs + scale * rel. */
export function requiredTolerance(tolerance, scale = 0) {
  const scaleValue = Number.isFinite(scale) ? Math.abs(scale) : 0;
  return tolerance.absoluteTolerance + scaleValue * tolerance.relativeTolerance;
}

/**
 * Prospective admission decision for the compact route. Pure: performs no
 * fetch and no kernel execution, so a rejected strict window can never cause
 * the compact artifact to be downloaded.
 */
export function compactAdmission({ kernel = null, window = null, calibration = null, tolerance = null, caps = null } = {}) {
  const tol = tolerance ?? resolveRunTolerance({});
  const artifact = kernel?.compact ?? null;
  const model = window ? compactWindowModel(window, calibration) : null;
  const scale = model ? Math.abs(model.sum) : 0;
  const required = requiredTolerance(tol, scale);
  const capabilityOk = !caps || Boolean(caps.native);
  let admitted = false;
  let reason;
  if (!artifact) {
    reason = 'no-compact-artifact';
  } else if (!capabilityOk) {
    reason = 'compact-unavailable';
  } else if (!model) {
    reason = 'compact-window-missing';
  } else if (model.bound > required) {
    reason = 'compact-bound-exceeds-tolerance';
  } else {
    admitted = true;
    reason = 'compact-bound-covers-window';
  }
  return Object.freeze({
    admitted,
    reason,
    route: COMPACT_ROUTE,
    precision: COMPACT_PRECISION,
    artifactUrl: artifact?.url ?? null,
    bound: model?.bound ?? null,
    required,
    scale,
    tolerance: tol,
    model
  });
}

/**
 * Independent full-precision check of a compact result. Uses the scalar
 * reference (Kahan-compensated f64) and the call's effective cap.
 */
export function verifyCompactResult({ kernel, window, calibration, value, tolerance }) {
  const reference = evaluateReference(kernel, window, calibration);
  const verdict = compareValues(value, reference.value, tolerance);
  const model = compactWindowModel(window, calibration);
  return Object.freeze({
    matches: verdict.matches,
    difference: verdict.difference,
    tolerance: verdict.tolerance,
    relative: verdict.relative,
    expected: reference.value,
    actual: value,
    bound: model.bound,
    cancellation: model.cancellation
  });
}
