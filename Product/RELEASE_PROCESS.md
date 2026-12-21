# Release process — two copies

Pimi runs as two isolated deployments of one codebase: **Test** (development and human testing) and **Jio** (real users). The owner's rules are in the [root working rules](../AGENTS.md#release-process--two-pimi-copies-versions-and-order--owner-direction-5-november-2026); the record of every version is [RELEASES.md](RELEASES.md).

Every `cloud-live.ts` and `cloud-browser-check.ts` command needs `--copy test` or `--copy jio`. A command without it, or a Test-only or Jio-only command on the wrong copy, is refused. Each copy reads its own private settings from outside the repository.

## Order for every change

implement → local checks → **Deploy to Test** → human testing → **Save to GitHub** → **Deploy to Jio**

## Deploy to Test

After the owner chooses **Deploy to Test now**:

1. Commit the change locally (runtime files must be clean). Build and audit the runtime image.
2. `node scripts/cloud-live.ts cloud-backup --copy test --approved` and `verify-backup --copy test --approved`.
3. `node scripts/cloud-live.ts publish-upgrade --copy test --name "short name" [--major] [--replace-untested] --approved` reserves the next version in the shared ledger, creates the local Git tag, and pushes and pins the image. Use `--replace-untested` only after the owner confirms replacing an untested version.
4. Pause (`cloud-browser-check.ts --meal-state-check --control pause --copy test --approved`), `upgrade --copy test --approved`, resume, `verify --copy test`.
5. If a prepared version is never installed: `abandon-version --copy test --version vX.XX --approved`. Its number is not reused.

## Owner's test answer

After the owner answers *"Have you done the human testing on vX.XX, and did it pass?"*:

`test-result --copy test --version vX.XX --passed|--failed --approved`

## Save to GitHub

After a pass and **Save to GitHub now**: push the version branch and tag (`git push origin <branch> vX.XX`), open a pull request and merge to `main`, then `github-check --copy test --version vX.XX --approved`. Include `RELEASES.md` (`releases --copy test --write`) in that save.

## Deploy to Jio

Only on the owner's own words and **Passed, deploy now**:

1. `publish-upgrade --copy jio --version vX.XX --approved` refuses unless the version is on Test with the recorded image, passed, on GitHub `main`, both copies healthy and no unfinished Jio change. It never builds.
2. `backup --copy jio --approved` (verified restore; required after the candidate is prepared).
3. Pause Jio, `upgrade --copy jio --approved`, resume, `verify --copy jio`. The ledger records the version on Jio.

## Rollback

With owner confirmation: `publish-rollback --copy test|jio --approved`, then pause → `upgrade` → resume → verify. Refused when the current version changed the database structure.

## Notes

- The upgrade helper contains release-specific migration allowances; a version adding a new migration must update that allowance in the same checked change.
- If local commands hang with no output on macOS, check for cloud-offloaded files (`find . -flags +dataless`) and download them before retrying. Never treat a hang as a pass.
- One-time environment setup, account access and operational handoff notes are private and are not part of this repository.
