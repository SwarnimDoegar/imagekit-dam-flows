# How DAM Flows works

This is a guided tour of the current proof of concept. It explains what happens when someone builds a flow, how an event becomes a run, and where the data goes. The implementation is in `server/src/` and the builder is in `web/src/`.

## The one-paragraph version

A customer saves a flow such as "when a file arrives in `/products/`, transform it, then send it to another service." The flow is a JSON description with one trigger and a tree of steps. Two replicas of one engine service listen for triggers, admit runs and poll Temporal task queues. Temporal keeps the execution durable while the interpreter walks the tree. Actions call Activepieces pieces or the built-in ImageKit and Akeneo pieces. Mongo holds flow versions, run items and per-item step records; Redis and S3 support limits and large values. The dashboard simulator embeds the React builder and proxies its API requests.

## Services and queues

```mermaid
flowchart LR
  D[Dashboard simulator<br/>host port 8090] --> W[React builder]
  D --> E1[Engine replica 1<br/>API, Kafka, schedules, Workers]
  D --> E2[Engine replica 2<br/>API, Kafka, schedules, Workers]
  A[(Audit topic)] --> E1
  F[(File event topic)] --> E1
  A --> E2
  F --> E2
  E1 <--> T[(Temporal 1.32 dev server)]
  E2 <--> T
  E1 <--> M[(MongoDB)]
  E2 <--> M
  E1 <--> R[(Redis)]
  E2 <--> R
  E1 <--> S[(KMS and S3)]
  E2 <--> S
  E1 --> P[Smokescreen egress proxy]
  E2 --> P
  P --> X[External APIs]
```

Each engine replica starts the internal Fastify API, a Kafka consumer in the same consumer group, a schedule poller, queued-run recovery and a Temporal Worker for every configured queue shard [`server/src/engine/main.ts`, `workers.ts`]. Kafka partitions distribute event messages between consumers. Mongo claims coordinate schedule firing. Both replicas poll the same Temporal queues. `ENGINE_ROLE` splits these jobs: `api` runs the API, consumer, schedule poller with queued-run recovery and the engine maintenance workflow starts without Workers, `workflows` runs only workflow tasks and their local activities, and `activities` runs only activity tasks [`server/src/engine/main.ts`, `workers.ts`]. The default `all` runs everything.

Queues are grouped by purpose. Event runs and engine maintenance use `flows-<shard>`. Manual runs and test steps use `flows-ondemand-<shard>`. Detached actions and calls that do not wait use `flows-background-<shard>`. An account is assigned to a shard by a stable hash [`server/src/engine/queues.ts`]. `EVENT_SHARDS`, `ONDEMAND_SHARDS` and `BACKGROUND_SHARDS` set queue counts. For each family, the configured activity and workflow slot maxima are divided by its shard count, with a minimum of one per Worker. These are per-replica limits, so two replicas can consume up to twice the stated slots in total. `POLL_QUEUES` can restrict which queues a replica polls.

Workers load a workflow bundle prebuilt by `npm run build` [`server/src/tools/bundle-workflows.ts`], reuse one V8 context for their workflows and autoscale workflow and activity pollers between `POLLERS_MIN` and `POLLERS_MAX`. The engine's Temporal client shares the Workers' native connection [`server/src/shared/runs.ts`], so flow runs, test steps, choice lists and scheduled searches request eager workflow start, and Workers reserve up to `EAGER_ACTIVITY_RESERVATIONS` slots for eager activities. An eager task goes straight from the history service to the Worker, so it skips fairness ordering and the per-account activity rate limit. `EAGER_WORKFLOW_START=false` and `EAGER_ACTIVITY_RESERVATIONS=0` turn the two off.

The compose file runs a Temporal 1.32.2 development server with SQLite state. It enables fairness, the new matcher, eager workflow start and eager activity execution, and sets one read and one write partition per task queue. The engine supplies the account as a fairness key and its plan weight on customer workflows. Once Temporal is healthy, `temporal-config` executes [`infra/temporal/configure-queues.sh`](../infra/temporal/configure-queues.sh), applying `FAIRNESS_KEY_RPS` as the default activity rate for every event, on-demand and background shard. The development server and its local state are useful for this proof of concept; they are not the proposed production Temporal topology.

The engine process also executes third-party piece code. It routes normal outbound traffic through Smokescreen and patches TLS setup, but the code shares a process and backend network with the API and database clients. That is the current trust boundary.

## How an event becomes a run

```mermaid
sequenceDiagram
  participant Source as Kafka, schedule or API
  participant Engine as Engine admission
  participant Mongo as MongoDB
  participant Temporal as Temporal
  participant Worker as Engine Worker
  Source->>Engine: Trigger occurrence
  Engine->>Mongo: Store run items and queued run
  Engine->>Temporal: Start workflow with deterministic run ID
  Temporal->>Worker: Dispatch workflow and activities
  Worker->>Mongo: Write per-item step records and run status
  Worker-->>Temporal: Step outcome
```

An event run ID is derived from the event ID and flow ID. Schedule IDs use the scheduled fire time. Manual and webhook calls can provide a stable request or delivery ID. This makes an exact replay of the same trigger point at the same run rather than creating another run. Admission checks basic enablement, chain depth, item size and item count, inserts the run and charges the hourly Redis quota [`server/src/engine/admission.ts`]. At execution start, an activity rechecks live flow enablement and run status.

Each run has one trigger context, stored on its run row, plus initial items stored in `run_items`. An asset event starts with one item. A manual run with selected files and a scheduled search use one item per file in one run. A webhook starts with its request body. There is a default cap of 1,000 items per run and 256 KB per initial item. Scheduled search can fetch pages when `fetchAll` is enabled, but stops at that per-run cap.

Run steps are stored in `run_steps` by run ID, full step name and item index. Piece actions record masked resolved inputs, output or error, and attempt count. Controls record routing or aggregate results. The run detail API returns step records and the first 50 run items. Large piece inputs and outputs are placed in S3 under the account and run and replaced with references. Records and items receive retention dates when the run closes; the default is 30 days. Disabling a flow for 30 days causes archival and a history purge; an archived flow is deleted after another configured interval.

If Mongo receives a queued run but Temporal start fails, the schedule poller also scans old queued rows and tries to start the missing workflow. The scan runs in both replicas; Temporal workflow IDs settle duplicate starts. The recovery path reconstructs the workflow input from the stored version and current limits. That is a known limitation covered in the review.

## How a flow executes

The interpreter [`server/src/orchestrator/workflows.ts`] walks the published step tree. It runs a piece action once per current item, in small batches, and stores each result through runner activities [`server/src/runner/activities.ts`]. The runner builds item context from the trigger, the item and referenced earlier step records [`server/src/runner/contexts.ts`]. Expressions such as `{{steps.search.output}}` resolve against that context.

| Step | What it does |
|---|---|
| Piece | Calls an allow-listed Activepieces or local piece action per item. |
| Branch and Switch | Evaluate conditions per item and run only the selected child path. |
| Split Out | Turn an array on each input into child items, recording each child's parent index for later expressions. |
| Aggregate | Resolve a field for every current item and place the list in a single aggregate output. |
| Loop | Iterate a resolved list for each current item, up to 1,000 elements. |
| Wait | Sleep on a Temporal timer for a duration or until an ISO UTC timestamp resolved per item. |
| Call flow | Start a child run, either wait for its result or continue after it starts. Chain depth is limited to three. |

The item stream changes after Split Out and Aggregate. A child item can follow its parent to earlier outputs. Branch and Switch operate on each item, so different items in one run can take different paths. A detached piece action starts a child workflow on the background family with an abandon parent-close policy. Its parent records a detached placeholder and continues. A Call flow that does not wait also uses the background family.

The engine counts elapsed action batch time against the account plan's active-time budget. A Temporal Wait or rate-limit timer does not consume that budget. It can continue as new after a configured number of completed top-level batches, passing the current item indexes and next item index forward. A loop also checks Temporal history length and fails if it grows too large. Cancellation requests stop a waiting workflow or its next step; an in-flight external call may finish first. The API can rerun a closed run from the start or from its failed top-level step. A failed-step rerun copies prior step records and Split Out children from the source run, then executes the original published version.

## Actions, credentials and retries

An Activepieces piece is an npm integration with an auth definition, action settings and a `run` function. Each connector file in `server/src/connectors/` names the actions this project exposes. During the server build, the catalog loader checks those names and detects unsupported capabilities. Contract results add a verified or unverified label. The builder reads the catalog rather than hard-coding each action's form. The registry can add local actions to a package piece; OpenRouter gains "Generate image" this way, which sends input images inline with `modalities: ["image", "text"]` and writes each returned image through the piece file store to S3.

The runner adapts the Activepieces context: it supplies connection auth, resolved and normalized settings, S3 file writes, a Redis-backed store, and run identifiers [`server/src/runner/ap-context.ts`]. KMS envelope encryption protects stored connection values with account and connection IDs as context. OAuth callback code exchange happens in a runner activity. A refresh workflow serializes renewal per connection and saves a new credential with a version check. If renewal is permanently refused, the connection is marked for reconnection.

Piece actions are grouped into ordinary and transfer batches. Connector metadata marks which actions are idempotent. Those actions can retry transient failures inside the activity and through Temporal activity retries. A reported 429 is returned to the interpreter, which uses a Temporal timer for `Retry-After` or exponential backoff before trying the item again. Piece errors often lose the response, so the runner also watches Node's `http.client.*` and `undici:request:*` diagnostics channels inside each call's AsyncLocalStorage context and keeps the last response's status and headers. A failed step stores them as `httpStatus` and `httpHeaders` (lowercase names, cookies dropped, at most 64 values of 1 KB, connection secrets masked), which later steps can read after `onError: continue`. The same retry loop handles detached actions. Before a call, Redis token buckets limit traffic per piece, per connection and for all ImageKit calls together. These buckets are shared between replicas. Large outputs go to S3, and known credential strings are masked in outputs and errors before storage.

## Trigger sources

The DSL in `server/src/dsl/` defines event filters, schedules, manual forms, webhooks and called-flow inputs. The Kafka consumer reads `FILE_EVENTS_TOPIC` for normalized Media Library events. It matches enabled flows and admits each match. It dead-letters malformed records and matching errors. Events caused by a flow carry a flow marker and are ignored by other flows unless their trigger opts in; chain depth limits recursive starts.

The option C capture path subscribes to `AUDIT_TOPIC` when that setting is nonempty [`server/src/engine/capture/audit-log.ts`]. It parses audit entries, converts extended JSON fields and maps supported file, folder, collection, metadata and access operations to the same normalized events as `FILE_EVENTS_TOPIC`. Irrelevant audit operations are skipped. The capture fixtures can be checked with `node server/dist/engine/capture/audit-log.check.js` after a build.

Schedules are stored in Mongo rather than Temporal Schedules. Both replicas poll a due table. A lease and claim token select a row, and the poller fires the latest missed recurring occurrence after an outage [`server/src/engine/scheduler.ts`, `server/src/shared/schedules.ts`]. The DSL accepts once, daily, weekly, monthly, minutes, hours and five-field cron schedules in UTC. The interval floor is five minutes by default. Scheduled search retrieves Media Library results before admitting one run containing its items.

The internal API admits manual starts, receives public webhooks and handles flow editing, connections, cancellation and rerun [`server/src/engine/api.ts`]. Webhooks have a private URL token and may require HMAC-SHA256 over the raw request body and timestamp. The signed header is `x-signature`, and the receiver allows five minutes of clock difference. Send a stable `x-delivery-id` when the caller may retry. The dashboard simulator serves the builder on host port `8090` and supplies account headers to the API.

The ImageKit built-in piece uses its normal API base unless `IMAGEKIT_API_BASE` is set. `IMAGEKIT_UPLOAD_URL` controls uploads separately. These settings are useful for local simulators and integration probes.

## Security boundary and current limits

The engine API expects a trusted dashboard backend to send a service token and account header. It scopes most customer records by account and keeps administrative plan routes behind a separate token. The simulator is a local stand-in for that backend. Per-user permissions and the feature gate described in the technical design are not fully enforced in this proof of concept. ImageKit piece calls currently authenticate with the configured private API key, not a delegated user credential. Literal secrets placed in flow inputs can enter Temporal history.

The builder has no custom JavaScript, approval or piece trigger support. The Activepieces piece `store` is Redis-backed with a 30-day TTL. The shared DSL validates supported controls and connections before a flow is saved.

## How to run checks

Start the stack first. The commands below add the standalone Kafka compose file; omit the `-f` flags if a broker and shared network already exist.

| Suite | Command | Focus |
|---|---|---|
| End to end | `docker compose -f docker-compose.yml -f docker-compose.kafka.yml --profile e2e run --rm --no-deps e2e` | API, triggers and complete runs. |
| Load | `docker compose -f docker-compose.yml -f docker-compose.kafka.yml --profile load run --rm --no-deps load` | Fairness, isolation, rate limits, duplicates, schedule races and continue-as-new. |
| Contracts | `bin/connector` or `docker compose -f docker-compose.yml -f docker-compose.kafka.yml --profile contracts run --rm --no-deps contracts` | Allowed connector actions and their output contracts. |

Set `LOAD_SCENARIOS` to a comma-separated list to select load cases. `bin/connector <name>` runs only one connector and updates `contracts/results/test-status.json`; paid cases require `CONTRACTS_PAID=1`. Local test credentials belong in ignored contract files.

## Where to start reading

| To understand | Read |
|---|---|
| Startup, queue workers and triggers | `server/src/engine/main.ts`, `workers.ts`, `consumer.ts`, `scheduler.ts` |
| Admission and run records | `server/src/engine/admission.ts`, `server/src/shared/mongo.ts`, `server/src/shared/runs.ts` |
| Flow execution | `server/src/orchestrator/workflows.ts`, `server/src/orchestrator/activities.ts` |
| Piece execution and context | `server/src/runner/activities.ts`, `server/src/runner/contexts.ts`, `server/src/runner/ap-context.ts` |
| Step and trigger definitions | `server/src/dsl/` |
| Builder | `web/src/` |
