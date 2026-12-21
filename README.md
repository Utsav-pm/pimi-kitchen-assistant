# Pimi, your kitchen assistant

**A WhatsApp assistant that runs a household kitchen: it coordinates meals between the person who decides what to eat and the cook who makes it.**

A personal project by **[Utsav Mazumder](https://github.com/Utsav-pm)**, built in 2026 and tested with my own household.

![TypeScript](https://img.shields.io/badge/TypeScript-Node%2024-3178c6)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-18-336791)
![Google Cloud](https://img.shields.io/badge/Google%20Cloud-Cloud%20Run-4285f4)
![WhatsApp](https://img.shields.io/badge/WhatsApp-Cloud%20API-25d366)

## The problem

In many Indian homes a cook comes in every day, and the same conversation repeats on WhatsApp: *What should I make tomorrow? Do we have paneer? The recipe link you sent, which one was it?* The owner answers between meetings, the cook waits, something runs out, and dinner changes at the last minute.

Pimi sits in that conversation. Both people talk to it the way they already talk on WhatsApp, in text or voice notes, in their own language, and it keeps the plan moving.

## What it does

- **Plans meals with the owner.** Offers options from the household's own recipe library, takes a new dish, a link or a photo, and records what was chosen.
- **Hands the plan to the cook.** Sends the dishes and ingredients in the cook's language, as text or a spoken voice note.
- **Checks stock.** The cook says what is missing; Pimi turns that into a shopping list for the owner.
- **Understands voice notes.** Transcribes incoming audio and can reply in audio, across English, Hindi and Hinglish, with other Indian languages configurable per person.
- **Remembers the household.** Preferences, routines and corrections are stored as explicit records with their source, and can be corrected or forgotten.
- **Stays inside its limits.** The model proposes; application code validates roles, permissions and meal state before anything is saved or sent.

## How it works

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
       Cloud Run worker (Node.js / TypeScript)
          |             |             |
          v             v             v
     Cloud SQL       Azure LLM    ElevenLabs
    PostgreSQL                    speech in / out
          |
   private media storage + separate backup archive
```

Every incoming message follows the same path:

1. **Receive and authenticate** the WhatsApp webhook.
2. **Save before acknowledging**, so nothing is lost if a later step fails.
3. **Normalize** the input: text, voice note, image, video or link.
4. **Build a fresh context packet** from stored household state, not from the model's memory.
5. **Ask the model for a structured proposal**: facts, state changes and messages.
6. **Validate, review where required, and commit** in one database transaction.
7. **Deliver separately**, tracking accepted, delivered, failed and uncertain outcomes.

The full explanation, including which behavior is hard-coded and which is model judgment, is in the [architecture walkthrough](Product/ARCHITECTURE_WALKTHROUGH.md).

## Engineering notes

- **Small dependency surface.** Two production npm dependencies (`firebase-admin`, `pg`). No web framework, no agent framework, no vector database. TypeScript runs directly on Node 24.
- **PostgreSQL is the source of truth.** 13 migrations, event history plus a versioned JSONB projection of household meal state. See the [database schema](Product/DATABASE_SCHEMA.md).
- **646 tests** across 47 files, using synthetic fixtures and mocked providers. A Docker target runs the suite against a disposable PostgreSQL 18 with no network access.
- **Two isolated deployments from one codebase.** A Test copy and a production copy, each with its own database, storage and settings. A release tool enforces the order: local checks, Test, human testing, GitHub, then production with the exact image that was tested. See the [release process](Product/RELEASE_PROCESS.md) and the [release record](Product/RELEASES.md).
- **Verified backups.** Restores are rehearsed before and after every release.
- **Honest about limits.** The walkthrough ends with a list of what is not implemented and the known architectural weaknesses.

## Repository layout

| Path | Contents |
| --- | --- |
| [`Product/src/`](Product/src) | Application source: webhook, meal coordination, memory, voice, delivery, operator pages |
| [`Product/test/`](Product/test) | Test suite |
| [`Product/migrations/`](Product/migrations) | PostgreSQL schema migrations |
| [`Product/scripts/`](Product/scripts) | Release, backup, verification and diagnostic tools |
| [`Product/ARCHITECTURE_WALKTHROUGH.md`](Product/ARCHITECTURE_WALKTHROUGH.md) | How the whole system works |
| [`Product/DEVELOPER_GUIDE.md`](Product/DEVELOPER_GUIDE.md) | Install, run and test locally |
| [`AGENTS.md`](AGENTS.md) | Working rules for people and AI coding agents on this project |

## Run the tests

Requires Node 24. No provider keys are needed.

```sh
cd Product
npm ci --ignore-scripts
npm run typecheck
node --test --test-concurrency=1 test/*.test.ts
```

The [developer guide](Product/DEVELOPER_GUIDE.md) covers the isolated Docker test run and a local preview.

## Status

Pimi is a personal project, built in 2026 and used in my own home. The versions released so far are listed in the [release record](Product/RELEASES.md). Running your own copy needs your own WhatsApp Business, Google Cloud, Azure and ElevenLabs accounts; credentials, household data and conversations are never stored in this repository.

## Credits

Created and led by [Utsav Mazumder](https://github.com/Utsav-pm), with contributions from [kriti2002](https://github.com/kriti2002). Much of the code was written with AI coding agents under the review and release rules in [AGENTS.md](AGENTS.md).

## License

Copyright © 2026 Utsav Mazumder. All rights reserved. The source is published for reading and evaluation; it is not licensed for reuse or redistribution.
