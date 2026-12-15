# Data-driven tests in Mellow

## What the tester creates

Keep one library entry, **Menu item based on role**. Record the journey once. Choose **Run for each** and create or select a list called **Roles**. Paste one role per line or add rows manually. Each row is a case with a stable ID, a readable label and named inputs. Lists belong to the workspace and can be reused across tests. The roles describe accounts in the application under test, independent of Mellow workspace permissions.

For this journey, each role supplies username and password references. Bind the recorded Fill steps to those inputs using the value picker. Resolve each reference in the chosen environment. A role label alone never changes the signed-in user.

| Role | Account reference | Billing menu | Export menu |
| --- | --- | --- | --- |
| Admin | admin_user | Visible | Visible |
| Finance | finance_user | Visible | Absent |
| Analyst | analyst_user | Absent | Visible |
| Viewer | viewer_user | Absent | Absent |

Billing and Export illustrate two tests using the same list. Store expectations on each test. Changing Finance for Billing leaves Export untouched.

## Typed datasets

Each list is a dataset. Define named columns once, then paste a table, enter rows or generate cases. Each included row runs once with all its inputs together. Pairing a start date with an end date never creates extra combinations. Keep input columns reusable and add expected results in the test's Cases view.

| Column type | Examples | Editor and execution rules |
| --- | --- | --- |
| Text | `John Smith`, `00123` | Preserve whitespace and leading zeros. Offer length and format constraints. |
| Number (integer) | -1, 0, 100 | Support minimum, maximum, inclusive or exclusive bounds and step size. |
| Decimal | 0.01, 99.99 | Preserve exact decimal values and configured precision. Use decimal arithmetic for boundaries. |
| Date | 2026-12-25 | Store a calendar date and choose the input or expected display format at the binding. |
| Relative date | Yesterday, Today, Tomorrow, Today + 30 days | Use a base date and signed calendar-day offset. Allow fixed and relative dates in the same date column. |
| Date and time | 2026-12-25 14:30 | Show the time zone. Require an explicit offset for ambiguous local times and flag nonexistent times. |
| Boolean | True, False | Offer a two-state picker. Map to the target's values, such as Yes and No in a Select step. |
| List / Enum | Admin, Manager, Viewer | Choose from a defined set of options. Keep stable option IDs when labels change. |
| Environment reference | `{{admin_password}}` | Pick a variable by name. Resolve it only in the execution environment. |
| Empty / Null | Blank field, omitted input | Empty clears a field. Null leaves the input step out and preserves the initial value. Preview the difference. |

Use the binding picker for step inputs and expected values, including validation messages, amounts, counts and destination URLs. Preview the formatted value for the selected case. For a pricing test, supply quantity and unit price as inputs and an independently specified expected total as the assertion. Validate that each binding works with its step type. Never omit a required assertion because its expected value is blank.

Distinguish a mistake in the dataset from a deliberate invalid input. Mark a cell **Invalid input** to preserve raw text such as `abc` for a number, or explicitly confirm an out-of-range value. Show warnings for application rule violations. Block malformed configuration, such as an invalid date offset or a zero step size. If a browser control cannot accept a raw value, flag the incompatible binding rather than silently substituting an empty field.

## Generate cases

Choose **Generate cases** on a column, enter the application's constraints and preview suggested rows with a reason for each. Supply defaults for the other inputs or use an existing row as a template. Keep the expected outcome and assertion values editable. Select the suggestions to keep, review duplicates and confirm outcomes before running. Regeneration must preserve manual edits and existing case IDs.

For integer ages from 18 through 120, suggest 17, 18, 19, 69, 119, 120 and 121, plus empty and invalid-format inputs. These cover both sides of each boundary, the boundaries themselves and the midpoint. Use the configured step for decimals, such as 0.01, and one calendar day for date boundaries. Offer both boolean values, each enum option and text lengths around configured limits. Deduplicate overlapping suggestions for narrow ranges.

### Example — Age validation

| Age | Expected path | Expected message |
| --- | --- | --- |
| -1 | Rejected | Invalid age |
| 0 | Rejected | Must be 18 or older |
| 17 | Rejected | Must be 18 or older |
| 18 | Accepted | — |
| 19 | Accepted | — |
| 120 | Accepted | — |
| 121 | Rejected | Invalid age |

The tester added -1 and 0 manually and kept five generated cases. Every Rejected row checks its specific message. An unexpected error fails the case even when the form rejects the submission.

### Example — Booking dates

Assume the start must be today or later and the end must be 1 to 30 calendar days after the start.

| Start date | End date | Expected path |
| --- | --- | --- |
| Yesterday | Tomorrow | Rejected |
| Today | Tomorrow | Accepted |
| Tomorrow | Today | Rejected |
| Today | Today + 30 days | Accepted |
| Today | Today + 31 days | Rejected |

Resolve relative dates once when the run starts, using a single timestamp and the selected environment's time zone for every row. Show the zone in preview and use it in the browser. Calendar days must work across midnight, leap days and daylight saving changes. Store the expression and resolved date in the run. **Rerun original** uses the recorded dates. **Run again with today's dates** recalculates them and flags the changed inputs in comparisons.

## Editing the flow

1. Start with ordinary recorded steps. Adding a list enables **Flow** and **Cases** views of the same draft. Removing the list requires resolving any dependent fields first. Keep the existing editor for ordinary tests.
2. Flow shows a vertical sequence of editable cards. For each role → Sign in with this account → Confirm active role → Open menu → Wait for menu ready → Check Billing. Group existing steps into collapsible sections. Preserve keyboard reordering, undo and step IDs.
3. At the check, show two paths side by side, **Visible** and **Absent**, each with a count and role names. These paths show the expectation assigned before execution. The page cannot choose which check it must pass. Clicking a path filters Cases. Selecting a role highlights its route and previews its steps with references only.
4. Cases shows rows with an inclusion checkbox, inputs and a required expectation per varying check. Offer **Set all**, multi-select and individual overrides. For Billing, set all to Absent, then select Admin and Finance and set Visible. Bulk changes affect the current rows only. Show how many rows will change and support undo.
5. Save **All roles** or **Selected roles** as the test's scope. Separately offer **Run all included**, **Run selected** and **Debug one**. One-off selections never edit coverage. Filters never silently narrow Run all. Show the actual case count before queueing.

### Named outcome paths

After shared steps, add an **Expected outcome** split. Give each path a name and its own ordered steps and assertions. Assign one path per included row at each applicable split. Offer the same bulk assignment and individual overrides as for Visible and Absent. A simple check can use a single card per path.

| Expected path | Example steps after form submission |
| --- | --- |
| Accepted | Check the success message, then open the created record and verify its details. |
| Rejected | Check the validation message bound to this row and confirm the form remains open. |
| Requires approval | Open the request and check its status is Pending. |
| Redirected | Check the destination URL and the page heading. |

The editor shows counts and case labels on the paths. Highlight the selected row from the shared steps through its assigned path. Paths can end or rejoin shared steps. Require an enabled assertion on each path. If Accepted was expected and the app shows an error, fail the Accepted path. Never switch to Rejected to make the test pass. A correctly rejected input is a passing test.

## Execution and evidence

- Expand the included rows into independent executions before queueing. Use a fresh browser context per case and existing queue limits. Continue after failures. Allow stopping a case or cancelling the remaining group. A retry is another attempt at the same case.
- Confirm the active account or role and wait for an application-specific menu-ready signal before checking absence. Make the readiness step explicit in the editor. If login, identity or readiness fails, mark the case failed there and leave the menu check unexecuted. An empty page must never earn a pass.
- Visible uses Check visible. Absent uses Check count equal to zero with a locator that includes hidden matches, such as a stable test ID. Explain locator scope in the picker. A hidden element still in the DOM is different from a missing element. Offer a separate hidden check later if needed. Menu visibility alone cannot prove server-side access restrictions.
- Show one expandable group per run, for example **Billing · 3 passed, 1 failed**. Each row shows role, expected, actual, status, duration and a link to its own frames and requests. Example failure — Viewer expected 0 Billing items and saw 1. Keep cancellations and partial selections visible. A single passing rerun cannot turn an entire test green.
- Retry failures by test, environment and case ID. Rerun original preserves the exact row and expectation under existing local and cloud environment rules. Compare matching case IDs across versions. If a case disappeared, explain why rerun latest cannot match it.

## Data and versioning

- Add an optional case table to the shared definition in [src/definition.ts](src/definition.ts). Include dataset ID and revision, stable column and row IDs, types, constraints, cell values and inclusion scope. Store bindings, split and path IDs, ordered path steps, per-row path assignments and assertion values on the test. Keep case inputs separate from environment variables. Never copy resolved credentials into lists, previews, definitions or snapshots. Apply existing redaction to evidence.
- Start with test-local rows. For reusable lists, pin a copy of the selected revision in the draft and published definition. Show **Review list changes** with additions, renames and removals. Match by ID. New rows in All roles need explicit outcomes before execution. New rows in Selected roles start excluded. Keep historical versions unchanged and show case changes in publish comparisons.
- Validate duplicate IDs, ambiguous labels, invalid references, missing outcomes, empty scope and disabled prerequisite steps. Allow incomplete configuration while editing. Block publish and run until structurally valid. Check environment bindings before queueing the selected rows and name missing references without showing values.
- Use one shared expansion function for preview, local execution and cloud submission. Compile each row to ordinary steps, preserving source step IDs. Carry group ID, case ID, label and frozen inputs through [src/model.ts](src/model.ts), local storage and cloud run items. Keep cloud attempts for retries. Update suite expansion, run counts, latest-result queries, comparisons and failure selection to distinguish rows of one test. Reject unsupported definitions on older services so they cannot silently execute once.
- Expand only the assigned paths and retain the mapping back to their editor cards. Show the case label, selected path, safe formatted inputs and expected versus actual assertion values in each report. Include column, binding, constraint and path edits in version comparisons. Flag affected bindings and assignments when a column or path is removed or changes type.

## Delivery and acceptance

1. **Local execution and editing.** Add test-local typed rows, the binding picker, bulk outcomes, Flow and Cases, named paths, single-case debugging, group results and retry failed cases. Verify a four-role run produces four isolated reports. Deliberately expose Billing to Viewer and confirm only Viewer fails. Break login and verify the negative check cannot pass.
2. **Validation and generation.** Cover every column type in the table. Run the age and booking examples. Verify decimal boundaries, preserved leading zeros, empty versus omitted fields, invalid text and all four named paths. Check that a wrong rejection message fails. Test date resolution across midnight and daylight saving changes, plus both date rerun options. Confirm generated suggestions can be selected without overwriting existing rows.
3. **Reuse and publish.** Add workspace lists, revision review, version diffs and immutable reruns. Verify two tests can share Roles with different outcomes. Rename a role, add a fifth and rerun the original four. Verify a one-off selection leaves saved coverage unchanged.
4. **Cloud and suites.** Expand published cases into existing run items. Verify preview counts match execution, local and cloud resolve the same inputs for a given timestamp and zone, cancellation and retries retain case identity, and comparisons pair the right rows. Run regression tests for ordinary tests, redaction and old snapshots throughout.

Keep the first flow structured. Allow several checks to vary by row without drawing every possible combination. Show the selected split and collapse the others to counts. Defer branching based on live page state, loops, external data sync and automatic role discovery.
