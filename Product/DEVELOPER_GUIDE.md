# Pimi developer guide

How to install, test and run Pimi locally. For how the system works, read the [architecture walkthrough](ARCHITECTURE_WALKTHROUGH.md); for releases, the [release process](RELEASE_PROCESS.md).

## Prerequisites and installation

- Git and Node **24.21.0** (the currently pinned Docker version; `package.json` requires Node 24 or newer).
- npm; install the exact dependency tree from `package-lock.json`.
- FFmpeg/ffprobe for local audio processing. PostgreSQL **18** for database integration; Docker can provide the complete isolated test environment.
- Run application commands in this repository's `Product/` directory. TypeScript is run directly with Node; there is no frontend compilation step.

From the repository root:

```sh
cd Product
npm ci --ignore-scripts
npm run typecheck
node --test --test-concurrency=1 test/*.test.ts
```

The native suite uses synthetic fixtures. Database/container-specific tests are opt-in and may be skipped in this command. No real provider keys are required. Use an unconfigured checkout for these tests; do not point opt-in tests at production settings.

`node_modules/` is installed, not committed. An old local dependency directory is unnecessary to reproduce a checkout. Dependency changes belong in both `package.json` and `package-lock.json` and need their own reviewed change.

## Complete isolated integration test

The Dockerfile's `test` target includes Node, PostgreSQL 18, FFmpeg and the test runner. It creates a disposable database and uses mocked provider transport. No host data or credentials are needed.

From `Product/`, using your normal Docker installation:

```sh
docker build --platform linux/amd64 --target test -t pimi-test:local .
docker run --rm --platform linux/amd64 --network none --cpus 1 --memory 2g pimi-test:local
```

Building downloads packages; the test container itself runs without network access or host mounts. The source-pinned Dockerfile is currently amd64-specific because of the Cloud SQL Proxy binary. The runner includes typechecking and sequential tests, creates and removes its own PostgreSQL cluster, and reports memory/OOM counters. A test failure or skipped case is not a pass.

The owner's macOS alternative is `node scripts/container-runtime.ts start`, then `node scripts/container-runtime.ts docker ...`, and `node scripts/container-runtime.ts stop` afterward. That wrapper uses a dedicated Colima profile and does not activate a global Docker context. It requires Colima and Homebrew; do not assume it is portable to Linux/Windows.

## Run a local setup preview without provider credentials

From `Product/`:

```sh
KITCHEN_DATA_DIR="$HOME/.local/share/pimi-dev-preview" PORT=3280 SETUP_PORT=3281 npm start
```

Open `http://127.0.0.1:3281`; health is `http://127.0.0.1:3280/health`. Stop with Ctrl+C. Choose a new, empty private data directory. Run from a checkout without a real `.env`.

This verifies server/setup startup in the lightweight journal backend. The complete meal coordinator requires PostgreSQL; this preview does not establish end-to-end meal or WhatsApp operation.

## Run a separate development PostgreSQL application

Use a new private directory and synthetic identities. The existing local helper uses PostgreSQL 18, port 5432 and its own Unix socket, and refuses an occupied port. On macOS it discovers PostgreSQL through Homebrew; elsewhere set `PIMI_POSTGRES_BIN` to the PostgreSQL 18 binary directory. It must run as a non-root user. For a host with another PostgreSQL already running, use the isolated Docker tests instead of stopping that other service.

From a clean `Product/` checkout, in one terminal:

```sh
export KITCHEN_DATA_DIR="$HOME/.local/share/pimi-development"
export WHATSAPP_ALLOWED_SENDERS=10000000001
export PIMI_MEAL_HOUSEHOLDS=home:initial
export PORT=3280
export SETUP_PORT=3281
# Linux example, only if these installed binaries exist:
# export PIMI_POSTGRES_BIN=/usr/lib/postgresql/18/bin
npm run db:setup
node --input-type=module -e "import {Settings,privateDirectory} from './src/config.ts'; new Settings(privateDirectory()).update({storageBackend:'postgres',processingPaused:true});"
npm start
```

The setup creates a new restricted local database role/database and applies existing migrations. The explicit settings update selects that newly created database and leaves automatic processing paused. Do not run historical `db:import`, `db:activate`, reset or cloud transfer commands to bootstrap a fresh development checkout: they expect previous private data. Never edit already-applied SQL migrations.

After stopping the app, `node scripts/database.ts stop` stops this development cluster when run with the same `KITCHEN_DATA_DIR`. The default local backup directory is still `~/.local/share/kitchen-assistant-backups`; it stays private and outside Git. This is a compatibility identifier, not a product renaming task.

For an actual end-to-end development conversation, separately arrange test-only Meta identities/callback, provider credentials, participant setup and a paid-test allowance. Azure and ElevenLabs settings are stored through setup; they are **not** read from invented `AZURE_API_KEY`/`ELEVENLABS_API_KEY` environment variables. The existing `.env.example` describes supported transport variables only. Keep the production callback pointed at the existing hosted service.

## How the product fits together

| Area | Entry points |
| --- | --- |
| Local runtime / setup | `src/main.ts`, `src/config.ts`, `src/setup.ts` |
| Hosted runtime / gateway | `src/cloud-entry.ts`, `src/cloud-gateway.ts`, `src/operator-auth.ts` |
| Current meal conversation | `src/meal-runtime.ts`, `src/household-conversation.ts`, `src/household-conversation-model.ts` |
| Meal state, sessions, memory | `src/meal-domain.ts`, `src/meal-coordination.ts`, `src/meal-sessions.ts`, `src/meal-model-roles.ts` |
| Delivery and speech | `src/meal-delivery.ts`, `src/voice-reply.ts`, `src/elevenlabs.ts` |
| Storage / migrations | `src/postgres.ts`, `migrations/`, `src/cloud-backup.ts` |
| Verification | `test/`, `scripts/container-tests.ts`, `scripts/audit-runtime-image.ts` |

Legacy classes remain for compatibility and historical evidence. Consult the current entrypoint before changing an old coordinator just because its name looks relevant.

## Working together

1. Each developer uses their own authenticated GitHub account and a separate local clone.
2. Start by inspecting local changes and pulling current `main` only when safe. Use a task branch, for example `fix/checker-selection`.
3. Keep changes scoped; run relevant tests/typechecking and document actual results. Push the task branch and open a pull request describing behavior, checks, data impact and rollback considerations.
4. Review and merge into `main`. Merging code does not deploy the product. Follow the [release process](RELEASE_PROCESS.md).
5. Record the outcome and next step in the private working records (see the [root working rules](../AGENTS.md)).

No branch protection, CI or automatic deployment should be assumed enabled merely because these instructions exist.
