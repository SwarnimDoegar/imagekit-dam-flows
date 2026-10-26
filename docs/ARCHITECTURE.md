# How DAM Flows works

This document explains how ImageKit DAM Flows is put together, and in particular how it takes ready-made integrations from the open-source Activepieces project and runs them inside our own engine. It is written for someone joining the project who wants the whole picture before reading code. File names appear in brackets so you can jump to the code when you want the detail.

## The one-paragraph version

A customer builds a flow in the builder: "when a file is uploaded to `/products/`, remove its background, then send it to Shopify". Saving the flow stores a plain description of it. When the trigger fires, a Temporal workflow walks through that description one step at a time. Every step that talks to an outside service is handed to a separate, locked-down worker called the runner. The runner loads the matching Activepieces "piece" (a small npm package that knows how to talk to Shopify, Gmail, Google Drive and so on), gives it the inputs and the customer's unlocked credentials, runs it, and hands the result back. We never fork or modify those packages. We wrap them.

## Why Activepieces, and what a "piece" is

Activepieces is an open-source automation tool, similar to Zapier. Its integrations are published as separate npm packages named `@activepieces/piece-<name>`, for example `@activepieces/piece-shopify`. Each package exports one **piece**, which is a plain JavaScript object with:

- a **display name, logo and category** (Commerce, AI, Files and storage and so on);
- an **auth definition**: how a user signs in. It is one of five kinds: an API key (`SECRET_TEXT`), a username and password (`BASIC_AUTH`), a set of custom fields (`CUSTOM_AUTH`, for example a Shopify store name plus an admin token), or OAuth (`OAUTH2`, either "sign in with Google" or a client ID and secret);
- a list of **actions**, such as "Upload file" or "Create product". Each action declares its **props** (the settings it needs, each with a type such as text, number, dropdown or file) and a `run` function that does the work;
- a list of **triggers**, which we do not use (see "What we deliberately leave out").

Think of a piece as a power tool with a standard battery slot. Activepieces' own app is one brand of drill that takes those tools. We built a different drill that fits the same tools, so we can use hundreds of them without writing each integration ourselves.

The catch is that a piece expects to be called by the Activepieces engine, which hands its `run` function a rich "context" object: the user's credentials, the settings, a place to store files, a key-value store, information about the current run, and more. Our job is to build that context faithfully enough that the piece cannot tell the difference, while keeping everything safe for a multi-tenant service.

## The services

```mermaid
flowchart LR
  subgraph Dashboard
    D[ImageKit dashboard<br/>proxy + Media Library]
  end
  subgraph DAM Flows
    API[api<br/>REST, validation, catalog]
    WEB[web<br/>flow builder]
    ORC[orchestrator<br/>Temporal workflows]
    RUN[runner<br/>executes pieces]
    TRG[triggers<br/>Kafka consumer]
    EG[smokescreen<br/>egress proxy]
  end
  T[(Temporal)]
  M[(MongoDB)]
  R[(Redis)]
  K[(KMS + S3)]
  KF[(Kafka<br/>file events)]
  NET((Internet))

  D -- service token + account headers --> API
  D -- serves --> WEB
  API --> M
  API --> R
  API -- start runs --> T
  TRG -- reads --> KF
  TRG -- start runs --> T
  T <--> ORC
  T <--> RUN
  ORC --> M
  RUN --> K
  RUN --> EG --> NET
```

- **api** [`server/src/api/server.ts`]: the only door in. The dashboard forwards customer requests to it with a service token and the customer's account ID; every database query is filtered by that account. It validates and saves flows, stores connected accounts, and starts runs.
- **web** [`web/src/`]: the flow builder, a React app the dashboard embeds.
- **orchestrator** [`server/src/orchestrator/`]: a Temporal worker that runs the "interpreter" workflow, the thing that walks a flow step by step. It talks to MongoDB to record progress but never touches credentials or the internet.
- **runner** [`server/src/runner/`]: a Temporal worker on its own task queue (`pieces`) that actually executes pieces. It is the only service that can decrypt credentials, and the only one allowed out to the internet, and then only through the egress proxy.
- **triggers** [`server/src/triggers/consumer.ts`]: listens to the Kafka topic of Media Library events and starts the flows whose triggers match.
- **smokescreen**: Stripe's egress proxy. Every outbound request from piece code goes through it, and it refuses private and cloud-metadata addresses.

The split between orchestrator and runner is the most important security decision. Piece code is third-party code. Running it in a separate process, on a network that can only reach the proxy, KMS, S3 and Temporal, means a misbehaving piece cannot read the database, call internal services or reach other customers' data.

## The life of a piece, from npm to a running step

The rest of this document follows one piece, Google Drive, through every stage.

```mermaid
flowchart TD
  A[npm install @activepieces/piece-google-drive] --> B[connector file<br/>server/src/connectors/google-drive.ts]
  B --> C[catalog build<br/>load piece, check features,<br/>write catalog.json]
  C --> D[contract tests<br/>bin/connector google-drive<br/>write test-status.json]
  D --> E[API exposes the allowed actions<br/>with sign-in forms]
  E --> F[builder shows the piece,<br/>draws its settings]
  F --> G[customer connects an account<br/>credentials encrypted with KMS]
  F --> H[customer saves a flow<br/>validated against the DSL]
  H --> I[trigger fires,<br/>interpreter workflow runs]
  I --> J[runner: unlock credentials,<br/>resolve inputs, build context,<br/>run the action]
  J --> K[output masked, stored,<br/>passed to later steps]
```

### Stage 1: installing and discovering the piece

A developer runs `npm install @activepieces/piece-google-drive` in `server/`. Nothing else is needed for the code to find it: the piece registry [`server/src/runner/piece-registry.ts`] reads `server/package.json`, picks every dependency whose name starts with `@activepieces/piece-`, `require`s it, and looks through its exports for the object that has a `displayName` and an `actions()` function. That object is the piece.

Our own integrations (ImageKit, Akeneo) are written with the same Activepieces framework (`createPiece`, `createAction`, `Property`) [`server/src/runner/custom-pieces/`] and registered by name in the same registry, so from here on there is no difference between a piece from npm and one we wrote.

### Stage 2: the connector file, our allow-list

Installing a piece does not make it available. A piece like Google Drive has 53 actions, and some are irrelevant or unsafe for a DAM product (emptying the trash, deleting shared drives). So each piece we offer has a **connector file** [`server/src/connectors/<piece>.ts`] that says exactly which actions customers may use, and carries tests for them:

```ts
export default defineConnector({
  piece: 'google-drive',
  actions: ['drive_upload_file', 'drive_upload_from_url', 'drive_get_file', ...],
  tests: [{ action: 'drive_create_folder', input: { folder_name: '...' }, check: contains('"id"'), saveAs: 'folder' }, ...],
})
```

The connector loader [`server/src/connectors/index.ts`] finds these files automatically. If an action is not listed, it does not exist as far as customers are concerned, and the runner will refuse to execute it even if someone crafts a request by hand.

### Stage 3: the catalog build, checking what a piece needs

When the server image is built, a script [`server/src/tools/build-catalog.ts`] loads every piece that has a connector file and writes a single description of all of them to `dist/catalog.json`. For each piece it records the name, version, logo, section in the step list, its auth definitions, and for each listed action its props (types, labels, help text, dropdown options, which other props refresh a dropdown).

While doing this it runs **capability checks** [`server/src/capabilities/`]. Some pieces rely on parts of the Activepieces engine we do not provide: pausing a run until someone clicks an approval link, calling back into the Activepieces server, looking up other connections by name, or settings whose shape changes as you fill them in. Each of these is a small class that inspects an action (its props and the source of its `run` function) and says whether the feature is used. An action that needs something we cannot run is marked as blocked, with a plain-English reason, and is never offered. This is how Gmail's "request approval by email" action is kept out while its other actions are fine.

The build also fails loudly if a connector file names a piece that is not installed or an action that does not exist, so typos are caught before anything ships.

### Stage 4: contract tests

`bin/connector google-drive` rebuilds the image and runs the contract harness [`server/src/contracts/harness.ts`] in a container with the same network restrictions as the real runner. For each test in the connector file it:

1. takes the test account from `contracts/credentials.local.json` (a git-ignored file; `contracts/credentials.example.json` is regenerated each run to show which fields each connector needs);
2. turns it into a credential through the same sign-in classes that real connections use (Stage 6);
3. runs the action through the same execution path a real flow uses (Stage 9), including file handling, output masking and storage;
4. checks the output.

Tests can feed results forward (`saveAs`), so "create a folder, upload into it, rename the file, delete the folder" works as a sequence. Results are written to `contracts/results/test-status.json`, keyed by piece **version**, so upgrading a piece resets its results. Tests that would spend money (ImageKit's AI actions) only run when explicitly asked for.

### Stage 5: what the API exposes

At runtime the API combines the catalog with the test results [`server/src/shared/catalog.ts`]. An action is offered when it is listed, not blocked, and its tests have not failed. Listed actions that have no passing test yet are still offered, with a "not yet verified" label, because a human chose them deliberately; a failing test hides them.

The builder asks `GET /v1/pieces` and gets each piece with its section, its actions and their props, and, importantly, its sign-in options already translated into forms (next stage). The builder never sees raw Activepieces auth definitions.

### Stage 6: sign-in, the auth classes

The five Activepieces auth kinds become five classes behind one interface [`server/src/auth/`]:

| Activepieces auth | Our class | What the customer sees |
|---|---|---|
| `SECRET_TEXT` | `SecretTextMethod` | One secret field, for example "API key" |
| `BASIC_AUTH` | `BasicAuthMethod` | Username and password |
| `CUSTOM_AUTH` | `CustomFieldsMethod` | The piece's own fields, for example store name plus admin token |
| `OAUTH2` with client credentials | `ClientCredentialsMethod` | The piece's fields plus client ID and secret |
| `OAUTH2` with a sign-in page | `AuthorizationCodeMethod` | A "Connect with Google" button |

Each class answers the same questions: which auth definitions it handles; what form to show (described in the shared field language, Stage 7); how to turn what the customer typed into something to store; how to turn the stored value back into what the piece expects at run time; how to renew tokens; and which fields are secret. A registry [`server/src/auth/registry.ts`] picks the class for each auth definition, and every other part of the system (API, runner, tests, Connections page) asks the registry instead of knowing about auth kinds itself.

Stored credentials are encrypted with KMS envelope encryption [`server/src/shared/aws.ts`], with the account ID and connection ID as the encryption context, so one account's ciphertext cannot be decrypted as another's.

For "Connect with Google", the API builds the Google sign-in URL, Google sends the user back to `/oauth/callback`, and the code exchange runs **in the runner** (the only service allowed out to the internet), which encrypts the tokens before handing them back. When a token is close to expiry, the orchestrator starts a single `refreshConnection` workflow per connection. Temporal guarantees only one runs at a time, so a refresh token is never used twice. The renewed token is saved with a version check, and if Google refuses (the user revoked access), the account is marked "Connect again".

### Stage 7: the builder and the shared DSL

The builder has to draw a settings form for any action of any piece without piece-specific code. It does this from the props in the catalog: a text prop becomes a text box that also accepts data from earlier steps, a dropdown prop becomes a dropdown, a file prop becomes a box you can drag a file field into [`web/src/components/PropField.tsx`].

Some dropdowns are live: "which Shopify product" needs to ask Shopify. The builder calls the API, which starts a short `propOptions` workflow, which asks the runner to call the prop's own `options` function with the customer's unlocked credentials and the settings filled in so far. The answer is masked for secrets before it leaves the runner.

Everything that is *ours* rather than Activepieces' (triggers, the built-in steps Branch, Loop, Wait and Run another flow, and the sign-in forms) is described once in a small domain-specific language in [`server/src/dsl/`]. It declares fields in a tiny field language (text, number, choice, folder, tags, schedule, form fields and so on), plus labels, defaults, validation rules, summaries and sample data. The same files are imported by the server (to validate) and by the builder (to draw forms, through the `@dsl` alias), so the two can never disagree about what a valid trigger or step looks like.

### Stage 8: saving a flow

A flow is stored as plain JSON: a trigger and a list of steps, where branch and loop steps contain more steps. A piece step looks like this:

```json
{ "kind": "piece", "name": "upload", "piece": "google-drive", "action": "drive_upload_from_url",
  "connectionId": "6c1f...", "input": { "source_url": "{{trigger.file.url}}", "file_name": "{{trigger.file.name}}" } }
```

The `{{...}}` parts are references to data from the trigger or earlier steps, filled in at run time. On save, the API checks the tree against the DSL [`server/src/dsl/steps/`], then checks the things only the server can know [`server/src/api/validation.ts`]: that the action is currently offered, that the connection belongs to this account and is for this piece, and that a called flow exists. Two people saving the same flow at once get a clear conflict instead of one silently overwriting the other.

### Stage 9: running a step

```mermaid
sequenceDiagram
  participant TR as Trigger (Kafka, schedule, API)
  participant WF as interpretFlow workflow
  participant OR as orchestrator activities
  participant RN as runner activity runPieceAction
  participant PC as piece.run(context)
  participant EX as Outside service

  TR->>WF: start run (flow steps + trigger data)
  loop each step
    WF->>OR: loadConnection (ciphertext only)
    WF->>RN: runPieceAction(step, context, connection)
    RN->>RN: check the action is allowed
    RN->>RN: decrypt credential with KMS, unlock via auth class
    RN->>RN: resolve {{...}} references, load files
    RN->>RN: build the Activepieces context object
    RN->>PC: run(context)
    PC->>EX: HTTPS through the egress proxy
    EX-->>PC: response
    PC-->>RN: output
    RN->>RN: mask secrets, store files and large outputs in S3
    RN-->>WF: output
    WF->>OR: recordStep (run history)
  end
```

The interpreter [`server/src/orchestrator/workflows.ts`] is an ordinary Temporal workflow with one small runner class per step kind. For a piece step it loads the connection (only the encrypted blob; secrets never enter Temporal's history), refreshes it first if it is due, and calls the `runPieceAction` activity on the `pieces` queue. Temporal takes care of retries, timeouts and surviving restarts; a Wait step is just a Temporal timer, so a flow can wait for days without holding a worker.

Inside the runner [`server/src/runner/activities.ts`], `runPieceAction` does the translation from "our world" to "the Activepieces world":

1. **Allow-list check.** If the action is not in a connector file, stop.
2. **Unlock the credential.** Decrypt the stored blob with KMS and ask the auth class for the value the piece expects, for example `{ type: 'CUSTOM_AUTH', props: { shopName, adminToken } }`. For client-credential OAuth this is where a short-lived access token is fetched and cached (keyed by account, connection and credential version).
3. **Resolve references.** Replace `{{trigger.file.url}}` and similar with real values from the run so far [`server/src/dsl/paths.ts`]. Large outputs from earlier steps that were stored in S3 are loaded back first.
4. **Normalise inputs** [`server/src/runner/ap-context.ts`]. Check required props are present, turn numbers typed as text into numbers, and turn file inputs into the `ApFile` objects pieces expect. A file input can be an https link (downloaded through the proxy, with a size limit enforced while streaming), a data URI, or a file produced by an earlier step in the same account.
5. **Build the context.** This is the adapter at the heart of the project. The piece receives an object shaped like the one the Activepieces engine would give it:

   | Context part | What we provide |
   |---|---|
   | `auth` | the unlocked credential from step 2 |
   | `propsValue` | the resolved, normalised inputs |
   | `files.write` | saves the file to S3 under `accounts/<account>/runs/<run>/` and returns a reference later steps can use |
   | `store` | a key-value store scoped to the account and flow (in memory today) |
   | `project`, `flows.current`, `step`, `run.id` | our account, flow, step and run identifiers |
   | `server`, `connections.get`, `flows.list` | harmless stand-ins: pieces that genuinely need them are blocked at Stage 3 |
   | `run.stop`, `run.respond`, waitpoints | throw "not supported", for the same reason |

6. **Run** `action.run(context)`. All of the piece's network traffic goes through the egress proxy. TLS certificate checks stay on even though some Activepieces helpers try to switch them off.
7. **Finish the output.** Replace any secret that appears in the output with `••••` (done on the data before it is serialized, so escaped or nested copies are caught), store outputs over 64 KB in S3 and return a reference, and return the result. Errors are masked the same way; permanent failures (a revoked sign-in, a bad certificate) are marked so Temporal does not retry them.

The orchestrator then records the step in the run history and makes its output available to later steps as `{{steps.<name>.output...}}`.

## Triggers

Activepieces pieces come with their own triggers ("new file in Drive"), which rely on the Activepieces server for polling and webhooks. We do not use those. Our triggers are defined in the DSL [`server/src/dsl/triggers/`] and fire from:

- **Media Library events** (file uploaded, moved, tags changed, metadata changed, any ImageKit event) read from Kafka by the triggers service. Each trigger definition says which events it listens to and how to match them. Runs started this way get an ID derived from the event, so a redelivered event cannot run a flow twice.
- **Schedules**, as Temporal Schedules, including "search the Media Library on a schedule and run once per matching file".
- **The API**: "Run automation" from the Media Library, incoming webhooks, and one flow calling another.

## What we deliberately leave out

- **Piece triggers** (polling and app webhooks): our own triggers cover the DAM use cases.
- **Pause and resume, approvals, server callbacks**: actions that need them are blocked automatically.
- **Settings that change shape as you type** (`DYNAMIC` props): actions that require them are blocked; optional ones show as "not available in this builder yet".
- **Persistent piece storage**: the `store` is in memory per runner process.

Each of these is one capability class away from being supported: implement the feature in the context, flip the capability to supported, and every piece that uses it starts working.

## Where to start reading

| If you want to... | Read |
|---|---|
| add an integration | `README.md`, "Adding a connector", then any file in `server/src/connectors/` |
| see how a piece is called | `server/src/runner/activities.ts` and `server/src/runner/ap-context.ts` |
| see how a flow runs | `server/src/orchestrator/workflows.ts` |
| add a trigger or built-in step | `server/src/dsl/` and `README.md`, "Extending the engine" |
| add a sign-in method | `server/src/auth/` |
| understand what blocks a piece | `server/src/capabilities/checks.ts` |
