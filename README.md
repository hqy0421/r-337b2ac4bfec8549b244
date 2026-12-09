# WasmColdstart

A local Chromium workbench for the startup of numerical WebAssembly kernels. The build ships three f64 Wasm kernels, an additional compact float32 `dot` artifact, three independent JavaScript compatibility modules, and separate asynchronous calibration tables. The initial page reads the catalog and leaves all numerical engine assets untouched; the compact dot binary is only fetched by an automatic call whose per-run error cap covers its prospective f32 roundoff bound. Worksheet results enter the summary after an independent scalar check of the first block and the full window.

## Windows quick start

Use Node.js 22.13 or later. The npm lockfile contains no external dependencies.

```powershell
npm ci
npm run build
npm test
npm run test:browser
npm start
```

Open http://127.0.0.1:4173 in Chrome or Edge. The Chromium test searches the standard Windows Chrome and Edge installation paths. Set `CHROMIUM_PATH` to a custom executable when needed. To save the measured evidence, use `npm run test:browser -- --out ../author/browser-evidence.json`. The test starts its own loopback server and removes its temporary browser profile.

## Try the workbench

- Compute the default 8,192-point harmonic window with **Native only**. The run should use `dot.wasm` and load the `dot` calibration. The evidence shows resource completion, compiler-slot wait, WebAssembly compilation and instantiation, and first computed block.
- Compute the same window again. The bound instance is reused. Choose **Compatible only** for an independent, lazily loaded JavaScript module. **Compare engines** computes each path and compares their calibrated outputs.
- For `dot` in **Automatic** mode, set **Error cap this run** to a loose value such as `1` on the chirp window `seed 77, samples 3200, start 731, end 2624`. The router screens the window from its numeric diagnostics, admits the compact route, and fetches/runs `/assets/dot-compact.wasm` (`fold_dot_compact`, float32 ABI). The result is checked against the full-precision scalar reference and the result panel shows the prospective f32 bound, the cap, the observed error and the verification verdict. Setting the cap to `1e-9` on the same window re-screens every call: the compact binding stays warm but is not reused, and the call returns the exact f64 path (JS compatibility for this sub-crossover window, native Wasm for larger ones).
- A strict cancellation window (large sum of absolute products, near-zero signed result) fails the prospective bound even though the true answer is small; automatic routing then takes the exact f64 path and never downloads the compact artifact. If a compact result ever fails the post-run reference guard, the same call transparently reruns the window on the exact native (or compatibility) path and reports the accuracy fallback in the result and trace.
- Under **Prepare kernels**, select a native engine and adjust the download budget. The plan reports each kernel's preparation, join, already resident, unavailable, or over-budget decision. Preparation binds the engine without computing a block.
- Run the **Worksheet** with three sample intervals to exercise three engine decisions in order. A row has the format `label, kernel ID, start, exclusive end, optional engine, optional error cap`. Valid kernel IDs are `dot`, `residual`, and `peak`. Valid engine names are `auto`, `immediate`, `native`, `compat`, and `compact`; the optional sixth column is an absolute error cap for that row (for example `Loose, dot, 731, 2624, auto, 1`).
- Use **Repeated startup experiment** to compare retained bindings with bindings released between observations. A release clears the active binding, while the process can still reuse calibration and JavaScript imports. Use a fresh page for a new page session.
- View or download **Run evidence** from the same session. Resource Timing values can be zero at browser resolution. Duration groups can overlap and should not be added to estimate wall time.

## Entry points and numeric contract

The app loads `ui/app.js` after the catalog becomes available. `desk/workbench.js` exposes the same operations used by the interface, including `execute`, `compare`, `prepareBatch`, and `release`. `desk/worksheet.js` and `desk/experiment.js` compose these calls.

A waveform is reproducible from its shape, sample count and seed. Calculations use half-open windows and apply a gain and bias separately to each channel. The ABI consumes one interleaved block and an incoming accumulator. Paired product computes the sum of products, residual energy computes the sum of squared differences, and peak separation computes maximum absolute difference. Each path carries the accumulator across block boundaries. There are no remote URLs, external API calls or credentials.

The selected trace also contains an interactive wall-time coverage chart. The chart exposes overlapping preparation phases, tracks uninstrumented intervals, and zooms to a selected slice without summing overlapping phase durations. Repeated experiments have a paired comparison for observations collected from identical waveforms and initial binding conditions.

Page resource inventory consolidates the browser entries for each catalog asset, including unrequested chunks, actual transferred bytes, and repeated requests. It is based on the current document and its Resource Timing buffer.

## Compact float32 dot route and per-call error cap

The `dot` catalog row carries an optional compact artifact (`assets/dot-compact.wasm`, 121 bytes, export `fold_dot_compact(pairCount: i32, carry: f32) -> f32` plus `memory`). It uses the same interleaved block layout and 512-point tile as the f64 kernel, but calibrated samples and every product/accumulation step round to float32. The emitter lives in `scripts/wasm.mjs` (`emitCompactDot`) and `scripts/build.mjs` registers the descriptor in `assets/catalog.json`.

The per-call cap is resolved by `resolveRunTolerance(input, calibration)` in `signal/compact.js`. `input.tolerance` accepts a non-negative number, a numeric string, or a `{ absoluteTolerance, relativeTolerance }` object (with short aliases such as `absolute`/`maxError`/`allowedError`); top-level `absoluteTolerance`/`relativeTolerance` aliases are also accepted. An empty form string falls back to the shipped `dot` calibration (`absoluteTolerance: 1e-10`, `relativeTolerance: 1e-12`). The archived run records the resolved cap as `run.tolerance`, and the scalar-reference review audits against that effective cap.

Before routing, `compactAdmission` is a pure screen over the concrete window: it computes `S = Σ|calibrated a_i b_i|`, the cancellation ratio, and the conservative f32 roundoff bound `B = 2·n·2⁻²³·S` (the same house form as the f64 allowance with the float32 epsilon). The compact route is selected in `auto` only when the artifact and WebAssembly capability exist and `B <= absoluteTolerance + |Σa_i b_i|·relativeTolerance`. Because the bound scales with `S` rather than the cancellation-shrunk signed sum, cancellation-prone windows are rejected up front and fall through to the unchanged native/compat decision; no compact fetch occurs. After a compact run, `verifyCompactResult` independently audits the answer with the Kahan f64 reference and the call cap; a rejection triggers a real rerun on the exact f64 native kernel (or JS compat when Wasm is unavailable), and the archived run carries `run.compact` and `run.fallback` facts plus `compact-verification`/`compact-fallback` trace marks. Tolerance is re-evaluated on every call, so a compact binding warmed by a lenient call is never forced for a later tightened call.

`tests/compact-dot.test.mjs` covers the four acceptance behaviors at the Workbench/HTTP level (positive compact run with request and residency proof, fresh strict cancellation with zero compact requests, warm-cache tightening, and the verification-and-rerun safety net) plus tolerance parsing, the pure screen and the worksheet sixth column. `tests/chromium.mjs` additionally drives all four scenarios through the real page form and the exported `workbench` in a fresh Chromium tab, asserting Resource Timing and the loopback request log. The browser harness spawns Chromium with `--no-sandbox --disable-dev-shm-usage` for container environments.
