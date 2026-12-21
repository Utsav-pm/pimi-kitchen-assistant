# Database schema plan — capture now, derive later

## D15 task conversation controls — checked locally, 6 November 2026

**Subsequent Test deployment, 7 November:** v1.02/#3 installed 03:18:59 UTC/resumed 03:25:55 UTC, with no SQL migration, original data preserved and pre/post 36-table/20-media restores. Human conversation acceptance remains separate.

The backtracking candidate adds optional session `flowControls`, each carrying step, pause/revisit mode, the requested resume condition, a bounded task-only note, owner source and binding. There is at most one current control per supported step. These records describe conversation pace, not food/purchase facts, persistent household preferences or new contact permissions. Explicit resume or a matching current accepted report removes the applicable control; other controls remain.

No SQL migration or live backfill. Existing domain/PostgreSQL session validators check shape, task-source membership and the owner provenance of every retained control. Normal immutable `meal_commit` history retains previous states. Factual native-choice bindings remain based on the underlying meal/list/recipe so navigation alone does not invalidate them; final handoff eligibility separately checks controls. Real isolated PostgreSQL verified restart/backup restore, forged-source rejection and order-based resumption with availability still missing. This candidate is not deployed yet.

## Owner guidance and recipe variants — checked locally, 5 November 2026

**Subsequent Test deployment:** v1.01/#2 installed5November10:38:53UTC/resumed10:41:56UTC, with no SQL migration, original data preserved and pre/post36-table/20-media restores. The automated evidence below remains distinct from real WhatsApp acceptance.

The owner-flow correction uses additive fields in existing meal/session/dish/outgoing JSON records; no SQL migration or live backfill.

- Meal `ingredientsComplete` and `ingredientConfirmationSource` distinguish a partial ingredient list, explicit completion and the independent existing stock-readiness report. Older records without these fields retain their compatibility semantics. Source checks apply to new confirmations.
- Session `recipeChoices` records the selected dish, stored/new/owner/cook/search source path, actual recipe ID/content hash when resolved, and the owner's authorization source/binding. Domain and PostgreSQL validate source ownership and selected-menu references.
- Each supplied new recipe is a separate dish-kind row with `variantOf` family linkage and `recipeNumber`. New variant content is immutable; further methods create another row. Source drafts become reusable only on owner selection. Existing recipe rows are preserved.
- Outgoing `ownerPrompt` binds native choices to the offered task/list and recipe-content hashes. `handoff`, `handoffBasis`, `recipeBasis` and `handoffPart` retain current prerequisites and multipart delivery identity. Dispatch/freshness and actual per-part receipts remain authoritative; a queued message is not delivery.
- Questions can record menu/recipe/coordination purpose; a menu answer can be captured while its cook return remains pending. Actual cook completion never backfills missing ingredient or recipe confirmation.

Real isolated PostgreSQL verified reference/source rejection, immutable recipe rejection, full flow, cold restart, backup/restore and no duplicate sends. These are local test results, not a hosted deployment or live restoration.

## Household-led session contract — implemented candidate, not deployed

**Now deployed:** the contract was installed and resumed17October17:05:42UTC, without a SQL migration. Exact preservation proof:31unchanged tables plus the meal projection verified against its original event-derived hash and only the approved timezone commit. All existing meal/dish data remained identical; projection45→46. Candidate wording below preserves the pre-release checkpoint.

The reliability milestone adds `session` records to the existing `meal_outcome_state` JSON projection: date/occasion, owner/cook bindings, current meal/source references, status, source-bound permissions and recipe/familiarity decisions. Domain and PostgreSQL writes validate session/permission ownership; existing event capture and revision-checked commits remain. No SQL migration or live reset was performed.

New outgoing records carry `contract`, `sessionId`, `action`, `authorizationSource` where needed and `audioRequested`. The latter permits text commit/delivery before a separately verified voice rendering. New dish records distinguish `durable` reusable knowledge from session-only variants; legacy saved catalog entries are preserved, not re-created from raw conversations. Session closure excludes old transient work without fabricating cooking completion. The operator timezone approval is a one-time attributed commit consumed by its stable approval key, not a fake WhatsApp input. All changes remain local/candidate until the separate release decision.

## Coordination foundation — deployed 17 October 2026

Installed16October19:33:56UTC/resumed19:45:53UTCwithout a migration. Original32tracked tables/prefix/69messages/projection32/preferences preserved; pre/post36-table/14-media restores passed. Release evidence. The implementation below now applies to new turns; older records remain untouched.

No new migration/table. Optional `meal_commit.coordination` stores an independently sharing-reviewed household interaction receipt atomically with its turn; source/actor/binding/time/meal references are checked in domain and PostgreSQL paths. Explicit null marks a modern unshared/omitted interaction so legacy provenance fallback cannot publish it. Old events remain unchanged. Outgoing audio now scopes `message_artifacts.source_key` to the outgoing voice operation, preserving the original input in `source_message_id`/metadata; existing artifacts retain their identifiers. Actual PostgreSQL/restore evidence and pending model/release gates.

The release also retains reviewed household-only `sharedSummary` on outgoing records and safe audio failure stage/reason in existing events. It derives minimal technical contact status for an interpretation failure without storing or exposing a guessed semantic summary. No additional SQL migration.473isolated checks and the bounded54-request model round are recorded with their limitations; actual post-release phone acceptance remains separate.

## Handoff/status recovery — deployed payload-only repair

No migration or live data rewrite. New `meal_turn_failure` capture payloads may carry a bounded `validationError`; older failures can recover that error from their already-stored coordinator request feedback. Model schema adds read-only status scope and separately reviewed answer/failure fields, stored through existing model-run/event/outgoing structures. Current-source/binding/revision checks prevent stale failure text; no new table or background retry queue. Release evidence. Installed20:24UTC/resumed20:26UTC15October;32tracked tables/prefix/58messages/current projection28preserved and pre/post36-table/8-media restores passed.

## Final conversation cleanup — local payload-only change, 15 October

**Subsequent deployment:** final candidate installed15October15:35UTC/resumed15:42UTC with no additional migration;32tracked tables/event prefix/legacy85/416messages and projection28preserved, pre/post36-table/146-media restores passed. Release evidence. The local-only wording below records the pre-release checkpoint.

No new SQL migration. Existing outgoing JSON records may retain `speechFallback` and structured model-date `clarification`; question-time stock basis is reconstructed from immutable existing meal commits instead of overwriting original evidence. Existing model attempt/results persist separate final-text/script validation keys for primary/fallback candidates; selected validated speech is stored with its outgoing audio artifact. Existing unknown-TTS/unknown-send rules remain. Cooking=unknown on an already-unknown meal creates no meal-record version. Checked local candidate, not deployed.

## 14 October cross-day clarification/delivery metadata — local, no migration

The checked local candidate adds optional source-bound clarification metadata to existing outgoing JSON records and records clarification resolution in immutable capture events. Delivery terminal/hold events carry precise reasons; fallback send attempts/results carry `feedbackReason`, so actual sent feedback is distinguishable from an unsent model proposal. `reply_complete` remains processing completion, not proof of delivery. No new SQL table or migration is needed; existing source/household/version checks and unknown-send preservation remain. Not deployed; candidate evidence.

## Migration 013 live for the controlled test household — 11 October 2026

The owner-approved guarded deployment applied013and activated meal-outcome-v1 forhome:initial. Old tracked tables/event prefix/legacy revision85/360message associations were verified unchanged; additive meal projection initialized at revision1. Pre-backup restore35tables/144media and post-backup restore36tables/144media passed. Existing owner/cook bindings and preferences were read back. Live evidence. Earlier “not deployed” entries below are implementation history, not current schema authority.

## Migration 013 — implemented and tested in isolation, not deployed

**Acceptance-round refinements, no new migration:** memory updates preserve IDs/audiences/scopes and provenance; draft-choice dependencies capture expected draft/active status; current attachments use canonical message references; source jobs include image evidence. Full405Linux and403native-plus2opt-in-skip checks include original-state/retry/source-job restart and36-table restore. Live schema remains unchanged.

**11 October evening recovery/media extension:** source jobs now include authenticated current-input video evidence; original and sampled-frame/audio artifacts use existing `message_artifacts` references and media hashes. A bounded transient retry is stored atomically in its recovery `meal_commit` payload and validated against the consumed input's household/member; its terminal result is a capture event. Source-context hashing canonicalizes object keys so JSONB serialization order cannot invalidate an unchanged job after restart. Real queued-retry restart and36-table backup/restore passed. No additional migration or live schema change.

**11 October extension, no additional migration:** meal payloads now include `source_job` records bound to the original household/member/input. Job status and captured source results share the existing journal/projection; PostgreSQL rejects missing/foreign source bindings. Profile payloads support occasion-specific checkers and explicit quiet/follow-up policy; grouped outgoing messages retain each meal version. Extended disposable restart/36-table restore and full357-test Linux verification passed. Hosted schema remains unchanged.

`migrations/013_meal_outcome.sql` adds the revision-checked household `meal_outcome_state` JSONB projection and supports additional active owners while keeping one active cook. Typed meal/profile/member/dish/memory/opportunity/outgoing records derive from immutable `meal_commit` events. Meal ordering is not cooking completion. Provenance, cancellation, source-specific routine evidence and cook-binding applicability remain in payloads; original source/history is preserved.

11October disposable PostgreSQL tests verified13migration records,36-table cloud-style backup/restore, projection/restart equality, revision rejection and no replay of accepted outbox sends. This did not run a migration on the hosted or original local database. Verification. Cloud SQL remains live authority; earlier table counts below are dated production/staging history.

**9 October token-status addition — no migration:** the existing versioned `runtime_settings` document now supports `whatsappTokenCheck`: bounded validity/expiry/check-time metadata tied to a hash of the token and configured sender. Actual keys remain in Secret Manager. Save guards prevent a delayed check overwriting a newer token; a changed token without matching status invalidates the old metadata. Live positive/negative saves and35-table/139-media restore verified. Feature contract.
## Active authority is Cloud SQL — 9 October 2026

The original 35-table/12-migration database was preserved and restored into the approved private live Cloud SQL database. UTC row digests, event prefix, original revision80/344 messages and 137 media files verified before activation. Hosted settings now store exact Secret Manager references; Google numeric project aliases are normalized to the approved named parent only with identity/value readback. No new application schema migration was needed for cutover.

After basic real cloud exchanges: revision82/349 messages; cloud-origin backup/restore passed with 35 tables/139 media files. Local PostgreSQL is stopped and retained only as a frozen recovery copy. Use live operations; do not treat local rows/settings as current runtime state. Earlier local-active sections are historical checkpoints.
## Migrations 011–012 now applied locally — 9 October 2026

Owner approved applying existing cloud-preparation migrations to the original local database for the relevance repair/shared-runtime rollout. Local schema now has **12 migrations / 35 tables**. One operational cursor settled; hosted-settings tables remain empty because local configuration still uses the private local adapter. Prior rows, ten original migration records and event prefix preserved; revision 78/339 message associations unchanged. Pre/post restores verified 32/35 tables with 137 media files each. Evidence. Relevance projection itself adds no schema or age-based task mutation. Earlier original-database-unchanged statements are dated history.

## Migrations 011–012 — synthetic staging applied, original live database unchanged

`011_worker_scan_cursors.sql` adds monotonic operational scan progress outside `capture_events`, committed in the same PostgreSQL transaction as newly discovered memory jobs. Prior activation checkpoints/cursor history are retained; no historical source is reactivated. `012_runtime_settings.sql` adds CAS-protected current hosted settings and append-only version snapshots. Their payload contains metadata and exact approved Secret Manager version references; CloudSettings rejects plaintext provider keys in metadata. Both migrations ran in disposable tests and the synthetic Cloud SQL staging database. The original live database remains on its ten previously recorded migrations. The 35-table cloud backup restored into an empty disposable Cloud SQL database with exact content/count checks and two synthetic media files; the restore database was removed. Current evidence.

**7 October memory metadata repair:** no additional migration. New writes normalize topic labels and validity timestamps before existing reviewed persistence. Date-only boundaries use household timezone; ordinary start time can default from trusted source metadata. Existing memory IDs/history, table contents and ten migration hashes are preserved. A language/media/contact settings no-op creates no new version; style remains in learned memory. Verified repair.

## Migration 010 — learning-first, deployed 7 October 2026

The active source is `migrations/010_learning_first.sql` and the existing `PostgresStore` single-writer transaction. Added:

- `learned_memories`: current versioned reviewed records; household/subject/topic index and payload-household equality check. Stored envelope includes author/subject bindings, audience, explicit/inferred/attributed basis, canonical sources, applicability, dependency versions and suppression keys. Projection checks source household/author binding and membership household.
- `learned_memory_versions`: append-only `(household_id, memory_id, version)` snapshots with capture-event link; prior active-looking payloads are historical versions, not the current projection.
- `participant_settings`: versioned language/media/contact configuration per binding and optional task/time scope. Initial home has two migrated records; no preferences were copied into another home.
- `catalog_delegations`: exact recipe-version/meal/beneficiary/owner/task/validity-scoped grants. Semantic memory cannot confer this authority.
- `memory_jobs`: unique household/source jobs with queued/completed/no-change/superseded/suppressed/requires-review outcomes, source binding validation and capture link. Checkpoint, scan cursor, attempts and model request/results remain immutable capture events.
- `coordination_intent_unique`: unique household + non-null outbox payload `intentKey`. Legacy rows keep null identities. Reservation occurs in the same reviewed transaction; duplicate identity rolls back the revision and capture event. Text/audio part attempts use their existing unique event keys and reservation tokens.

Revision/record compare-and-swap, review hash and original source validation remain. Changes are additive; no original meal/task/order/message payload was rewritten. Backup allowlist covers all 32 current tables. Pre/post restore verified 27/32 tables and 135 media files, with exact pre-deploy event-prefix and prior-row preservation. Complete rollout evidence.

The older proposed memory/tag/job layouts below are design history. No pg-boss, tag graph, vector database or second authoritative store was introduced.

**3 October owner-led cook policy:** no migration required. Existing versioned task payloads now support linked amendments, previous-plan/prior-purchase snapshots, immutable order-report corrections, owner-planning status and content-bound owner stock decisions. Thread payloads support version-bound partial cook deferrals and explicit owner cancellation reasons; optional extra-check waiver remains separate from the cook's actual answer. Current facts are projected separately from historical reports. Pre/post backups restored all 27 tables/106 media files; existing business rows were unchanged during deployment.

**Migration 009 deployed, 2 October:** `coordination_threads` stores versioned requester/responder bindings, scope, source references, question/answer/notice links, response assessments and answer versions in the existing reviewed-record format. Its indexed `phase`, `next_actor` and `progress_event_id` project operational progress from `coordination_thread_progress` capture events without rewriting the semantic answer version. Supervisor attempts/results remain in capture_events. Existing 24 business tables and prior event/migration prefixes were preserved. Post-deployment backup restored 27 tables/90 media files. This migration creates no historical threads or outgoing messages.

**Migration 008 deployed, 28 September:** new authoritative tables are coordination_state, household_instructions, meals, meal_ingredient_sets, meal_ingredient_versions, coordination_tasks, household_needs, coordination_questions, coordination_outbox, coordination_reminders and coordination_reviews. Reviewed bundles are hash/version bound; domain changes and outgoing intent commit transactionally. Legacy business rows and timed snapshots remain unchanged. Current schema contains 26 backed-up tables; the post-cutover restore verified all 26 and 51 media files. See CONVERSATIONAL_WORKFLOW.md and SESSION_LOG.md for actual state/import counts and checks.

Revision: 23 September 2026. **Migrations 001–006 are active.** See HOUSEHOLD_WORKFLOW.md and INVENTORY_WORKFLOW.md for actual household, rule, membership and typed kitchen_record storage, including checks/stock inputs/frozen shopping snapshots. The layouts below are broader design vocabulary, not a mandate to duplicate existing tables. Baseline mode is household-specific and snapshotted; older records keep their original semantics.

**28 September migration 007:** active schema also accepts `recipe` and `choice` kinds in `kitchen_records`, with a household/dish-combination uniqueness index for recipes. Recipe payloads hold completed owner items, source/date/version/binding and active/deleted status. Cycle payloads retain proposal refs, collection/completion flags and ingredient revision. Choice payloads hold random button identifiers, authorized binding, cycle/category, state fingerprint, render date and consumed-source link. Existing event capture preserves original incoming interactive payloads; outgoing messages use `message_type=interactive` with original button payload and normal operation/delivery linkage. Migration changed no prior business rows; preservation/restart checks are recorded in SESSION_LOG.md.

Transport history: the initial owner-only webhook proof used a private flushed JSONL journal. All 27 existing events were imported exactly into PostgreSQL and the original file retained. New capture is PostgreSQL-backed. Fresh live input/acknowledgement, delivered/read evidence, receiver restart, and complete backup restoration all passed; initial text-storage scope is accepted.

## Principles

1. Persist original interaction evidence independently from interpreted state.
2. Use stable IDs, UTC timestamps, explicit roles, and a household timezone/target date.
3. Append changes and interpretations in normal operation; do not replace yesterday's choices or earlier transcriptions with the newest answer.
4. Retain late and failed interactions as evidence, without applying them to closed state.
5. Store lists and relationships with explicit sources; a shopping list is not automatically a recipe.
6. Keep future tags flexible without turning every tag into a new database column or requiring a graph/vector service now.

## Initial tables

### 1. `households`, `household_rule_versions`, `participants` and memberships

- Household: `id`, `name`, `timezone`, `current_rule_version_id`, timestamps. Rules and catalog belong to a house; language/role preferences can also belong to a particular member.
- Versioned rules: household ID, version, timezone, configured meal groups/categories and default day offsets, source/author/effective time. Initial household: breakfast+lunch offset 1; dinner offset 0. Core routing reads these values instead of assuming all homes use this schedule.
- Include validated `inventory_check_seconds` (600 here). Cycle/check records snapshot it with rule version. Signup will create/assign memberships at rollout; current work uses an explicit initial household, not a new signup UI.
- Keep existing global participant identity; introduce household memberships with household ID, participant ID, role, binding key, active/test state, activation/deactivation dates and language/channel preferences. Role belongs to membership. Initial live household still has one owner and one cook.
- Replace migration 004's global active-role uniqueness with household-scoped membership constraints. Require explicit household selection for a multi-membership sender unless trusted reply/session context identifies it; never choose authorization by LLM inference.
- Existing per-recipient/account WhatsApp window evidence stays tied to the real participant/account and authorized binding; household selection does not create another service window.
- Backfill verified legacy ownership to the initial household without rewriting raw capture payloads. Unknown legacy association must be inspected rather than invented. Preserve bindings, operation keys, content and media hashes; verify restore and recovery.
- Secrets remain private configuration. Resolve household and membership before model retrieval or outbound targeting. Household equality must be enforced across related records and writes, not merely supplied in a prompt.

### 2. `messages`

- `id`, `household_id`, `participant_id` (remote participant), `direction` (in/out), `channel`, `provider_message_id`, `reply_to_message_id`, `cycle_id` nullable.
- `message_type`, `original_text`, `provider_timestamp`, `received_at`, `created_at`, `language`, `visibility`, `processing_status`, `eligibility` (unclassified/accepted/late/not_inventory).
- Outbound rows identify the actual recipient, intended text, template identity if used, and source operation. Sent/delivered/failed evidence comes from message events, not an optimistic boolean set before the API call.
- Deduplicate by channel/provider message ID with household/account scope. Store each retry/status callback as an event if diagnostically useful, but never apply its business effect twice.
- Corrections and platform edits are represented as new message versions/events linked to the original. Preserve the text received rather than overwriting it during normalization.

### 3. `message_artifacts`

- `id`, `message_id`, `kind` (incoming_audio/outgoing_audio/transcript/corrected_transcript/normalized_text/tts_script), `version`, `text`, `storage_key`, `mime_type`, `duration_ms`, `language`, `provider_model`, `created_at`, `supersedes_id` nullable.
- Private media files live in a local non-repository data directory or private object storage, referenced by key. A temporary provider download URL is not durable media storage.
- Save all user-visible text/audio scripts, original audio, transcription attempts, and corrections during the trial; do not silently purge them after a day or replace them with a summary.
- Explicit removal is still possible. Track retention decisions and backups; deleting a record must account for derived facts and source re-extraction if those features are later enabled.

### 4. `meals`

- `id` (stable library ID), `household_id`, `name`, `category`, `components_jsonb`, `evidence_status`, `enabled`, `aliases_jsonb`, source references, timestamps.
- Existing B13/B14 corrections and retired L07 persist. Dinner can be owner-enabled alongside breakfast/lunch. No catalog import or activation has happened yet. Stable library IDs are scoped to the household; equal labels in two homes do not imply shared facts.
- No generated ingredient list or preparation method is required to activate a dish now.

### 5. `cycles`

- `id`, `household_id`, `target_date`, configured `meal_group_key`, requested categories, group/rule snapshot, `rule_version_id`, date basis, `state`, `version`, `initiating_message_id`, participant binding references, `created_at`, `closed_at`.
- `selected_meals_jsonb`, `owner_baseline_version`, `checklist_message_id` (primary Hindi audio), `checklist_delivered_at`, `deadline_at`, `finalization_status`, `summary_message_id`, `final_snapshot_jsonb`.
- States: choosing_meals → awaiting_owner_ingredients → awaiting_checklist_delivery → checking_inventory → finalizing → summary_sent. Cancellation/failed processing are explicit outcomes, not fabricated success.
- Proposed identity includes household + target date + configured meal group. Store date basis (household default / explicit wording / existing request / clarification) and source/version. Resolve no-date rules at original message time in the household timezone; later retries/profile edits cannot shift an existing cycle. Duplicate pings resume it; closure cannot be silently reopened. Final constraints await approval; no migration applied.
- Handoff snapshot links selected-meal version, owner-baseline version and exact outbound text/audio. Freeze and validate both together so a menu cannot drift from its checklist. Any post-send correction is separately versioned and recorded, never an overwrite of the sent evidence.
- Database invariant: `deadline_at = checklist_delivered_at + snapshotted_inventory_check_seconds` once delivery is established. Initial household uses 600. Duration/rule version and t0/deadline cannot change on retry, restart or a later profile edit.
- Track attributed meal progress separately (e.g. prepared_reported with source/time); it cannot mark inventory complete, infer eaten/liked or fulfill household restock tasks.
- Optional `owner_reported_ordered_at/source_message_id` can record an unsolicited owner report. Default unknown, never inferred from summary delivery; no ordering step is added to the flow.

### 6. `cycle_events`

- `id`, `cycle_id`, `sequence`, `event_type`, `actor_participant_id` nullable, `source_message_id` nullable, `occurred_at`, `recorded_at`, `payload_jsonb`, `schema_version`, `idempotency_key`.
- Event examples: options_shown, selection_made, selection_revised, meal_skipped, owner_ingredients_submitted, checklist_delivered, check_started, cook_confirmed_all, deadline_closed, summary_sent, late_input_rejected, processing_failed, owner_reported_ordered.
- Store the actual choices shown (IDs, names/order, selection-round ID), selections, and explicit reasons. This supports later choice analysis without guessing what alternatives were offered.
- `sequence` is a durable cycle processing order; it is not a substitute for original source chronology when interpreting conflicting cook messages.

### 7. `cycle_items` and `ingredient_changes`

- Add household-owned ingredient/alias records with source evidence. Every baseline item/change links to household and cycle/version. Availability remains a dated, attributed stock report, not a timeless ingredient attribute or inferred current pantry.

- Item: `id`, `household_id`, `cycle_id`, optional household ingredient ID, normalized display name, original name, owner-supplied quantity text nullable, `introduced_by`, `source_message_id`, `baseline_version`, `current_status`, `confirmation_status`.
- Suggested statuses: proposed_purchase, reported_available, reported_needed, removed, uncertain. Confirmation is separate: unchecked, explicitly_checked, globally_confirmed, disputed.
- Change: `id`, `cycle_id`, `item_id` nullable, source message/artifact, `operation` (add/remove/confirm_available/confirm_needed/correct), raw phrase, normalized value, source chronology, accepted/late/ambiguous status, interpreted version, resulting item version, timestamps.
- A unique normalized name can aid duplicate detection, but do not globally merge similar ingredients blindly. Keep raw labels and allow unresolved identity.
- Owner baseline and final snapshot are immutable versions. Changing current state does not erase the list originally sent to the cook or later sent to the owner.
- After close, accepted message IDs are frozen. A delayed transcription may complete the effect of an already accepted message; it cannot admit a newly late one.

### 8. `model_runs`

- `id`, `cycle_id` nullable, related message/artifact IDs, `purpose` (transcribe/interpret/render/tts), provider, deployment/model/version, `prompt_version`, relevant input record/version references, request time, completion time, status/error.
- Save application-visible request/response content needed to diagnose behavior, including structured interpretation and final text; do not claim to capture a model's hidden reasoning.
- Record token/audio/character usage, reported latency, estimated cost/currency and pricing-version basis when known. Mark costs unknown rather than inventing them.
- Keep private content in restricted database/artifact storage, not ordinary console logs. Never store API keys or auth headers.
- A model interpretation is not an executed action. Link to the validated cycle event/outbound operation that actually followed it.

### 9. Durable jobs / outbound operations

- Use pg-boss-managed tables for queue execution; maintain application-level outbound operation records where needed for correlation: operation ID, cycle/version, recipient, message ID, deduplication key, status, attempts, provider outcome, timestamps.
- Timer job uniqueness: cycle + checklist version. Final summary uniqueness: cycle + final snapshot version + recipient + output kind.
- Mark effects and intended sends transactionally. Use bounded retries; a transport timeout is ambiguous and must not create an unbounded duplicate send loop.
- On startup, reconcile overdue cycles from database time. Record scheduled deadline versus actual dispatch time to analyze downtime.
- A successful webhook response acknowledges ingestion, not that a WhatsApp recipient read a message.

## Proposed selective memory extension — basic lifecycle in revised T07/T08

The latest request brings basic source-backed extraction/reconciliation into the proposed milestone. Only in-scope messages may create derived facts; explicit authorized facts, uncertain candidates and temporary events are distinct. No runtime memory tables or migration exist yet. Recipe autofill and broad inferred profiling remain deferred. See MEMORY_DESIGN.md.

### `memory_records`

`id`, `household_id`, `subject_participant_id` nullable, `kind` text, `value_jsonb`, `scope`/audience, `status` (candidate/confirmed/superseded/expired/deleted), `assertion_kind` (explicit/inferred), `stated_at`, `valid_from`, `valid_until`, `created_at`, `updated_at`, `version`, `supersedes_id`. Record extraction/policy version and source authority; active retrieval excludes expired/deleted/superseded facts. Runtime profile/rule changes require owner authority.

Kinds are extensible text values, such as like, dislike, ingredient_relationship, communication_preference, preparation_preference, or temporary_exception. Do not add one hard-coded SQL column per new tag.

### `memory_sources`

Memory record ID, source message/artifact/cycle-event/change IDs, extraction-run ID, and evidence role. Several observations can support a candidate, and a later explicit correction can contradict it. Source links must be real foreign keys or validated references, not unsourced prose.

### `tags` and `memory_tags`

Household-scoped normalized tag names, optional category/description; a many-to-many association to memories. Tags label a record; they do not by themselves make it true or authorize use.

### Optional explicit `meal_ingredient_links`

Meal/recipe identity, ingredient identity/text, relation type (explicit_owner_mapping/candidate_association), sources, status, validity/version. Only create a confirmed mapping from an explicit statement or owner review. A combined breakfast/lunch grocery list, an item in stock, or an item not ordered cannot establish a complete recipe ingredient relationship.

Derived summaries and aliases can be added later with source/version coverage. The raw evidence and current cycle remain authoritative. No vector index or graph database is required by this schema.

## Proposed household restock requests — persistent work, not a fact cache

- `household_restock_requests`: ID, household, ingredient reference optional, original/normalized name, explicitly supplied quantity text, reporting member/source, reported/recorded time, version, state (open/ordered_awaiting_receipt/resolved/cancelled), resolution source/time and unresolved conflict. No dish/cycle is required to record a shortage.
- Append-only `restock_events`: request ID, household, event/source, previous/resulting version, changes, validity/time and idempotency key. Partial receipt and changed quantity retain sources; ambiguous quantities are not arithmetically invented.
- `restock_presentations`: request/version, household, cycle, final snapshot/version and linked send operation/outcome. Presentation is orthogonal to need/fulfillment state. Request IDs/versions freeze alongside accepted intake; later events cannot silently change the saved summary.
- Match duplicate reports within household and unambiguous item identity; distinct needs for a resolved item create a new episode. Repeated reports do not add quantities. Database transactions/version checks prevent racing closure from losing an update or presenting a duplicate as a new need.
- Only explicit received/available/cancelled evidence resolves a shortage; owner-reported ordering is ordered-awaiting-receipt, not delivered. Open needs remain pending across cycles/restarts and appear as previously unconfirmed when already presented. No mandatory order-confirmation prompt is added.
- After a closed checklist cutoff, a clearly new ongoing household need may enter this queue, not the closed list. A mere late correction is not automatically promoted to next-cycle work. This is the explicit exception to the old no-carryover policy.

## Scope outcomes and context lineage

- Persist per-message scope classification (permitted/mixed/unsupported/uncertain), policy version and allowed intent/source references. Unsupported portions are excluded from derived memory and general responses; raw evidence stays in the private capture store.
- Model runs reference exactly which rule/fact/task/request versions entered context. Corrections/deletions invalidate affected cached context; deletion tombstones prevent re-extraction from retained sources. Expiry of active context does not delete raw history.
- If nonurgent candidate reconciliation is asynchronous, track source/checkpoint/status durably and idempotently. Explicit restock/state saves occur before acknowledging completion; no invented background-work success.

## Indexes and integrity checks

- Unique inbound provider ID per channel/account; proposed cycle uniqueness includes household/target date/configured meal group. Keep transport identity global to the actual account while scoping business effects, memberships, catalog and aliases to the household.
- Household consistency on foreign-key relationships and all history retrieval/outbound validation. Versioned profiles and cycle snapshots retain the rule basis used at the time. Test two households with conflicting rules and equal item labels.
- Messages indexed by participant/conversation + time, cycle + time, and reply-to.
- Cycle events indexed by cycle + sequence; unique idempotency key where supplied.
- Due cycles indexed by state + deadline; unique finalization operation.
- Ingredients/changes indexed by cycle, item, and source message; foreign keys preserve source traceability.
- Artifacts indexed by message + kind + version; model runs by cycle/purpose/time.
- Use transactions/row locks or compare-and-swap versions for closing and item edits. Do not attempt to enforce all invariants through prompts.
- Store JSONB only for flexible payloads; keep filterable identity/time/state/source columns relational.

## Questions the stored data should answer

- What options did the owner see, select, reject, or change, and what reasons did they explicitly give?
- Which owner-supplied ingredients did the cook remove/add, and why?
- How long did delivery, stock checking, transcription, interpretation, and final dispatch take separately?
- How often did late corrections arrive, and what were they? Were they excluded correctly?
- Was an incorrect item caused by speech recognition, normalization, source ordering, application logic, or an owner/cook input?
- How much did each cycle cost using actual provider usage/rates?

These are future analytical questions, not results or metrics already collected. A simple owner-only export/query is sufficient initially; no public dashboard or external analytics platform is required.
