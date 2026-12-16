# Mellow

Mellow is a single-user browser testing workspace for testers. Create tests in Electron or the web dashboard, run them against a named environment, then inspect the browser image and requests for each step.

## Start

Use Node.js 24 and npm. From this repository on Windows, macOS or Linux, install dependencies and Playwright's Chromium once. The app itself prefers an installed Chrome (see [Browser](#browser)); the tests, benchmark and cloud workers use Playwright's Chromium.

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

Commands in this README set environment variables the POSIX shell way, `NAME=value command`. In PowerShell on Windows, set them for the session first, for example `$env:MELLOW_PORT = 4173; npm run desktop` (remove with `Remove-Item Env:MELLOW_PORT`); in Command Prompt, `set MELLOW_PORT=4173` and then `npm run desktop`. The npm scripts themselves need no POSIX shell.

## Desktop releases

Installed builds of the desktop app update themselves from this repository's GitHub releases ([desktop/updates.cjs](desktop/updates.cjs)): they check on start and every four hours, download a newer version in the background and offer **Restart now**; declined, it installs when Mellow next quits. **Mellow > Check for Updates…** checks on demand. `npm run desktop` never updates, nor does a build started with `MELLOW_NO_UPDATES=1`.

Releases are built and published from a Mac for now (Apple silicon only; Windows comes later). Packaging is configured in [electron-builder.yml](electron-builder.yml).

| Command               | Result                                                                                                      |
| --------------------- | ----------------------------------------------------------------------------------------------------------- |
| `npm run dist:mac`    | Build `release/Mellow-<version>-arm64.dmg` and the update zip locally. Signed when a Developer ID is found. |
| `npm run release:mac` | Build, sign, notarize and publish `v<version>` as a GitHub release that installed apps update to.           |

To release, bump the version (`npm version patch`), push the commit and run `npm run release:mac` from a clean checkout ([scripts/release.mjs](scripts/release.mjs)). It tags the commit, uploads to a draft release and publishes it once every file is up; `npm run release:mac -- --draft` leaves the draft for you to publish. It needs a **Developer ID Application** certificate in the keychain, notarization credentials and a GitHub token (`GH_TOKEN`, or a `gh` login). For notarization, store an app-specific password once with `xcrun notarytool store-credentials mellow --apple-id <id> --team-id <team>` and set `APPLE_KEYCHAIN_PROFILE=mellow`, or set `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD` and `APPLE_TEAM_ID`. macOS installs updates only when they are signed by the same certificate as the running app.

## Browser

Local runs, recording, Pick element, Show in browser and Repair use the first compatible browser of ([server/browser.ts](server/browser.ts)):

1. `MELLOW_BROWSER`, a Chrome or Chromium executable path. It must exist. `MELLOW_BROWSER=managed` skips installed browsers.
2. An installed Google Chrome or Chromium in its usual location: `/Applications` and `~/Applications` on macOS, `/usr/bin` and `/snap/bin` on Linux, Program Files and Local AppData on Windows.
3. Playwright's managed Chromium, downloaded by `npm run browser`.

An installed browser counts as compatible when it launches and its major version is at most three behind the Chromium this Playwright release ships; otherwise the next one is tried. When nothing is found, the app shows **No compatible Chrome or Chromium found** with **Download Chromium**, which runs `playwright install chromium` (about 150 MB) in the background. The sidebar names the local browser and version, and each local report shows the browser that ran it, for example `Google Chrome 159.0.8154.59`. Cloud workers use the managed Chromium unless `MELLOW_BROWSER` names another, never a host's own Chrome, and record it with each attempt as `mellow/<version> chromium/<version>`. A cloud report or comparison whose attempt ran another browser version than the local one says **Browser versions differ**, in red when the major versions differ. Browsers that execute runs, local or cloud, start with `--run-all-compositor-stages-before-draw`, so each step screenshot waits for one complete frame instead of the next display refresh (about 17 ms instead of 30 ms).

## Try the failure inspector

1. Leave **Demo · Staging** selected. Run **Add a notebook to the basket**. This built-in shop intentionally rejects the basket request.
2. The report opens on the failed count check, which reads **Expected 1 · Saw 0**: the basket list should hold one line but holds none. Its network panel shows the slow **500 POST** basket request completing while the check waited, with a link to the click step that started it. Play, pause, stop, change speed or drag the slider to review recorded images without executing any actions. The keys **←** and **→** step, **Space** or **K** play or pause, **S** stops and **−** and **+** change speed.
3. Choose **Demo · Fixed** at the top and select **Run on Demo · Fixed**. The same test should now pass. Open **Runs** to compare the two attempts.
4. **Rerun original** executes the same test version (or draft snapshot) again with the same environment. Live runs make real requests and can change application data. Stopping cannot undo completed actions.

## Create your own test

Add a base URL under **Environments** and select it. Create a test with **Open** and use `.` for the start page, a relative path for a subpage, or `/path` for a path from the host root. Absolute URLs override the environment.

**Record from step N** opens a visible Chromium window on the selected environment, replays the enabled steps 1 to N there (resolving variables, like Show in browser), then records what you do next. The button under the step list records after the last step; the record button on a step (**Record from here**) records after that step. New steps are inserted after step N, and existing steps keep their IDs. The replay acts on the application, so it shows the same data-change warning as [Run to here](#debug-locally) and starts only after you confirm. If a replayed step fails, the window stays open, paused before that step, and the editor offers **Repair step N** (opens the repair picker at it) or **Record from here** (records at that point, inserting new steps before the failing one). A test that does not start with an Open step offers **Record steps** instead: it opens the environment's base URL without replaying and appends the recorded steps after a new Open `.` step. Perform clicks, fill fields and choose options in drop-downs, then leave the last field to trigger its change event. **Pause recording** to explore without capturing steps. If you end up on another page, the first step after **Resume recording** opens it. Finish recording to insert the steps. Each recorded target is the first of these that matches only the element you used: its accessible role and name, its test ID (`data-testid`), its field label or exact text, then a CSS selector. Text without letters, such as counts and prices, is skipped because it changes between runs. Add checks in the editor or with **Pick element to check**. The recorder captures basic clicks, fills and selections in the page and in its child frames, same-origin or cross-origin. A step inside a frame stores the path of frames to it, each found by the frame element's `name`, then its `title`, then a pattern its `src` contains (path only, without query), then its position among the parent's frames, for example `"frame": [{ "by": "name", "value": "payment" }]`. The editor and reports name the frame, for example **button “Pay” in frame “payment”**. A step whose frame is gone or renamed fails with **Frame “payment” not found** and offers **Repair**. The repair picker, **Pick element to check** and **Show in browser** pick and highlight elements inside frames too. The demo shop's **Checkout** page (`checkout`) embeds its card form in a frame; the **Demo · Changed** shop renames that frame. The recorder also captures:

- **Hover** before a step on something the hover revealed: a menu item shown by a CSS `:hover` rule, or content the page added or showed just after the hover (for example a menu opened from script). Hovers that open nothing you then use are not recorded; add **Hover** by hand, for example before a **Check visible** on a tooltip. A Hover step waits until its element is visible and stable, then moves the pointer onto it.
- **Upload file** when you choose one file in a file input (directly, through its label, or through a button whose click opens the chooser, in which case the upload replaces that click and targets the button). The file is kept in the step, base64, with its name, media type and size: up to 256 KB per file and 512 KB per test, so each published version carries it and cloud workers upload the same bytes. Larger files and choices of several files are not recorded. In the editor, **Choose file** replaces it. Runs and reports keep only the file's name and size, never its contents, and a rerun restores the file from the version it ran.
- **Drag** for HTML5 drag and drop within one document: the dragged element is the source and the element dropped on the destination, stored as `to`. Drags made from pointer events alone are not recorded; add **Drag** in the editor. A missing destination fails with **Drag destination: No element matches …**.

Both targets of a Drag, and the targets of Hover and Upload file, may be inside frames. The demo shop's **Gift studio** page (`studio`) has a Help menu that opens on hover, a tooltip, a card design upload and a gift box to drag items into; the **Demo · Changed** shop renames the gift box. It does not infer assertions or capture every browser gesture. Recording cannot start while the repair picker or Show in browser window is open.

Password fields, fields with password, card or one-time-code autocomplete, and fields marked `data-sensitive` or `data-private` are recorded as variable references such as `{{password}}`. Their typed values never leave the recorded page. Set each variable's value on the environment you run against.

Element steps find their target by **Role and name** (for example button “Add to basket”), **Test ID**, **Label**, **Exact text** or **CSS selector**. **Text, label or button** is the lookup used by tests from before structured targets, matching a field label, exact text or button name. **Select** chooses an option by its label or value. Use **Press** for keys such as Enter.

Every step waits for its condition for at most 3.5 seconds (15 seconds for **Open**), and tests contain no fixed delays. A target must match exactly one element: a step fails when its target matches nothing or several elements, and the editor flags that step from the test's latest run until its target changes. **Check count** is the exception.

## Checks

| Check             | Passes when                                                                                                                                         |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Check visible** | The target is visible.                                                                                                                              |
| **Check text**    | The target's text contains the value.                                                                                                               |
| **Check value**   | A field's value equals the value exactly. A select compares its selected option labels.                                                             |
| **Check count**   | The target matches exactly the expected number of elements, including 0. Its target may match any number of elements.                               |
| **Check URL**     | The page reaches the path or URL. Queries and fragments are ignored in the report.                                                                  |
| **Check request** | A request made so far in the test, with the method (or any method) and URL pattern, completed with the status, such as `200` or a class like `2xx`. |

Each check waits for its condition within the step limit, then records what it expected and what it saw on the report frame (`expected` and `actual`). A failed check shows **Expected X · Saw Y** at the top of its step in the report and under the step in the step list, for example **Expected 1 · Saw 0** for a count. Passed checks show their values too. Check request URL patterns resolve like **Open** targets: `/basket/*` from the host root, a relative path from the environment, or a full URL, where `*` matches any characters. They match the captured URL without query or fragment. A request check fails early when every matching request has already finished with another status, and reports the latest one, `pending` or `no matching request`. Values of password and other sensitive fields, and values that come from variables, are never shown: a failed **Check value** on them reads **Saw a different value**.

To add a check without typing a target, choose **Pick element to check** under the steps. A visible Chromium window opens on the selected environment and replays every step, which makes real requests. Click an element: the editor lists its possible targets with their match counts, and you choose **Check visible**, **Check text**, **Check value** or **Check count**. The expected value is prefilled from the element's text, field value or match count and can be edited. **Add check** appends the step and saves the draft. Every check except a count needs a target with exactly one match. Request and URL checks are added with **Add step**.

## Variables

Values of Fill, Select, Press and Check text steps can refer to environment variables with `{{name}}`. Names use letters, digits and `_`. Write `\{{` for a literal `{{`. Choose the braces button next to a value to turn it into a variable: the typed value moves to the selected environment unless that environment already defines the variable or is built in. Edit variables under **Environments**, one `name=value` per line. A run reads them from its environment when it starts, so a rerun uses the environment's current values. A step that refers to an unset variable fails with its name. Plain variable values are stored as plain text in the local workspace and are never saved in test definitions or run snapshots.

**Secret variables** are referred to the same way, but their values never enter the workspace. Under **Environments**, add one with **Add secret**, or choose a plain variable and **Make secret** to move its value. Once saved, a value is never shown again: the editor shows **Set** with **Replace** and **Clear** (**Not set** with **Set** when it has no value). Values typed into sensitive fields while recording become `{{name}}` references, and each new name becomes a secret variable of the recording environment, without a value until you set one. The braces button makes a name like `password` or `token` a secret variable too. Runs redact secret values as known secrets (see [Redaction](#redaction)).

- Electron keeps secret values encrypted with `safeStorage`, as it keeps cloud credentials: the key lives in the macOS Keychain (Windows DPAPI, Linux secret service), and the encrypted file is `variable-secrets.bin` in the app's data directory. Without an OS credential store, saving a secret fails rather than falling back to plain text.
- `npm run dev` has no OS credential store and keeps them in `.mellow/variable-secrets.json` (mode 600; on Windows, an ACL that grants only the current user), which the editor labels as such.
- The workspace database holds only secret names (`Env.secrets`), and overwrites deleted content (`secure_delete`), so a value moved out of a plain variable does not linger in it. Deleting an environment deletes its secret values.
- On start, plain variables named like secrets (`password`, `token`, `secret`, `api_key`, `card`, `cvv`, `pin`, `otp`…, see [src/secrets.ts](src/secrets.ts)) are offered for migration: **Make secret** moves them all to the secret store, **Keep plain text** stops asking about them.

`tests/secretVariables.test.ts` sets `password` as a secret, runs a test that types it into a plain field, and scans every workspace file, run, error and the state the editor receives for it.

## Drafts and published versions

Edits in the editor autosave as a draft shortly after each change. There is no Save button. A draft that fails validation, such as a step without a target, shows the reason and is not saved until it is fixed. Leaving the editor saves pending edits first.

**Publish** asks for a change summary, shows the step differences from the latest version and creates the next numbered version. Published versions never change. Editing a published test starts a new draft based on that version, shown as **Draft based on v2** in the editor. **Discard draft** in the publish dialog resets the draft to the latest version. **Published versions** under the steps lists every version with its summary and compares any of them with the draft.

| Action                          | Executes                                                                           |
| ------------------------------- | ---------------------------------------------------------------------------------- |
| **Run** in the library          | The latest published version. A test that has never been published runs its draft. |
| **Run all**, **Retry failures** | As **Run**. Retries repeat the version of the failed run.                          |
| **Run suite**                   | Each member's latest published version, with all its included cases.               |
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

## Debug locally

- **Breakpoints.** In the editor, select a step's number to pause before that step. **Save & debug** then runs the test and holds before each marked step. Breakpoints belong to this browser's debug session: they are kept per test in local storage, never saved in the test definition, and ignored by **Run**, **Run all** and reruns.
- **While paused.** **Step** executes exactly the next step and pauses again. **Resume** continues to the next breakpoint or the end. **Stop run** cancels without executing the held step. The report header labels this **Live execution** and names the step it is paused before. The image player underneath is always **Historical review**: it shows recorded images and never sends actions.
- **Run to here.** The arrow button on an editor step, or **Run to step N** on a finished report, starts a new run in a fresh browser session. It executes from step 1 through the chosen step, then pauses there so you can step, resume or stop. From a report it reuses that report's test snapshot and environment. Choosing the last step simply runs to the end.
- **Data-change warning.** Before Run to here executes, or [Record from step N](#create-your-own-test) replays, Mellow lists the steps that may change application data and asks you to confirm. A step may change data when it is a **Click**, **Fill**, **Select**, **Press**, **Upload file** or **Drag**, or when it sent a request other than GET, HEAD or OPTIONS in one of the test's last 10 runs (same environment first, matched by step ID). **Open**, **Hover** and check steps are treated as read-only unless an earlier run shows otherwise. The service refuses an unconfirmed Run to here or recording replay with such steps. The heuristic cannot see server-side effects of GET requests or steps that never ran before. Mellow never repeats an action on its own: re-execution only starts when you choose it.
- **Run summary.** Every report shows the **Last success**, the last step that completed before the first failure, and the **First failure**. Each links to its step, and both are marked in the step list. A step interrupted by **Stop run** does not count as a success.

## Projects

A project keeps the tests of one application apart from another's, for example **google.com** and **yahoo.com**. Each local project has its own tests and published versions, environments, suites, runs, data sets and saved library filters; the app shows one project at a time. Choose the project at the top of the sidebar, or **New project…** to name and open a new, empty one. Names are unique, ignoring case. **Settings > Project** renames the current project and deletes it once it holds no tests, environments, suites or runs; its data sets are deleted with it.

Everything made before projects existed, and the demo shop with its environments, is in **Default project**, which cannot be deleted. The chosen project is remembered across restarts. Switching waits for an open recorder, repair picker or Show in browser window to close; runs already queued keep running and their reports stay in the project they started in. Settings, the browser choice, secret values and the cloud connection are shared by all projects. A test pulled from the cloud joins the current project, unless it already belongs to another one. The routes are in [server/projects.ts](server/projects.ts).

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

Deleted tests are excluded from every future run.

### Suites

A suite is a named, ordered list of published tests in the local workspace, like a cloud suite. On the **Tests** page, the **Suites** tab lists them and **New suite** creates one; add published tests from its menu, order them with the arrows, remove them, rename or delete the suite. Each member runs its latest published version with every included data-driven case. Unpublished drafts and archived tests cannot be added.

**Run suite** queues every member on the selected environment as one suite run, in suite order, all or none: when a member cannot run (for example a case needs a missing variable), nothing is queued. The **Runs** page groups the suite run's results under one heading, such as `Suite Shop smoke · Demo · Fixed · 2 tests · 1 passed · 1 failed`, with **Cancel remaining** and **Retry failed tests**.

Archiving or deleting a test removes it from every suite, and restoring it does not add it back. Deleting a suite or a member test keeps earlier suite results. Local suites stay in the workspace; they are not pushed to the cloud.

## Edit steps

Each step reads as a plain-language sentence above its fields, for example Click button “Add to basket” or Check `#count` shows “1”. Select a step by clicking or focusing any of its fields.

- **Reorder.** Drag a step by its grip handle and drop it on another step. With the keyboard, focus the handle (**Reorder step N**) and press Up or Down, or Home or End for the first or last position. Focus stays on the moved step's handle and the new position is announced.
- **Disable.** The power button keeps a step in the test but marks it **Disabled · skipped**. Runs do not execute it: the report lists it as **Disabled · skipped** without an image, and it never counts as the last success. Breakpoints on a disabled step are ignored and Run to here does not warn about it. Run to here a disabled step pauses after skipping it. Version comparisons show **Disabled** or **Enabled**. Disabled steps are stored as `"disabled": true`; enabled steps have no such field.
- **Delete.** The bin button removes the step.
- **Undo.** Ctrl+Z (Cmd+Z on macOS) or **Undo** reverts the last edit, up to 100 levels per editor session, including renames, reorders, disables, deletes, recorded steps and confirmed repairs. Typing into one field counts as one level. Ctrl+Shift+Z, Ctrl+Y or **Redo** goes forward again. Undone content autosaves like any other edit. History resets when you open another test or reload the draft.
- **Show in browser.** Opens a visible Chromium window on the selected environment, replays the enabled steps before the selected step (resolving variables, like Repair, so replayed steps can change application data), then highlights the selected step's target with its match count. Selecting another step highlights its target on the current page without replaying. Edit the target to see the new matches straight away. A step whose target is not on the current page says so; **Replay to step N** reopens the browser at that step. While recording, selecting a step highlights its target in the recorder window instead. **Close browser** ends the session. Recording and Repair cannot start while it is open.

## Repair a broken step

1. Create a test with **Open** `.`, **Click** by **Role and name** button “Add to basket”, and **Check text** `#count` containing `1`. Run it on **Demo · Changed**, a variant of the shop whose button is now “Add to bag”. The click step fails because its target matches nothing.
2. Open the test. The step shows a warning with **Repair**. Repair opens a visible Chromium window on the run's environment and replays the earlier steps, resolving variables from that environment, to reach the broken step. Replayed steps make real requests and can change application data.
3. Click the element the step should use. The click does not reach the page. The editor lists the possible targets in order of preference with their match counts, and the browser highlights every element the selected target matches. Choose another target to preview it instead.
4. **Confirm and save** stores the selected target in the step, keeping its step ID, and closes the browser. Only targets that match exactly one element can be confirmed, or at least one for a **Check count** step. **Cancel** closes the browser without changing the test. Run the test on **Demo · Changed** again to see it pass.

## Storage and scope

- Tests are versioned JSON definitions (`schema` 3, see [src/definition.ts](src/definition.ts)) shared by the editor and runner. **Check value**, **Check count** and **Check request** are additional schema 3 step kinds: a count step's value is the expected number, and a request step's target is its URL pattern, its value the expected status and its optional `method` the HTTP method. Element targets are structured, for example `{ "by": "role", "role": "button", "value": "Add to basket" }`, and step values may contain `{{name}}` variable references. Every step has a stable ID that survives edits and reorders, and each report frame records the ID of the step it ran. Definitions are validated when loaded, saved and run. Workspaces from earlier versions upgrade automatically on start, keeping test order, revisions and run history. Schema 1 added stable step IDs. Schema 2 made values templates, so existing `{{` in values becomes the literal `\{{`. Schema 3 replaced string targets with structured ones that keep their meaning: `css=…`, `#id`, `.class`, `[attr]` and `//xpath` become CSS selector targets and other text becomes a **Text, label or button** target. Schema 4 requires case-aware readers. Schema 5 lets element targets name the frames they are in (`frame`, see [Create your own test](#create-your-own-test)); existing tests upgrade unchanged, and older runners refuse schema 5 tests rather than look for those elements in the main frame. Schema 6 adds **Hover**, **Upload file** (with a `file`: `name`, optional media `type`, `size` and base64 `data`) and **Drag** (with a destination target `to`) steps, whose `value` is empty; existing tests upgrade unchanged, older services refuse schema 6 tests instead of skipping steps they cannot run, and the cloud still accepts schema 4 and 5 uploads. A stored test holds the autosaved draft and its edit revision. Published versions live in a separate insert-only `versions` table keyed by test and number, which refuses updates and replacements (see [server/publishing.ts](server/publishing.ts)). Each version is a complete definition with its number, change summary, base version and source revision, so it can sync to the cloud service later.
- React and TypeScript power both interfaces. Electron runs the Fastify service in a utility process. A single in-memory queue drives Chrome or Chromium (see [Browser](#browser)) with a fresh browser per attempt. SQLite stores definitions, environments, run snapshots and request metadata. Interrupted runs are marked cancelled on restart.
- Report playback uses compressed, deduplicated JPEG images after actions. Up to 2,000 requests are tracked per run with method, URL, resource type, status or failure and Content-Length size. Each request belongs to the step active when it started and appears as in flight or completed in later steps it overlaps. Setup and teardown requests are grouped separately. Failed and slow (1s or more) requests sort first. Background polling (a GET or HEAD to the same URL three or more times in the attempt, classified when evidence is served or bundled, so a poll that fires once per step collapses in every step) and static assets are collapsed. Repeated POSTs and other submissions are never treated as polling. Unfinished requests show as pending while the run is live and interrupted afterwards. Request durations run to the response headers, because Chromium does not report completion for bodies the page never reads. Request timing shows overlap across steps and does not establish causation. No video, headers, cookies or request bodies are recorded (see [Redaction](#redaction)).
- **Evidence cap.** An attempt's evidence (screenshots, request records and body excerpts) has a hard cap of 10 MB (10 MiB, [src/evidence.ts](src/evidence.ts)), kept by the runner as it captures ([server/engine.ts](server/engine.ts)). 1 MiB is reserved for the failure. As the rest fills, optional evidence goes first: approved body excerpts stop at 80% of it, then screenshots after passing steps are taken every other step from 90%, then none. Request records may use half the reserve. The failed step's screenshot may use all of it, retried at a lower quality if needed, so the failure screenshot and the failed step's expected, actual and error values are always kept. The run counts what it left out (`dropped`), and each frame marks its own gaps (`imageOmitted`, `excerptsOmitted`, `requestsOmitted`). The report counts left-out evidence in a note above the panes and marks each affected step (**Screenshot left out**, **Requests left out**, **Excerpts left out**), and marks screenshots withheld for safety (see [Redaction](#redaction)) separately as **Screenshot withheld**. `tests/evidencecap.test.ts` fills the real cap with a 46-step journey of 300 KB screenshots and approved excerpts.
- The report has three panes: the step list, the browser view with its playback timeline, and the request inspector. On first load it shows the failed step selected, its **Expected · Saw** values and that step's failed requests first. Filters above the panes narrow requests by text (method, URL, status, type or failure), steps by name, both to errors only and both to a minimum duration. The browser view is labelled **Historical review**: it shows recorded images and never sends actions. A run still executing is labelled **Live execution** in the header. Every timeline control has a key, listed under the player: **←** previous, **→** next, **Space** or **K** play or pause, **S** stop, **−** slower and **+** faster. The report takes focus when it opens, so the keys work at once. The local and cloud reports share these panes ([src/ReportView.tsx](src/ReportView.tsx)).
- A report opens from a small per-attempt index (`/api/runs/:id/index`) with step timings, errors, image names and request counts. It loads the failed step's requests and image first, prefetches the neighbouring steps and fetches others from `/api/runs/:id/steps/:scope` when selected.
- Both successful and failed runs retain evidence until you delete their reports; the local workspace has no retention policy, because it holds one tester's own runs on their machine. Deleting a test preserves its run history. Delete a report via the bin icon in its header. Images still referenced by another saved report are retained.
- Use synthetic data and trusted destinations. Test values other than variable references, and plain variable values, are stored as plain text; use secret variables for credentials (see [Variables](#variables)). Evidence is redacted before it is saved (see [Redaction](#redaction)), but only secrets Mellow knows about: text the application shows that is sensitive for other reasons stays in errors, check values and screenshots.
- This local web service binds to IPv4 loopback. It has no user authentication or tenant isolation of its own (the cloud API authenticates users, see [Users, roles and access](#users-roles-and-access)). Keep it private. For a private remote runner, run the web service on a trusted machine with Chromium installed, then forward the same port with `ssh -N -L 4173:127.0.0.1:4173 user@host`. Headed recording and repair require a visible desktop on the runner host. The cloud API (see [Cloud](#cloud)) syncs published versions and runs them on queued browser workers. No hosted service or infrastructure is provisioned.
- See [the roadmap](PLAN.md) for future cloud services and performance targets. Every performance budget is benchmarked (see [Benchmarks](#benchmarks)).

## Cloud

The cloud API stores projects, tests, published versions and suites in PostgreSQL. Drafts stay in the local workspace; only published versions sync.

```sh
npm run cloud                      # serve the API at http://127.0.0.1:4180
npm run cloud -- token "My team" ada@example.com   # create a project and its first admin
```

| Variable                | Default               | Purpose                                                            |
| ----------------------- | --------------------- | ------------------------------------------------------------------ |
| `DATABASE_URL`          | none                  | PostgreSQL connection string. Without it, embedded PGlite is used. |
| `MELLOW_CLOUD_DATA`     | `.mellow-cloud`       | PGlite data directory when `DATABASE_URL` is not set.              |
| `CLOUD_PORT`            | `4180`                | API port.                                                          |
| `CLOUD_HOST`            | `127.0.0.1`           | API bind address.                                                  |
| `CLOUD_WORKERS`         | `1`                   | In-process browser workers. `0` disables them.                     |
| `CLOUD_ENV_CONCURRENCY` | `2`                   | Running attempts allowed at once per project environment.          |
| `CLOUD_LEASE_MS`        | `30000`               | Worker lease. A worker that misses heartbeats this long is gone.   |
| `MELLOW_WORKER_TMP`     | `<tmp>/mellow-worker` | Root for per-attempt temporary evidence.                           |
| `CLOUD_STORAGE_DIR`     | `.mellow-evidence`    | Private evidence directory when `CLOUD_S3_BUCKET` is not set.      |
| `CLOUD_SIGNING_KEY`     | random per process    | HMAC key (16+ characters) of evidence links in that directory.     |
| `CLOUD_INTEGRATION_KEY` | generated (PGlite)    | Key encrypting integration secrets; use 16+ characters (below).    |
| `CLOUD_PUBLIC_URL`      | request host          | API origin used in evidence links.                                 |
| `CLOUD_S3_BUCKET`       | none                  | Store evidence in this S3 bucket (see below).                      |
| `CLOUD_EVIDENCE_DAYS`   | `14`                  | Default days detailed evidence is kept. `0` keeps it.              |
| `CLOUD_SUMMARY_DAYS`    | `90`                  | Default days runs and their summaries are kept. `0` keeps them.    |

GitHub and Azure DevOps integration tokens and webhook secrets are stored encrypted (AES-256-GCM) with `CLOUD_INTEGRATION_KEY`, else `CLOUD_SIGNING_KEY`. With neither, `npm run cloud` generates a random key once and keeps it, mode 0600, in `CLOUD_INTEGRATION_KEY_FILE` (default `<MELLOW_CLOUD_DATA>.integration-key`, next to the PGlite directory, so a copy of the database alone cannot decrypt them). With `DATABASE_URL` no file is generated unless `CLOUD_INTEGRATION_KEY_FILE` is set; set the same `CLOUD_INTEGRATION_KEY` on every API process. Without any key the cloud starts, but creating integrations, setting tokens and rotating webhook secrets fail with 503. To rotate, set the new `CLOUD_INTEGRATION_KEY` and list the old one in `CLOUD_INTEGRATION_KEY_PREVIOUS` (comma-separated): on start, secrets that only an old key (or `CLOUD_SIGNING_KEY`) decrypts are re-encrypted with the new one, after which the old key can be removed. With several API processes on one database, stop them all and start them with the new key; one still on the old key cannot read the moved secrets. Secrets written by earlier versions with the old built-in key are re-encrypted the same way. Secrets no known key decrypts are counted in a warning; set those tokens and rotate those webhook secrets again.

The first start with an empty database creates **Default project** and prints an API token of its admin once. `npm run cloud -- token "My team" ada@example.com` creates a project whose first admin is that user and prints their API token, and for a new user a generated password, once; without an email the admin can use the token only.

### Users, roles and access

Users sign in with email and password; each project member has one role, and each role includes the ones before it:

| Role       | Can                                                                                                 |
| ---------- | --------------------------------------------------------------------------------------------------- |
| **viewer** | Read tests, suites, environments, runs, comparisons and reports, fetch evidence, preview a run.     |
| **tester** | Also publish versions, edit suites, start, rerun and cancel runs.                                   |
| **admin**  | Also create, edit and delete environments, manage worker tokens, members and retention, purge runs. |

The API enforces these on every request, whatever the app shows: anything else gets 403. API tokens belong to a member, are sent as `Authorization: Bearer <token>` and stored only as SHA-256 hashes; passwords only as salted scrypt hashes. Each request reads the token's user and their current role from the database, so a changed role applies to the next request, and a removed member's tokens are deleted. Starting a rerun (or failures again) and fetching evidence read the role once more right before queueing or signing links. `GET /health` and `POST /v1/sign-in` need no token; everything else under `/v1` does. Tokens created before users existed act for an admin **Project owner** after migrating.

| Endpoint                     | Role  | Purpose                                                                                                                                                                 |
| ---------------------------- | ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /v1/sign-in`           | none  | `{ "email", "password", "project"? }`. Returns a new `token` with `user`, `project` and `role`. 401 for a wrong email or password; 409 lists `projects` to choose from. |
| `GET /v1/me`                 | any   | The token's user, project and role.                                                                                                                                     |
| `POST /v1/sign-out`          | any   | Revoke this token.                                                                                                                                                      |
| `POST /v1/me/password`       | any   | `{ "current", "password" }` (12+ characters).                                                                                                                           |
| `GET /v1/members`            | admin | The project's members and roles.                                                                                                                                        |
| `POST /v1/members`           | admin | `{ "email", "role", "name"? }`. Adds a member or changes their role. A new user is created and their generated `password` returned once (201).                          |
| `PUT /v1/members/:userId`    | admin | `{ "role" }`.                                                                                                                                                           |
| `DELETE /v1/members/:userId` | admin | Remove the member; their tokens for the project stop working. A project always keeps one admin (409).                                                                   |

Cloud routes declare the least role they need with `{ preHandler: allow('tester') }`, which checks the role read for the request; `requireRole(db, user, project, role)` ([cloud/auth.ts](cloud/auth.ts)) reads it from the database for any other check, returns it, and throws 404 for a non-member and 403 for a lower role.

Open **Cloud** in the app, enter the API URL, your email and password, and choose **Sign in** (a user of several projects then chooses one), or choose **Use an API token** to paste one. The token is checked against the API before it is kept, and the page shows your role. **Disconnect** signs a signed-in session out in the cloud. Electron keeps it encrypted with `safeStorage`, whose key lives in the macOS Keychain (Windows DPAPI, Linux secret service). `npm run dev` has no OS credential store and keeps it in `.mellow/cloud-credentials.json` (mode 600; on Windows, an ACL that grants only the current user), which the Cloud page labels as such. While connected, **Publish** also uploads the new version and reports whether the upload succeeded. Publishing never fails because of the cloud: **Retry upload** sends every local version of the test again. The Cloud page lists each cloud test's versions and **Pull** adds one to the workspace. A pulled newest version replaces the draft only when the draft has no unpublished changes; otherwise publishing that draft reports that a newer version exists. Version numbers are immutable on both sides: a different version under an existing number is refused, never overwritten.

### Project isolation

A project is the tenant boundary. An API token acts for one project only, even when its user belongs to several, and every query filters by that project:

- Anything of another project (tests and versions, suites, environments and revisions, runs, their events stream, attempts, comparisons, evidence, members, worker tokens and purges) is not found (404), so its IDs are never confirmed; lists show only the token's project. Starting or previewing a run from another project's test, suite, environment or run is not found either, and a suite cannot include another project's test. Test IDs, environment names and worker pool names are per project: two projects may both have a test `checkout` or a pool `onprem` without seeing each other's.
- Evidence objects are stored under `projects/<project>/runs/<run>/attempts/<attempt>/`, and a signed link covers that full key: changing the project, run, attempt or object in a link makes it invalid (403).
- A worker token belongs to one project and pool. It claims only that pool's jobs, and reaches (heartbeat, progress, evidence upload, finish…) only attempts it claimed there; anything else is not found. Worker tokens and API tokens are not interchangeable (401).

[tests/isolation.test.ts](tests/isolation.test.ts) checks all of this on every route: it lists the routes the API registers ([`routesOf`](cloud/app.ts)) and fails when a route has no cross-project check, so a new route needs one.

### Cloud environments

On the **Cloud** page, **New environment** sets a base URL, allowed hosts (`api.example.com`, `*.cdn.example.com`), plain variables, secret references and a test-data profile (a name plus optional JSON). Every save that changes something writes an immutable revision; **Destination and history** lists the revisions and shows where a run of each would go before it starts. Deleting hides an environment but keeps its revisions for reruns.

Secrets are stored as references, never values: `password=env:STAGING_PASSWORD` means the worker reads `MELLOW_SECRET_<PROJECT>__STAGING_PASSWORD` from its own environment when the run executes, where `<PROJECT>` is the project ID without dashes, uppercased (`projectSecretVar` in [cloud/secrets.ts](cloud/secrets.ts)). A project can reach only its own prefixed variables, never the worker's settings such as `DATABASE_URL` or another project's secrets. Anything that is not a `provider:key` reference is refused. Workers record an HMAC fingerprint of each resolved secret (keyed by `MELLOW_FINGERPRINT_KEY`, 16+ characters, the same on every worker) so a rerun can tell that a secret changed without seeing it. Without the key, every run against an environment with a secret reference ends as **Infrastructure error**, and workers log a warning when they start. `npm run cloud` therefore gives its in-process workers a random key when `MELLOW_FINGERPRINT_KEY` is not set, generated once and kept in `<MELLOW_CLOUD_DATA>.fingerprint-key` (`.mellow-cloud.fingerprint-key` by default, mode 600, never in the database). `npm run cloud:worker` and `npm run worker:remote` never generate one: set the same key on every worker that should compare fingerprints, the in-process ones included. Workers block every request, navigation and WebSocket to hosts outside the base URL's host and the allow list: browser routing reports blocked URLs, and a per-attempt egress proxy on 127.0.0.1 (`egressProxy`), through which the attempt's browser context sends every connection, loopback included, refuses the rest, redirect hops too.

| Endpoint                                         | Purpose                                                |
| ------------------------------------------------ | ------------------------------------------------------ |
| `GET/POST /v1/environments`                      | List current revisions; create (revision 1).           |
| `GET/PUT/DELETE /v1/environments/:id`            | Read; replace as a new revision; delete.               |
| `GET /v1/environments/:id/revisions`             | Every revision, newest first.                          |
| `GET /v1/environments/:id/resolved?revision=<n>` | Destination preview: hosts, variable and secret names. |

Workers use `loadRevision` ([cloud/environments.ts](cloud/environments.ts)), `resolveSecrets` with a pluggable `SecretProvider` ([cloud/secrets.ts](cloud/secrets.ts)) and `guardHosts` ([cloud/hostguard.ts](cloud/hostguard.ts)). The API never imports the secret resolver.

### Worker pools and worker tokens

Environments on a private network run on a **customer worker pool** instead of the hosted workers. An environment's **Worker pool** field (`workerPool` in the API: lowercase letters, digits and dashes; empty or `null` for hosted workers) is part of its revision, so changing it writes a new revision. Runs, attempts and jobs record the pool when they are queued: a rerun pinned to the original revision keeps that revision's pool, and a rerun against another revision lists a changed pool among its changed inputs (`Workers: Pool onprem → Hosted workers`). The run preview and every run show `workerPool`; the app shows **Hosted workers** or **Pool onprem**. Hosted workers claim only jobs without a pool, and a pool's workers claim only that project's jobs for that pool (`queue.claim(worker, runner, { project, pool })`, or `startWorker({ pool })`); per-environment concurrency limits apply to both. Jobs of a pool wait until one of its workers claims them. Run a pool's workers with `npm run worker:remote` (see below).

A pool's workers authenticate with **worker tokens**, kept apart from project API tokens: each is scoped to one project and one pool, stored only as a SHA-256 hash and shown once when created. A worker token is refused by the project API, and a project API token is not a worker token. `authenticateWorker` ([cloud/workertokens.ts](cloud/workertokens.ts)) returns a token's `{ project, pool }`, or nothing once it is revoked. Project admins manage them:

| Endpoint                       | Purpose                                                                            |
| ------------------------------ | ---------------------------------------------------------------------------------- |
| `POST /v1/worker-tokens`       | `{ "pool": "onprem", "name": "Office" }`. Returns the token with its value, once.  |
| `GET /v1/worker-tokens`        | The project's worker tokens with pool, prefix, last use and revocation; no values. |
| `DELETE /v1/worker-tokens/:id` | Revoke. Workers using it can no longer authenticate.                               |

### Customer-hosted worker

A customer-hosted worker runs inside your network, next to the environments it tests, and reaches the cloud only through outbound HTTPS. It has no database or storage credentials: it claims, reports and uploads evidence through the worker API with a worker token, and runs only that token's project and pool.

1. Create a worker token for the pool with an admin's API token: `POST /v1/worker-tokens` with `{ "pool": "onprem", "name": "Office" }`. Keep the returned `token`; it is shown once.
2. Set the pool on each environment the worker should run: **Worker pool** `onprem` on the **Cloud** page, or `"workerPool": "onprem"` in the API. Runs against it now wait for that pool's workers; hosted workers never take them.
3. Start the worker on a host that can reach those environments:

```sh
MELLOW_API_URL=https://mellow.example.com MELLOW_WORKER_TOKEN=mlwk_… \
MELLOW_FINGERPRINT_KEY=… MELLOW_SECRET_<PROJECT>__STAGING_PASSWORD=… \
npm run worker:remote
```

In PowerShell:

```powershell
$env:MELLOW_API_URL = 'https://mellow.example.com'; $env:MELLOW_WORKER_TOKEN = 'mlwk_…'
$env:MELLOW_FINGERPRINT_KEY = '…'; $env:MELLOW_SECRET_<PROJECT>__STAGING_PASSWORD = '…'
npm run worker:remote
```

| Variable                          | Default               | Purpose                                                                     |
| --------------------------------- | --------------------- | --------------------------------------------------------------------------- |
| `MELLOW_API_URL`                  | required              | Cloud API origin. `https://`; `http://` only to `localhost` or `127.0.0.1`. |
| `MELLOW_WORKER_TOKEN`             | required              | Worker token of the pool (`mlwk_…`).                                        |
| `CLOUD_WORKERS`                   | `1`                   | Workers in this process, each with its own Chromium.                        |
| `MELLOW_WORKER_TMP`               | `<tmp>/mellow-worker` | Root for per-attempt temporary evidence.                                    |
| `MELLOW_FINGERPRINT_KEY`          | none                  | HMAC key (16+ characters) of secret fingerprints. Needed for secrets.       |
| `MELLOW_SECRET_<PROJECT>__<NAME>` | none                  | Value of the secret reference `env:<NAME>` (see Cloud environments).        |

The worker learns the lease and the evidence cap from the API at start and exits if the token is refused. It needs outbound HTTPS to `MELLOW_API_URL` and access to the hosts its tests target (each environment's base URL and allowed hosts); it accepts no inbound connections. Evidence objects are uploaded to the API, which writes them to the cloud's store, so the worker needs no route to S3.

How it is secured:

- **Tokens.** Worker routes (`/v1/worker/…`, [cloud/routes/worker.ts](cloud/routes/worker.ts)) accept only worker tokens, and project routes refuse them. Every request checks the token, so a revoked token is refused on its next request.
- **Scope.** The pool comes from the token, never the request. Every attempt operation looks the attempt up by ID and checks the token's project and pool and the worker that claimed it (`Mellow-Worker` header); anything else is not found. The pool is the trust boundary: `Mellow-Worker` names a worker but is not a credential, so anyone holding the pool's token can act for any of its workers. The test version and environment revision come from the attempt, not the request, and evidence is written under the attempt's own prefix with object names and SHA-256 hashes checked and the cap enforced on the server (`CLOUD_EVIDENCE_MAX_BYTES`).
- **Secrets.** The API returns the environment revision with secret references unresolved. The worker resolves them from its own environment, and only HMAC fingerprints are sent back. The worker never sends a resolved value: it redacts resolved secrets from step results, errors, captured requests and screenshots before reporting them (see [Redaction](#redaction)). The egress guard and per-attempt proxy apply as on hosted workers. Use the same `MELLOW_FINGERPRINT_KEY` as other workers of the project if reruns should compare fingerprints across them.
- **Leases.** The cloud reaps expired leases itself, every few seconds even with `CLOUD_WORKERS=0`. A worker that loses its network is interrupted after the lease, and its job dispatched again if no step started. Requests time out and transient failures are retried, so a brief outage neither finishes nor interrupts an attempt. Cancel requests arrive with the heartbeat (every 2 s at most), with no `LISTEN` connection.

| Endpoint (worker token)                                | Purpose                                                                      |
| ------------------------------------------------------ | ---------------------------------------------------------------------------- |
| `GET /v1/worker`                                       | The token's project and pool, the lease and the evidence cap.                |
| `POST /v1/worker/claim`                                | `{ "runner" }`. Claim the pool's next job, or `{ "job": null }`.             |
| `POST /v1/worker/attempts/:id/heartbeat`               | Extend the lease. `{ held, cancelRequested }`.                               |
| `POST /v1/worker/attempts/:id/step-started`            | Record that execution began. `{ started }`; false means do not run it.       |
| `POST /v1/worker/attempts/:id/{progress,fingerprints}` | Live step progress; secret fingerprints.                                     |
| `POST /v1/worker/attempts/:id/{finish,interrupt}`      | Report the outcome, or give the job up.                                      |
| `GET /v1/worker/attempts/:id/{test,revision,cancel}`   | Pinned test version; pinned environment revision (references only); cancel.  |
| `PUT /v1/worker/attempts/:id/evidence`                 | The bundle built by the worker: index plus base64 objects.                   |
| `POST /v1/worker/states`                               | `{ attemptIds }`: states of the pool's attempts among them (temp-dir sweep). |

### Cloud runs

```sh
curl -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"testId":"<test id>","target":{"baseUrl":"https://staging.example.com/"}}' \
  http://127.0.0.1:4180/v1/runs            # queue the latest published version
curl -H "Authorization: Bearer $TOKEN" http://127.0.0.1:4180/v1/runs/<run id>
```

A run covers one test, a suite or failures selected from an earlier run. It has one **item** per test execution, each with its own attempts. `POST /v1/runs` takes exactly one of `testId` (optional `version`, default latest), `suiteId` (each member at its pinned or latest version, resolved at start) or `failures: { runId, itemIds? }` (that run's failed, infrastructure-error and interrupted items at the versions they ran; new items link to them through `sourceItemId`). The destination is a cloud `environment` `{ id, revision? }` or an ad-hoc `target` with `baseUrl`, optional `variables` and `allowedHosts` (the base URL's host is always allowed; nothing else when omitted); selected failures default to the earlier run's destination. A run against an environment pins its revision (default: the current one) when it is queued; the worker loads that revision, resolves its secret references and blocks hosts outside its allow list when the attempt executes. Variable values are never returned.

| Endpoint                  | Purpose                                                                                                      |
| ------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `POST /v1/runs/preview`   | Same body as starting. Tests and versions, browser, resolved destination and queue position; queues nothing. |
| `POST /v1/runs`           | Start. Returns the run.                                                                                      |
| `GET /v1/runs?limit=25`   | Recent runs with item counts per status.                                                                     |
| `GET /v1/runs/:id`        | The run, its items (status, steps, live progress, queue position) and every attempt.                         |
| `GET /v1/runs/:id/events` | Server-sent events until the run is final: `run` (snapshot), `state`, `progress`, `end`.                     |

An item's status is its latest attempt's state; a run is `queued` until something starts, `running` while any item is unfinished, then `cancelled`, `failed`, `infrastructure_error` or `interrupted` if any item ended so (in that order), else `passed`. The browser shown in a preview is the one this project's workers last reported. The queue position counts queued attempts of the same project and environment ahead.

Every attempt change fires a Postgres `NOTIFY mellow_runs` (a trigger, so standalone workers on PostgreSQL are seen too); each API process holds one `LISTEN` and every event stream reloads the run from the database on a notification, and polls every 2 s in case one is missed ([cloud/events.ts](cloud/events.ts)). Workers write step progress to the attempt as they go. The **Cloud** page has **Start a cloud run** (scope, environment, live preview, **Start run**), the live run with a state badge and step bar per test, **Cancel run** (and **Cancel** per test), **Run failures again**, a **Report** per finished attempt, and recent runs. The app proxies the stream at `/api/cloud/runs/:id/events` without buffering; the token stays in the desktop service.

```sh
curl -N -H "Authorization: Bearer $TOKEN" http://127.0.0.1:4180/v1/runs/<run id>/events
```

`POST /v1/runs/:id/cancel` ([cloud/cancel.ts](cloud/cancel.ts)), optionally with `{ "itemIds": [...] }`, returns `{ cancelled, stopping, run }`. It cancels queued attempts at once: their jobs are deleted, so no worker starts them. A running attempt is marked `cancel_requested_at`; its worker notices through the run notification, at the next step boundary or at its heartbeat, stops before the next step, closes the browser context (aborting the step in progress, which is marked interrupted), uploads the evidence collected so far and finishes the attempt `cancelled`. An attempt whose worker vanishes or shuts down after a cancel request also ends `cancelled` and is never retried. Cancelling a finished run changes nothing. Anything the browser already sent to the application, such as a submitted form or a request in flight, may still complete there; the app says so next to **Cancel run**.

The attempt **Report** ([src/CloudReport.tsx](src/CloudReport.tsx)) uses the same three panes, filters and timeline keys as the local report. It opens at the failed or interrupted step and loads its screenshot and requests first, its neighbours next and other steps when selected. It marks steps a cancel or failure kept from running as not run, counts evidence left out under the size cap (by the runner and by the bundle) and marks each step missing evidence, like the local report. Passing attempts show their step summary only.

**Share step** gives a link to the selected step, `<app>/#cloud/runs/<run>/attempts/<attempt>/steps/<step id>`, using the step's stable ID. Opened in the app (or pasted into **Open a shared step link** on the Cloud page, for Electron), it opens that report at that step. The app loads the run and evidence with the opener's own token, so only members of the run's project see it; anyone else is told they cannot open it, and a signed-out app asks to sign in first.

The queue lives in PostgreSQL ([cloud/queue.ts](cloud/queue.ts)); there is no separate broker. Workers ([cloud/worker.ts](cloud/worker.ts)) claim jobs with `FOR UPDATE SKIP LOCKED`, at most `CLOUD_ENV_CONCURRENCY` running per project environment (or per target origin without an environment), and heartbeat a lease while executing. Each worker keeps one Chromium and gives every attempt a fresh browser context and its own temporary directory, both removed when the attempt ends. Attempt states are `queued`, `running`, `passed`, `failed`, `cancelled`, `infrastructure_error` and `interrupted` ([cloud/attempts.ts](cloud/attempts.ts)). When a lease expires the attempt becomes `interrupted`; a new attempt is queued only if no step had started (at most three dispatch tries), so a test that may have changed data is never repeated automatically. Workers delete temporary directories of attempts their database knows and that are no longer running, on start, after interrupting attempts and every minute while idle. Directories of attempts the database does not know are kept for 24 hours, so cloud instances that share `MELLOW_WORKER_TMP` with separate databases never delete each other's. `npm run cloud:worker` runs workers as their own process against `DATABASE_URL` (PGlite data cannot be shared between processes) and the same evidence store. Workers reach the queue, database and evidence store only through a backend interface ([cloud/workerbackend.ts](cloud/workerbackend.ts)); the database-backed one is [cloud/dbbackend.ts](cloud/dbbackend.ts) and the HTTPS one of customer-hosted workers [cloud/remotebackend.ts](cloud/remotebackend.ts). The API also reaps expired leases itself, so jobs of remote workers are reaped with `CLOUD_WORKERS=0`. Workers build evidence bundles and resolve secrets themselves.

### Cloud reruns and comparison

`POST /v1/runs` with `rerun: { runId, itemIds?, version? }` runs tests of a finished run again (default: all of them), pinned to their original inputs: each test at the version it ran, the original environment revision (or ad-hoc target) and, as the requested runner, the runner the original attempt used. `version: "latest"` and an explicit `environment` or `target` are the opt-outs. Each new item links to the item and attempt it re-runs (`sourceItemId`, `sourceAttemptId`); the original run, its attempts and their evidence are never changed, and the rerun gets its own attempts and bundles. Workers run their own runner, so a different runner shows up as a changed input rather than being faked; the preview lists it first when this project's workers last reported a runner other than the original's.

Each rerun item lists its **changed inputs** against the attempt it re-runs: test version, runner, environment and revision, worker pool, base URL, allowed hosts, approved response excerpts, and variables, secret references and secrets by name only (`added`, `removed`, `changed`). Workers keep each resolved secret's HMAC fingerprint on the attempt (never a value; never returned), so a rotated secret shows as `Secret password changed`. The preview lists the same changes before anything is queued; secrets are compared once the rerun executes.

| Endpoint                                  | Purpose                                                                                                                             |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `GET /v1/compare?a=<attempt>&b=<attempt>` | Both attempts' inputs, changed inputs from a to b and per-step outcomes aligned by step ID. Another project's attempt is not found. |
| `GET /v1/compare/attempts?testId=<test>`  | Recent attempts of a test in this project, newest first, to choose two from.                                                        |

On the **Cloud** page a finished run has **Rerun** (and **Rerun this test** per item in multi-test runs) with **Use latest version** and **Use another environment**; rerun items show their changed inputs and **Compare with original**, and any finished item has **Compare** with two attempt pickers. The app proxies both endpoints at `/api/cloud/compare…`.

### Cloud evidence

A failed, cancelled, interrupted or `infrastructure_error` attempt uploads a detailed bundle before its outcome is recorded; so does every attempt of a run started with `"diagnostic": true`. A passing attempt keeps only the per-step summary and timings on the attempt. A bundle holds one gzipped JSON chunk of request records per step (`steps/<n>.json.gz`, plus `setup` and `teardown`) and the step screenshots, stored once per SHA-256 (`images/<sha>.jpg`), under `projects/<project>/runs/<run>/attempts/<attempt>/`. Its manifest (objects, sizes, hashes, steps) and an index mapping each step to its objects live in PostgreSQL ([cloud/evidence.ts](cloud/evidence.ts)). Bundles are capped at 10 MB (`CLOUD_EVIDENCE_MAX_BYTES`) and never exceed it. Over the cap, body excerpts are removed from other steps' request records first (counted under `omitted.excerpts`); then the failed step's requests and screenshot are kept, then other steps' requests and screenshots nearest the failure; the rest is left out and counted under `omitted`. The runner already keeps the attempt under the default cap, so there the failed step's evidence always fits; a smaller configured cap removes the failed step's excerpts too and then whatever of its evidence does not fit.

```sh
curl -H "Authorization: Bearer $TOKEN" http://127.0.0.1:4180/v1/runs/<run>/attempts/<attempt>/evidence
curl -L -H "Authorization: Bearer $TOKEN" \
  http://127.0.0.1:4180/v1/runs/<run>/attempts/<attempt>/evidence/images/<sha>.jpg -o step.jpg
```

The first returns the index, totals, omitted counts and a link per object that works for five minutes without a token; another project's attempt is not found. The second redirects to such a link. Expired or altered links get 403. By default objects live in the private directory `CLOUD_STORAGE_DIR`, which is never served directly; links go through the API's `/evidence/…` route and are signed with `CLOUD_SIGNING_KEY`. With `CLOUD_S3_BUCKET` (plus `CLOUD_S3_REGION`, optional `CLOUD_S3_ENDPOINT` for S3-compatible services, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`) objects go to S3 and links are presigned S3 URLs; this driver ([cloud/storage.ts](cloud/storage.ts)) has not been tested against a live S3 service. The desktop service proxies evidence at `/api/cloud/runs/<run>/attempts/<attempt>/evidence[/<object>]`. Detailed objects expire after the project's evidence retention; the manifest, index and summary stay (see [Retention and purge](#retention-and-purge)).

### Retention and purge

Each project keeps detailed evidence (bundle objects: screenshots and request records) for 14 days and summaries (runs, their attempts with step results and timings, and evidence manifests) for 90 days, unless an admin sets other days (1 to 3650; evidence no longer than summaries). A project without its own days follows the deployment defaults `CLOUD_EVIDENCE_DAYS` and `CLOUD_SUMMARY_DAYS`, where `0` keeps that kind of record. Days count from when the bundle was stored or the run was started. The API applies retention hourly ([cloud/retention.ts](cloud/retention.ts)): expired evidence objects are deleted and the report says **Detailed evidence expired on …. The step summary remains.**; runs past their summary days are deleted with their attempts, manifests and any objects left, except runs with a queued or running attempt. A rerun of a deleted run keeps its own records and loses only the link to it. Retention runs only in the API process, not in `npm run cloud:worker`.

Deleting a test in the cloud (`DELETE /v1/tests/:id`, testers and admins, the bin icon next to a cloud test on the **Cloud** page) removes it from its suites (which cannot add it again) and from future runs: starting it, running its failures again or rerunning it is refused, while runs already queued or running finish. Its runs and reports stay under the same retention; once the last is gone, retention deletes the test and its versions. Publishing a version of a deleted test restores it.

A **purge** removes selected runs at once, whatever their age, for records that must not wait for retention: the runs, their attempts, summaries, evidence manifests and objects. It is all or nothing: an unknown run or another project's is not found, and a run with a queued or running attempt must be cancelled first (409). Storage objects are deleted before database rows, so a storage failure leaves the run in place to purge again rather than orphaning objects. Purges and retention mark runs before listing their objects, and a late evidence upload for a marked or deleted run (a worker that lost its lease) is refused (410) and deletes what it wrote. Each purge is logged with who purged which run IDs and how many attempts and evidence files it removed, never their contents.

| Endpoint               | Role   | Purpose                                                                                                                            |
| ---------------------- | ------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| `GET /v1/retention`    | any    | `{ evidenceDays, summaryDays }` that apply, the project's own (`project`, null follows the default) and the deployment `defaults`. |
| `PUT /v1/retention`    | admin  | `{ "evidenceDays", "summaryDays" }`, each days or null for the default.                                                            |
| `POST /v1/purge`       | admin  | `{ "runIds": [...] }` (up to 100). Returns `{ purged: { runs, attempts, objects } }`.                                              |
| `GET /v1/purges`       | admin  | The project's purges, newest first.                                                                                                |
| `DELETE /v1/tests/:id` | tester | Delete a test as above.                                                                                                            |

The **Cloud** page shows every member the project's retention. Admins also get **Save retention** (empty fields follow the defaults) and **Purge sensitive runs**: select recent runs, choose **Purge selected**, then **Purge N runs permanently**; the purge log lists earlier purges. The desktop service proxies these at `/api/cloud/retention`, `/api/cloud/purge`, `/api/cloud/purges` and `/api/cloud/tests/:id`. Temporary evidence on workers is not subject to these settings: each attempt's directory is removed when it ends, and on worker start or recovery (see the queue above).

Migrations live in [cloud/migrations](cloud/migrations) as `NNNN_slug.sql`, where `NNNN` is the GitHub issue number times ten plus a sequence digit (`0180_core.sql` is the first migration of #18, `0190_…` the first of #19). Parallel branches therefore never collide, and a duplicate number stops the API from starting. Migrations apply in order at start, once each, and are never edited after merging.

## Redaction

Local runs and cloud workers (hosted and customer-hosted) redact evidence as the runner records it ([server/redact.ts](server/redact.ts), applied in [server/engine.ts](server/engine.ts)), so the local workspace, attempt summaries, live progress and evidence bundles never receive the unredacted text.

- **Known secrets.** Resolved cloud secrets, the values of an environment's secret variables (from the start of every local run that uses the environment, wherever they are typed), and on every run the values typed into sensitive fields (password, card and one-time-code inputs, `data-sensitive` and `data-private`) by a Fill step or from variables, from the moment they are typed. Each value (also URL-encoded and JSON-escaped) becomes `[redacted]` in request URLs, step errors, check values, request failures, run errors, body excerpts and the run's copy of the test. Values shorter than 3 characters are not scrubbed. Plain variables are not secrets: make them secret variables (see [Variables](#variables)).
- **Requests.** URLs keep origin and path only: no credentials, query or fragment. Headers and cookies are never recorded. `Check request` matches the unredacted URL in memory; its saved outcome shows the recorded (redacted, at most 500-character) URL and the target without query or fragment, or the path it resolves to when the target is only a query or fragment (`?page=2`).
- **Test snapshot.** The copy of the test saved with a run and in cloud evidence drops URL queries from page and request targets, redacts step values as text, and loses each known secret once it is known. A Fill value with literal text (anything other than variable references) shows as `[redacted]` until its step has typed it into a field that is not sensitive. A Fill step that never ran, failed before typing, or typed into a sensitive field stays withheld, so a report kept after its test is deleted never holds the literal. Steps execute from the original. The run records the IDs of the steps redaction changed (`redactedSteps`, found by comparing each saved step with the one that ran, not by looking for the placeholder). Reruns take exactly those steps from the published version that ran, or from the draft while it is still the revision that ran. Runs saved before this record existed restore the steps that contain the placeholder. A rerun whose redacted steps cannot be restored that way is refused, never run with placeholders or altered values.
- **Text.** Errors and check values also lose URL credentials and queries (`?[redacted]`), `Bearer`/`Basic` tokens and the values of `key=value` or `key: value` pairs with credential names (`authorization`, `cookie`, `token`, `password`, `secret`, `api_key`, `session`…), and the whole value of `Cookie:` and `Set-Cookie:` lines.
- **Bodies.** Excluded by default. A run may approve response excerpts for URL prefixes (`Control.bodyExcerpts`, relative to the environment URL): only JSON and plain text responses (others, such as HTML and XML, are withheld), redacted as above plus JSON fields with credential names, cut to 1,000 characters by default and 4,000 at most. In the app, **Excerpts** next to the environment picker takes **Include response excerpts for** (one URL prefix per line, such as `/api/basket`) and an optional character limit; it applies to new runs and Run to here on that environment until the app closes and is never saved. The cloud run and rerun forms have the same fields, and `POST /v1/runs` (and its preview) takes `"bodyExcerpts": { "urls": ["/api/basket"], "maxChars": 1000 }` from testers and admins. The run stores it, and the preview and run list it. Reruns and failures of an earlier run keep its approval unless the request sets `bodyExcerpts` (`null` approves none), and a change is listed among the changed inputs. The report's network panel shows each excerpt under its request, labelled **Response excerpt · redacted**, or says why it was withheld: a content type other than JSON or plain text (`excerptWithheld: "type"`, with `contentType`), the evidence size limit (`"size"`), or a body that could not be captured, for example because the page did not read it (`"unavailable"`). Prefixes take no query or fragment. On **Demo · Staging**, approving `/basket` shows the failing basket request's JSON error with its `sessionToken` redacted.
- **Screenshots.** Form fields and sensitive elements are always masked, in every frame, and so is any text that shows a known secret. When a secret still shows outside every mask (for example broken by a space, or in a frame that cannot be inspected), the step's screenshot is withheld and its frame marked `imageWithheld`. Once a run has known secrets, canvases and embedded objects are masked whole, since their content cannot be inspected. Text in closed shadow roots and CSS-generated content is not inspected.

`tests/redaction.test.ts` seeds an environment secret into a password field, a cloud secret into a plain field, a cookie, an `Authorization` header, a query token, a URL path, a response body, visible text and a failed check, then scans every saved run snapshot, image, database row and evidence object of a local run, a hosted worker and a customer-hosted worker for them.

## Verify

```sh
npm test
npm run smoke
```

The first command type-checks, builds and exercises the UI and runner with Chromium in a temporary workspace. The smoke test opens Electron, verifies the library and executes the fixed demo through its utility process. It requires a graphical session.

## Benchmarks

```sh
npm run bench                     # capture cost: 30 paired trials, about 6 minutes
npm run bench -- --trials 3       # quick check
npm run bench:report              # report and app start: about 3 minutes
npm run bench:report -- --trials 3 --app-trials 2
```

Both use the 30-step reference journey at `/reference/staging/` (about 200 requests, fails at step 29) and Playwright's Chromium, never an installed Chrome, so results stay comparable. `npm run bench` runs the journey and its passing variant at `/reference/fixed/` with capture on and off in alternating order. It prints median overhead, the evidence a cloud worker uploads, Chromium memory and temporary disk, and writes `bench/results/latest.json`. `npm run bench:report` builds the app, runs the journey once locally and once on a cloud worker, then opens each failed report in a fresh browser context under a throttled network (Chromium network emulation: 20 Mbps, 50 ms per request, plus 50 ms per request from the desktop service to the cloud). It times the failed step on screen and five moves to prefetched neighbouring steps. Then it launches the Electron app on a fresh workspace (set with `MELLOW_WORKSPACE`) until a test is open in the editor, or the service in Chromium when the Electron binary is not installed. It writes `bench/results/report.json`. Both print p95 or median values against the budgets in [the roadmap](PLAN.md#proposed-acceptance-budgets). See [bench/RESULTS.md](bench/RESULTS.md) for recorded runs, the method and the reference laptop. `tests/bench.test.ts` runs a reduced version of each, checking structure only.
