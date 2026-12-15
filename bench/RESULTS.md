# Benchmark results

Every budget in [PLAN.md](../PLAN.md#proposed-acceptance-budgets) is met on the reference laptop. No exceptions are needed. Recorded on 2026-12-15 with `npm run bench` and `npm run bench:report` (see [README](../README.md#benchmarks)).

**Reference laptop:** MacBook Pro (Mac15,7), Apple M3 Pro, 12 cores (6 performance, 6 efficiency), 36 GB, macOS (darwin 25.6.0), Node v24.22.1, Playwright's Chromium 160.0.8195.19, Electron 45.7.0.

**Load:** other agents shared the machine. The 1-minute load average was 4 to 9 on 12 cores during every run. Each benchmark was run twice for variance (columns run 1 and run 2). Numbers on an idle machine should be the same or lower.

## Budgets

| Budget                                    | Target                        | Measured (run 1 / run 2)                             | Result |
| ----------------------------------------- | ----------------------------- | ---------------------------------------------------- | ------ |
| Failed step visible on a cold report load | < 2 s p95 at 20 Mbps, 50 ms   | cloud 700 / 699 ms p95, local 653 / 651 ms p95       | PASS   |
| Move to a prefetched adjacent step        | < 100 ms p95                  | cloud 36 / 36 ms p95, local 16 / 17 ms p95           | PASS   |
| Local app ready to edit                   | < 3 s on the reference laptop | 926 / 947 ms p95 (Electron, fresh workspace)         | PASS   |
| Median execution overhead from capture    | ≤ 10%                         | 8.3% / 7.9% median (paired p95 9.6% / 9.4%)          | PASS   |
| Passing evidence uploaded per test        | ≤ 100 KB                      | 2.6 KB / 2.6 KB max                                  | PASS   |
| Failed evidence per test                  | ≤ 5 MB p95, 10 MB hard cap    | 0.46 MB p95 and max uploaded (0.48 MB on the worker) | PASS   |

## Report and app start (`npm run bench:report`)

| Metric                                                         | p95 (run 1 / run 2)                         | Median       | Max           | Samples |
| -------------------------------------------------------------- | ------------------------------------------- | ------------ | ------------- | ------- |
| Cloud report: failed step visible on cold load                 | 700 / 699 ms                                | 681 / 686 ms | 701 / 704 ms  | 30      |
| Cloud report: move to prefetched adjacent step                 | 36 / 36 ms                                  | 28 / 26 ms   | 38 / 41 ms    | 150     |
| Local report: failed step visible on cold load                 | 653 / 651 ms                                | 642 / 641 ms | 658 / 653 ms  | 30      |
| Local report: move to prefetched adjacent step                 | 16 / 17 ms                                  | 12 / 11 ms   | 19 / 21 ms    | 150     |
| Local app ready to edit (test open in the editor)              | 926 / 947 ms                                | 855 / 842 ms | 964 / 1043 ms | 15      |
| App window open                                                | 805 / 827 ms                                | 746 / 742 ms |               | 15      |
| App test library listed                                        | 889 / 904 ms                                | 818 / 804 ms |               | 15      |
| App ready to edit, with / without the TypeScript compile cache | 856 / 947 ms (run 1), 851 / 1002 ms (run 2) |              |               | 8 / 7   |

### Method

- **Fixture.** The 30-step reference journey (206 requests, 15 distinct screenshots, fails at step 29) runs once through the desktop service and once on a cloud worker against a PGlite cloud API, which uploads its evidence bundle. Both use Playwright's Chromium.
- **Network.** Each trial opens a fresh browser context, so the cache is empty, and throttles it with Chromium's network emulation (`Network.emulateNetworkConditions` over CDP): 20 Mbps down and up and 50 ms added to every request, including the app's HTML, its 445 KB script bundle, API calls and evidence. The desktop service fetches cloud evidence over the internet too, so each of its requests to the cloud API gets another 50 ms. That models the cloud report pessimistically: bandwidth is shaped once, latency twice. Sanity check: at 2 Mbps and 300 ms the cold load takes about 4.1 s; unthrottled it takes about 150 ms.
- **Cold load.** The cloud report opens from a shared step link to the failed step (`#cloud/runs/…/steps/…`), which boots the app, checks the run and loads the attempt's manifest, then the step's request chunk and screenshot. The local report opens the app, clicks **Runs**, then the run, so its time includes two Playwright clicks. Time runs from navigation start until the failed step is on screen: selected in the step list, its screenshot loaded, its **Expected · Saw** outcome shown and its requests listed (not **Loading requests…**). The page checks this once per animation frame and records `performance.now()`.
- **Adjacent step.** After the cold load, once no request has been in flight for 150 ms, the benchmark presses **←** five times, waiting for the network to settle after each, so every move goes to a step the report already prefetched. Time runs from the key event to the step being on screen as above.
- **Local app ready to edit.** Playwright launches Electron (`desktop/main.cjs`, as `npm run desktop` does after the build) with a new empty workspace each time (`MELLOW_WORKSPACE`), so each start also creates the example tests. Time runs from the launch call until the first test is open in the editor (the **Test name** field and **Step 1** shown), including one click once the library lists the tests. One warm-up start is discarded. Every other start compiles the TypeScript service afresh (`TSX_DISABLE_CACHE=1`), as the first start after an update would.
- p95 interpolates between the closest ranks.

### Notes

- The very first launch after `node_modules/electron/install.js` extracted the Electron binary took 2.79 s to the editor, because macOS verifies a new binary on its first run. It is still under budget. The warm-up start absorbs it in the benchmark.
- A packaged app would bundle the service instead of compiling TypeScript with tsx at start. Compiling afresh costs about 100 ms here, so the development build is a fair upper bound.

## Capture cost (`npm run bench`)

30 paired trials (+1 warm-up discarded), order alternated per pair.

| Measurement                                                       | Run 1                                   | Run 2                                   |
| ----------------------------------------------------------------- | --------------------------------------- | --------------------------------------- |
| Median execution overhead, failing journey (paired)               | 8.3% (4633 vs 4293 ms), paired p95 9.6% | 7.9% (4624 vs 4282 ms), paired p95 9.4% |
| Median overhead, passing journey                                  | 41.6% (1136 vs 800 ms)                  | 41.2% (1133 vs 804 ms)                  |
| Passing evidence uploaded (step summary on `attempts.result`)     | 2.6 KB                                  | 2.6 KB                                  |
| Failed evidence uploaded (bundle), p95 and max                    | 0.46 MB (0.48 MB on the worker)         | 0.46 MB (0.48 MB on the worker)         |
| Passing attempt in full (images + gzip run JSON, the local app)   | 458.8 KB (15 images)                    |                                         |
| Passing attempt of a diagnostic run (bundle, uploaded on request) | 475.5 KB                                |                                         |
| Worker Node RSS peak                                              | 320 MB                                  |                                         |
| Chromium RSS peak (process tree)                                  | capture on 386 MB, off 366 MB median    |                                         |
| Temp disk peak per attempt (evidence + Chromium profile)          | capture on 0.53 MB, off 0.08 MB median  |                                         |
| Load average at start / end                                       | 8.6 / 5.6                               | 6.3 / 4.4                               |

- Each attempt launches a fresh Chromium and calls `execute()` against a local Fastify server serving `/reference/`. Timing is wall-clock around `execute()`, including browser launch and close. Capture off skips screenshots and request listeners. Step frames and run snapshots are still saved.
- **Passing evidence.** A cloud worker uploads a detailed bundle only for failed, cancelled and interrupted attempts, or when a diagnostic run asks for one (`cloud/bundle.ts`). A passing attempt keeps its step summary (`summary()` in `cloud/worker.ts`), which is what the budget measures. The local app keeps all screenshots of passing runs on disk (459 KB here), which is not uploaded. The earlier result above budget (458 KB) measured those local files, not the upload. Screenshots are within every size budget, so lower resolution and changed-region encoding were not needed.
- The failing journey includes a fixed 3 s wait in the failed **Check text** step, which dilutes the overhead percentage. The passing journey runs in about 0.8 s on localhost with no network latency, so its fixed capture cost of about 11 ms per step shows as 42%. Real applications take longer per step, so the percentage would be lower. The passing journey is not the budgeted metric.
- Evidence upload time and cost per 1,000 attempts are not measured: there is no object storage or cloud pricing locally.

## Tuning

Only capture overhead was over budget after redaction (#27) and evidence caps (#29) were merged: 12.8% median (paired p95 14.6%, 10 trials). Each step screenshot took 27 to 33 ms, mostly waiting for Chromium's next frame, even through raw CDP and with any Playwright screenshot option.

- **Change:** browsers that execute runs (`launchBrowser` in `server/engine.ts` and cloud workers) start with `--run-all-compositor-stages-before-draw` (`runArgs` in `server/browser.ts`). A screenshot then waits for one complete frame: about 17 ms.
- **Result:** 7.7% (10 trials), then 8.3% (30 trials) on the failing journey; passing journey 62% to 42%.
- **Rejected:** `--disable-frame-rate-limit` made screenshots 8 ms but used 12 s of CPU in 5 s (about 2.4 cores) on a page with a CSS spinner, against 0.4 s without it. `--run-all-compositor-stages-before-draw` used 0.6 s against 0.6 s.
- **Not needed:** the report and app budgets passed without changes, with a margin of about 3× (cold load), 3× (adjacent step) and 3× (app start).
- **Next, if overhead grows:** skip the screenshot after a read-only check step when nothing on the page changed since the previous one (PLAN.md §4: reuse the previous image when unchanged).
