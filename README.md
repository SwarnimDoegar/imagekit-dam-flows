# DAM Flows

DAM Flows is a proof of concept for building Media Library automations in a React builder. A flow has one trigger and a tree of actions and controls. The TypeScript engine in `server/` admits runs, executes them with Temporal, and records their results. Activepieces pieces supply many of the external actions; the engine runs allow-listed actions through its own context adapter.

The Docker setup includes a dashboard simulator and a media simulator. It is a local integration environment, not a production deployment. [How DAM Flows works](docs/ARCHITECTURE.md) explains the data path and code layout.

## Start the local stack

The main compose file expects a Kafka broker and the `shared-db-network` Docker network. If those already exist, use `docker compose` directly. For a standalone stack, create the network and add the Kafka compose file:

```bash
docker network create shared-db-network
docker compose -f docker-compose.yml -f docker-compose.kafka.yml build engine web smokescreen
docker compose -f docker-compose.yml -f docker-compose.kafka.yml up -d
```

Set `LOCAL_KMS_KEY_MATERIAL` in a local `.env` file if you want encrypted connections to survive a LocalStack restart. Set the service, admin and dashboard session secrets for any environment beyond local development. The server image uses `NODE_ENV=production`; the compose file supplies local defaults for its development services.

| Address | Service |
|---|---|
| `http://localhost:8090` | Dashboard simulator with the Media Library and embedded builder |
| `http://localhost:8233` | Temporal UI for the `flows` namespace |

The engine API, builder static server and media simulator have no host ports. The dashboard simulator proxies the builder and the internal API.

For a demo dataset after startup:

```bash
docker compose -f docker-compose.yml -f docker-compose.kafka.yml --profile e2e run --rm --no-deps e2e node dist/tools/seed-demo.js
```

If you use an existing broker, omit both `-f` flags from these examples.

## What runs in Docker

| Service | Job |
|---|---|
| `engine` | One service with two replicas by default. Each replica serves the internal API, consumes Kafka, polls schedules, recovers queued runs and hosts Temporal Workers. `ENGINE_ROLE` (`all` by default) can limit a container to `api`, `workflows` or `activities`. |
| `engine-workflows`, `engine-activities` | Workflow-only and activity-only engine containers behind the `split` profile, used by `docker-compose.perf.yml`. |
| `web` | Static React builder. |
| `dashboard-sim` | Local account picker, Media Library UI and proxy. Host port `8090`. |
| `media-sim` | Local file API and event source. |
| `temporal` | Temporal 1.32.2 development server with SQLite state, fairness, eager workflow start and eager activity execution enabled, and one read and write partition per task queue. |
| `temporal-config` | Runs `infra/temporal/configure-queues.sh` to set the activity fairness-key rate limit on every queue shard. |
| `mongo` | Accounts, published flow versions, runs, run items, per-item steps, schedules and connections. |
| `redis` | Run quota, outbound token buckets, active-flow cache and piece store. |
| `localstack` | Local KMS and S3. |
| `smokescreen` | Outbound request proxy. |
| `contracts`, `e2e`, `load` | One-shot test containers behind compose profiles. |
| `bench`, `bench-worker`, `bench-temporal` | Worker benchmark behind the `bench` profile: a driver, one resource-limited Worker and its own in-memory Temporal server. |

The default queues are `flows-0` for events and engine work, `flows-ondemand-0` for manual runs and test steps, and `flows-background-0` for detached actions and calls that do not wait. `EVENT_SHARDS`, `ONDEMAND_SHARDS` and `BACKGROUND_SHARDS` set the number of queues in each family. Each engine replica creates one Worker per configured shard unless `POLL_QUEUES` narrows its list. The activity and workflow slot maxima for a family are divided by its shard count, with at least one slot per Worker. Since both replicas poll the queues, the configured maxima apply to each replica.

Each Worker loads the workflow bundle that `npm run build` writes, instead of bundling workflow code at startup, and reuses one V8 context for all its workflows. Workflow and activity pollers autoscale between `POLLERS_MIN` and `POLLERS_MAX` (1 and 100 by default), starting at `POLLERS_INITIAL` (5). The engine's Temporal client shares the Workers' native connection, so flow runs, test steps, choice lists and scheduled searches request eager workflow start: when the starting replica has a free workflow slot on that queue, Temporal can return the first workflow task in the start response instead of queueing it. `EAGER_WORKFLOW_START=false` turns this off. When a Worker completes a workflow task, it can reserve up to `EAGER_ACTIVITY_RESERVATIONS` (3 by default) activity slots so the activities it schedules start on the same Worker; `0` turns this off. Eager tasks skip the task queue, so fairness ordering and the per-account activity rate limit do not apply to them.

The Temporal development server starts with fairness, the new matcher, eager workflow start and eager activity execution enabled. `FAIRNESS_KEY_RPS` controls the queue script's default activity dispatch rate per account at weight 1. Admission supplies an account fairness key and plan weight. The queue configuration script runs after Temporal is healthy; when shard counts change, restart `temporal-config` so it configures the new queues.

## Flows and runs

Triggers include Media Library events, manual starts, inbound webhooks, scheduled starts, scheduled searches and calls from another flow. A run gets one trigger context and one or more initial items. Selected files and scheduled search results become items in a single run, up to `MAX_ITEMS_PER_RUN` (1,000 by default). Mongo stores items separately from the run row. Step records are keyed by run, step name and item index and include action inputs, outputs, status and attempts. Large action inputs and outputs are stored in S3 by reference; known connection secrets are masked before storage.

An action normally runs for each current item. **Split Out** creates child items from an array and keeps a parent index so later expressions can read the originating item. **Aggregate** collects item values into one result. **Branch** and **Switch** route items independently. **Loop** iterates a resolved list for each item, up to 1,000 elements. **Wait** uses a Temporal timer for either a duration or an ISO UTC time. **Call flow** can wait for a child result or start it independently. A detached piece action starts a child workflow on the background queue family and the parent continues immediately.

The engine batches piece calls. Actions marked idempotent in the connector catalog can retry transient failures. An HTTP 429 returns to the workflow, which waits on a Temporal timer using `Retry-After` when present or exponential backoff. The status and `Retry-After` come from the HTTP response itself, read through Node's diagnostics channels, because piece errors often drop them; a failed step exposes the status as `httpStatus` and the headers, without cookies, as `httpHeaders`. Shared Redis token buckets gate calls per piece, per connection and for ImageKit. The run tracks action time against its plan's active-time budget; Wait timers and rate-limit pauses do not spend that budget. It continues as new after a configurable count of top-level batches to reduce Temporal history growth. Run controls support cancellation and reruns from the start or from the failed top-level step using the original published version and recorded earlier state.

Schedules use UTC. The DSL accepts once, daily, weekly, monthly, every N minutes or hours, and five-field cron expressions. The configured minimum interval is five minutes. A Mongo due table is polled by both replicas; claim tokens coordinate firing and the poller catches up to the latest missed recurring occurrence. A recovery scan checks queued runs whose workflow did not start. Scheduled search can page results, subject to the per-run item cap.

Webhook triggers use a private URL token. Optional HMAC-SHA256 signing checks the raw body and a timestamped `x-signature` header within five minutes. Send a stable `x-delivery-id` on retries to get the same run ID.

## Event capture

`FILE_EVENTS_TOPIC` is the normalized Media Library event topic. The engine can also subscribe directly to a dashboard audit-log topic by setting `AUDIT_TOPIC`. This is the option C capture path: `server/src/engine/capture/audit-log.ts` parses extended JSON audit entries, skips irrelevant operations and turns supported operations into normalized events before trigger matching. Malformed event messages and match failures go to `dam-flows.file-events.dead-letter`. The audit path is disabled when `AUDIT_TOPIC` is empty.

`IMAGEKIT_API_BASE` overrides the ImageKit API base used by the built-in ImageKit piece, mainly for local integration tests. `IMAGEKIT_UPLOAD_URL` separately overrides its upload endpoint. Leave both unset for the normal endpoints.

## Dashboard integration

The engine API is intended for a trusted dashboard backend. It accepts a service token plus `x-ik-account-id`, and records the optional `x-ik-user-id`. The dashboard simulator supplies those headers. The backend can set plan weights, run quota and active-time limits through an admin-token route. The builder reads the catalog and calls the internal API through the simulator proxy. See the [architecture guide](docs/ARCHITECTURE.md) for the current security boundaries and limitations.

## Run the checks

The compose examples below use the standalone Kafka file. Omit the two `-f` flags when using an existing broker and network.

```bash
docker compose -f docker-compose.yml -f docker-compose.kafka.yml --profile e2e run --rm --no-deps e2e
```

The end-to-end suite exercises the API and the full flow path. It needs the stack running first.

```bash
docker compose -f docker-compose.yml -f docker-compose.kafka.yml --profile load run --rm --no-deps load
```

The load suite covers fairness, a newcomer account, on-demand isolation, rate limits, schedule races, duplicate events and continue-as-new. Set `LOAD_SCENARIOS` to a comma-separated subset, for example `fairness,duplicate-events`, to run only those scenarios.

```bash
docker compose -f docker-compose.yml -f docker-compose.kafka.yml -f docker-compose.perf.yml up -d
LOAD_SCENARIOS=throughput docker compose -f docker-compose.yml -f docker-compose.kafka.yml --profile load run --rm --no-deps load
```

The `throughput` scenario is not part of `all`. It creates `THROUGHPUT_ACCOUNTS` (10) accounts spread evenly over the event topic's partitions, each with one `file.uploaded` flow: slugify the file name, call the echo connector for `THROUGHPUT_CALL_MS` (200 ms), generate a 2 KB output and branch on the file name. It then sends Kafka events at each rate in `THROUGHPUT_RATES` (5,10,20,40,80 per second) for `THROUGHPUT_STAGE_SECONDS` (60) and waits for the runs to finish. Each stage reports admission delay, start wait, run time, end-to-end time, completed runs per second, drain time and Mongo operations per run, net of an idle baseline measured before the ramp. A rate is kept up when every run succeeds and the last one finishes within 10% of the stage length (at least 5 seconds) after the last event. The ramp stops at the first rate that is not kept up; that stage waits for its backlog for up to ten stage lengths (at least 10 minutes). The most completed runs per second across stages is the capacity figure. [Workflow and activity pod performance](docs/PERFORMANCE.md) records one set of results with its exact settings.

`docker-compose.perf.yml` splits the engine into three containers by `ENGINE_ROLE`. `engine` runs as `api` (internal API, Kafka consumer, schedule poller with queued-run recovery, and the engine maintenance workflows) with one replica and no limits. `engine-workflows` runs as `workflows`: workflow tasks and the local bookkeeping activities that write to Mongo. `engine-activities` runs as `activities`: piece, condition and other activities. The two worker containers get 1 CPU, 1 GB and a 768 MB heap each, with no swap (`WORKFLOWS_CPUS`, `WORKFLOWS_MEMORY`, `WORKFLOWS_HEAP_MB`, and the same names starting `ACTIVITIES_`). Give one of them more CPUs to measure the other on its own. Starts from the `api` container are not eager workflow starts, because it runs no workflow worker, and activities are not eager, because the workflow container runs no activity worker. The overlay also runs Temporal in memory: in local runs, the development server with its SQLite file accepted about 25 workflow starts per second, well below what the engine can admit. The overlay needs Docker Compose 2.24.4 or later. To return to persistent Temporal state and the default `all` role, remove the split containers with `docker compose --profile split rm -sf engine-workflows engine-activities` and start the stack without the overlay.

```bash
docker compose --profile bench run --rm -v "$PWD/bench-results:/results" -e BENCH_REPORT=/results/bench.json bench
docker compose --profile bench rm -sf bench-worker bench-temporal
```

The bench measures one Worker in a container limited to 1 CPU and 1 GB of memory (`BENCH_CPUS`, `BENCH_MEMORY`, with a `BENCH_HEAP_MB` heap of 768 MB). It uses its own in-memory Temporal development server with the same dynamic configuration, because the shared server's SQLite file limits throughput long before a Worker does. The Worker uses the engine's Worker settings and runs only the dummy workflows in `server/src/e2e/bench/` on the `BENCH_QUEUE` queue (`bench`). The driver runs in its own container, so its starts are not eager workflow starts as they are in the engine.

- Loop stages start N workflows that each sleep `BENCH_INTERVAL_MS` (1 second) and then run one activity, for `BENCH_STAGE_SECONDS` (60). The report shows how late each wake-up was.
- Burst stages start N workflows, `BENCH_START_CONCURRENCY` (50) start calls at a time, each running `BENCH_BURST_STEPS` (3) activities in sequence. The report shows drain time and end-to-end latency from each workflow's start.
- Every stage reports workflow task rate, queue wait and execution time, activity queue wait, sticky cache hits, Worker CPU, the share of CPU periods in which the container was throttled, and memory.

`BENCH_LOOP_STAGES` and `BENCH_BURSTS` set the stage sizes (50,100,200,400,800 and 1000,5000 by default), `BENCH_MODE` picks `loop`, `burst` or `all`, `BENCH_ACTIVITY_MS` adds a non-blocking wait inside each activity, and `BENCH_REPORT` writes the results as JSON to a path in a mounted folder. `BENCH_WORKFLOW_SLOTS`, `BENCH_ACTIVITY_SLOTS`, `BENCH_MAX_CACHED_WORKFLOWS` and the `POLLERS_*` and `EAGER_ACTIVITY_RESERVATIONS` settings tune the Worker.

```bash
bin/connector
docker compose -f docker-compose.yml -f docker-compose.kafka.yml --profile contracts run --rm --no-deps contracts
```

`bin/connector` rebuilds the engine image, runs connector contracts and records results in `contracts/results/test-status.json`. Pass a connector name to limit it, or use the `contracts` compose profile directly with the same image. Connector tests that require an external account read local, ignored test credentials. Paid tests are opt-in through `CONTRACTS_PAID=1`. The capture fixture check can run after a server build with `node server/dist/engine/capture/audit-log.check.js`.

## Add an integration or engine feature

An Activepieces connector is defined in `server/src/connectors/`. Its action list is an allow-list, and its contract cases drive verification labels in the builder. The build checks package actions and unsupported capabilities before publishing the catalog. Local ImageKit and Akeneo pieces live in `server/src/runner/custom-pieces/` and use the same registry. The registry also adds a local "Generate image" action to the OpenRouter package piece: it sends a prompt and input images to a model that reads and returns images, and stores the returned images in S3 as file references for later steps.

Flow and step types, trigger matching and builder field descriptions live in `server/src/dsl/`. A built-in step needs a DSL definition, an interpreter runner in `server/src/orchestrator/workflows.ts`, and a builder editor. A trigger needs a DSL definition and, for a new source, an engine admission path. Changes to workflow call order must account for Temporal replay compatibility.
