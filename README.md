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
4. **Rerun original** executes the same test version (or draft snapshot) again with the same environment. Live runs make real requests and can change application data. Stopping cannot undo completed actions.

## Create your own test

Add a base URL under **Environments** and select it. Create a test with **Open** and use `.` for the start page, a relative path for a subpage, or `/path` for a path from the host root. Absolute URLs override the environment.

**Record steps** opens a visible Chromium window at the first Open target. Start from a fresh test for best results. Perform clicks and fill fields, then leave the last field to trigger its change event. Finish recording to append steps. Add checks manually. The recorder supports the main frame and basic clicks and fills. It skips password inputs and does not infer assertions, replay existing steps before recording, or capture every browser gesture.

Use exact visible text, a field label, a button name, `#id`, or `css=...` for targets. **Check text** checks for a substring. **Check visible** waits for the target to appear. **Check URL** waits for the destination. Use **Press** for keys such as Enter. Repair ambiguous targets in the editor.

## Drafts and published versions

Edits in the editor autosave as a draft shortly after each change. There is no Save button. A draft that fails validation, such as a step without a target, shows the reason and is not saved until it is fixed. Leaving the editor saves pending edits first.

**Publish** asks for a change summary, shows the step differences from the latest version and creates the next numbered version. Published versions never change. Editing a published test starts a new draft based on that version, shown as **Draft based on v2** in the editor. **Discard draft** in the publish dialog resets the draft to the latest version. **Published versions** under the steps lists every version with its summary and compares any of them with the draft.

| Action                          | Executes                                                                           |
| ------------------------------- | ---------------------------------------------------------------------------------- |
| **Run** in the library          | The latest published version. A test that has never been published runs its draft. |
| **Run all**, **Retry failures** | As **Run**. Retries repeat the version of the failed run.                          |
| **Run draft** in the editor     | The current draft, after saving it.                                                |
| **Rerun original**              | Exactly what the original run executed.                                            |

Each run records what it executed, shown in the run list and report as `v3`, `Draft from v2` or `Draft`. Runs from before publishing existed show their revision, such as `rev 4`.

Two windows can edit the same test, for example Electron connected to the web dashboard. When the draft changed in another window, or a newer version was published after your draft's base version, Mellow stops autosaving or publishing and opens a conflict dialog. Nothing is overwritten. The dialog shows a step-level diff of your draft against the latest version (or the draft saved elsewhere), matched by stable step ID and marking steps as added, removed, changed or moved. You can then:

- **Save as copy**: keep your draft as a separate unpublished test named "… copy" and continue editing it. The original is untouched.
- **Load latest** (draft changed elsewhere): discard your unsaved edits and load the stored draft.
- **Publish as vN** (newer version published): after reviewing the differences, publish your draft on top of the latest version. The latest version stays in the history.

Workspaces from earlier versions upgrade on start: each valid test's current definition becomes published v1 with the summary "Initial version", and existing runs of that exact revision are recorded as runs of v1. Built-in examples also start as v1.

## Run tests

**Run all** queues the tests shown in the library. **Retry failures** retries the most recent failed result per test and environment within the current filter. Live pause takes effect between steps. While paused, step once, resume or stop. Review controls operate independently of live execution.

## Organise the library

Search the library by name and filter by folder, tag and last result. Filters combine and are saved in the workspace, so they return after a restart. **Last result** is the latest passed or failed run of the latest published version on the selected environment (or of the current draft revision for a never-published test). Queued, running, cancelled and draft runs do not count, and publishing a new version resets it to **Never run**.

Each row shows the step count and publishing state: `v3`, `v3 · draft changes` or `Unpublished draft`. Each row offers these actions. Folder, tags and archive state do not create a new test revision, while renaming changes the draft. Publish to use the new name in runs.

| Action                        | Result                                                                                                                                       |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Folder and tags               | Assign one folder and comma-separated tags.                                                                                                  |
| Rename                        | Change the name.                                                                                                                             |
| Duplicate                     | Create an independent unpublished copy named "… copy" with new step IDs, the same folder and tags, and no run history or versions.           |
| Archive                       | Hide the test from the library, **Run all** and **Retry failures**. Queued runs are cancelled. Open **Archived** to restore it.              |
| Delete permanently (archived) | Type the test name to confirm. The test can no longer run or be rerun from a report, and queued runs are cancelled. Existing reports remain. |

Suites do not exist yet. Deleted tests are excluded from every future run.

## Storage and scope

- Tests are versioned JSON definitions (`schema` 1, see [src/definition.ts](src/definition.ts)) shared by the editor and runner. A stored test holds the autosaved draft and its edit revision. Published versions live in a separate insert-only `versions` table keyed by test and number, which refuses updates and replacements (see [server/publishing.ts](server/publishing.ts)). Each version is a complete definition with its number, change summary, base version and source revision, so it can sync to the cloud service later. Every step has a stable ID that survives edits and reorders, and each report frame records the ID of the step it ran. Definitions are validated when loaded, saved and run. Workspaces from earlier versions upgrade automatically on start, keeping test order, revisions and run history.
- React and TypeScript power both interfaces. Electron runs the Fastify service in a utility process. A single in-memory queue drives Playwright Chromium with a fresh browser per attempt. SQLite stores definitions, environments, run snapshots and request metadata. Interrupted runs are marked cancelled on restart.
- Report playback uses compressed, deduplicated JPEG images after actions. The image budget is 10 MiB per attempt with 1 MiB reserved for failure evidence. Up to 2,000 requests are tracked per run with method, URL, resource type, status or failure and Content-Length size. Each request belongs to the step active when it started and appears as in flight or completed in later steps it overlaps. Setup and teardown requests are grouped separately. Failed and slow (1s or more) requests sort first. Repeated polling (same method and URL three or more times in a step) and static assets are collapsed. Unfinished requests show as pending while the run is live and interrupted afterwards. Request durations run to the response headers, because Chromium does not report completion for bodies the page never reads. Request timing shows overlap across steps and does not establish causation. No video or request bodies are recorded.
- A report opens from a small per-attempt index (`/api/runs/:id/index`) with step timings, errors, image names and request counts. It loads the failed step's requests and image first, prefetches the neighbouring steps and fetches others from `/api/runs/:id/steps/:scope` when selected.
- Both successful and failed runs retain evidence until you delete their reports. Deleting a test preserves its run history. Delete a report via the bin icon in its header. Images still referenced by another saved report are retained.
- Use synthetic data and trusted destinations. Test values are stored as plain text. Screenshot masks cover common form inputs, and request URLs omit queries and fragments. Other text, URL paths, errors and images can contain sensitive information. There is no secret vault or comprehensive redaction.
- This version binds to IPv4 loopback. It has no user authentication or tenant isolation. Keep it private. For a private remote runner, run the web service on a trusted machine with Chromium installed, then forward the same port with `ssh -N -L 4173:127.0.0.1:4173 user@host`. Headed recording requires a visible desktop on the runner host. No hosted service or infrastructure is provisioned.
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
