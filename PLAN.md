# Mellow product roadmap

This document describes the target product. See [the README](README.md) for the current implementation and its limits.

## Product goal

A tester can record a browser journey, turn it into a reusable check, run it against a chosen environment, and explain a failure without writing code or opening developer tools.

The first release targets desktop web applications in Chromium. The proposed tester app runs locally and opens a real browser for recording. The cloud app manages shared tests, environments, execution and reports. Both use the same test format and runner.

## A complete journey

A tester records adding a product to a basket. They add a check that the basket count becomes 1, name the test and publish it. In the cloud they select Staging and run the test. The count stays at 0.

The report opens at the failed check. It shows **Expected 1 · Saw 0** and links to a request that started during the previous click and ended during the check. The tester steps back to **Click Add to basket**, sees a 500 response from `POST /basket`, and shares a link to that step. After a fix, they rerun the same test version against Staging and compare the two results. Reviewing the failure never adds another item.

## 1. Tester app

| Area | What the tester can do |
| --- | --- |
| Library | Search and filter by folder, tag or last result. Create, duplicate, rename, archive and restore tests. Confirm permanent deletion separately. |
| Recorder | Start from an environment URL. Record navigation, clicks, typing and selections. Pause recording while exploring. Mask sensitive inputs and replace values with named variables. |
| Editor | Read plain-language steps, insert checks, reorder, edit, disable or delete steps, and undo changes. Highlight the targeted element in the browser. |
| Checks | Pick an element and check visibility, text, value or count. Check the URL or a request outcome. Show expected and actual values. |
| Local runner | Run a draft, pause before a step, execute one step, resume or stop. Show the last successful step and the first failure. |
| Publishing | Autosave drafts locally. Publish an immutable version with a change summary. Flag concurrent edits and let the tester save a copy or review differences. |

Prefer accessible roles and names or stable test IDs for locating elements. Warn when a target matches several elements. Offer a visual picker to repair broken steps, preview the match and require confirmation. Wait for conditions with bounded timeouts. Keep fixed delays out of generated tests.

Deleting a test removes it from future execution and suite membership. Keep historical reports under their retention policy, with a separate purge action for sensitive records. An archived test can be restored.

## 2. Cloud app

1. **Configure an environment.** Set a base URL, allowed hosts, variables, secret references and a test-data profile. Show the resolved destination before execution. Start with reachable non-production environments.
2. **Choose the scope.** Run one test, a suite or selected failures. Show the published versions, browser, environment and estimated queue position when available.
3. **Watch execution.** Show queued, running, passed, failed, cancelled and infrastructure-error states. Stream step progress. Allow cancellation and preserve evidence collected so far.
4. **Investigate.** Open the report at the first failure. Filter by request, step, error or duration. Share a permission-checked link to the exact step.
5. **Rerun.** Default to the original test version, runner version and environment configuration revision. Offer the latest version or another environment explicitly. Record changed inputs, including secret revision changes, without exposing values. Link attempts and preserve the original result.

Start with three roles. Viewers inspect reports, testers author and execute tests, and admins manage environments, access and retention. Check permissions again when starting a rerun or fetching evidence.

## 3. Failure investigation

Use a three-pane report with a step list, a browser view and a request inspector. Keep the failed step, expected result, actual result and relevant request errors visible on first load. A timeline underneath provides previous, next, play, pause, stop and speed controls. Keyboard navigation mirrors the buttons.

| Control | Behaviour |
| --- | --- |
| Previous / next | Show the recorded state at the selected step boundary. Toggle before and after. |
| Play / pause / stop | Advance through recorded states at the chosen speed, hold position or return to the start. No application requests are sent. |
| Stop live run | Cancel pending work, close the browser context, mark the attempt cancelled and retain partial evidence. Already submitted operations may complete. |
| Run to here | In the local debugger, start a fresh session and execute through the selected step. Display a warning for actions that may change data. |

**Step back is historical inspection.** A screenshot shows what the tester saw at a recorded boundary. It cannot rewind a database or recover arbitrary browser memory. Label historical review and live execution distinctly. Offer live re-execution only when the tester explicitly starts it. Do not automatically repeat a failed action that could create duplicate records.

### Requests at each stage

- Capture request ID, method, sanitised URL, resource type, start and end times, status or failure, transferred bytes when available, and redirect links. Use the browser session's monotonic clock for ordering.
- Assign each request to the step active at its start. Show it as in flight or completed in every overlapping step, with a link to its origin. Use separate setup and teardown groups. Timing alone does not establish causation.
- Group background polling and static assets by default, with counts and an option to expand. Prioritise failed and slow requests. Show pending or interrupted requests honestly when capture ends.
- Exclude bodies by default. Allow explicitly approved, size-limited and redacted text excerpts. Strip credentials, cookies and sensitive query values before persistence. Mask sensitive fields in screenshots and omit images when safe masking cannot be established.

## 4. Keep capture and playback small

Start with a measured baseline of step events, network metadata and compressed screenshots at meaningful boundaries. Reuse the previous image when unchanged. Store a new before-state when the page changed between steps. Capture a failure image before teardown if possible. This gives step-level playback with no promise of continuous video.

- Collect evidence in bounded temporary storage on the worker. Keep a compact summary and timings for passing tests. Upload the detailed bundle on failure, cancellation or an explicitly requested diagnostic run.
- Write a small index mapping step IDs to request records and image objects. Load the failed step first, prefetch adjacent steps and fetch the rest on demand. Never load a full suite to inspect one failure.
- Compress metadata in chunks and deduplicate images within an attempt. When nearing the cap, drop optional excerpts and reduce image frequency first. Reserve space for failure details. Mark missing evidence and report omitted counts.
- Keep the tester app lightweight by using an installed compatible browser where available. Offer a managed browser download separately. Display browser version differences between local and cloud runs.
- Start with 14-day detailed evidence retention and 90-day summaries, configurable by project. Expire temporary files on completion or worker recovery.

### Proposed acceptance budgets

Measure on a fixed 30-step journey with 200 requests, including a failure near the end. Run at least 30 paired trials on the same worker class with capture enabled and disabled. These are targets to validate during the prototype.

| Metric | Initial target |
| --- | --- |
| Median execution overhead from capture | At most 10% |
| Passing evidence uploaded per test | At most 100 KB for the reference journey |
| Failed evidence per test | At most 5 MB at p95, with a 10 MB hard cap |
| Failed step visible on a cold report load | Under 2 seconds at p95 on 20 Mbps and 50 ms latency |
| Move to a prefetched adjacent step | Under 100 ms at p95 |
| Local app ready to edit | Under 3 seconds on the agreed reference laptop |

Also benchmark a request-heavy page, long suite, slow network and screenshot-heavy application. Track worker memory, temporary disk, upload volume and cost per 1,000 attempts. If screenshots exceed the budget, test lower resolution and changed-region encoding before introducing more complex replay technology.

## 5. Implementation outline

- **Shared engine** — TypeScript and Playwright for browser automation. A versioned JSON test definition holds stable step IDs, actions, target descriptions, variable references, checks and timeouts. Use a constrained action set for the first release.
- **Local app** — An Electron desktop shell, shared web editor and local runner process. Store drafts locally and sync published versions through the API. Keep credentials in the operating system's credential store.
- **Cloud service** — A web dashboard and API backed by PostgreSQL for projects, versions, suites, environment revisions, runs and attempts. Use a job queue and isolated browser workers. Stream progress via server-sent events.
- **Evidence storage** — Store compressed report data and images in private object storage. Keep a small report manifest in the database. Enforce project access and use short-lived download links.
- **Execution reliability** — One fresh browser context per test, isolated worker resources across tenants, bounded concurrency per environment and a heartbeat for abandoned jobs. Mark interrupted attempts separately. Retry dispatch failures only when execution has not begun.
- **Environment safety** — Restrict worker destinations, isolate test accounts and provide resettable data fixtures. Resolve secrets at execution time. Record the application build ID when available. A rerun cannot guarantee identical external data or deployed code.

## 6. Delivery sequence

| Milestone | Deliverable | Exit check |
| --- | --- | --- |
| 1 · Prove the report | A fixed journey, instrumented runner and minimal playback viewer | Reproduce the basket failure, trace a request across steps, step backwards offline and measure capture costs. |
| 2 · Author locally | Library, recorder, editor, assertions, draft storage and local debugging | A tester creates, updates, repairs and deletes a test without code, then publishes a working version. |
| 3 · Run in the cloud | Environments, versioned suites, worker queue, cancellation and reruns | Run against two environments, cancel a run, rerun failed tests and verify original evidence remains available. |
| 4 · Pilot and harden | Integrated reports, permissions, masking, retention and performance tuning | Meet the budgets, verify project isolation and confirm seeded secrets never appear in saved evidence. |

For the pilot, give five testers an unfamiliar sample app. Ask each to author a check, repair a changed target, diagnose a seeded failure and verify the fix. Aim for at least four to complete the journey without engineering help and identify the failing request within two minutes of opening the report.

## 7. Decisions to validate before expanding

- Observe whether testers can install a desktop app. If installation is restricted, evaluate a browser extension connected to the same runner.
- Determine whether pilot environments require private network access. If so, prioritise a customer-hosted worker before the cloud pilot.
  - **Decided (2026-12-15, #17):** pilot environments sit on private networks (behind a VPN or firewall) that hosted workers cannot reach. A customer-hosted worker comes before the cloud pilot. It runs inside the customer's network, makes only outbound HTTPS calls to the cloud API with a project-scoped worker token, and never holds database or object-storage credentials. It resolves secrets from its own environment and sends only fingerprints, never the values. Evidence can still carry what the application shows or receives until redaction lands (#27). Each environment chooses hosted workers or a named customer worker pool, and hosted workers never claim a pool's jobs.
- Check whether boundary screenshots answer testers' questions. Add richer DOM inspection only if real investigations need it and privacy and size budgets still hold.
- Defer additional browsers, mobile devices, scheduled runs, CI integrations and continuous video until the core workflow meets the pilot criteria.
