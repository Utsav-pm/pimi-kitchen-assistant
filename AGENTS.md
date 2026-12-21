# Pimi — product-only collaboration rules

This is the product-only adaptation of the owner's workspace rules, prepared on 18 October 2026. Read [Product/AGENTS.md](Product/AGENTS.md), then [the developer guide](Product/DEVELOPER_GUIDE.md). Collaborators then read `Product/START_HERE.md`, `Product/STATUS.md` and `Product/tasks/BUILD_TASKS.md` in the private companion repository `pimi-product-internal` (see [working records](#working-records--owner-direction-16-november-2026)). Application commands run from `Product/`.

## Scope and authority

- Pimi is the settled product/assistant name. Preserve legacy private-storage identifiers and historical evidence.
- Use the newest approved scope and dated handoff. Old pending/expired/local-only statements are historical, not new approval gates or current health evidence.
- This repository is product-only. References to Growth, Investors, other company functions and the owner's absolute workspace path describe the original workspace; they do not authorize creating or uploading those folders.
- **Working authority, 24 October 2026:** this repository is the single product codebase; application commands run in `Product/`. Earlier workspace copies are preserved retired copies. Collaborators use their own clones of this same repository; reconcile changes through Git, never wholesale re-export.

## Required workflow

1. Inspect existing context, affected files and Git state. Preserve significant prior work and concurrent changes.
2. Present the goal, outputs/changes, scope, overlapping/independent work, dependencies and success checks. Minimal read-only inspection and proposed-plan recording are allowed first; substantive work requires explicit approval of the presented plan. Generic continuation is not blanket approval.
3. Execute only the approved scope. Combine genuinely overlapping work and parallelize independent checks. Parallel work does not authorize extra agents, accounts, paid services or platforms. Material expansions need renewed approval.
4. Verify relevant behavior: typecheck/tests for code; source/date/claim and contrary-evidence checks for research; local links/consistency for documents; contents/permissions/operation for file handling. Retain failures, distinguish mocks from live results and never treat a timeout as a pass.
5. Record the plan/decision, actual changed files, tests/results, limitations and exact next action in the existing status/task/session records in `pimi-product-internal`. End with a concise outcome and remaining action.

## Separate deployment approval — owner direction, 10 October 2026

Implementation approval never authorizes deploying, publishing, activating live configuration, or importing live data. After checked work, present the exact release batch and use the selectable choices **Deploy to Test now** / **Keep for a later batch** (formerly "Deploy now"); Jio follows only the [release process](#release-process--two-pimi-copies-versions-and-order--owner-direction-5-november-2026) below. Record held items and dependencies. A later batch requires explicit approval of its exact contents; historical approvals do not cover new releases. When asking the owner to choose among options, use the available selectable UI.

This includes repository publication and collaborator invitations. GitHub access does not imply provider/cloud permission, spending approval, household enrollment or production deployment approval.

## Release process — two Pimi copies, versions and order — owner direction, 5 November 2026

Applies to every person and agent. Commands: [Product/RELEASE_PROCESS.md](Product/RELEASE_PROCESS.md); record: [Product/RELEASES.md](Product/RELEASES.md).

1. **One codebase.** Every change is made once, in this repository. There is no per-copy code or repository; only deployments differ.
2. **Two copies.** **Test** runs on the WhatsApp test number for development and testing. **Jio** runs on Pimi's own number for real users. Each has its own database, storage, settings, operator page and data; nothing is shared or copied between them.
3. **Fixed order for every change:** implement → local checks (typecheck/tests) → **Deploy to Test** → human testing by the owner → **Save to GitHub** → **Deploy to Jio**. No step may be skipped, including urgent fixes.
4. **Deploy to Test.** After local checks, the only release choice offered is **Deploy to Test now** / **Keep for a later batch**. Jio is never offered alongside it. The runtime code must be committed locally first; the release tool assigns the version, creates a local Git tag and builds from that commit. Nothing goes to GitHub at this stage.
5. **Human testing.** The owner tests on the test number. A failed version is never reused or patched in place; the fix becomes the next version.
6. **Save to GitHub** only after the owner confirms the version passed human testing: push its branch and tag, open a pull request and merge to `main`. Offer **Save to GitHub now** / **Not yet**. Release records changed after a Jio deployment are included in the next ordinary Save to GitHub; no separate push is needed.
7. **Deploy to Jio only on the owner's own words** (for example "deploy to Jio"). Never suggest or offer it. Then ask: *"Have you done the human testing on vX.XX on Test, and did it pass?"* with **Passed, deploy now** / **Not yet**. Only **Passed, deploy now** proceeds, and that answer is recorded as the test sign-off.
8. **The release tool refuses Deploy to Jio unless** that exact version is the one on Test, the owner's pass is recorded, the version is on GitHub `main`, automatic health checks are green and Jio has no unfinished change. Jio receives Test's already-built image (same digest), never a separate build.
9. **Health checks** run automatically before and after every deployment; tell the owner only about failures.
10. **Database changes** run on Test first; Jio gets a verified backup immediately before receiving them.
11. **Rollback** of either copy to its previous version is allowed any time with the owner's confirmation and no test gate, unless the database structure changed since that version; then stop and agree a recovery plan.
12. **Version numbers:** `vMAJOR.MINOR · #RELEASE · "short name"`, for example `v1.04 · #12 · "Kannada replies"`.
    - MINOR always has two digits (01–99). A major change moves to the next whole number with `00` (for example 2.00). Minor is the default; an agent may suggest major (a new way of using Pimi or a database restructure) and the owner confirms at Deploy to Test.
    - #RELEASE counts every version ever deployed to Test and never restarts.
    - Every Deploy to Test gets a new number. Failed versions keep theirs, so Jio may skip numbers. Jio never gets its own number.
    - Baseline: the code on Test on 5 November 2026 is **v1.00 · #1**.
13. **Release record.** The authoritative release ledger is kept privately in Google Cloud so every machine sees the same numbers; `Product/RELEASES.md` mirrors it (number, release #, name, commit, Test date, test result, GitHub date, Jio date, rollbacks, and the current `Test: vX · Jio: vY` line).
14. **One version on Test at a time.** Before replacing a Test version that has no recorded result, show who deployed it and ask the owner.
15. **Transparency.** All rules and release records live in this repository; plans and status live in the private companion repository (see [working records](#working-records--owner-direction-16-november-2026)), so any collaborator or agent can follow them. Agents keep no private project rules or memory of their own. Secrets, phone numbers and runtime data never go to Git.

## Working records — owner direction, 16 November 2026

This repository was prepared for public viewing on 16 November 2026. It holds the code, tests, migrations, these rules, the release process and the release record. Working records (status, handoffs, session logs, task plans, research, archived proposals, operational access notes) moved to the private repository `Utsav-pm/pimi-product-internal`, at the same relative paths. Record plans, decisions, results and next actions there. Never add internal status, live addresses, cloud project identifiers, account arrangements or household details to this repository.

## Preservation and privacy

- Treat unfamiliar/uncommitted changes as owner or collaborator work. No commits, pushes, resets, deletion or cleanup without explicit direction.
- Never log or commit real credentials, authentication headers, raw private conversations or personal contact data. Use content-free diagnostics; intentional private review has its own scope.
- Keep settings, databases, media and recovery archives at their documented private locations. A GitHub code backup does not replace verified database/media recovery.
- Preserve original evidence, attribution, immutable records and pending contact/import/release gates. Do not replay old messages, silently reset data, change model/provider, spend a previous test allowance again or restart an inactive historical runtime.
- Follow the approved account arrangement recorded in the private working records. Account ownership and other live access grants remain explicit decisions. Keep authentication and private configuration outside Git.
