# Capture-cost benchmark results

Recorded with `npm run bench` (30 paired trials) on 2026-12-15. Load average was about 4 to 6 on 12 cores during the run because other jobs shared the machine. Rerun on an idle machine before treating these as final.

Machine: Apple M3 Pro, 12 cores, 36 GB, darwin 25.6.0, Node v24.22.1, Chromium 160.0.8195.19
Trials: 30 paired (+1 warm-up discarded), order alternated per pair

| Metric                                                      | Budget                      | Measured                                                                                 | Result |
| ----------------------------------------------------------- | --------------------------- | ---------------------------------------------------------------------------------------- | ------ |
| Median execution overhead (paired, failing journey)         | ≤ 10%                       | 6.6% (4351 vs 4083 ms)                                                                   | PASS   |
| Passing evidence uploaded per test (images + gzip run JSON) | ≤ 100 KB                    | 458.3 KB median, 458.4 KB max (15 images; 491.3 KB stored)                               | FAIL   |
| Failed evidence per test, p95                               | ≤ 5 MB                      | 0.48 MB (15 images)                                                                      | PASS   |
| Failed evidence per test, max                               | ≤ 10 MB hard cap            | 0.48 MB                                                                                  | PASS   |
| Failed step visible on cold report load                     | < 2 s p95 at 20 Mbps, 50 ms | not measured: this harness measures capture, not report navigation over a shaped network | n/a    |
| Move to prefetched adjacent step                            | < 100 ms p95                | not measured: this harness does not measure report navigation latency                    | n/a    |
| Local app ready to edit                                     | < 3 s on reference laptop   | not measured: no agreed reference laptop; Electron start is outside this harness         | n/a    |

| Measurement                                              | Value                                                         |
| -------------------------------------------------------- | ------------------------------------------------------------- |
| Reference journey                                        | 30 steps, 206 requests (passing 202), fails at step 29        |
| Statuses                                                 | failing:Failed, passing:Passed                                |
| Median overhead, passing journey                         | 18.6% (1321 vs 1107 ms)                                       |
| Upload volume (images + gzip run JSON)                   | failed p95 0.45 MB, passing 458.3 KB                          |
| Passing summary only (gzip run JSON, no images)          | 4.0 KB                                                        |
| Worker Node RSS peak                                     | 313.23 MB                                                     |
| Chromium RSS peak (process tree, ps)                     | capture on 380.44 MB, off 363.38 MB median; max 389.73 MB     |
| Temp disk peak per attempt (evidence + Chromium profile) | capture on 0.54 MB, off 0.08 MB median; max 0.56 MB           |
| Evidence upload time                                     | not measured: no object storage or upload path exists locally |
| Cost per 1,000 attempts                                  | not measured: no cloud worker pricing                         |

## Notes

- Each attempt launches a fresh Chromium and calls `execute()` directly against a local Fastify server serving `/reference/`. Timing is wall-clock around `execute()`, including browser launch and close. Capture off skips screenshots and request listeners; step frames and run snapshots are still saved.
- The failing journey includes a fixed 3 s wait in the failed `Check text` step, which dilutes the overhead percentage. The passing journey shows the overhead without that wait: about 19%, over the 10% target. Capture costs about 5 to 9 ms per step here on localhost with no network latency, so real applications would show a lower percentage.
- Passing evidence fails the 100 KB budget because the current runner keeps all images for passing runs. The plan expects a compact summary for passing tests, which measures about 4 KB gzipped (the summary-only row).
- Evidence is the deduplicated JPEGs plus the raw run JSON as stored. Upload volume gzips the JSON. Chromium memory is the summed RSS of the Chromium process tree from `ps`, an upper bound because shared pages are counted more than once. Temporary disk is the peak of the attempt directory plus the Chromium `--user-data-dir`, sampled every 250 ms.
