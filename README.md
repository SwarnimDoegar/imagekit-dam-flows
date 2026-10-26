# ImageKit DAM Flows

A workflow service for the ImageKit Media Library, in the spirit of Cloudinary MediaFlows. Customers build flows in a visual builder: a trigger (a file is uploaded, a tag changes, a schedule fires, someone picks "Run automation" in the Media Library) followed by steps. Flows run on Temporal, and each step is an unmodified Activepieces piece executed in an isolated runner.

It is built as its own microservice that the ImageKit dashboard connects to. In this repository it runs as a production-like UAT in Docker, with simulators standing in for the dashboard and the Media Library. Throwaway UAT, not production code.

## Run it

How it works, and how Activepieces pieces are turned into DAM Flows steps, is explained in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

The service reads Media Library events from a Kafka broker at `broker:29092` on the Docker network `shared-db-network`. Inside ImageKit that is the dashboard's local Kafka. Anywhere else, add `-f docker-compose.kafka.yml` to the `docker compose` commands below and a single-node broker and the network are started for you.

```bash
echo "LOCAL_KMS_KEY_MATERIAL=$(openssl rand -base64 32)" >> .env
docker compose build api web smokescreen      # the server image is shared by several services; build it once
bin/connector                                 # contract tests for every connector; writes contracts/results/
docker compose up -d
docker compose --profile e2e run --rm --no-deps e2e                                  # 57 end-to-end checks
docker compose --profile e2e run --rm --no-deps e2e node dist/tools/seed-demo.js     # demo account, sample flows and files
```

The first line writes `LOCAL_KMS_KEY_MATERIAL` to a git-ignored `.env` file. LocalStack rebuilds the same encryption key from it on every start, so saved accounts survive Docker restarts. Without it, a restart makes every saved account undecryptable. Production uses real KMS and never sees this setting.

Open http://localhost:8080, pick the "Demo Retail Co" account, and use **Media Library** and **DAM Flows** in the left menu.

| URL | What |
|---|---|
| http://localhost:8080 | Dashboard simulator: sign-in, Media Library, and the DAM Flows builder embedded the way the dashboard would embed it |
| http://localhost:8233 | Temporal UI (namespace `flows`) |

The API, the builder's web server and the media simulator have no host ports; everything goes through the dashboard simulator, as it would through the real dashboard.

## How the dashboard connects

The service never sees a user's dashboard session. The dashboard's backend forwards requests to it and adds:

| Header | Meaning |
|---|---|
| `Authorization: Bearer <SERVICE_TOKEN>` | Shared secret between the dashboard and this service |
| `x-ik-account-id` | The ImageKit account the request is for. Every query is scoped by it. |
| `x-ik-account-name` | Shown in the builder |
| `x-ik-user-id` | Recorded as the author of flow edits and as "started by" on runs |

Accounts are created on their first request. The dashboard's backend sets plan limits with `PUT /internal/accounts/:id/plan` (`runsPerHour`, `maxSteps`), authorised with a separate `ADMIN_TOKEN`, never the service token. The builder is served under `/dam-flows/app/` and calls `/dam-flows/api/*`, which the dashboard proxies to the service. Webhook triggers are public at `/hooks/:flowId/:token`.

What the real dashboard needs to add:

1. A route that proxies `/dam-flows/api/v1/*` (and nothing else) with the headers above, and serves or embeds the builder.
2. **Run automation** in the Media Library: list flows from `GET /v1/automations`, show the flow's input form (`trigger.inputs`), then `POST /v1/flows/:id/run` with `{ fileIds, inputs }`.
3. A plan mapping that calls `PUT /internal/accounts/:id/plan` from the dashboard's backend with the admin token.

## Containers

| Service | Role | Networks |
|---|---|---|
| `dashboard-sim` | Stands in for the dashboard: dev sign-in with an account picker, Media Library page, DAM Flows page embedding the builder, proxy that adds the service headers | edge, backend |
| `web` | React + React Flow builder (nginx, static files only) | edge |
| `api` | Fastify REST API: flows, connections, runs, test-step, live dropdown choices, Run automation, webhooks, file downloads, Temporal schedules | edge, backend |
| `orchestrator` | Temporal worker: flow interpreter, scheduled triggers, called flows, live-choice lookups (task queue `flows`) | backend |
| `runner` | Temporal worker running Activepieces pieces (task queue `pieces`) | **runner_net only** |
| `triggers` | Kafka consumer: Media Library events start matching flows | backend, shared-db-network |
| `media-sim` | Stand-in for the Media Library: files with tags, custom metadata and folders, search, and events on Kafka | backend, shared-db-network |
| `temporal`, `postgres`, `temporal-ui` | Workflow engine and its database | backend (+ runner_net for temporal) |
| `mongo` (`dam-flows-mongo`) | Accounts, connections (ciphertext), flows, runs; media simulator files in database `media` | backend |
| `redis` (`dam-flows-redis`) | Per-account run quotas | backend |
| `localstack` (4.14.0) | KMS (connection vault) and S3 (files, large outputs) | backend, runner_net |
| `smokescreen` | Egress proxy: the runner's only way out; blocks private and metadata addresses | runner_net, egress |

`backend` and `runner_net` are internal Docker networks with no internet access. Mongo and Redis are reached through the aliases `dam-flows-mongo` and `dam-flows-redis`, because the dashboard's own containers on `shared-db-network` are called `mongo` and `redis`.

## Triggers

| Trigger | Starts when | Data the steps get |
|---|---|---|
| File uploaded | A file is added, optionally only in a folder or of certain types | `file` |
| File moved | A file moves into another folder, optionally a given one | `file`, `movedFrom`, `movedTo` |
| Tags changed | A tag is added or removed, optionally a given tag | `file`, `tagsAdded`, `tagsRemoved` |
| Custom metadata changed | A field changes, optionally a given field and value | `file`, `changedFields` |
| Run from the Media Library | Someone selects files and picks the flow under "Run automation". One run per file, or one run with all files. Optional input form. | `file` or `files`, `inputs`, `runBy` |
| On a schedule | Every N minutes or hours, daily or weekly at a time, in a time zone (Temporal Schedules) | `scheduledAt` |
| Scheduled search | On a schedule, searches the Media Library and runs once per matching file | `file`, `search`, `scheduledAt` |
| ImageKit event | Any ImageKit event type, with an optional filter | `event`, `file`, `data` |
| Incoming webhook | Its private URL is called | `body`, `receivedAt` |
| Called by another flow | The "Run another flow" step starts it | `input`, `calledBy` |

Cloudinary's "Upload with preset" and "Proof status change" are not offered: ImageKit has no upload presets or proofing.

## Steps

Pieces from the allow-list, plus four built-in steps: **Branch**, **Loop**, **Wait** (a Temporal timer, from seconds to 30 days, survives restarts, uses no worker while waiting) and **Run another flow** (optionally waits for the other flow and uses its results; at most 3 levels deep). Approval and the Activepieces Delay piece are not included.

## ImageKit steps

A built-in **ImageKit** piece (`server/src/runner/custom-pieces/imagekit/`) maps Cloudinary MediaFlows' own blocks one to one where ImageKit has the feature: 40 actions for managing, analysing, enriching (AI tags, AI tasks, auto-description), generating and editing files. The connection is the account's private API key plus its URL endpoint. Editing steps save the result as a new file, replace the original (kept as a version), or only return the URL. 30 steps are verified against a real ImageKit account; each test run works in its own `/dam-flows-contract-tests/<run>/` folder and deletes only that folder. The 13 AI steps spend extension units, so their tests run only with `CONTRACTS_PAID=1 bin/connector imagekit`; passes are remembered per package version.

## Akeneo steps

A built-in **Akeneo** piece (`server/src/runner/custom-pieces/akeneo/`) mirrors Cloudinary's Akeneo blocks: create or update an asset with a media link, delete an asset, get product information, plus linking assets to a product directly. The connection is either an App access token or an Akeneo Connection's credentials. All four are "not yet verified" until there is an Akeneo sandbox.

## Shopify, Gmail, Google Drive and other connectors

Each connector is one file in `server/src/connectors/`. Shopify offers 17 DAM-relevant actions (products, media, variants, metafields); accounts connect with a legacy admin token or a Dev Dashboard app's client ID and secret. Gmail offers 9 and connects only through ImageKit's Google sign-in. Google Drive offers 22 file, folder and sharing actions and connects either through ImageKit's Google sign-in or with a service account key. All three are labelled "not yet verified" until there are test accounts. The generic HTTP piece is hidden from the builder; the e2e checks still use it.

## Sign in with ImageKit's OAuth apps

For services that need an OAuth sign-in (Gmail, Google Drive), ImageKit registers its own OAuth app and customers click "Connect with ...". Put the app credentials in `config/oauth-apps.local.json` (git-ignored, see `config/oauth-apps.example.json`), keyed by piece name or provider (`google` covers Gmail, Drive and Sheets), and register `<PUBLIC_API_URL>/oauth/callback` as the redirect URI with the provider.

1. `POST /v1/oauth/start` stores a one-time state (15 minutes) and returns the provider's sign-in URL.
2. The provider returns to `/oauth/callback`. The API hands the code to the runner (the only service allowed out to the internet), which exchanges it, encrypts the tokens with KMS and returns the ciphertext. The API stores it as a connection.
3. Before a step uses the connection after its `refreshAfter` time, the orchestrator runs one `refreshConnection` workflow per connection. Temporal allows only one at a time, so a rotating refresh token is never used twice. The runner renews the token and the orchestrator saves the new ciphertext with a version check.
4. If the provider refuses the renewal (token revoked), the connection is marked "Connect again" and its steps fail with that message until the customer reconnects.

## Sharing it

```bash
ngrok http 8080 --basic-auth "dam:<password>"
PUBLIC_API_URL=https://<ngrok address> docker compose up -d
```

Keep basic auth on: the stand-in sign-in has no password and connected accounts hold real keys.

## How a run works

1. A trigger fires: the Kafka consumer, a schedule, the API (Run automation, test runs, webhooks) or a calling flow.
2. The service checks the account's hourly quota (Redis), stores a run record, and starts the `interpretFlow` workflow.
3. The orchestrator walks the flow. For each piece step it loads the connection **ciphertext** and calls `runPieceAction` on the `pieces` queue.
4. The runner decrypts the connection with KMS (encryption context = account + connection), resolves `{{…}}` data, runs the piece, masks secrets in the output, stores files and large outputs in S3 under `accounts/<account>/`, and returns.
5. The orchestrator records each step in Mongo for the run history.

## Security

- Every query is scoped by the account in `x-ik-account-id`; only requests with the service token are accepted. Cross-account reads, runs, connection use, file use and downloads are refused.
- Administrative routes (`/internal/*`, for example plan limits) need a separate admin token. The dashboard proxy forwards only `/v1/*` customer routes, so a signed-in user can never reach them.
- In production (`NODE_ENV=production`, set in the images) the service, admin and session secrets must be supplied; there are no built-in fallbacks.
- Connections are KMS envelope-encrypted; one account's ciphertext will not decrypt under another account's context. Secrets never enter Temporal history and are masked, before serialization, in outputs, errors and dropdown choices.
- Every outbound request from piece code goes through Smokescreen with no exceptions; metadata and private addresses are refused, and internal service names do not resolve.
- Token caches are keyed by account, connection and credential version (or by a fingerprint of the full credentials), never by a provider identity alone.
- Activepieces' HTTP helpers set `NODE_TLS_REJECT_UNAUTHORIZED=0`; the runner patches `tls.connect` so certificates are still verified, and certificate errors are never retried.
- Plan limits: runs per hour (Redis) and steps per run (enforced in the workflow). Runs started by Kafka events have IDs derived from the event, so a redelivered event cannot start the same flow twice; unreadable events go to `dam-flows.file-events.dead-letter`.

## Adding a connector (an Activepieces piece)

1. In `server/`, run `npm install @activepieces/piece-<name>`.
2. Create `server/src/connectors/<name>.ts`. The file is the allow-list: only the actions it names are offered, and it carries their tests.

   ```ts
   import { contains, defineConnector } from './kit'

   export default defineConnector({
     piece: 'klaviyo',
     actions: ['create_profile', 'add_profile_to_list'],
     tests: [{ action: 'create_profile', input: { email: 'contract@example.com' }, check: contains('"id"') }],
   })
   ```

   Optional keys: `section` (otherwise taken from the piece's category), `note` (shown in the report), `draft: true` (tested but not offered yet), `builder: false` (usable through the API but hidden from the step list), `credentials` (a different key in the credentials file).
3. Run `bin/connector <name>`. It rebuilds the server image, which fails with a clear message if the piece is not installed or an action name is wrong. It then checks each listed action for features DAM Flows cannot run, runs the tests, merges the results into `contracts/results/test-status.json` and restarts the services.
4. If the piece needs an account, `contracts/credentials.example.json` is regenerated on every run with the fields each connector's sign-in needs (`{ "method": "...", "fields": { ... } }`). Copy the entry into `credentials.local.json`, fill it in and run again. Values under `testData` in an entry are available to tests as `{{trigger.testData.<name>}}`.

An action shows up in the builder when it is listed in its connector file, the connector is not a draft, no unsupported feature was found, and its tests did not fail. Listed actions without a passing test yet are offered with a "not yet verified" label. Test results are tied to the piece version, so upgrading a piece resets them. The runner refuses actions that are not listed, whatever the API says. The sign-in form, step settings and section all come from the piece itself; no builder code is needed.

## Extending the engine

The shared rules live in `server/src/dsl/`, a dependency-free folder used by the API, the Temporal workflows and the builder (imported there as `@dsl`). Each kind of thing is declared once and every part of the system reads that declaration.

- **A sign-in method:** add a class in `server/src/auth/methods/` that implements `AuthMethod` (extend `BaseAuthMethod`; OAuth variants extend the OAuth2 base), then register it in `server/src/auth/registry.ts`. The API, runner, test harness and Connections page pick it up from the registry.
- **A feature check:** add a `Capability` class in `server/src/capabilities/checks.ts` and list it in `capabilities/index.ts`. Unsupported features block the actions that use them, with your message.
- **A built-in step:** add the type to `dsl/flow.ts`, a definition in `dsl/steps/` (fields, children, layout, labels), a runner class in `orchestrator/workflows.ts`, an editor in `web/src/steps/`, and any account checks in `api/validation.ts`. The registries are typed, so the code does not compile until every part exists. Changing the workflow interpreter affects runs already in flight: keep the order of Temporal calls stable or use workflow versioning.
- **A trigger:** add the type to `dsl/flow.ts` and a definition in `dsl/triggers/` (fields, defaults, summary, sample data, and event matching or a schedule). Validation, matching, scheduling and the trigger editor all read it. Only a trigger that needs something extra on the server (a new event source, a scheduled starter in `orchestrator/activities.ts`) or a custom control in the editor needs more code.

## Builder

In the dashboard's design language (Poppins, ImageKit blue, light theme only). Click the round "+" at the end of any chain, or right-click a step for "Add a step before/after this", (the flow, a branch path, a loop body) to open the step list in a side panel and add a step right there; the list is hidden the rest of the time. Click a step to select it, double-click to edit it, right-click for duplicate, move and delete. The step panel shows **Input** (data from the trigger, loop and earlier steps, dragged or clicked into settings as chips), **Settings** (no JSON anywhere) and **Output** (**Test step** runs just that step through the runner). Dropdowns whose choices come from the service, such as OpenRouter's model list, load live through the runner once an account is chosen. Piece default values are shown only as suggestions and never applied.

## Not covered

Triggers provided by pieces (polling and app webhooks), settings a piece generates on the fly (`DYNAMIC` props), pause/resume steps, Temporal payload encryption, per-account fairness in task queues, piece `store` persistence (in memory per runner), retries that cannot repeat side effects (actions are retried once), real dashboard integration (the simulator stands in).
