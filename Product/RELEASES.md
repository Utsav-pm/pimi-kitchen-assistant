# Pimi releases

Mirror of the private release ledger in Google Cloud (authoritative). Rules: [release process](../AGENTS.md#release-process--two-pimi-copies-versions-and-order--owner-direction-5-november-2026). Regenerate with `node scripts/cloud-live.ts releases --copy test --write`; do not hand-edit rows.

**Test: v1.03 · Jio: v1.00**

| Version | Release | Name | Commit | On Test | Human test | On GitHub | On Jio |
| --- | --- | --- | --- | --- | --- | --- | --- |
| v1.03 | #4 | Three-option recipe flow | `5fe355f` | 2026-11-13 08:47 UTC | passed | 2026-11-16 07:59 UTC | — |
| v1.02 | #3 | Flexible meal flow | `6b72893` | 2026-11-07 03:18 UTC | passed | 2026-11-07 05:10 UTC | — |
| v1.01 | #2 | Owner recipe flow | `1ed9159` | 2026-11-05 10:38 UTC | failed | — | — |
| v1.00 | #1 | Baseline before versioning | `1a3ec18` | 2026-11-04 17:35 UTC | passed | 2026-11-04 18:34 UTC | 2026-11-05 07:27 UTC |

## Rollbacks

- None.
