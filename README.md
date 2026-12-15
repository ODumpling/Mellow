# Mellow

Mellow is a single-user browser testing workspace for testers. Create tests in Electron or the web dashboard, run them against a named environment, then inspect the browser image and requests for each step.

## Start

Use Node.js 24 and npm. From this repository on macOS or Linux, install dependencies and Chromium once.

```sh
npm ci
npm run browser
```

Choose one of these launch modes.

| Command                            | Result                                                                                              |
| ---------------------------------- | --------------------------------------------------------------------------------------------------- |
| `npm run desktop`                  | Open Electron with a private local service. Data lives under Electron's user data directory.        |
| `npm run dev`                      | Build and serve the dashboard at [127.0.0.1:4173](http://127.0.0.1:4173). Data lives in `.mellow/`. |
| `MELLOW_PORT=4173 npm run desktop` | Connect Electron to the running dashboard and use the same tests, queue and reports.                |

The standalone desktop and web workspaces are separate by default. Set `PORT` to change the web service port. Run `npm run build` after editing the frontend. Use `npm start` to serve an existing build.

## Try the failure inspector

1. Leave **Demo · Staging** selected. Run **Add a notebook to the basket**. This built-in shop intentionally rejects the basket request.
2. The report opens on the failed count check. Its network panel shows the slow **500 POST** basket request completing while the check waited, with a link to the click step that started it. Play, pause, stop or drag the slider to review recorded images without executing any actions.
3. Choose **Demo · Fixed** at the top and select **Run on Demo · Fixed**. The same test should now pass. Open **Runs** to compare the two attempts.
4. **Rerun original** executes a fresh test with the saved definition and environment. Live runs make real requests and can change application data. Stopping cannot undo completed actions.

## Create your own test

Add a base URL under **Environments** and select it. Create a test with **Open** and use `.` for the start page, a relative path for a subpage, or `/path` for a path from the host root. Absolute URLs override the environment.

**Record steps** opens a visible Chromium window at the first Open target. Start from a fresh test for best results. Perform clicks and fill fields, then leave the last field to trigger its change event. Finish recording to append steps. Each recorded target is the first of these that matches only the element you used: its accessible role and name, its test ID (`data-testid`), its field label or exact text, then a CSS selector. Text without letters, such as counts and prices, is skipped because it changes between runs. Add checks manually. The recorder supports the main frame and basic clicks and fills. It skips password inputs and does not infer assertions, replay existing steps before recording, or capture every browser gesture.

Element steps find their target by **Role and name** (for example button “Add to basket”), **Test ID**, **Label**, **Exact text** or **CSS selector**. **Text, label or button** is the lookup used by tests from before structured targets, matching a field label, exact text or button name. **Check text** checks for a substring. **Check visible** waits for the target to appear. **Check URL** waits for the destination. Use **Press** for keys such as Enter.

Every step waits for its condition for at most 3.5 seconds (15 seconds for **Open**), and tests contain no fixed delays. A target must match exactly one element: a step fails when its target matches nothing or several elements, and the editor flags that step from the test's latest run until its target changes.

**Run all** queues the visible tests. **Retry failures** retries the most recent failed result per test and environment within the current filter. Live pause takes effect between steps. While paused, step once, resume or stop. Review controls operate independently of live execution.

## Repair a broken step

1. Create a test with **Open** `.`, **Click** by **Role and name** button “Add to basket”, and **Check text** `#count` containing `1`. Run it on **Demo · Changed**, a variant of the shop whose button is now “Add to bag”. The click step fails because its target matches nothing.
2. Open the test. The step shows a warning with **Repair**. Repair opens a visible Chromium window on the run's environment and replays the earlier steps to reach the broken step. Replayed steps make real requests and can change application data.
3. Click the element the step should use. The click does not reach the page. The editor lists the possible targets in order of preference with their match counts, and the browser highlights every element the selected target matches. Choose another target to preview it instead.
4. **Confirm and save** stores the selected target in the step, keeping its step ID, and closes the browser. Only targets that match exactly one element can be confirmed. **Cancel** closes the browser without changing the test. Run the test on **Demo · Changed** again to see it pass.

## Storage and scope

- Tests are versioned JSON definitions (`schema` 2, see [src/definition.ts](src/definition.ts)) shared by the editor and runner. Element targets are structured, for example `{ "by": "role", "role": "button", "value": "Add to basket" }`. Every step has a stable ID that survives edits and reorders, and each report frame records the ID of the step it ran. Definitions are validated when loaded, saved and run. Workspaces from earlier versions upgrade automatically on start, keeping test order, revisions and run history. Schema 1 string targets keep their meaning: `css=…`, `#id`, `.class`, `[attr]` and `//xpath` become CSS selector targets and other text becomes a **Text, label or button** target.
- React and TypeScript power both interfaces. Electron runs the Fastify service in a utility process. A single in-memory queue drives Playwright Chromium with a fresh browser per attempt. SQLite stores definitions, environments, run snapshots and request metadata. Interrupted runs are marked cancelled on restart.
- Report playback uses compressed, deduplicated JPEG images after actions. The image budget is 10 MiB per attempt with 1 MiB reserved for failure evidence. Up to 2,000 requests are tracked per run with method, URL, resource type, status or failure and Content-Length size. Each request belongs to the step active when it started and appears as in flight or completed in later steps it overlaps. Setup and teardown requests are grouped separately. Failed and slow (1s or more) requests sort first. Repeated polling (same method and URL three or more times in a step) and static assets are collapsed. Unfinished requests show as pending while the run is live and interrupted afterwards. Request durations run to the response headers, because Chromium does not report completion for bodies the page never reads. Request timing shows overlap across steps and does not establish causation. No video or request bodies are recorded.
- A report opens from a small per-attempt index (`/api/runs/:id/index`) with step timings, errors, image names and request counts. It loads the failed step's requests and image first, prefetches the neighbouring steps and fetches others from `/api/runs/:id/steps/:scope` when selected.
- Both successful and failed runs retain evidence until you delete their reports. Deleting a test preserves run history. Delete a report via the bin icon in its header. Images still referenced by another saved report are retained.
- Use synthetic data and trusted destinations. Test values are stored as plain text. Screenshot masks cover common form inputs, and request URLs omit queries and fragments. Other text, URL paths, errors and images can contain sensitive information. There is no secret vault or comprehensive redaction.
- This version binds to IPv4 loopback. It has no user authentication or tenant isolation. Keep it private. For a private remote runner, run the web service on a trusted machine with Chromium installed, then forward the same port with `ssh -N -L 4173:127.0.0.1:4173 user@host`. Headed recording and repair require a visible desktop on the runner host. No hosted service or infrastructure is provisioned.
- See [the roadmap](PLAN.md) for future cloud services, retention controls and performance targets. Capture costs are measured by `npm run bench`; the other targets have not been benchmarked.

## Verify

```sh
npm test
npm run smoke
```

The first command type-checks, builds and exercises the UI and runner with Chromium in a temporary workspace. The smoke test opens Electron, verifies the library and executes the fixed demo through its utility process. It requires a graphical session.

## Benchmark capture cost

```sh
npm run bench               # 30 paired trials, about 6 minutes
npm run bench -- --trials 3 # quick check
```

The benchmark runs the 30-step reference journey at `/reference/staging/` (about 200 requests, fails at step 29) and its passing variant at `/reference/fixed/`, with capture on and off in alternating order. It prints median overhead, evidence size, upload volume, Chromium memory and temporary disk against the budgets in [the roadmap](PLAN.md#proposed-acceptance-budgets), and writes `bench/results/latest.json`. See [bench/RESULTS.md](bench/RESULTS.md) for a recorded run.
