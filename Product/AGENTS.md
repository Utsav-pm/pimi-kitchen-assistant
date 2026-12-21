# Pimi — product development rules

Read **[../AGENTS.md](../AGENTS.md)** first, including when opening Product directly. Its shared workflow and release process apply throughout; the rules below add product-specific requirements and do not replace or weaken the root rules.

Run application commands from this `Product/` folder (from the repository root use `npm --prefix Product ...`). Pimi is the settled product and assistant name; `src/identity.ts` owns the shared code identity. Legacy private-data paths and database identifiers are deliberate compatibility contracts, not branding to replace.

Current status, the next-session handoff, the task board and session records are private working records kept in the collaborators' companion repository `pimi-product-internal`, at the same relative paths they had here.

## Standing development rule — substantial overlap and parallel work

- Before proposing a sequence, inspect existing work and compare adjacent tasks for shared implementation, setup, data contracts, and verification.
- Proactively tell the owner which tasks should be combined, which can run in parallel, and which genuinely depend on earlier results. Explain the concrete shared work or avoided rework briefly.
- Combine tasks into one milestone when most of their implementation overlaps, or separating them would require substantial rework of the first task. A small common component or merely using the same provider is not enough to justify bundling.
- Parallelize independent work where useful; dependent steps still run in order within a combined milestone. Parallel work does not automatically mean extra agents, platforms, or services.
- Reuse working components and test shared paths once where appropriate, while keeping explicit acceptance evidence for each outcome. Do not expand into a later feature solely because it touches the same files.

## Standing development rule — plan, approval, and debugging evidence

- Before implementation or live configuration, present a crisp, skimmable plan: goal, changes, substantial overlap/parallel opportunities, dependencies, and success checks. Wait for the owner's approval before proceeding.
- Approval covers that plan, not unrelated features or materially expanded scope. If the plan materially changes, explain the change briefly and get approval again.
- Give short updates at meaningful checkpoints: actual changes, verification, discoveries, and blockers. Do not narrate every command.
- Preserve the approved plan and decisions, actual implementation changes, checks/results, remaining issues, and next action in the task board/session records.
- Make important runtime steps traceable with timestamps, related operation/message references, step/outcome, attempt information, and useful error codes. Preserve accepted, delivered, failed, and uncertain outcomes distinctly.
- Keep full conversation evidence privately and separately from routine diagnostic output. Never expose credentials, authentication headers, or raw personal messages in console logs, project documents, Git, or external analytics.
- Reuse existing logs/journal and add only missing diagnostics needed for the approved task. Verify the stored evidence as well as the visible result; distinguish mocked checks from live results.
