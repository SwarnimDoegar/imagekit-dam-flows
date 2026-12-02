# Workflow and activity pod performance

Measured on 30 November 2026. The question: how much load can one workflow pod and one activity pod each sustain?

## Terms

- **Run:** one flow run, from the Kafka event to completion. It is one Temporal workflow execution, or two when it continues as new.
- **Workflow task:** one turn of the flow interpreter on the workflow pod. Temporal hands it the run's latest history, and it decides what happens next: start activities, wait, or finish.
- **Activity:** a unit of work on the activity pod, such as one piece step for a batch of items or one branch condition. It reaches the activity pod through Temporal's task queue.
- **Local activity:** a short activity that runs inside the workflow pod during a workflow task, without going through the queue. Here these are the Mongo bookkeeping writes: run status, step results and the check that the flow is still on.
- **Slot:** how many tasks of one type a Worker runs at the same time.
- **Poller:** an open request from a Worker to Temporal asking for its next task.
- **Batch:** one piece-step activity covering up to `BATCH_SIZE` items.
- **Workflow cache:** runs kept in a Worker's memory between their workflow tasks, so the next task does not have to replay the run's history.

## Settings and what they control

Three runs (A, B, C) used the same settings except where a row gives different values.

### Pods and resources

| Setting | Value | What it controls |
|---|---|---|
| `ENGINE_ROLE` | `api` on `engine`, `workflows` on `engine-workflows`, `activities` on `engine-activities` | Which jobs a container runs. `api`: internal API, Kafka consumer, schedule poller with queued-run recovery, and starting the engine's maintenance workflows; no Temporal Worker. `workflows`: workflow tasks and local activities; it does not poll activity tasks. `activities`: activity tasks only. The default, `all`, runs everything in one process. |
| `engine` replicas | 1, no CPU or memory limit | The admission container. It is not limited, so it cannot be the bottleneck. |
| `WORKFLOWS_CPUS` / `ACTIVITIES_CPUS` | A: 1 / 4. B: 4 / 1. C: 1 / 4. | CPU limit of each worker container. The pod under test gets 1 CPU; the other gets 4 so that it cannot be the limit. |
| `WORKFLOWS_MEMORY` / `ACTIVITIES_MEMORY` | 1 GB each, swap off | Memory limit. The container is killed if it goes over. |
| `WORKFLOWS_HEAP_MB` / `ACTIVITIES_HEAP_MB` | 768 | Node's JavaScript heap limit (`--max-old-space-size`), leaving room under 1 GB for the Temporal core and buffers. The heap size also sets the default workflow cache size. |

### Queues, slots and pollers

| Setting | Value | What it controls |
|---|---|---|
| `EVENT_SHARDS`, `ONDEMAND_SHARDS`, `BACKGROUND_SHARDS` | 1, 1, 1 | Number of task queues in each family. `flows-N` carries event runs and engine maintenance, `flows-ondemand-N` manual runs, test steps and choice lists, and `flows-background-N` detached steps and flow calls that do not wait. Accounts are hashed to a shard. Each worker container runs one Temporal Worker per queue. This test uses only `flows-0`. |
| `EVENT_WORKFLOW_SLOTS` / `EVENT_ACTIVITY_SLOTS` | 40 / 100 | Workflow tasks and activities a Worker on the event queue runs at once, divided by the shard count. |
| `ONDEMAND_WORKFLOW_SLOTS` / `ONDEMAND_ACTIVITY_SLOTS` | 10 / 20 | The same for on-demand queues. Idle in this test. |
| `BACKGROUND_WORKFLOW_SLOTS` / `BACKGROUND_ACTIVITY_SLOTS` | 5 / 10 | The same for background queues. Idle in this test. |
| `POLLERS_MIN`, `POLLERS_INITIAL`, `POLLERS_MAX` | 1, 5, 100 | Autoscaling range for the open poll requests each Worker keeps for each kind of task: workflow tasks on the shared queue, workflow tasks on its own sticky queue, and activity tasks. Pollers only fetch work; slots limit how much runs at once. |
| `FAIRNESS_KEY_RPS` | 10 | Set by `temporal-config` on the activity tasks of each queue: how many activities per second Temporal dispatches for one account at plan weight 1. An account's limit is this value times its weight. |

### Worker settings in code

| Setting | Value | What it controls |
|---|---|---|
| Prebuilt workflow bundle | On | Workflow code is bundled during `npm run build`, so a Worker starts without running webpack. Affects startup only. |
| `reuseV8Context` | `true` | One JavaScript sandbox for all workflows on a Worker instead of one per workflow, which saves CPU and memory. Already the default in SDK 1.24. |
| Workflow cache (`maxCachedWorkflows`) | SDK default, about 340 with a 768 MB heap | How many runs a Worker keeps in memory between workflow tasks. A run that falls out of the cache replays its whole history on its next task. |
| `EAGER_WORKFLOW_START` | `true`, no effect here | Lets the process that starts a workflow run its first workflow task itself, skipping the queue. It needs a workflow Worker in the same process, and `api` has none. |
| `EAGER_ACTIVITY_RESERVATIONS` | 3, no effect here | Activity slots a Worker may reserve to run activities it has just scheduled, skipping the queue. It needs an activity Worker in the same process, and the workflow pod has none. |

### How a run executes

| Setting | Value | What it controls |
|---|---|---|
| `BATCH_SIZE` | 20 | Items per piece-step activity. A step over 100 items becomes 5 activities. Each test run has 1 item, so each step is 1 activity. |
| `TRANSFER_BATCH_SIZE` | 5 | The same for steps that move files. Not used here. |
| `MAX_BATCHES_IN_FLIGHT` | 50 (code default) | How many batches of one step a run has running at once. |
| `CONTINUE_AFTER_BATCHES` | A and B: 3. C: 1000. | After this many batches, the run continues as a new Temporal execution at its next top-level step, so its history stays short. With 3, every run of the 5-step test flow switched once, which cost an extra execution, workflow task and 2 local activities, and about 1 s. 1000 is the code default and the production value. The compose file sets 3 for the continue-as-new load scenario. |
| `MAX_ITEMS_PER_RUN` | 1000 | Most items one run may hold. Not reached. |

### Rate limits and plans

| Setting | Value | What it controls |
|---|---|---|
| Account plan | `pro`: weight 100, 20,000 runs per hour | The weight scales an account's fairness share and its activity rate limit (10 x 100 = 1,000 per second). Runs per hour is a quota counted in Redis. Neither binds here: each account received at most 2.5 runs per second. |
| `BUCKET_CONNECTION_RPS`, `BUCKET_PIECE_RPS`, `BUCKET_IMAGEKIT_RPS` | 20, 200, 100 (code defaults) | Redis token buckets for piece calls: per connection, per piece across all accounts, and all ImageKit calls together. At 25 events/s each account's connection made 5 calls per second and each piece about 50, so none bound. The per-piece limit is shared by every account: this flow would reach it at about 100 runs/s. |

### Admission

| Setting | Value | What it controls |
|---|---|---|
| `TRIGGER_CACHE_MS`, `FLOWS_ACTIVE_CACHE_MS` | 2000, 2000 | How long the Kafka consumer keeps an account's flow triggers, and whether the account has active flows, before reading Mongo again. |
| `SCHEDULE_POLL_MS` | 5000 | How often `engine` checks Mongo for due schedules and stuck queued runs. No schedules here; the checks are part of the idle Mongo baseline. |
| `EGRESS_PROXY` | `http://smokescreen:4750` | Proxy for piece HTTP calls. The test pieces make no external calls. |
| Kafka consumer | 3 partitions, 3 consumed at once | `engine` reads the 3 partitions of `dam-flows.file-events` in parallel, and the messages of each partition one at a time. |

### Temporal server

| Setting | Value | What it controls |
|---|---|---|
| Storage | In memory (`start-dev` without `--db-filename`) | History and queues live in the server's memory and are lost on restart. With its SQLite file, the server accepted only about 25 workflow starts per second in local runs. |
| `matching.enableFairness` | `true` | Orders each queue's tasks by the workflow's fairness key (the account) and weight (the plan), and enables the per-account rate limit. |
| `matching.useNewMatcher` | `true` | The task matcher that supports priority and fairness keys. |
| `matching.numTaskqueueReadPartitions`, `matching.numTaskqueueWritePartitions` | 1, 1 | Partitions per task queue (the server default is 4). One partition keeps fairness ordering exact; on a clustered server it also limits one queue's throughput. |
| `limit.maxIDLength` | 255 | Longest workflow ID the server accepts. |
| `system.enableEagerWorkflowStart`, `system.enableActivityEagerExecution` | `true`, `true` | Allow the two eager features (both already default on in 1.32.2). Unused in this topology. |

### Load scenario

| Setting | Value | What it controls |
|---|---|---|
| `LOAD_SCENARIOS` | `throughput` | Runs only the throughput ramp. |
| `THROUGHPUT_RATES` | A: 5,10,15,20,25,30,40,50. B: 10,20,30,40,50,60. C: 10,15,20,25,30. | Events per second for each stage, in order. The ramp stops at the first rate that is not kept up. |
| `THROUGHPUT_STAGE_SECONDS` | 60 | How long events are sent at each rate. |
| `THROUGHPUT_ACCOUNTS` | 10 | Number of test accounts, each with one flow. Events go to them in turn. |
| `THROUGHPUT_CALL_MS` | 200 | How long the echo connector call waits, standing in for an external API. The wait holds an activity slot but uses no CPU. |

## Results

| Pod (1 CPU, 1 GB) | Sustained | Limit | CPU per run | Memory |
|---|---|---|---|---|
| Workflow pod | 15 runs/s (72% CPU, event to finish p95 2.3 s) | About 20 runs/s (97% CPU, event to finish p95 11 s). At 25 events/s it fell to 15.7 runs/s. | About 50 ms | 350 to 400 MB |
| Activity pod | At least 20 runs/s at about 0.6 CPU | Not reached. The local Temporal server stopped the system first. | About 30 ms (about 6 ms per activity) | 500 to 570 MB |

- A run is one complete flow run: one Temporal workflow execution from the Kafka event to completion. At 15 runs/s, 15 runs start and 15 finish every second.
- With `CONTINUE_AFTER_BATCHES=1000` a run of the test flow costs 6 workflow tasks, 5 activities and 6 local activities. At 20 runs/s the workflow pod handles about 120 workflow tasks and 120 local activities per second on 1 CPU.
- The local Temporal development server limits the whole system to about 19 to 20 runs/s. Beyond that, tasks wait in Temporal's queues while neither pod is saturated.
- With the compose test value `CONTINUE_AFTER_BATCHES=3`, every run of the test flow starts a second execution. Runs take about 1 s longer and the workflow pod reaches about 16.6 runs/s instead of 20.

## Environment

| Item | Value |
|---|---|
| Host | Apple M4 Pro, 12 cores, 24 GB, macOS 26.3.1, arm64 |
| Docker | Docker Desktop, engine 29.1.2, Compose 2.40.3, VM with 12 CPUs and 7.65 GB |
| Engine image | `node:22-bookworm-slim`, Node 22.23.5, `NODE_ENV=production` |
| Temporal | `temporalio/admin-tools:1.32.2` (CLI 1.10.0, server 1.32.2), `temporal server start-dev` without `--db-filename` |
| Temporal SDK | `@temporalio/worker`, `client`, `workflow`, `core-bridge` 1.24.0 |
| Other libraries | kafkajs 2.2.4, mongodb 6.21.0, fastify 5.12.7, ioredis 5.11.1, `@activepieces/pieces-framework` 0.32.0 |
| Mongo | `mongo:7.0` |
| Redis | `redis:7-alpine` |
| KMS and S3 | `localstack/localstack:4.14.0` |
| Kafka | An existing single broker `confluentinc/cp-kafka:7.4.4` with `cp-zookeeper:7.4.4`, on the `shared-db-network` network. Not `docker-compose.kafka.yml`. |

### Kafka

Topic `dam-flows.file-events` with 3 partitions and replication factor 1. The single `engine` container consumes all three partitions in group `dam-flows-engine`, with `partitionsConsumedConcurrently: 3`. The producer uses the kafkajs default partitioner with the account ID as the key.

## Workload

The `throughput` scenario in `server/src/e2e/load.ts`.

- **Accounts:** 10, plan `pro` (weight 100, 20,000 runs per hour). Account IDs are chosen so the accounts spread 4/3/3 over the 3 partitions. Each account has one echo connection (`echo-auth`, secret text) and one flow.
- **Events:** `file.created` events for `event-<n>.jpg` in the flow's folder, sent round-robin across the accounts.
- **Flow:** trigger `file.uploaded` on the folder, image files. Steps:

```json
[
  { "kind": "piece", "name": "slug", "piece": "text-helper", "action": "slugify", "input": { "text": "{{item.file.name}}" } },
  { "kind": "piece", "name": "call", "piece": "echo-auth", "action": "delay", "connectionId": "<echo>", "input": { "ms": 200, "label": "{{steps.slug.output}}" } },
  { "kind": "piece", "name": "payload", "piece": "echo-auth", "action": "generate", "connectionId": "<echo>", "input": { "kilobytes": 2, "seed": "{{steps.slug.output}}" } },
  {
    "kind": "branch", "name": "isJpg",
    "condition": { "left": "{{item.file.name}}", "operator": "contains", "right": ".jpg" },
    "then": [{ "kind": "piece", "name": "note", "piece": "text-helper", "action": "concat", "input": { "texts": ["processed", "{{steps.call.output.label}}"], "separator": ": " } }],
    "else": []
  }
]
```

- **Ramp:** each rate in `THROUGHPUT_RATES` runs for 60 seconds. The scenario then waits for every run of that stage to close before the next rate starts.
- **Kept up:** every run succeeded, and the last run finished within 6 seconds (10% of the stage) of the last event. The ramp stops at the first rate that is not kept up.
- **Measurements per stage:**
  - Admission: run `createdAt` minus the event's send time.
  - Start wait: `startedAt` minus `createdAt`.
  - Run time: `finishedAt` minus `startedAt`.
  - Event to finish: `finishedAt` minus the event's send time.
  - Done/s: succeeded runs divided by the time from the first event to the last finish.
  - Drain: last finish minus last event.
  - Mongo operations per run: `serverStatus().opcounters` deltas, minus an idle baseline measured for 10 seconds before the ramp.
- **Container resources:** `docker stats --no-stream` for each container, about once a second. The tables give mean CPU / peak CPU / peak memory in each stage window. CPU is a percentage of one core; a 1-CPU container can read slightly above 100% in a single sample.

### Temporal cost per run

Counted from the histories of three runs in each configuration.

| | Workflow tasks | Activities | Local activities | Executions | History events |
|---|---|---|---|---|---|
| `CONTINUE_AFTER_BATCHES=3` | 7 | 5 (4 piece batches, 1 condition) | 8 | 2 | 48 |
| `CONTINUE_AFTER_BATCHES=1000` | 6 | 5 (4 piece batches, 1 condition) | 6 | 1 | 41 |

## Commands

```bash
docker compose build engine
WORKFLOWS_CPUS=1 ACTIVITIES_CPUS=4 CONTINUE_AFTER_BATCHES=1000 \
  docker compose -f docker-compose.yml -f docker-compose.perf.yml up -d --force-recreate --remove-orphans \
  temporal temporal-config engine engine-workflows engine-activities media-sim
LOAD_SCENARIOS=throughput THROUGHPUT_RATES=10,15,20,25,30 THROUGHPUT_STAGE_SECONDS=60 THROUGHPUT_ACCOUNTS=10 \
  docker compose --profile load run --rm --no-deps load
```

Each run recreated Temporal and the engine containers first, so every run started with an empty Temporal server.

| Run | Purpose | `WORKFLOWS_CPUS` | `ACTIVITIES_CPUS` | `CONTINUE_AFTER_BATCHES` | `THROUGHPUT_RATES` | Window (UTC) |
|---|---|---|---|---|---|---|
| A | Workflow pod limit | 1 | 4 | 3 | 5,10,15,20,25,30,40,50 | 11:36 to 11:41 |
| B | Activity pod limit | 4 | 1 | 3 | 10,20,30,40,50,60 | 11:42 to 11:47 |
| C | Workflow pod limit, production continue-as-new setting | 1 | 4 | 1000 | 10,15,20,25,30 | 11:48 to 11:53 |

## Run A: workflow pod at 1 CPU, `CONTINUE_AFTER_BATCHES=3`

Kept up with 15 events/s. Most completed: 16.58 runs/s. No run failed.

| Events/s | Produced | Produced/s | Succeeded | Admit p50 / p95 ms | Start wait p50 / p95 ms | Run p50 / p95 ms | Event to finish p95 / max ms | Done/s | Drain ms | Kept up | Mongo ins / upd / query / cmd per run |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 5 | 300 | 4.99 | 300 | 5 / 15 | 46 / 80 | 1749 / 1895 | 1981 / 2252 | 4.86 | 1700 | yes | 2 / 12 / 24.6 / 0.6 |
| 10 | 600 | 9.99 | 600 | 4 / 29 | 56 / 239 | 1759 / 2146 | 2450 / 3780 | 9.69 | 1883 | yes | 2 / 12 / 24.4 / 0.3 |
| 15 | 900 | 14.98 | 900 | 4 / 20 | 77 / 370 | 1888 / 2548 | 2648 / 3207 | 14.54 | 1840 | yes | 2 / 12 / 24.3 / 0.3 |
| 20 | 1200 | 19.98 | 1200 | 9 / 365 | 6717 / 9082 | 9211 / 12152 | 19121 / 19721 | 16.58 | 12313 | no | 2 / 12.2 / 24.2 / 0.2 |

| Events/s | `engine` (api) | `engine-workflows` | `engine-activities` | Mongo | Temporal | Kafka broker | LocalStack |
|---|---|---|---|---|---|---|---|
| 5 | 7% / 15% / 373 MB | 28% / 52% / 304 MB | 16% / 32% / 410 MB | 24% / 91% / 270 MB | 48% / 98% / 257 MB | 17% / 115% / 570 MB | 14% / 67% / 154 MB |
| 10 | 11% / 18% / 390 MB | 56% / 101% / 316 MB | 31% / 110% / 408 MB | 28% / 79% / 354 MB | 95% / 177% / 374 MB | 38% / 157% / 559 MB | 22% / 93% / 160 MB |
| 15 | 19% / 120% / 397 MB | 81% / 98% / 331 MB | 39% / 125% / 449 MB | 36% / 98% / 355 MB | 147% / 254% / 586 MB | 36% / 179% / 574 MB | 26% / 87% / 158 MB |
| 20 | 17% / 37% / 399 MB | 100% / 108% / 346 MB | 47% / 169% / 496 MB | 56% / 128% / 343 MB | 209% / 256% / 813 MB | 34% / 138% / 559 MB | 31% / 99% / 156 MB |

## Run B: activity pod at 1 CPU, `CONTINUE_AFTER_BATCHES=3`

Kept up with 20 events/s. Most completed: 19.29 runs/s. No run failed. At 30 events/s the activity pod used about half its CPU and the workflow pod 1.3 of its 4 CPUs, while the Temporal server climbed to 2.6 cores and the p95 start wait reached 17 s.

| Events/s | Produced | Produced/s | Succeeded | Admit p50 / p95 ms | Start wait p50 / p95 ms | Run p50 / p95 ms | Event to finish p95 / max ms | Done/s | Drain ms | Kept up | Mongo ins / upd / query / cmd per run |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 10 | 600 | 9.99 | 600 | 4 / 11 | 53 / 91 | 1752 / 2200 | 2278 / 3418 | 9.71 | 1715 | yes | 2 / 12 / 24.4 / 0.4 |
| 20 | 1200 | 19.98 | 1200 | 7 / 302 | 143 / 1364 | 2474 / 5353 | 6079 / 7599 | 19.29 | 2159 | yes | 2 / 12.2 / 24.2 / 0.2 |
| 30 | 1800 | 29.96 | 1800 | 2023 / 9772 | 6490 / 17350 | 14788 / 22950 | 43899 / 45603 | 17.88 | 40612 | no | 2 / 12 / 24.2 / 0.2 |

| Events/s | `engine` (api) | `engine-workflows` | `engine-activities` | Mongo | Temporal | Kafka broker | LocalStack |
|---|---|---|---|---|---|---|---|
| 10 | 11% / 34% / 390 MB | 52% / 87% / 322 MB | 27% / 80% / 382 MB | 27% / 83% / 376 MB | 90% / 125% / 354 MB | 36% / 125% / 568 MB | 25% / 117% / 153 MB |
| 20 | 22% / 41% / 396 MB | 107% / 157% / 370 MB | 51% / 82% / 430 MB | 59% / 144% / 336 MB | 203% / 327% / 568 MB | 34% / 147% / 587 MB | 27% / 103% / 130 MB |
| 30 | 19% / 107% / 395 MB | 128% / 199% / 406 MB | 49% / 97% / 480 MB | 63% / 143% / 431 MB | 262% / 354% / 964 MB | 33% / 163% / 585 MB | 35% / 112% / 157 MB |

## Run C: workflow pod at 1 CPU, `CONTINUE_AFTER_BATCHES=1000`

Kept up with 20 events/s. Most completed: 19.62 runs/s. No run failed. The 10 events/s stage is the first after startup, which explains its wider p95.

| Events/s | Produced | Produced/s | Succeeded | Admit p50 / p95 ms | Start wait p50 / p95 ms | Run p50 / p95 ms | Event to finish p95 / max ms | Done/s | Drain ms | Kept up | Mongo ins / upd / query / cmd per run |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 10 | 600 | 9.99 | 600 | 6 / 103 | 68 / 1008 | 717 / 3720 | 4325 / 8085 | 9.87 | 705 | yes | 2 / 10 / 24.4 / 0.6 |
| 15 | 900 | 14.98 | 900 | 5 / 27 | 66 / 346 | 758 / 2099 | 2271 / 4132 | 14.81 | 668 | yes | 2 / 10.3 / 24.3 / 0.3 |
| 20 | 1200 | 19.97 | 1200 | 7 / 1093 | 3832 / 7272 | 2323 / 6956 | 10960 / 12633 | 19.62 | 1063 | yes | 2 / 10 / 24.2 / 0.3 |
| 25 | 1500 | 24.97 | 1500 | 43 / 1858 | 11511 / 32892 | 3725 / 9622 | 36556 / 37574 | 15.66 | 35681 | no | 2 / 10 / 24.2 / 0.2 |

| Events/s | `engine` (api) | `engine-workflows` | `engine-activities` | Mongo | Temporal | Kafka broker | LocalStack |
|---|---|---|---|---|---|---|---|
| 10 | 14% / 33% / 390 MB | 57% / 99% / 402 MB | 55% / 193% / 500 MB | 34% / 112% / 288 MB | 87% / 132% / 281 MB | 47% / 161% / 587 MB | 25% / 79% / 159 MB |
| 15 | 16% / 29% / 396 MB | 72% / 97% / 395 MB | 44% / 143% / 568 MB | 42% / 116% / 436 MB | 142% / 267% / 414 MB | 40% / 170% / 581 MB | 25% / 104% / 156 MB |
| 20 | 39% / 170% / 396 MB | 97% / 114% / 369 MB | 63% / 166% / 534 MB | 66% / 148% / 450 MB | 190% / 329% / 543 MB | 51% / 170% / 584 MB | 32% / 154% / 204 MB |
| 25 | 24% / 122% / 395 MB | 95% / 106% / 354 MB | 60% / 195% / 567 MB | 59% / 140% / 405 MB | 221% / 306% / 726 MB | 42% / 165% / 570 MB | 27% / 100% / 164 MB |

## Limits of this measurement

- **One run per configuration.** An earlier two-replica run on the same machine varied by about 25% between repeats, so treat the limits as approximate.
- **The Temporal development server is a single process and caps the system near 20 runs/s.** The activity pod was never saturated, so its limit is an estimate from CPU per activity. A clustered Temporal deployment would be needed to measure higher rates.
- **The activities are light.** Slugify, a non-blocking 200 ms wait, a 2 KB string and a concat. Real connectors that parse large responses or process media cost more CPU per activity. Long waits use activity slots rather than CPU: 100 slots with a 200 ms call allow about 500 calls per second.
- **The Kafka broker is shared** with other local services, and its CPU includes their traffic.
- **The harness changed slightly after these runs:**
  - The kept-up rule now also requires the producer to reach 95% of the target rate. Every stage here sent at 99.8% or more, so no result changes.
  - The Mongo counters are now read before the scenario's final query, which moves operations per run by less than 0.1.
- **The worker build has also changed since.** The workflow container in these runs registered every activity and left the eager activity reservation at the SDK default. It now registers only the bookkeeping activities and sets the reservation to 0. Neither matters while it polls no activity tasks.
