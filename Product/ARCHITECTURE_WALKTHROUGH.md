# Pimi: the complete implementation walkthrough

## Household-led reliability amendment — checked, not deployed

**Subsequent release:** the amendment was installed/preservation-verified and resumed17October17:05:42UTC. Deployed evidence includes the one-time India timezone approval and unchanged other household data. Main now runs this household-led contract; candidate descriptions below remain historical verification context.

The new candidate adds `household-conversation.ts`, `household-conversation-model.ts`, `meal-sessions.ts`, `meal-model-roles.ts` and `meal-bootstrap.ts`. Main selects the household-led contract; legacy meal-turn logic remains compatibility code. Sessions and permission provenance live in the existing JSON meal projection, with domain/PostgreSQL ownership checks; no SQL migration or table was added. The latest runtime audit covers101application files.

Current-session retrieval replaces broad recent-chat context for the new path. Old transient tasks do not carry into a new session even when completion is unknown. Durable memory and the pre-existing saved catalog remain available; new one-off recipes are explicitly session-only. Source/role/date/action checks constrain the model, while interpretation, natural wording, source reading and semantic review remain model-assisted. Accepted facts, needed clarification and optional sharing have independent outcomes. Text commits before separately rendered/reviewed voice, and known date/count headings are sourced from the meal record. Optional source jobs and background memory are independently bounded; model-role overrides fall back to the existing deployment. The older walkthrough below describes its dated deployed baseline, not this still-unreleased candidate.

## Coordination-foundation amendment — deployed 17 October 2026

This amendment was installed16October19:33UTC/resumed19:45UTCunder owner approval, preserving existing data and settings. Active release checkpoint.

The 16October candidate adds [meal-coordination.ts](src/meal-coordination.ts), bringing the working-tree source count to81and candidate application audit to96files; SQL tables remain36. It introduces reviewed household interaction receipts inside meal commits, richer per-channel/receipt context, one model-authored multi-meal reply, compatible message composition without artificial preparation grouping and per-outgoing audio artifact identity. Raw other-person chat is not copied; summaries need a separate sharing decision. Older exchanges offer explicitly limited provenance only. Public metadata is not a new action permission.

The final amendment passed473isolated tests,160native meal tests and7budget checks. The owner-approved48+6Azure round is complete at54/54, with selected repaired real-model successes and retained initial failures/timeouts—not a clean first-pass or audible/phone acceptance claim. Shared replies preserve their approved household content across later meal edits; Hindi script errors are caught before downstream speech validation, and a failed unclassified input can be reported without inventing its topic. It is now deployed. The main walkthrough below describes the previous handoff-recovery baseline and retains its historical80-module/95-file counts and source-review evidence; use this amendment and its contract for the new behavior.

Source-reviewed **16 October 2026**, covering the `handoff-recovery` implementation deployed15October20:24UTC and resumed20:26UTC. Release evidence establishes that deployment; this walkthrough did not change code, call providers, or retest the live service. Examples below are synthetic, not private chat exports. Approved review scope.

## The short answer

Pimi is a **custom TypeScript household application with an LLM inside its decision loop**. A continuously running backend receives WhatsApp events, reconstructs household state, asks an Azure-hosted model to propose changes and messages, validates them, saves accepted work, and separately delivers it.

Its apparent memory comes from **stored application records and retrieved conversation evidence**, not from training the model after each conversation. Its reliability comes partly from application code and partly from fallible model judgments. It is not all hardcoded, and it is not an unconstrained agent.

The important distinctions are:

| Label | Meaning | Example |
|---|---|---|
| **Code** | An executable check, reducer, algorithm or literal response written by developers | Reject a cook instruction without a valid meal reference |
| **Configuration/data** | A value stored for this deployment, household or participant | Owner's text language; selected recipe; model deployment |
| **Prompt** | Developer-written instructions interpreted by the model | Be concise; do not mistake ordering for arrival |
| **LLM judgment** | A model interprets meaning, chooses an action or writes text | Determine whether a sentence reports stock or asks to edit a recipe |
| **Provider** | An external service's behavior and constraints | WhatsApp delivery; Azure inference; ElevenLabs transcription |

**Prompt rules are hard-authored, but they are not mechanically guaranteed.** For example, the model chooses `scope=status`; code then forbids state changes and other-recipient actions for that scope. Code does not itself understand every possible wording of a status question.

## 1. What is actually running

```text
Owner WhatsApp              Cook WhatsApp
       \                      /
        Meta WhatsApp Cloud API
                  |
            HTTPS webhook
                  v
          Firebase Hosting
                  |
        Cloud Run gateway service
                  |
      private network + mutual TLS
                  v
       Cloud Run worker pool: one worker
       Node.js / TypeScript application
          |             |             |
          v             v             v
     Cloud SQL       Azure LLM    ElevenLabs
    PostgreSQL       Responses     STT / TTS
          |
     private GCS media + separate backup archive

Operator browser -> Firebase Google sign-in -> same gateway
                 -> protected setup / review / meal-board pages
```

- **Firebase Hosting** provides the stable public web address.
- **Cloud Run gateway** forwards requests to the private worker. It does not decide meals or run the conversational model.
- **Cloud Run worker pool** runs the actual application continuously, including its background polling loops.
- **Cloud SQL/PostgreSQL** is the authoritative application database. This is not a Firestore-backed chatbot.
- **GCS** stores media, with a separate archive bucket for backups.
- **Secret Manager** stores provider secrets and internal credentials; the app resolves exact secret versions.
- **Firebase Authentication** authenticates human operators of the web console. WhatsApp participants are recognized through a different path: their registered phone/household bindings.
- **Azure** runs conversational, review, learning and vision requests.
- **ElevenLabs** transcribes audio and synthesizes selected speech.

This is a modular backend application behind a small gateway, not dozens of independently deployed AI agents. Multiple classes and async loops live in the same worker process.

**Sources:** [cloud entry](src/cloud-entry.ts), [gateway](src/cloud-gateway.ts), [worker discovery](src/cloud-discovery.ts), [main wiring](src/main.ts), [deployment operations](scripts/cloud-live.ts).

### Implementation stack

- Node24.21.0 in the checked Docker image; TypeScript runs directly using Node's type-stripping support.
- Built-in Node HTTP/HTTPS servers and server-rendered HTML. No React/Next.js/Express application layer is used here.
- Two direct production npm dependencies: `firebase-admin` and `pg`; their transitive dependencies are additional code.
- FFmpeg/FFprobe for local media inspection, sampling and conversion.
- Cloud SQL Auth Proxy for the database connection.
- The audited runtime contains80TypeScript source files,13SQL migrations and2package manifests. `node_modules` is separate from that95-file application audit.
- No LangChain/LangGraph, vector database, Redis or pg-boss dependency is part of the current implementation. Older design documents can mention things that were never adopted.

**Sources:** [package manifest](package.json), [Dockerfile](Dockerfile), [runtime image audit](scripts/audit-runtime-image.ts).

## 2. Startup and the active-versus-legacy switch

`cloud-entry.ts` selects a mode. The same image can run as a gateway, worker, migration command, backup/restore job or explicit verification job.

Worker startup:

1. Validate deployment settings and start a loopback Cloud SQL proxy.
2. Open `PostgresStore`, acquire its exclusive database advisory lock and validate migration checksums.
3. Read versioned settings; resolve pinned Secret Manager references.
4. Configure operator authentication, durable media and internal mutual TLS.
5. Install the hosted context and enter `main.ts`.
6. Reconstruct phone/household bindings and initialize the selected household runtime.
7. Bind public health and private HTTPS listeners before enabling queued work.
8. Register the worker's current private IP in private DNS and start the worker loops.

The **active conversational route** for the current household is:

```text
Receiver -> MealRuntime -> MealWorkspace / model / reviewer
                       -> meal_commit -> MealDelivery
```

`PIMI_MEAL_HOUSEHOLDS` selects existing households for this route. A newly provisioned meal-mode household can also opt in through its persisted `meal_home_ready` event.

Older `Coordinator`, `AgentDelivery`, `ThreadSupervisor`, `AgentReminders` and `MemoryLearner` objects still exist in the application wiring, but their household filters exclude meal-mode households. Some helper functions in their modules remain reused. **A source file's existence does not mean its old workflow runs for you.**

The original household also retains an empty structural kitchen bootstrap needed by the hosted startup guard. That is why the reset created a blank shell rather than deleting every structural record.

**Sources:** [startup and route selection](src/main.ts#L41-L99), [meal policy selector](src/meal-policy.ts), [hosted context](src/hosted-context.ts), [database owner lock](src/postgres.ts#L61-L98), reset evidence.

## 3. A WhatsApp message's complete journey

### A. Receive and authenticate

Meta calls the webhook. Pimi checks the request's HMAC signature, configured business account and sender number, envelope shape and size. It accepts messages only from currently permitted participant identities.

The application derives a stable incoming key from the business sender ID and Meta's message ID. Repeated delivery of that same event is detected before adding another message.

**Code decides authenticity and routing. The LLM is not consulted for this.**

### B. Save before acknowledging

Pimi records the original event and its message projection in a database transaction before returning `EVENT_RECEIVED` to Meta. The slow AI and outgoing-message work happens afterward.

Thus an HTTP200webhook response means the input was handled/persisted, not that the model answered or the user received a reply.

### C. Admit it to processing

The receiver checks the current participant binding, supported input type and message age. The active route supports text, interactive replies, audio when enabled, images, video and reactions. Old/out-of-window or unsupported inputs are recorded as skipped.

Work is serialized per household. Different households can have concurrent async work, but they still share one owning backend/database writer. Newer inputs are checked again before committing or sending stale work.

### D. Normalize the input

- Text: use its body.
- Button/list tap: find the exact previously issued choice, validate its recipient, version, delivery and unused status.
- Audio: download, verify, persist and transcribe it, then use the transcript.
- Image: preserve the image and its caption; an unexplained image does not automatically become a recipe.
- Video: preserve/request the relevant source work; the caption expresses intent.
- Reaction: present it as a reaction, not proof of purchase, delivery or cooking completion.

### E. Complete setup if necessary

Before normal meal reasoning, an incomplete communication setup is handled through the deterministic setup flow. Substantive messages arriving during setup are retained for later reconciliation instead of blindly executed immediately.

### F. Build a fresh context packet

Pimi selects current household data, permitted memory, recent conversation and real execution outcomes. It does not send the entire database on every request.

### G. Ask the model for a structured proposal

The model returns either an allowed tool request or a structured turn containing proposed facts and messages. It never receives unrestricted SQL, shell access or permission to directly send WhatsApp messages.

### H. Validate, review where required and commit

The application applies proposed operations to an in-memory working copy. It checks code constraints and requests a separate model review for specified consequential cases. Only accepted state changes/outgoing records are committed.

### I. Deliver separately

`MealDelivery` checks current recipients, preferences, dates, meal versions, pending input, quiet-hour applicability, reply windows and dependencies. It then records each send attempt before calling Meta and records the result afterward.

### J. Capture receipts and learn if eligible

Later Meta callbacks record sent/delivered/read/played outcomes. Eligible successful turns may also schedule a bounded learning job.

**Sources:** [receiver](src/webhook.ts#L74-L217), [participant bindings](src/participants.ts), [meal runtime](src/meal-runtime.ts), [delivery](src/meal-delivery.ts), [SQL projections](src/postgres.ts#L280-L367).

## 4. What the LLM actually receives

Each call is assembled by the application. The core ingredients are:

1. A developer-authored instruction string: identity, scope, policy and conversational guidance.
2. A structured context packet built from stored data.
3. A finite tool/schema definition, when tools are offered.
4. For a repair, the previous tool results or bounded validation feedback.
5. For supported image/video-source work, image data along with the relevant text evidence.

The ordinary context currently includes:

| Context element | Selection |
|---|---|
| Current/future needed meals | Up to12, sorted by date |
| Recent past needed meals | Up to3, explicitly labelled history |
| Active dishes | First30active entries; focused dishes include ingredients/method/yield |
| Permitted memory | Last12eligible entries |
| Recent messages | Last8incoming messages from this participant, each clipped to1,200characters |
| Recent outgoing/execution context | Last6outgoing records; other participants' private message text is omitted |
| Failure context | Up to3recent failures for this speaker, with saved error/delivery evidence |
| Current communication settings | The actual participant record |
| Special continuity evidence | Pending clarification, joined fragments, deferred setup requests, source-job result, queued instructions or retry context when relevant |

This is **custom context assembly**. It is not an embedding similarity search. The bounded selections can omit an older relevant detail. The model can request extra recall, but the recall implementation itself has limits.

Source-bound clarification is a special case: Pimi reconstructs the records at the time it asked a question so a later short answer can retain the original stock/date context beyond the recent-eight-message window. Code checks recipe, quantity/headcount and date compatibility; the model still interprets what the source actually confirmed.

Requests use Azure's Responses API with `store:false`. Pimi supplies its own context rather than relying on server-side conversation chaining. This flag is not a blanket promise about provider retention policies. The app also stores the request/response privately for debugging.

**Sources:** [context construction](src/meal-model.ts#L85-L94), [runtime context and clarification](src/meal-runtime.ts), [Responses client](src/agent-model.ts), recorded Azure deployment alias.

## 5. Which model is used, and how many calls happen

The application reads the Azure endpoint and deployment name from saved configuration. The recorded deployment alias is **`gpt-5.6-luna`**. An Azure deployment alias is configuration, not a model hardcoded into every function; this review did not independently query the provider's current model inventory.

Different jobs use the same configured model with different prompts and schemas:

| Purpose | What the model does |
|---|---|
| Meal coordinator | Interprets input, chooses tools/operations, writes text and optional speech |
| Meal reviewer | Checks a proposed turn against source, state and recipient contracts |
| Speech reviewer | Compares final text with proposed speech |
| Memory learner | Extracts bounded inferred preferences/lessons and eligible descriptive routines |
| Image/source continuation | Interprets supplied source text or image samples under the original request |

These are separate requests with different roles, not independent autonomous services or separately trained models.

The foreground loop allows **at most3calls**, including review. A tool call on the first request may be followed by a final draft and review. A rejected wording correction can use the remaining call for re-review of that same corrected proposal. The app does not increase the budget indefinitely.

**Three calls is not the total cost ceiling for a whole conversation turn.** Transcription, later source continuation, speech review, TTS, learning and a permitted transient retry can add separate work. A setup choice can take no conversational model call; a text answer can take one; an action commonly takes coordinator plus reviewer; a voice/source exchange can require several provider operations.

**Sources:** [configured model](src/config.ts#L66-L71), [model client](src/agent-model.ts), [foreground and background calls](src/meal-runtime.ts), [voice providers](src/elevenlabs.ts).

## 6. Tools and structured operations

The model has eight declared tool types:

| Tool | Implemented behavior |
|---|---|
| `get_meal_context` | Read a referenced meal or bounded current meals |
| `find_dish` | Match active dish names/aliases using case-insensitive substring matching |
| `recall_household` | Search eligible memory and this speaker's historical input text |
| `research_meal_options` | Queue a bounded public recipe search |
| `inspect_recipe_source` | Queue inspection of a public recipe/YouTube URL |
| `inspect_recipe_video` | Queue the current authenticated uploaded video |
| `inspect_recipe_image` | Queue the current authenticated image |
| `save_dish_draft` | Stage a dish record under domain and review rules |

Tool arguments are parsed and checked against the offered schema. A tool not offered in that request is rejected. Up to4tool calls from one response are processed; the remaining foreground slots disable tools to reserve completion/review.

The final turn contains `scope`, `decision`, `observations`, `messages` and `requiresReview`.

- Scope: meal, stock, communication, status or unrelated.
- Decision: reply, wait or silent.
- Observations: finite operations such as selecting a dish, changing headcount, reporting readiness/procurement/cooking, updating communication settings, or remembering/forgetting something.
- Messages: recipient role, meal reference, topic, text, optional speech, choices, reaction and contact claims.

The model proposes these values. Application functions execute the permitted operations. A generated phrase such as “I told the cook” has no delivery power by itself.

**Sources:** [tool and response schemas](src/meal-model.ts#L1-L37), [tool executor and staging](src/meal-runtime.ts), [domain reducer](src/meal-domain.ts).

## 7. State: what Pimi knows about a household

Current meal state is a JSONB projection in `meal_outcome_state`. Its records have stable IDs, versions, source references and update times.

| Record kind | Important contents |
|---|---|
| `profile` | Timezone/confirmation, household size, usual occasions, planning lead, proactivity, default checker, quiet hours, follow-up policy, learning setting |
| `member` | Bound participant, role, text language, audio language, setup confirmation |
| `dish` | Name/aliases, occasions, ingredients/quantity strings, method, sources, yield, draft/active/retired state |
| `meal` | Date/occasion/serving slot, headcount, chosen dishes, requirements, stock readiness, shortages, procurement, cooking, question/next actor/wake |
| `memory` | Scoped preference/routine/lesson/knowledge, evidence and validity |
| `opportunity` | A completed stock-check episode used for deterministic checker-pattern learning |
| `source_job` | Original requester/input, operation, saved result, lifecycle and context hash |
| `outgoing` | Proposed deliverable message, dependencies, language/meal versions, text/speech/choices and sending intent |

### The three meal states are deliberately separate

```text
Ingredient readiness: unknown / checking / missing / ready
Procurement:           unknown / not_needed / needed / ordered / arrived
Cooking:               unknown / preparing / ready / issue
```

“Ready” in ingredient readiness does not mean the meal is cooked. An order is not an arrival. A message being sent is not evidence that a person started cooking.

These state vocabularies and transitions are code. The LLM interprets which observation the user's words support.

There are also hardcoded derived effects: changing requirements invalidates the old ingredient check; a new headcount invalidates readiness; selecting different dishes clears incompatible state; a ready stock report defaults procurement to `not_needed`, and a missing report to `needed`, unless a separate procurement operation updates it. Thus the fields have different meanings but some updates are intentionally coupled in code.

Ingredients and quantities are mostly strings. This is not a complete unit-conversion, nutrition or physically verified inventory engine. Occasion names are data in the active meal model; the old fixed breakfast/lunch/dinner categories should not be confused with every limit in the current model.

A blank meal profile starts with **UTC and `timezoneConfirmed=false`**. Calendar calculations use the stored timezone; a phone's country code does not automatically establish the person's local day. Until a timezone is established, relative dates near local midnight are therefore a real interpretation risk. Source-date and response-date handling does not eliminate an incorrect timezone assumption.

**Sources:** [record definitions](src/meal-domain.ts#L18-L31), [operations/transitions](src/meal-domain.ts#L99-L203).

## 8. How state is persisted and reconstructed

Pimi has an **event-sourced core with transactional projections**:

```text
Original event / accepted change
             |
             v
      capture_events entry
             +---- same transaction ----> current SQL projection
             |
             v
    in-process event cache + derived indexes
             |
             v
       reconstructed household state
```

`PostgresStore.append` writes the event and associated SQL updates together, commits, then updates the process cache. For a meal commit it checks household revision, record versions, known record kinds, member ownership and relevant source bindings.

`stateOf` rebuilds meal records from `meal_commit` events, with an incremental cache. The SQL JSONB projection is also maintained for consistency and inspection. Merely deleting that projection does not erase the old events that can rebuild it.

At startup, capture events are read in pages of200. Large provider trace fields can be compressed losslessly in RAM when worthwhile; getters inflate them on demand. Indexes group events by kind/key. These are cache/storage optimizations, not AI summaries.

Not every table is append-only: current projections and settings are updated, while version/event records preserve history. “Append-only” describes normal application behavior, not an unbreakable database prohibition on authorized administrative deletion.

### Important review boundary

The current meal table's SQL write path **does not independently perform semantic review**. It enforces structural/version/household constraints. The TypeScript runtime decides when review is required and enforces its result before a normal commit.

The older coordinator's SQL path has a different review-hash linkage. Do not transfer that old guarantee to the new meal path just because both use PostgreSQL.

**Sources:** [store transaction](src/postgres.ts#L128-L141), [meal SQL checks](src/postgres.ts#L178-L200), [legacy review linkage](src/postgres.ts#L213-L239), [state replay](src/meal-domain.ts#L61-L67), [cache](src/capture-cache.ts), [event index](src/event-index.ts).

## 9. Memory: five different things people call memory

1. **Conversation history:** original messages, transcripts, replies and receipts.
2. **Working context:** the bounded slice supplied to the current model call.
3. **Household operational state:** dishes, meals, stock, orders, roles and settings.
4. **Explicit/inferred memory records:** preferences, lessons and descriptive routines.
5. **Operational history:** attempts, failures, completed jobs, deduplication keys and delivery outcomes.

These are different stores/views of evidence. Remembering a recipe is normally a `dish` record, not a free-form memory. Remembering “five people for this lunch” is a meal headcount, not necessarily a permanent household size. Remembering text language is a `member` setting.

### A. Explicit memory

For a request such as “For my meals, use less oil,” the model decides whether this is a standing personal preference, a shared household rule or a one-meal instruction. If it proposes a memory operation, code constructs and validates a record.

An abbreviated example:

```json
{
  "kind": "memory",
  "topic": "food.oil",
  "value": "Use less oil in my meals.",
  "category": "preference",
  "audience": "self",
  "basis": "explicit",
  "mealId": null,
  "expiresOn": null,
  "status": "active",
  "version": 1
}
```

The real record also has an ID, binding, source, supporting source keys and timestamps. Its identity is derived from topic, audience/subject, meal scope and expiry. Case-insensitive topic identity and exact scopes are code decisions; choosing a useful topic and value is model work.

Code protects explicit memory from being overwritten by inferred memory. Ordinary shared memory requires owner authority; qualified descriptive routine learning is a narrow exception. A one-meal/dated memory can have `mealId` and `expiresOn`.

**Not every explicit memory write gets a separate reviewer call.** A supported same-speaker, non-conflicting foreground memory proposal can be handled by the coordinator and domain checks alone. Review is conditional on the turn's risk/operations.

### B. Inferred preferences and lessons

Certain successful turns append `meal_learning_due`, including relevant cooking/satisfaction/memory/procurement/attendance observations. Every15seconds the worker looks for an eligible unprocessed learning job.

The active learner:

1. Waits while that household has foreground/pending work.
2. Requires learning enabled and a current source/participant.
3. Skips test-origin and forgotten-source evidence.
4. Supplies the exchange, eligible existing memory and recent operational episodes to the model.
5. Accepts at most3inferred memory observations.
6. Permits only bounded memory categories/scopes—not messages, recipes, purchases or task mutations.
7. Rechecks the household revision before committing.

It uses **one bounded learning model call**, not the old two-pass memory learner. There is no separate model review of the active learner's result; domain restrictions and version checks are the additional safeguards.

It can return no change. Failure is recorded as a result such as `deferred`; that label does **not** by itself mean this job will automatically be retried, because the selector skips jobs with an existing result.

### C. Two kinds of routine learning

**Stock-check responsibility:** code examines the latest up to10completed, non-test opportunities for the same occasion and current cook binding. At least8distinct source events must exist, and all selected examples must agree on the checker. Then the pattern can be used when an explicit household/occasion rule does not override it. A changed cook binding invalidates the old pattern's applicability.

**Descriptive operational routines:** the LLM may describe planning, ordering or cook-arrival patterns only from qualifying independent evidence. The code requires at least8sources for the allowed routine topics. The model judges consistency and contrary evidence; these descriptions are not new permissions to contact, order or schedule.

The thresholds, lookback window and allowed routine topics are **hardcoded**. They are not learned model parameters or statistical confidence scores.

### D. Retrieval

Eligibility filters include active/forgotten state, participant/shared audience, meal scope, day-based expiry and applicable cook binding. Up to12eligible entries go into ordinary context.

`recall_household` then uses case-insensitive substring matching over eligible memory and this participant's original text history; it returns bounded matches. The LLM chooses the search phrase and interprets the returned material. There are no stored embeddings, similarity scores, vector search or fine-tuning here.

### E. Correction and forgetting

- `update_memory` preserves the record's identity/scope and adds source support; the corrected value becomes explicit.
- `forget_memory` changes the active record to `forgotten` and empties its value.
- Source-linked context suppression prevents the forgotten source from being reused through several ordinary memory/history paths.
- Support keys and historical events remain for suppression/audit; a record requires an explicit restore flag to reactivate, and the model must use that flag only for a genuine restore request.
- Expiry filters a memory out; it is not equivalent to securely erasing all historical copies.

**Forgetting in chat is not physical deletion of every original message, trace and backup.** The separately approved fresh-test reset cleared active stores and media while retaining recovery copies and content-free deduplication IDs. Its7-day GCS soft-delete retention also remained. That is a different operation from changing a memory's status.

**Sources:** [memory record operations](src/meal-domain.ts#L139-L159), [retrieval filters](src/meal-domain.ts#L68-L75), [checker learning](src/meal-domain.ts#L214-L224), [active learner](src/meal-runtime.ts#L638-L661), [legacy learner for comparison](src/memory-learner.ts), reset scope.

## 10. Onboarding, identity and permissions

The onboarding flow itself is predominantly code:

- Ask for a text language using translated literal prompts and native choices.
- Ask whether audio is wanted and which supported spoken language.
- Owner can provide initial cook communication settings; a cook can later correct their own settings.
- Preserve partial setup, validate old taps and avoid re-running completed choices.
- Defer substantive meal requests during setup, then reconcile them with later corrections instead of executing each old fragment separately.

Text language choices are a fixed list: English, Roman Hinglish, Hindi, Kannada and Tamil. Audio-language options are read from the configured ElevenLabs TTS model's capability response. If that capability lookup fails, the code does not invent supported languages.

Some typed setup answers also use a hardcoded alias table—for example, `English` maps to `en`, and `text only` maps to no audio. These setup matches and the stale-choice response do not require the conversational LLM. The permitted reaction emoji and the button-versus-list conversion are also code-defined.

Owner/cook roles are fixed role types, but actual phone identities and preferences are data. Meal-mode trial provisioning supports a primary owner, a cook and bounded additional owners. It is an authenticated operator function, not public self-service signup.

WhatsApp authorization is based on current registered bindings. A participant saying “I am the owner” does not rewrite their permissions. Selection, requirements, headcounts and procurement updates have explicit owner checks. Cook stock checks require appropriate delegation; cooking reports are a different operation. The model's interpretation of a report can still be wrong.

Changing a cook contact creates a new binding. Old pending messages, inferred checker responsibilities and context must not silently transfer to the replacement.

**Sources:** [setup flow](src/meal-setup.ts), [identity/bindings](src/participants.ts), [trial provisioning](src/trial-households.ts), [domain authority checks](src/meal-domain.ts), [operator controls](src/setup.ts).

## 11. Review and the recent repeated-message repair

Review is a separate Azure request using the same configured deployment and a reviewer prompt. It is not a human review, not a second vendor and not a guarantee of correctness.

The runtime specifically requires review for cases including recipe/requirement changes, source-derived changes, known ingredient stock-check handoffs, owner cooking reports, certain pending-clarification updates and messages to another participant. The model can also request review. Many ordinary same-speaker replies do not need it.

The review separates:

- Are the facts accepted?
- Is this recipe/requirement edit authorized?
- Are the proposed messages accepted?
- Can a bounded wording/language correction resolve them?
- Is a clarification or read-only answer needed instead?
- Is there a separately approved failure reply if this action does not finish?

The recent defect combined three behaviors: missing meal references were checked after review, rejected wording repairs generated another whole proposal without a spare review slot, and explanation/status questions re-entered the failed contact action. The same literal fallback then answered several different inputs.

The deployed repair:

1. Checks missing meal links early for pure handoffs, while preserving independent fact review when a turn also changes facts.
2. Treats rejected rewrites only as candidates and rechecks them before sending.
3. Enforces no side effects for a model-classified status-only turn.
4. Allows an independently approved answer-only replacement for a mistaken action draft.
5. Gives later turns speaker-scoped failure and execution evidence.
6. Uses separately reviewed contextual failure text when valid; otherwise uses localized, code-authored reason-specific text.

This last fallback is still hardcoded. It is more informative, but it is not evidence that every failure response is generated by an LLM. A status question misclassified by both model and reviewer remains a semantic risk.

**Sources:** [coordinator/reviewer/runtime](src/meal-runtime.ts), [prompt and schema](src/meal-model.ts), exact diagnosed failures and release tests.

## 12. Outgoing delivery and why an answer can be held

An outgoing record is an intent to send, not a sent message. Before each part, the sender checks:

- Participant still exists and has the same binding.
- Language/preferences and referenced meal/dish versions are current.
- The meal is not obsolete/cancelled for that action.
- The render date remains applicable.
- A newer pending input or failed update is not blocking the instruction.
- The recipient has an open WhatsApp reply window.
- Scheduled messages respect quiet hours.
- Any required earlier contact has an acceptable result.

Each recipient has a sequential delivery lane; different recipients' lanes can run independently. Text is sent before audio. Once the cook's text has a recorded Meta acceptance, a dependent owner acknowledgement can be released without waiting for cook audio generation.

That dependency is **API acceptance**, not proof the cook read, understood or carried out the instruction. Sent/delivered/read/played callbacks are recorded separately; physical meal completion still needs a human report.

Each text/audio/reaction part has a stable attempt key. If an attempt exists without a definitive result, Pimi marks it unknown rather than blindly resending. This reduces duplicates but can leave an action needing intervention. It is not an end-to-end mathematical exactly-once delivery guarantee.

When the cook window is closed or a plan changed, a current requester can receive a code-generated explanation. Several platform/date/hold notices are therefore literal localized templates, not fresh model prose.

**Sources:** [delivery checks and lanes](src/meal-delivery.ts), [Meta transport](src/meta.ts), [window calculation](src/participants.ts#L116-L127).

## 13. Voice: understanding and speaking

### Incoming voice

```text
Meta media reference -> authenticated download -> checksum/size validation
                    -> durable original file -> ElevenLabs Scribe v2
                    -> transcript artifact -> ordinary meal reasoning
```

STT uses automatic language detection, requests word timestamps and does not ask the provider to translate. The original audio and provider-stage evidence are retained; a transcript is an interpretation that can misrecognize ingredients, names or quantities.

### Outgoing voice

```text
Coordinator's text + speech proposal
              -> final-text/speech semantic comparison
              -> ElevenLabs Multilingual v2, configured voice
              -> MP3 -> FFmpeg mono Opus/OGG -> Meta upload -> voice message
```

The recorded selected voice is Paaro; the voice ID itself is saved configuration. Current TTS settings are code-authored: stability0.5, similarity boost0.75, style0, speed1 and speaker boost enabled. The actual voice output is synthesized by ElevenLabs.

If the final speech is definitely rejected and an original candidate was preserved, one separately validated fallback can be tried. Unknown/interrupted/malformed speech checks do not trigger repeated paid checks. STT/TTS attempts without trustworthy completion are not blindly regenerated after restart.

Language is not the same as output channel. Owner and cook each have separate text and optional audio settings. The present home's English/text-only and cookHinglish/Hindi-audio configuration is saved data, not a universal restriction on all future homes.

Code's script check is coarse: it can distinguish certain writing systems, but Latin-script Hinglish can pass a Roman-script check intended for English. Actual language/meaning quality remains model-reviewed.

**Sources:** [ElevenLabs calls/settings](src/elevenlabs.ts), [durable stages](src/voice-reply.ts#L24-L54), [active input and speech checks](src/meal-runtime.ts), [active speech delivery](src/meal-delivery.ts#L145-L156), [conversion](src/media.ts#L146-L174), historical voice choice.

## 14. Recipes, links, images and video

### Ordinary recipe knowledge

The model can understand ordinary food and propose a standard recipe when the user authorizes that path. That is model-generated content, not a retrieved household recipe or verified published source. A saved household dish is a versioned data record. The model must distinguish these origins.

### Public web recipes

The model chooses a bounded recipe query. Code calls a fixed **Bing RSS search endpoint**, returns up to5candidate results and can inspect a selected HTTPS page. It first looks for JSON-LD `Recipe` data, otherwise returns a bounded plain-text excerpt. This is not a full browser agent or arbitrary web automation.

The fetcher blocks private-network addresses, pins a checked public DNS result and repeats checks for redirects. It has size, redirect and timeout limits. Query checks block obvious email/long-number/URL content; they are not a universal sensitive-data classifier.

### YouTube links

Code normalizes supported YouTube URL forms, reads page metadata/description and tries bounded caption tracks. It labels captions as authored/automatic/translated when known, retains timestamps/truncation and can expose candidate linked recipe sources.

**The YouTube URL path does not watch video frames.** When captions are absent, it may only have a description or title. The result explicitly says visual coverage was not inspected.

### Directly uploaded images and video

- Images: checked JPEG/PNG, maximum5MiB. Background vision receives the actual preserved image, tied to the original request.
- Uploaded video: MP4/3GPP, maximum16MiB/5minutes and bounded dimensions. FFmpeg samples up to3frames—start, midpoint and near the final decodable frame—and scales them to640pixels wide. Available audio is extracted/transcribed separately.
- The model sees those frames and available transcript, not every frame of the video. Missing visual-only steps remain unknown.

### Background-source lifecycle

The foreground stages a source job and acknowledges it. A separate loop performs the fetch/extraction and stores the result. The main coordinator then continues the original request.

Jobs carry the source message, requester binding and a hash of relevant working context. New input from the same requester, changed household context, forgetting or a replaced participant can invalidate automatic continuation. This protects against stale edits, but its broad context hash can also cancel work after changes that a person might consider unrelated.

**Sources:** [source jobs](src/meal-sources.ts), [search and page extraction](src/meal-research.ts), [YouTube reader](src/youtube-source.ts), [media sampling](src/media.ts), [vision/source continuation](src/meal-runtime.ts).

## 15. Background work and reminders

These are timers inside the continuously running Node process—not a separate external job-queue product.

| Tick | Main purpose |
|---|---|
| Every1second | Delivery, eligible meal follow-through, source jobs and filtered legacy workers |
| Every2seconds | Drain newly persisted incoming work |
| Every15seconds | Eligible memory learning |
| At startup and every1hour | Check whether a daily backup is due |

Most ticks do not call a model. They first check for eligible work, active processing and household conditions.

Proactive planning requires confirmed timezone/communication settings and a saved schedule/lead time. Explicit follow-ups can work without enabling general daily planning, but need their own interval/cap and an unanswered eligible question. Quiet hours constrain scheduled contact; they do not automatically silence a direct reply.

There is no current automatic ten-minute stock deadline. Old inventory-timer code remains in compatibility modules.

A qualifying transient HTTP model error can schedule one delayed retry, after30seconds, tied to the original source and context. Network-uncertain operations are treated differently. Unknown sends and uncertain paid speech generation are not freely retried. After downtime, code re-evaluates recorded work and dates rather than pretending all missed deadlines are still current.

**Sources:** [timer wiring](src/main.ts#L138-L165), [wakes/learning](src/meal-runtime.ts#L567-L661), [follow-up configuration](src/meal-domain.ts#L106-L120).

## 16. Important hardcoded limits

These are the current source values, not universal platform limits or guaranteed end-to-end response times.

| Area | Current code value |
|---|---|
| Foreground coordinator/reviewer calls |3total |
| Foreground reasoning deadline |20seconds after input preparation |
| Source-continuation reasoning deadline |60seconds |
| Input debounce |500ms |
| Current input text |10,000characters |
| Foreground serialized context |44,000characters |
| Joined-fragment context |12,000serialized characters |
| Coordinator output allowance |4,000tokens |
| Meal reviewer output allowance |1,800tokens |
| Separately reviewed answer/failure text and speech |600 /800characters |
| Azure request client timeout |45seconds, also constrained by the supplied signal |
| Speech review |15seconds /600output tokens |
| Active memory-learning call |10seconds /1,400output tokens /at most3observations |
| Ordinary app message text |3,800characters at staging |
| Interactive body / choices |1,024characters /up to10choices |
| Native short buttons |Up to3; longer/larger sets use lists |
| Supported text-language menu |5fixed choices |
| General audio/video download size |16MiB |
| Voice/uploaded-video duration |300seconds |
| Image size |5MiB |
| TTS script |3,000characters |
| STT / TTS / Meta-send timeout |90s /60s /15s respectively |
| Per-request source jobs / queued per binding |4 /4 |
| Concurrent source-job household lanes |5 |
| Source job timeout setting |15s for text/URLs;90s for image/video work |
| Public page fetch size / redirects |2MiB /3redirects |
| Default durable-media cache |128MiB target; pinned/unconfirmed files are not evicted just to meet it |
| Checker-pattern learning |At least8distinct sources, latest up to10agreeing opportunities |
| Follow-up interval / cap |5–1,440minutes /0–5follow-ups |
| Operator session cookie |24hours |
| Typing refresh / maximum activity |20seconds /5minutes |

Audio preparation, provider calls and delivery happen across different phases. In particular, the20-second reasoning deadline does **not** mean a voice request must finish end to end in20seconds. Some sub-operations have their own timeout and do not instantly stop merely because another controller expired.

The old `Kitchen.admit` implements member/household hourly limits, but the active `Receiver -> MealRuntime` path bypasses that old admission function. Its old limits should not be advertised as an active global quota. Current size/call/job limits and sender allowlisting are real; they are not a comprehensive account-wide spending ceiling.

**Sources:** [runtime](src/meal-runtime.ts), [schemas/context](src/meal-model.ts), [domain](src/meal-domain.ts), [source jobs](src/meal-sources.ts), [media](src/media.ts), [provider calls](src/elevenlabs.ts), [Meta](src/meta.ts), [operator sessions](src/operator-auth.ts), [typing](src/typing.ts), [legacy admission](src/kitchen.ts#L62-L77), [active receiver routing](src/main.ts#L90-L98).

## 17. Security and data visibility

Implemented controls include:

- Verified Meta signatures and configured sender/account checks.
- Current household/participant bindings and role-bound operations.
- HTTPS gateway-to-worker **mutual TLS**; the worker verifies the gateway certificate identity.
- Private worker discovery through a validated private DNS record.
- Firebase Google sign-in, allowed operator UIDs, verified email, secure HTTP-only session cookie, same-origin checks and CSRF protection.
- Exact Secret Manager references rather than plaintext provider keys in the settings JSONB document.
- Private media with validated filenames, checksums and object-generation handling.
- HTML escaping, restrictive setup/login CSPs and bounded form/request bodies.
- Public-source fetching restrictions and prompt instructions treating source pages as untrusted data.

These are controls, not a security certification. The model still interprets some privacy/authority/meaning rules. The backend processes cleartext content and sends necessary content to Azure or ElevenLabs. `store:false` and private buckets do not make the application opaque to its own operators/providers.

The operator login is privileged administration, not a complete per-customer SaaS tenancy/auth product. The meal-board view is tied to the configured primary owner's permitted households; multi-home backend support does not mean all product/administrative UX is complete.

**Sources:** [operator authentication](src/operator-auth.ts), [protected setup](src/setup.ts#L26-L79), [TLS](src/internal-tls.ts), [discovery](src/cloud-discovery.ts), [settings/secrets](src/cloud-settings.ts), [secret adapter](src/cloud-secrets.ts), [meal-board scope](src/meal-view.ts).

## 18. Admin UI, diagnostics and tests

The web console is server-rendered HTML with administrative forms, not the main chat product. It supports provider configuration, token verification, pause/resume, cook-contact controls, controlled trial provisioning, explicit test sends, review/export and the meal board.

Token save checks Meta validity, messaging scope and configured sender access before replacement. It stores a fingerprint-bound checked time and reported expiry. It does not automatically renew tokens, and a previous valid check is not continuous revocation monitoring. This is why testing can stop when a temporary token expires even while `/health` remains reachable.

Health is also layered: a database-backed health response and saved credential presence are not proof a message can currently be delivered. Separate access checks and actual send/read outcomes provide different evidence.

Private diagnostics retain application-visible requests/responses, token usage when returned, timing, validation feedback, outgoing attempts and receipts. They do not capture hidden model chain of thought. Token counts are not verified monetary invoices. The code does not establish a production cost per meal just by recording them.

The latest release passed452isolated Linux checks,12focused native checks, typechecking and a95-file runtime artifact audit. Provider adapters are mocked in automated cases; real PostgreSQL, restart, backup and state-preservation checks cover other layers. Real phone conversations have previously exposed failures despite passing automated tests. The new release's whole-flow model/audio acceptance remains separate.

**Sources:** [setup](src/setup.ts), [token verification](src/whatsapp-token.ts), [private review](src/review-page.ts), [inspection projections](src/review-data.ts), release evidence, [isolated test runner](scripts/container-tests.ts), [artifact audit](scripts/audit-runtime-image.ts).

## 19. Backups, release and recovery

Cloud backup creates a consistent PostgreSQL snapshot/dump, content/table fingerprints and a media manifest in the separate private archive. Restore verification uses an empty disposable database and verifies restored content and archived media hashes. A successful file upload alone is not called a verified restore.

Normal release procedure is explicitly controlled: verify candidate, back up, pause, confirm work is settled, update the worker/gateway image, check database ownership and data preservation, verify a post-change backup/access, then resume. Building an image does not deploy it.

The earlier fresh-test reset was an exceptional, separately approved data operation. Ordinary code releases preserve records and events. Deleting only active memory/projection rows would not have been a full reset because event replay and legacy initialization could reconstruct them.

Application backups, source archives and private review exports can outlive active-context deletion. The reset retained those copies by the owner's decision and retained content-free incoming IDs to avoid replaying old known webhooks.

**Sources:** [cloud backup](src/cloud-backup.ts), [archive](src/cloud-archive.ts), [snapshot/preservation checks](src/live-cutover.ts), [release tooling](scripts/cloud-live.ts), reset record.

## 20. Hardcoded versus LLM: the complete practical split

| Behavior | Principal owner | Qualification |
|---|---|---|
| Pimi's identity/name and household purpose | Code + prompt | Not discovered by learning |
| Allowed roles and available tools | Code | Model cannot invent new executable capabilities |
| Actual users, chosen languages and voice ID | Configuration/data | Values can change through authorized flows |
| Initial language questions and menus | Code | Literal translated strings and choice logic |
| Understanding natural conversation | LLM | Fallible, even with structured output |
| Choosing whether an input is status/stock/recipe/etc. | LLM | Code enforces the chosen scope; semantic misclassification remains possible |
| Which observations to propose | LLM | Domain code checks permitted structure/transitions |
| Recipe content | User/source data or LLM proposal | Origin must not be confused with verified household knowledge |
| Ingredient availability / arrival / cooked outcome | Human reports interpreted by LLM | No sensor or retailer/cook integration verifies physical reality |
| Roles, versions, dates, stale sends and duplicate keys | Code + saved data | Deterministic checks with stated coverage |
| Whether a new instruction is semantically authorized | LLM reviewer + role/domain code | Not solved by SQL constraints alone |
| Normal reply and speech wording | LLM | Some notices, setup and recovery are literal code |
| Language script format | Code checks + LLM quality review | Roman script is not proof of English |
| Learning a personal preference | LLM proposal + code persistence | Does not retrain model weights |
| Inferred descriptive lessons | Bounded learning LLM + scope checks | Active learner is one pass |
| Stock-checker pattern threshold | Code | Fixed8-source/agreement rule |
| Memory selection | Code filtering/bounds + optional model-chosen query | No vector search |
| Forget/retire/update mechanics | Code + model-selected operation | Historical/backup erasure is separate |
| Scheduling time, quiet hours and retry eligibility | Code + saved policy | Model writes justified next-step language |
| WhatsApp receipts/windows and provider failures | Provider + code handling | Acceptance is not reading or task completion |
| Conversion, checksums, backups and authentication | Code + infrastructure | No LLM needed |

## 21. A concrete example, across the whole system

Suppose an owner says: **“Tomorrow's lunch is soup for five. Add two carrots to the saved recipe. I'll check the ingredients.”**

1. Code verifies/captures the incoming message and its household/owner binding.
2. Context assembly includes the saved soup, relevant meals, communication settings and prior replies.
3. The LLM interprets tomorrow relative to the source date/timezone, selects the dish, proposes the scoped headcount/recipe amendment/checker and drafts a reply.
4. Domain code stages those changes in a working copy. Recipe/requirement review checks that the source authorizes the amendment.
5. Accepted records and the outgoing reply commit atomically; delivery checks current state before sending.
6. A later stock report updates readiness without silently inventing a purchase arrival or cooked meal.
7. “Tell the cook” proposes a cooking message linked to that exact ready meal and a prospective owner acknowledgement.
8. Review and dispatch checks run; cook text can be accepted first, then the owner's dependent acknowledgement. Optional audio follows its own validation/TTS path.
9. “What's left?” should be classified as status, produce an owner-only answer from state/delivery evidence and leave the meal unchanged.
10. A cook's later “ready” report can change cooking state and notify the owner. It is a reported outcome, not a sensor-confirmed one.
11. Only eligible useful learning is extracted; choosing soup once is not automatically a permanent preference.

The LLM provides interpretation and wording. The application supplies capabilities, state, boundaries and execution. Both layers can contain defects; the recent repeated-message incident was a combination of model proposals and control-flow constraints.

## 22. What is not implemented as people might assume

- No model fine-tuning from chats, self-modifying application code or automatic prompt rewrite from memory.
- No vector/embedding memory, unlimited context or automatic understanding of the entire chat archive on every turn.
- No automatic video watching for YouTube URLs; direct uploaded video inspection is sampled.
- No real grocery checkout, payment, retailer order tracking, kitchen sensor or independent proof that a meal was cooked.
- No complete nutritional engine or universal ingredient/unit ontology.
- No arbitrary browser/shell/SQL tools given to the conversational model.
- No public signup/mature multi-tenant SaaS administration implied by private trial provisioning.
- No horizontally scalable multi-worker runtime while the single-owner database-lock design remains.
- No continuous token renewal or comprehensive account-wide runtime spending governor.
- No assurance that every message is independently semantically reviewed, every learned fact is correct or every error automatically recovers.
- No automatic ingestion of this coding conversation, `AGENTS.md`, startup notes or project handoff documents into Pimi's runtime memory. Runtime prompts live in source; household knowledge lives in application storage. The audited runtime image excludes research/project documentation.

## 23. Honest assessment and architectural weaknesses

### Stronger parts

- Real separation between interpreted facts, staged work and actual delivery evidence.
- Original-source/history preservation and transactional state updates.
- Version-bound messages, per-recipient lanes and explicit uncertain outcomes.
- Finite model capabilities and generally conservative recipe/stock/permission boundaries.
- Tests that exercise real storage/restart/restore as well as mocked conversation control flow.

### Weaker parts and tradeoffs

1. **Semantic classification remains fallible.** Status scope is useful only when the coordinator or reviewer correctly recognizes the user's intent. The same model/deployment performs review, so errors can be correlated.
2. **Review is conditional.** Database constraints do not replace semantic review; ordinary explicit memory and active inferred learning do not all have a second review pass.
3. **Prompt and reducer complexity can conflict.** Long authored guidance, structured tools, state prerequisites, review and sending checks can reject an otherwise useful reply. The latest fix addresses specific failure paths, not all possible loops.
4. **Three calls/20seconds can be tight.** Source, voice, review and repair add latency/cost outside a simple “one chat message” mental model. More allowed calls would not automatically solve wrong intent or broken contracts.
5. **Memory retrieval is bounded and mostly lexical.** First/last-N selections and substring recall can miss semantically relevant old material. Topic names are model-generated, so two different topics can describe the same preference; hashed identity deduplicates matching scoped topics, not meaning. Source-level forgetting can also suppress a message that contained other useful facts.
6. **Single-process scaling is limited.** Full event history remains in memory, even with compressed large traces; many paths scan event arrays. Async household concurrency is not a distributed-worker design.
7. **Conservative invalidation can discard useful work.** The source-job hash includes broad household state, and delivery can be held by newer failed updates. Safety can therefore show up as delay or non-delivery.
8. **Some old controls are not on the active route.** In particular, legacy hourly admission limits cannot be assumed to protect the current meal route. Legacy admin counters/routes can also be misleading after reset or migration.
9. **External failures are genuine dependencies.** Token expiry, closed WhatsApp windows, missing captions and model/speech errors cannot be repaired merely by adding a prompt sentence.
10. **No-loop recovery and guaranteed success are different.** Avoiding blind retries prevents duplicates/charges but can leave a failed instruction needing a new explicit user action.

These are source-backed observations, not authorization to redesign or change the app. The latest452-test result is strong evidence for covered behavior, not a claim of universal conversational intelligence or proven production scale.

## Appendix A. Database inventory

The current migration/backup set contains36tables. This is an inventory of architecture, not a fresh count of rows.

| Role | Tables |
|---|---|
| Schema and import bookkeeping | `schema_migrations`, `journal_imports` |
| Original event evidence | `capture_events` |
| Identity and household structure | `participants`, `households`, `household_memberships`, `household_rule_versions` |
| Actual messaging and provider evidence | `messages`, `message_events`, `outbound_operations`, `model_runs`, `message_artifacts`, `voice_stages` |
| Current meal-domain projection | `meal_outcome_state` |
| Runtime configuration/history | `runtime_settings`, `runtime_settings_versions` |
| Legacy kitchen/check-in projections | `kitchen_records`, `checkin_notifications` |
| Legacy coordinator projections | `coordination_state`, `household_instructions`, `meals`, `meal_ingredient_sets`, `meal_ingredient_versions`, `coordination_tasks`, `household_needs`, `coordination_questions`, `coordination_outbox`, `coordination_reminders`, `coordination_reviews`, `coordination_threads` |
| Legacy learning/settings/delegation projections | `learned_memories`, `learned_memory_versions`, `participant_settings`, `catalog_delegations`, `memory_jobs`, `worker_scan_cursors` |

The active meal runtime uses `member`, `memory`, `dish` and `outgoing` records inside `meal_outcome_state`; it does not make those similarly named legacy tables its current authority. Some structural/shared tables remain necessary even when legacy business records are empty.

**Source:** [complete backup table allowlist](src/backup.ts#L9-L12), [migrations](migrations/013_meal_outcome.sql), [SQL projection routing](src/postgres.ts).

## Appendix B. Complete source-module map

Every current `src/*.ts` module is listed below. “Compatibility” means its old end-to-end behavior is not the selected meal route; some exports are still shared.

| Group | Modules and purpose |
|---|---|
| Active meal orchestration | [main](src/main.ts) wires the process; [meal-runtime](src/meal-runtime.ts) runs turns/review/learning/wakes; [meal-model](src/meal-model.ts) owns prompts/tool schemas; [meal-domain](src/meal-domain.ts) owns records/reducers; [meal-policy](src/meal-policy.ts) selects the route |
| Active meal UX and sources | [meal-delivery](src/meal-delivery.ts) sends with dependencies; [meal-setup](src/meal-setup.ts) handles language setup; [meal-view](src/meal-view.ts) renders current data; [meal-sources](src/meal-sources.ts) owns jobs; [meal-research](src/meal-research.ts) fetches/searches |
| Cloud runtime | [cloud-entry](src/cloud-entry.ts), [hosted-context](src/hosted-context.ts), [cloud-gateway](src/cloud-gateway.ts), [internal-tls](src/internal-tls.ts), [cloud-discovery](src/cloud-discovery.ts) select execution mode, wire hosted services and authenticate private traffic |
| Cloud data services | [cloud-settings](src/cloud-settings.ts), [cloud-secrets](src/cloud-secrets.ts), [cloud-media](src/cloud-media.ts), [cloud-archive](src/cloud-archive.ts), [cloud-backup](src/cloud-backup.ts) manage settings, secrets, durable media and restoreable archives |
| Persistence and context infrastructure | [postgres](src/postgres.ts), [store](src/store.ts), [journal](src/journal.ts), [event-index](src/event-index.ts), [capture-cache](src/capture-cache.ts) provide transactions, interfaces, local test journal and caches |
| Configuration and identities | [config](src/config.ts), [identity](src/identity.ts), [households](src/households.ts), [participants](src/participants.ts), [trial-households](src/trial-households.ts) supply settings, names, shared date/household helpers, bindings and provisioning |
| Transport and models | [webhook](src/webhook.ts), [meta](src/meta.ts), [typing](src/typing.ts), [agent-model](src/agent-model.ts) handle intake, WhatsApp requests, presence and Azure Responses calls |
| Media | [elevenlabs](src/elevenlabs.ts), [media](src/media.ts), [youtube-source](src/youtube-source.ts), [voice-reply](src/voice-reply.ts) implement STT/TTS, files/conversion, caption extraction and shared durable stages; the last module also retains an older full reply path |
| Operator UI and inspection | [operator-auth](src/operator-auth.ts), [setup](src/setup.ts), [review-page](src/review-page.ts), [review-data](src/review-data.ts), [review](src/review.ts), [evidence](src/evidence.ts), [connection-test](src/connection-test.ts), [whatsapp-token](src/whatsapp-token.ts) handle authenticated controls, review projections, explicit transport tests and access checks |
| Recovery/deployment support | [backup](src/backup.ts), [local-database](src/local-database.ts), [live-cutover](src/live-cutover.ts), [cloud-check](src/cloud-check.ts), [cloud-live-smoke](src/cloud-live-smoke.ts) cover local recovery, integrity comparisons and explicit verification jobs |
| Legacy coordinator family | [coordinator](src/coordinator.ts), [agent-state](src/agent-state.ts), [agent-tools](src/agent-tools.ts), [agent-delivery](src/agent-delivery.ts), [agent-reminders](src/agent-reminders.ts), [agent-view](src/agent-view.ts), [coordination-context](src/coordination-context.ts), [coordination-threads](src/coordination-threads.ts), [thread-supervisor](src/thread-supervisor.ts), [current-work](src/current-work.ts), [communication-intents](src/communication-intents.ts), [cook-communication](src/cook-communication.ts), [partial-stock-policy](src/partial-stock-policy.ts) retain the prior orchestration and its history/tests |
| Legacy kitchen and standalone conversation | [kitchen](src/kitchen.ts), [kitchen-intent](src/kitchen-intent.ts), [kitchen-language](src/kitchen-language.ts), [kitchen-choices](src/kitchen-choices.ts), [kitchen-delivery](src/kitchen-delivery.ts), [inventory](src/inventory.ts), [checkins](src/checkins.ts), [ai-reply](src/ai-reply.ts), [azure](src/azure.ts) retain old workflow/reply paths; household bootstrap and conversation-text helpers still matter |
| Legacy learning/language policy | [learned-memory](src/learned-memory.ts), [memory-learner](src/memory-learner.ts), [participant-preferences](src/participant-preferences.ts), [recipient-policy](src/recipient-policy.ts), [reply-mode](src/reply-mode.ts), [speech-script](src/speech-script.ts), [feminine](src/feminine.ts) retain earlier memory/review/output-mode/speech policies; do not assume they are the active meal learner |

## Verification boundary for this document

This is a documentation-only source review. It reuses the latest deployment/test evidence and traces the active entrypoints rather than treating old planning prose as proof. It does not certify current provider availability, run new model/voice calls, change live data, fix the weaknesses above, or establish product-market fit. Operational status remains authoritative in STATUS, with continuation in START_HERE.

Final document checks:5walkthrough/navigation records,324local links,29numeric source-line references,80source modules,36table names and18selected code assertions passed. Separate handoff verification passed9records/621links and4release-anchor references; those link counts overlap and are not a unique total. Tracked whitespace check passed. An initial out-of-range line citation was corrected before these final checks.
