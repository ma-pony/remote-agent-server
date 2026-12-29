# Remote Agent Server: Product and Architecture

[简体中文](design.md)

## 1. Positioning

Remote Agent Server is a self-hosted ACP agent execution gateway for business applications. External systems submit asynchronous tasks over HTTP. The server runs command-line agents such as Claude Code and Codex in isolated workspaces, then returns progress and results through status queries, events, SSE, or signed Webhooks.

The project serves teams that need to embed coding agents in ticketing systems, CI/CD, operations consoles, internal developer platforms, and automation services. Callers do not need to implement ACP process management, project preparation, session recovery, MCP injection, or execution storage.

Providers remain responsible for reasoning, tools, and native sessions. Remote Agent Server owns:

- agent and provider configuration;
- prepared, versioned project environments;
- isolated session workspaces;
- ACP session creation, recovery, cancellation, and reset;
- Skills, provider extensions, and MCP projection;
- run, event, token-usage, and error records;
- external tasks, conversations, SSE, and Webhooks;
- process-local concurrency, queues, and retention.

The calling system owns business approvals, ticket state machines, code-review rules, and deployment workflows. It dispatches work through the Task API and updates its business state from public events.

## 2. Use cases

- Dispatch a defect investigation or code change from a ticketing or operations system.
- Start queryable, cancellable agent tasks from CI/CD after a build failure.
- Manage project environments, MCP, Skills, and concurrency for several coding agents.
- Receive final agent replies and tool lifecycle events through signed Webhooks.
- Create a session in the web console for direct, multi-turn development work.

## 3. Execution model

```text
External system
   |
   v
Integration endpoint (token / parameter mapping / idempotency)
   |
   v
Task -> Conversation -> Session -> Run -> acpx/ACP -> Provider
   |                         |                 |
   |                         |                 +-> Claude Code / Codex / Hermes / DeepSeek Harness
   |                         |
   |                         +-> Workspace / Skills / provider extensions / MCP
   |
   +-> task status / event history / SSE / signed Webhook
```

An HTTP submission creates a task and returns `202 Accepted`. The run queues and executes in the background, so the caller does not keep a connection open. Task status and event history are durable records. SSE supplies live increments, and Webhooks push notifications to another service.

The web console uses the same Session, Run, and Event model. Runs created in the console do not pass through an external endpoint and do not create business tasks.

## 4. Core objects

| Object | Responsibility |
| --- | --- |
| Project environment | Stores one or more Git repositories, preparation commands, and the current ready revision. |
| Project revision | A successful build published as the snapshot source for new session workspaces. |
| Agent | Binds a provider, project environment, instructions, Skills, provider extensions, MCP, model policy, and concurrency policy. |
| Session | Owns one isolated workspace and one resumable provider conversation. |
| Run | Records one input, execution state, result, and token usage inside a session. |
| Event | Appends messages, tools, statuses, and errors for a run, ordered by `seq`. |
| Integration endpoint | Authenticates an external caller, maps parameters, and binds requests to one agent. |
| Conversation | Uses a caller-supplied business key to reuse one session and serialize multiple tasks. |
| Task | Represents one asynchronous external request and eventually references one run. |
| Webhook subscription | Selects event types, signs requests, and records each delivery attempt. |

Public database IDs are numeric. Endpoint `slug` and caller-controlled `requestId` and `conversationKey` carry external business identity.

## 5. System structure

The service uses one Node.js process and one deployment unit:

- **Fastify API:** management routes, integration routes, event queries, and SSE.
- **React console:** agents, project environments, sessions, MCP, Skills, provider extensions, endpoints, and concurrency settings.
- **SQLite WAL:** configuration, queue state, execution records, tasks, Webhook deliveries, and token usage.
- **acpx/ACP Runtime:** drives Claude Code, Codex, Hermes, and DeepSeek Harness and normalizes provider events.
- **Workspace layer:** APFS clones on macOS and Btrfs snapshots on Linux.
- **In-process schedulers:** separate scheduling for runs, environment builds, and Webhook deliveries.

The main source boundaries are:

- `src/agents/`: agent configuration, duplication, and doctor checks.
- `src/project-environments/`: repository sync, dependency preparation, revision publication, and cleanup.
- `src/sessions/`: session creation, reset, deletion, and large-storage retention.
- `src/runs/`: queueing, concurrency, execution, cancellation, and event persistence.
- `src/runtime/`: acpx/ACP adapters, provider sessions, and configuration projection.
- `src/mcp/`, `src/skills/`, `src/provider-extensions/`: capability discovery, selection, and projection.
- `src/integrations/`: endpoints, conversations, tasks, public events, and Webhooks.

Business modules use acpx through the Runtime interface, keeping provider and ACP adapter changes inside `src/runtime/`.

acpx 0.16.0 owns ACP descendant identity checks, exit signals, and bounded cleanup. A small local patch captures descendants every 100 ms while initialization, session creation, loading, or resumption is pending, reducing the risk of losing parent-child relationships after a bridge crash. A local extension to upstream `ProcessDescendants` owns the sampling lifecycle and stops it when the request settles or process cleanup finishes; `AcpClient` only supplies operation boundaries. Process groups and signal inheritance stay unchanged. See the [acpx patch notes](../patches/README.md) for maintenance and removal criteria.

## 6. Agent execution

### 6.1 Direct runs from the console

1. An operator selects an agent and creates a session.
2. The server pins the current project revision and creates a copy-on-write workspace.
3. A user message creates a queued run.
4. The run scheduler checks global, agent, and session concurrency constraints.
5. The server prepares the agent Provider Home, projects Skills, provider extensions, and MCP, and resolves the model policy against the current UTC time.
6. The runtime creates or resumes an ACP session. When needed, it updates the Core-advertised ACP `model` option before sending the input.
7. Normalized provider events are persisted and streamed to the console.
8. The server stores the result and token usage, then updates run and session state.

Runs inside one session are serial. Different sessions may run concurrently within the global and agent limits.

When cancellation arrives during Runtime initialization or attachment preparation, the executor releases the Runtime Session after preparation returns, then marks the Run cancelled without starting a model turn. The business Session, Workspace and saved Provider session identifier remain available. Console page state is scoped by Session ID, so responses from an earlier Session cannot append history, clear a new draft or change the current submission state.

Selectable models come exclusively from the catalog advertised by Agent Core over ACP. When a Core does not advertise models, the agent can only use the Core's default behavior. A time policy does not change the Session lifecycle or create a new business Session for a model switch; the resolved model is stored on the Run.

### 6.2 Model discovery, policy, and audit

The current implementation fixes one Agent Core and selects models only within that Core. The future architecture for switching Core, model, and concurrency by time is recorded in the [Agent Core and model runtime routing proposal](agent-core-routing.en.md). The proposal is not implemented and does not describe current API behavior.

Model routing builds on the Agent Core's ACP configuration support instead of maintaining a separate global model registry:

1. `GET /api/agents/:id/models` starts a short-lived probe with the agent's current provider, instructions, and ready project environment. It reads `currentModel` and `availableModels` from ACP status, then closes the probe process.
2. The console only offers entries from `availableModels`. Before `PATCH /api/agents/:id` saves a policy, the server refreshes the catalog and rejects fixed or scheduled policies when the Core does not support model discovery or a selected model has disappeared.
3. A queued run does not reserve a model. The executor resolves the policy against the current UTC time only after it obtains a concurrency slot and marks the run as `running`.
4. The runtime creates or resumes the same ACP session and applies the resolved `model` option before sending the turn input. A switch does not create a new business Session, workspace, or Conversation.
5. An explicitly resolved model is stored as the run's `resolvedModel` for the Session page, management API, and Integration Task audit trail. The field is `null` when selection is fully delegated to a Core that does not advertise its default.

An agent accepts three `modelPolicy` shapes:

```json
{ "mode": "provider_default" }

{ "mode": "fixed", "model": "core-advertised-model-id" }

{
  "mode": "schedule",
  "defaultModel": "model-used-outside-windows",
  "windows": [
    {
      "days": ["mon", "tue", "wed", "thu", "fri"],
      "start": "08:00",
      "end": "20:00",
      "model": "model-a",
      "maxConcurrentRuns": 4
    },
    {
      "days": ["sat", "sun"],
      "start": "08:00",
      "end": "20:00",
      "model": "model-b"
    }
  ]
}
```

`days` is required and uses `mon`, `tue`, `wed`, `thu`, `fri`, `sat`, and `sun`. Each window must select at least one unique day. The API accepts 24-hour UTC `HH:mm` values from `00:00` through `23:59`, and the start and end must differ. A window includes its start and excludes its end. An end earlier than its start crosses into the next UTC day, with `days` identifying the start weekday. The same model may appear in multiple windows. `maxConcurrentRuns` may be omitted or `null` to inherit the Agent's normal limit, or set from 1–64 to override that limit for the window; the system-wide limit always remains authoritative. `defaultModel` and the normal Agent concurrency apply unless both weekday and time match, and the first matching window in configuration order wins when windows overlap. A policy can contain at most 16 windows.

The console groups adjacent windows with identical `days`, `model`, and `maxConcurrentRuns` into one editor. Weekdays, model, and concurrency are set once, while the group can contain multiple start/end pairs. Saving expands the group back into the `windows` contract above, so the presentation model does not change runtime resolution or the external API.

An active run keeps the model and concurrency slot resolved at startup and ignores policy edits made mid-turn. A queued run uses the latest Agent policy and UTC time when it actually starts. The scheduler re-evaluates the queue at the next UTC minute boundary: a higher limit starts more queued runs, while a lower limit never cancels active runs. This prevents queue delay from selecting a scheduled model too early and preserves multi-turn context inside one Session.

### 6.3 External tasks

1. The caller submits a `requestId`, optional `conversationKey`, message, and declared parameters with an endpoint token.
2. The server performs endpoint-scoped idempotency checks.
3. An existing conversation reuses its session; the first request creates one.
4. The task queues and returns its ID. The integration scheduler creates a run afterward.
5. Run events are projected into public integration events. Raw tool arguments and provider-private fields stay internal. When a failure has a structured public cause (such as `agent_disabled`, `mcp_preflight_failed`, `run_timed_out`, `server_restarted`, or upstream HTTP status-derived `upstream_payment_required`, `upstream_rate_limited`, and `upstream_gateway_error`), `task.failed` webhook payloads include an optional `notice: { code, message }` in addition to emitting `message.system.notice`, so subscribers can classify failures without depending on cross-event delivery order.
6. The caller consumes progress and results through task queries, event queries, SSE, or Webhooks.
7. Ending a conversation preserves its history. A later task with the same key creates a new session.

Tasks sharing one conversation run serially, protecting the shared workspace and provider context from concurrent modification.

A task may carry `runtimeOverrides` (`execution` and `outputSchema`) that apply to its run only. They are persisted encrypted in `integration_tasks.encrypted_runtime_overrides`, so a run resumed after restart keeps them, and they join idempotency checks through a canonical fingerprint (`outputSchema` contributes a schema digest). `RunExecutor` applies them at execution: the timeout is the smaller of the override and the service setting; `maxSteps` counts distinct `toolCallId`s and aborts the run with `run_max_steps_exceeded` when exceeded. `execution.resetProviderContext` resets only the Provider context immediately before the Run. The business Session, Workspace, history and accounting remain intact. When the run finishes, `IntegrationProjection` extracts a structured result from the final output using the declared `outputSchema` (a JSON Schema subset; under `strict`, objects without `additionalProperties` are closed) and stores it on the task with `stopReason` and `usage`, which terminal webhooks then deliver. Task queries, idempotent retries and event repair share the persisted usage, structured result and public failure notice. Failures before Run creation also use predefined public notices. Repair reads saved usage even after raw tool events expire. Validation failure is recorded as `invalid_structured_output` without changing the task status.

The Codex adapter matches the Guardian tool identifier against the review ID on approval starts and updates. The executor keeps the events and the existing approval flow, excluding those events only from `maxSteps`.

The Webhook delivery list builds its `latest` summary from the current endpoint's selected subscription page (20 by default). A covering index on `webhook_deliveries(subscription_id, created_at DESC, id DESC)` locates one delivery per subscription before a primary-key lookup loads its details. Subscriptions without deliveries are omitted; history filters and pagination do not affect the summary. This avoids a correlated lookup and sort for every historical delivery, which can block the event loop through synchronous SQLite execution. Startup migration creates the index idempotently for both new and existing databases.

### 6.4 Native webhook admission

`WebhookIngress` is the shared GitHub and GitLab receiver. The public `/integration/v1/endpoints/:slug/webhook` route preserves raw request bytes in an isolated Fastify scope, accepting JSON and GitHub form `payload` bodies without changing JSON parsing elsewhere. `integration_webhook_receivers` stores one configuration per endpoint, encrypts its secret through SecretStore, and cascades deletion when its endpoint is deleted.

Admission proceeds through endpoint/provider lookup, GitHub raw-body HMAC-SHA256 or GitLab signature/token verification, enabled-state checks, event/delivery-ID/JSON-object validation, deduplication and durable filter evaluation, matching-event parameter extraction, and `IntegrationCoordinator.submit`. GitHub `ping` is acknowledged without a task. Business events use the provider-prefixed delivery ID as `requestId` and the event type plus native payload as their message. They reuse the existing transactional persistence, idempotency locks, Session creation, queue, event projection, and restart recovery. Mergeable MR / PR events persist a pending batch by default; other events or disabled merging create Tasks directly: `202` with `status: pending` means the event is durable but has no Task yet; other responses retain the Task contract.

MR / PR merging is enabled by default, creating one Task/Session per batch. Other events or disabled merging create tasks separately, without inferring PR/MR conversations. Repeated IDs with identical input reuse the original Task; different input returns an idempotency conflict. GitLab checks `webhook-id`, `Idempotency-Key`, and `X-Gitlab-Webhook-UUID` in that order. For older GitLab Token requests with all three headers absent, the adapter permits an undefined delivery ID. Ingress reuses the existing message fingerprint to generate `sha256:<fingerprint>` for both the receipt and the provider-prefixed `requestId`. The fingerprint is the SHA-256 of the message containing the provider, event type, and complete `JSON.stringify` payload; JSON indentation is ignored, but object fields and array elements are not sorted. Supplied ID headers with no valid value still fail validation. GitHub and GitLab signature mode still require their respective ID headers.

Retries, concurrent deliveries, and restart recovery for generated IDs reuse the existing durable filter decisions and Task idempotency flow. Content changes produce a new ID and filter evaluation; independent events with identical content within one endpoint cannot be distinguished from retries and reuse the original decision or Task. Parameter mappings read only the payload's own properties through dot-separated paths and convert scalar values to strings. The existing Endpoint Manager still validates required parameters.

GitLab `authMode: signature` validates a Signing token with the `whsec_` prefix: decode the Base64 key, calculate HMAC-SHA256 over `webhook-id.webhook-timestamp.rawBody`, compare the candidate signatures in `webhook-signature` in constant time, and enforce a five-minute timestamp tolerance. This mode cannot fall back to plain-token authentication; `authMode: token` explicitly selects `X-Gitlab-Token`. Secret contents never select authentication policy.

Management responses expose the provider, authentication mode, enabled state, `secretConfigured`, `filter`, `filterVersion`, and `debounceSeconds`. Updates omitting the secret retain its ciphertext; switching provider or authentication mode requires a new secret. Disabling a receiver rejects subsequent incoming requests and pauses pending batches; accepted tasks remain owned by the existing scheduler. Native payloads become Task user input and follow the existing user-message event contract. Authentication headers and the receiver secret never enter messages or public events.

Receiver `filter_json` and `filter_version` hold the policy; startup migration leaves existing receivers unfiltered. `webhook-filter.ts` provides shared bounded validation and a pure evaluator for `all/any`, scalar comparisons, existence, and array membership. Missing fields and type mismatches fail negative comparisons. Paths access only event/payload own properties, with at most one array wildcard. Adapters provide field suggestions and review presets; the UI has no provider-specific rule logic. Preview and admission share the evaluator.

`webhook-adapters/review-presets.ts` reuses each provider's open-state, draft, and code-change conditions for the basic and explicit label-gated review presets. The latter requires current `CodeReview` and no `Done-Pass`, and admits transitions into that label gate: GitLab checks `changes.labels.previous` against current labels; GitHub checks the action and changed label name. Unknown previous labels do not imply a label addition. Presets generate the existing DSL without extending receiver persistence or task scheduling. Saved rules require explicit reselection and saving; events still failing the current label gate remain excluded.

`integration_webhook_receipts` records one decision per `(endpoint_id, provider, delivery_id)`, including event type, message SHA-256, rule version, and timestamp, without another payload or secret copy. Authentication, enabled-state, or parsing failures create no receipt. Fingerprint conflicts return 409; ignored decisions return 200; durable Tasks return 202. Versions increment only on policy/provider changes, which affect only new deliveries.

Decisions are stored before Session I/O; ignored events stop there. Unbatched events use the existing Coordinator, with same-process duplicate requests sharing an admission Promise. The existing deterministic `requestId` makes this two-phase flow recoverable: after a crash before Task creation, a platform retry keeps the stored decision and retries admission; after Task commit, a retry returns that Task without resolving parameters again or starting another run. Receipts join Tasks through this key without another write transaction. Failed admission preserves its accepted decision and appears as awaiting platform retry. Batches instead retry admission automatically in the background. Pre-upgrade native Tasks retain their original admission.

Receipt metadata cascades on endpoint deletion and survives Session storage cleanup. The latest-30 management query omits fingerprints, payloads, comparison values, and credentials. Preview requires management authentication and returns condition paths, matches, and missing/type/value mismatch reasons without side effects. Delivery deduplication does not implement MR revision or comment deduplication; those remain review-workflow concerns.

#### MR / PR quiet-period merging

Receiver `debounce_seconds` defaults to 60; the management API accepts 0–300 seconds, with 0 disabling merging. Adding the column to an old database enables 60 seconds. Repeat migrations and same-provider updates omitting the field retain saved values, including 0; new receivers and provider switches default to 60. Adapters optionally provide a `coalescingKey` for valid MR / PR identities: repository URL origin, repository ID, and request number. GitLab uses `project` / `object_attributes.iid`; GitHub uses `repository` / top-level `number`. Incomplete identities retain immediate admission. Endpoint and provider additionally scope each group.

`IntegrationStore.enqueueWebhookBatch` saves the receipt's `batch_id` and an encrypted message/mapped-parameter snapshot in `integration_webhook_batches` within one SQLite transaction. Only a new matching delivery replaces a pending batch's payload and moves `due_at` to the last receipt time plus the quiet period, capped at five minutes after the first receipt. Replays reuse their receipt without extending the wait; filter misses neither replace, extend, nor cancel an existing decision. An elapsed batch freezes as dispatching, and subsequent events enter a new batch. Selection follows arrival order, without comparing commit versions or fetching current platform state.

`WebhookBatchDispatcher` starts and stops with the application, subscribes to committed receipt/configuration changes, and schedules a timer only for the next eligible deadline. Idle or fully paused queues do not poll. Each drain reads at most ten eligible IDs through the due-time index, with only one drain active. It rechecks status, deadline, and enabled/provider configuration, freezes the payload, then submits through the Coordinator. A persisted random `webhook-batch:<UUID>` request ID makes crash recovery idempotent: if a Task committed before batch completion, recovery finds that Task first. Success marks completed and clears the encrypted snapshot; admission failure retains the frozen payload, records a fixed error code, and retries after 30 seconds. This does not rerun Tasks whose execution failed. Shutdown clears the timer and awaits the active drain.

Disabled endpoints/receivers or a changed provider pause dispatch until the matching configuration is enabled again. Disabling merging affects new events; accepted batches still finish. Endpoint deletion cascades batches and receipts. Completed metadata survives Session storage cleanup so old deliveries cannot recreate tasks. Management receipt history joins all batch receipts to the same Task, exposing pending state, scheduled time, and a fixed error code without encrypted payloads. Preview remains a pure filter evaluation.

Field comparisons use `{field, op: "eq" | "neq", valueField}`, strictly exclusive with the existing `{field, op, value}` form. Both sides share bounded path resolution restricted to own `eventType` / `payload` properties. Only same-type scalars (including `null`) are compared; missing fields, mismatched types, arrays, and objects fail even `neq`. There is no string-path interpolation, coercion, or deep comparison. Existing receiver JSON persistence and versioning require no database migration. Management writes, previews, and admission share the schema/evaluator. Preview checks add only an optional `valueField` path, never resolved values; existing literal rules and first-delivery decisions retain their semantics.

### 6.5 Webhook extension boundaries

- Routes own HTTP transport, original bytes, management authentication, input validation, and error mapping.
- `WebhookAdapter` implementations in `webhook-adapters/` own the source protocol: supported authentication modes, secret validation, request authentication, and normalization into event type, delivery ID, and payload. Only protocols that allow missing IDs may omit them for ingress to derive from content. Connection tests may return an ignore reason. Adapters never access the database, create Sessions, or start Agents.
- `webhook-filter.ts` defines the shared frontend/backend contract and pure evaluator. `all/any` combine scalar comparisons, presence checks, and array containment/exclusion. Missing fields and type mismatches fail closed. `not_contains` requires every array element to be present and of the same scalar type as the comparison value; empty arrays match, while missing projected fields or incompatible values do not. Preview and ingress use the same evaluator.
- `WebhookIngress` owns receiver configuration, declared parameter extraction, and submission to the existing Coordinator. Existing components retain transactional Task admission, idempotency, Sessions, concurrency, cancellation, and recovery.

To add a source, implement an adapter, register it with its source type, and add native-request tests. The management catalog is generated from the static registry, and frontend/backend share receiver configuration types. Provider and authentication columns store strings whose supported values are validated by adapters, so adding a source needs neither another business table nor Task scheduling changes. Runtime plugin loading, user scripts, and a generic workflow engine are outside this boundary.

## 7. Project environments and workspaces

Project environments move repository checkout and dependency preparation out of individual agent runs:

1. The builder synchronizes one or more repositories.
2. It runs preparation commands when dependency inputs change. An unchanged dependency fingerprint updates source only.
3. A revision becomes current after every repository succeeds.
4. A new session receives an APFS clone or Btrfs snapshot of that revision.

Session creation does not repeat cloning, `git clean`, or dependency installation. The writable session workspace cannot modify its project environment. A failed environment sync leaves the previous ready revision active.

Python projects using `uv` receive a relocatable virtual environment. The server requires uv `>= 0.10.8` and prepares a relocatable `.venv` when the project contains `uv.lock`.

Session retention removes large workspace, browser, and native provider-session data, plus all Webhook delivery records linked through its Tasks. Delivery deletion and the `storage_cleaned_at` update share the terminal transaction, rolling back on failure and recovering idempotently after restart. Removed deliveries stop retrying; late delivery results do not recreate them, and explicit projection repair skips cleaned Sessions. Startup recovery can still reconcile Task state and public events without creating deliveries for cleaned Sessions. Session, Run, Task/Conversation links, public events, and token statistics remain available; raw Run message/tool events follow a separate retention policy. Test deliveries without a Task are unaffected, and context reset preserves delivery records.

Cleanup eligibility uses an idle Session's `updated_at` and excludes Sessions with queued or running Runs. After listing candidates, the cleanup claim rechecks the cutoff in the same transaction so activity while earlier directories are being removed is respected. Restart recovery updates activity timestamps only for Sessions with interrupted running Runs. Restarting does not extend retention for already idle or cleaned Sessions. Run terminal states, error events, and Session recovery are committed in one transaction; repeating recovery does not refresh activity timestamps again.

A nullable internal `pending_operation` field records `cleanup`, `delete`, or `reset`. The marker and the `running` claim are committed before external work; an in-process guard also rejects concurrent maintenance on one Session. Normal completion and restart recovery share transactional finalization that checks operation ownership, busy state, and absence of active Runs before clearing the marker or deleting records. Generic Run recovery does not release marked Sessions.

Startup retries incomplete-creation cleanup, recovers maintenance, then recovers and schedules Runs. Unfinished cleanup and deletion retain their marker and busy state. Later cleanup passes retry admitted storage cleanup even after retention changes or automatic cleanup is disabled; the delete API can retry a pending deletion. Both failed-creation compensation and startup recovery remove pending Session records only after directory deletion succeeds. Reset recovery removes the old local Provider/ACP conversation while preserving the Workspace, Run history and independent usage ledger. The next Run creates a new Provider context.

Build and startup are separate: `pnpm start` runs existing build artifacts. Run recovery and queue reads use a status index; Integration recovery starts from queued/running Tasks to find Runs needing projection. Required recovery completes before listening.

Extending the Agent Provider constraint rebuilds `agents`, restores its autoincrement sequence and validates affected foreign keys in one transaction. A table-scoped check validates the Agent table's own foreign keys. SQLite schema and foreign-key metadata dynamically identify every child referencing it; only relationships to `agents.id` are checked, preserving NULL and parent-key affinity semantics. Other foreign keys on the same children and unrelated usage-table data are excluded. The rebuilt Agent table has only the single-column `id` parent key, so invalid declarations referencing other columns or composite keys still fail.

Validation failure rolls back the Agent rebuild and sequence and restores the connection's original foreign-key setting. If the process exits before commit, SQLite recovers the uncommitted transaction and the next startup retries. The updated Provider constraint marks a committed migration, so later startups skip this rebuild and validation. This check proves only the affected relationships, does not replace a full integrity audit and does not delete unrelated historical data.

Legacy usage import uses covering indexes containing only counters and relationship fields, filtering imported snapshots through the existing event deduplication keys without reading Session instructions or Run input/results. Late non-null counters remain eligible; zero values, unknown semantics and historical evidence retain their meaning. The estimate dictionary's `estimate_id` column and historical conversion commit in one transaction, so the column's presence marks completion without rescanning exposures for null values on every open. Backfill upgrades start from partial indexes of pending upgrade records and check their Runs by primary key, preserving pruned-event exclusions and tokenizer replay rules.

## 8. Agent capability projection

RTK is a managed command-output compressor, installed and enabled by default. Its manager atomically owns configuration and version state under `DATA_DIR/tools/rtk/`. A Run resolves enabled state and its absolute executable path when execution starts; SQLite stores a snapshot without local paths. RTK state participates in the Runtime fingerprint, refreshing the connection and resuming the same Provider Session. A stable hook gate reads each process's snapshot so changes in a shared Claude Home do not alter concurrent Sessions. Updates download, verify and self-test before activation. Old executables remain during the process lifetime; startup reclaims versions other than current/previous. Session-owned raw output and tracking live under `runtime/rtk/` and follow large-storage cleanup. See [lifecycle and management API](rtk.en.md).
Projection takes over standalone native RTK hooks and the Hermes rewrite plugin while preserving source configuration and extension selections. Command binding replaces only shell executable positions, retaining environment prefixes and argument semantics. Healthy same-version files are reused; damaged files are atomically repaired after candidate verification and self-tests, preserving enabled state and the rollback pointer.
Managed Codex hook trust belongs to Runtime preparation: before Core Session creation, the same CLI's native hash/configuration APIs verify the unique service RTK entry and then verify the authorization result. The probe has time/output limits, inherits Run cancellation, and releases its process group on Runtime shutdown. Preparation failure prevents model execution; other hook trust is unchanged. Claude Code and Hermes prepare private Home hook/plugin switches while retaining other denials and native machine policies. Atomic configuration publication and replacement of the managed Hermes plugin directory isolate host symlinks.

Each agent has an independent Provider Home. The service discovers reusable capabilities from the service user's provider configuration, then requires an explicit agent selection:

```text
System provider configuration -> discover -> select for agent -> project on next run
```

- **Skills:** discover host Skills, upload ZIPs, or refresh Git/marketplace sources, then select content revisions per agent.
- **Provider extensions:** discover Codex and Claude Code plugins and hooks, then project selected entries.
- **MCP:** manage HTTP and stdio servers, saved values, session parameters, runtime values, secrets, and tool filters.

Native plugin Skills belong to their plugin. Enablement comes from the current Agent's provider-extension selection, and the version follows its currently discovered host package. The catalog and runtime projection share a bounded manifest/Skill reader. Identity is `plugin-skill:<provider>:<plugin-id>:<package-relative-path>`, independent of the cache-version directory. Catalog entries return `managedByPlugin: true`, plugin `sourceId` / `packageName`, and `pluginVersion`. Independent enablement, deletion, revision preview/application, and ZIP replacement return `409 skill_managed_by_plugin`; use Provider extensions instead. Discovery is cached for up to 30 seconds by default. Codex and Claude Code both include selected plugin file trees in the extension fingerprint. Content and inventory changes without a version bump refresh the Runtime Handle on the next Run while preserving Provider Session context and active Session projections.

A legacy `source: plugin` copy is taken over only when its recorded plugin identifier and Skill name identify one available native Skill enabled for the Agent. The next Run retires its managed Session entry and atomically creates an idempotent marker at `agents/<id>/skills/.plugin-managed/<legacy-skill-id>/`. Markers survive Agent cloning and backup; disabling or removing the plugin cannot revive the retired selection. Unknown or ambiguous ownership, unavailable or unselected replacements, and Hermes retain independently managed copies in the catalog and projection with `legacyPluginCopy: true`. Run preparation reads only selected plugin Skills, so unselected plugins cannot trigger takeovers. Agent copies and immutable revision history remain stored; existing plugin selections are neither enabled nor changed automatically. Session/Run metadata and usage statistics remain intact. Plugin Skills imported through Git retain `source: git` and independent revision selection.

Codex-native plugin projection publishes selected packages into local marketplace snapshots under `agents/<id>/provider-home/codex/shared-plugins/`. It builds each snapshot in a temporary directory and publishes it atomically. It also prepopulates real plugin version directories because Codex startup cache refresh may ignore local marketplaces declared only in configuration. A Session's `config.toml` declares only these local marketplaces, and `plugins/cache` links to the Agent-level `plugin-caches/<revision>/` for its selected plugin contents. By default, `.tmp` links to the Agent-level built-in marketplace sync directory, sharing the repository, SHA marker, and sync lock; Sessions with rollout compression explicitly enabled keep a private `.tmp`. A package file-tree metadata fingerprint changes the snapshot and internal cache version so edits without a version bump refresh on the next Run after discovery refreshes. Old Session-local plugin caches are removed on preparation, as are temporary clones for Sessions without compression enabled. Unreferenced snapshots, caches, and interrupted publication directories are pruned after a delay.

Codex also stores its rollout compression lock under `.tmp`. A Session with compression enabled keeps that lock private so another Session cannot cause its compression pass to be skipped. Codex may keep a separate built-in marketplace checkout for each such Session. Rollout files remain in their respective Session homes.

DeepSeek Harness (`deepseek_harness`) uses the installed `dsh --profile acp` through the same acpx Runtime. Each Session owns `agents/<id>/provider-home/deepseek-harness/sessions/<sessionId>` as its `DSH_HOME`. Preparation copies only `.credentials.yaml`, `.env`, Home patches, and the host ACP profile; other Sessions and `storages/` are excluded. Legacy `settings.yaml` is converted into the Session's ACP Profile patches before ACP starts, avoiding native asynchronous migration racing initial model validation. The host file and Profile YAML expressions are preserved, and Home patches still override the Profile. The last CLI patch installs a literal system-prompt section for Agent instructions, Workspace paths, and memory, preserving the native prompt. It disables default Skill roots and supplies only Workspace `.dsh/skills` and `.agents/skills`. Selected service Skills are projected into `.agents/skills`.

acpx resumes the persisted DSH conversation through ACP `session/resume`. Model choices and HTTP / stdio MCP use the existing ACP contract; queueing, cancellation, timeout, and process ownership remain shared. Reset and idle storage cleanup remove only the addressed Session Home; later preparation restores credentials and configuration. DSH-native extension selection and global MCP import remain unsupported. ACP context occupancy is preserved separately from cumulative token usage, which DSH does not report. Old numeric-ID databases transactionally rebuild only the Agent table to extend its Provider CHECK constraint, preserving identifiers, foreign-key references, and the autoincrement sequence.

Provider Home initialization excludes host conversation history, logs, and caches, as well as Codex's `app-server-daemon` and `app-server-control` runtime directories, so daemon sockets and metadata are not copied. When upgrading a legacy business conversation, Hermes migrates only the target conversation and its parent lineage, as described below. `DATA_DIR/secret.key` encrypts sensitive configuration saved through management APIs, which do not return plaintext secrets; native Provider authentication files retain their own format.

Configuration changes take effect on the next run. Existing sessions refresh their runtime connection and keep the provider session when the provider supports resumption.

Model catalog probes use temporary Provider homes and acpx storage without creating business Sessions. Completion releases the ACP connection and removes the temporary directory, without requiring Provider support for `session/close` or touching business history.

Hermes starts through an ACP entry point generated in its Session Home, reusing the installed CLI's Python interpreter without modifying the host installation. The adapter wraps only the current `run_conversation`. After native ACP saves history and releases its running state, an explicit `failed: true` or a swallowed execution exception becomes an ACP request error and follows the existing Run/Task failure path. Cancellation takes precedence, and each turn starts fresh. Reply text and intermediate errors that recover through retries do not determine status.

Codex ACP `2.2.2` reuses upstream's MCP startup task, session-close cleanup, and paginated thread status query, retaining only the platform's readiness gate. New, loaded, and resumed Provider Sessions check the selected servers' `runtimeStatus` for the current thread, including same-name entries supplied by Codex config, and allow model work only when all are `connected`. Cached `serverInfo` and early startup notifications do not prove readiness. Explicit `failed`, `disabled`, and `authenticationRequired` states fail immediately; transient `cancelled` and other unready states keep waiting. The readiness wait ends within 30 seconds and blocks the prompt even when a status query does not respond; the outstanding RPC is released when its Runtime closes the ACP/app-server processes. The result remains until the Provider Session closes so later prompts cannot bypass a failure; reopening or automatic app-server recovery checks again. Cancelling a waiting prompt prevents model work, and closing the session aborts the wait and clears its timers. Sessions without selected MCP servers do not wait.

Git source identity derives from the configured URL, ref, and subdirectory; Skill identity additionally includes plugin identity and package-relative path. Source operations are serialized in the process and use bounded, cancellable Git commands with process-tree cleanup. Paths, file types, and content size are validated before atomically replacing the catalog. Failed refreshes preserve the last usable versions. The catalog repository and referenced plugin repositories retain actual commits separately; external plugins without a ref follow their own HEAD.

Claude marketplace entries use strict mode by default: plugin-manifest and marketplace-entry Skill declarations are merged with the default `skills/` scan. When an entry targets the marketplace root and explicitly selects subpaths, only those paths are imported. A `strict: false` conflict with the plugin's own Skill declaration produces a warning and preserves that plugin's previous catalog. Codex plugins use explicit paths when declared and default directories otherwise. Ordinary repositories are scanned recursively; unsupported source types produce warnings.

Complete packages are limited to 50 MiB, 10,000 directory entries, and 32 levels of depth; internal symbolic links and special files are not distributed. Source manifests are limited to 1 MiB and marketplaces to 1,000 plugin entries.

The diff list returns only status, `beforeBytes` / `afterBytes` (`null` for a missing side), permissions, the `preview` kind, and `previewLimitBytes`; text is no longer embedded. A separate per-file endpoint loads text on demand, with a 1 MiB limit per side. Git compares fixed-name content copies in a private temporary directory, with external diff drivers, textconv, and inherited Git configuration disabled. Commands have a five-second deadline; process trees and temporary files are cleaned up on completion, failure, or cancellation. Diffs include three context lines and at most 64 KiB, with `truncated` indicating incomplete output. Files have no shared preview quota. Unavailable previews distinguish `binary` (contains NUL), `unsupported_encoding` (not UTF-8), and `too_large`. Per-file requests must include the list's `baseRevision`, the digest of actual installed contents. A changed base returns `409 skill_revision_conflict`; paths outside the validated package file set return `404 skill_file_not_found`; Git preview failures return `503 skill_preview_failed`. The target content digest must still match the requested `revision` when read.

`DATA_DIR/skill-sources/` stores the source index and immutable complete package snapshots; `skill-revisions/` retains selected content versions. Each agent's `skills/<id>/` is a private package copy containing its revision record and Skill-relative path. Legacy direct directories remain readable. Updates retain the old revision and swap the installation using staging and backup directories; startup recovers interrupted swaps. Digests include file paths, contents, and executable permissions. Text diffs are bounded while binary and large files still expose change status. Applying requires a matching `expectedRevision` and an unmodified installation, preventing stale pages from overwriting newer choices.

Complete packages are copied into Session-owned directories before execution. Managed entries for nested Skills link to their corresponding package projection, preserving relative references to sibling resources. Runtime fingerprints use projected contents and are recorded in `runs.skills_revision`. Codex/Claude/DeepSeek Harness use Workspace directories; Hermes uses `agents/<id>/provider-home/hermes/sessions/<sessionId>/skills` so concurrent Sessions cannot overwrite each other. An atomic completion marker makes first-time Hermes initialization retryable. Migration retains the resumed conversation and parent lineage from a consistent backup of the old shared `state.db`; missing state fails resumption explicitly. Cleanup removes only the target Session Home and matching legacy conversation records.

| Management endpoint (prefix `/api`) | Behavior |
| --- | --- |
| `GET/POST /skill-sources` | List sources; add and perform initial refresh |
| `POST /skill-sources/:id/refresh` | Discover versions without changing agents |
| `DELETE /skill-sources/:id` | Remove discovery while preserving installations and history |
| `GET /agents/:id/skills/:skillId/revisions` | Current/latest revisions and history |
| `GET /agents/:id/skills/:skillId/diff?revision=<sha256>` | Compare against installed contents; return metadata, `expectedRevision`, and `baseRevision` |
| `GET /agents/:id/skills/:skillId/diff/file?revision=<sha256>&baseRevision=<sha256>&path=<encoded-path>` | Per-file preview: `{path, kind, patch, truncated}`; unavailable previews return their `kind`, with `limitBytes` for oversized files |
| `POST /agents/:id/skills/:skillId/revision` | Explicitly apply or roll back using `{revision, expectedRevision}` |
| `POST /agents/:id/skills/:skillId/upload` | Publish a same-name version using the existing ZIP payload without applying it |

Checking and applying are separate operations. Source deletion, failed refreshes, and unchanged content do not alter active projections. Independent Skill revisions do not include automatic updates, repository write-back, package-manager installation, or revision garbage collection; native plugin Skills follow their plugin lifecycle as described above.

`skillsRevision` identifies the contents projected for a Run; it does not prove the model read or executed a Skill successfully. Business acceptance must verify the actual reply or artifact. See the [deployment guide](deployment.md#provider-验收与排查).

## 9. Reliability and concurrency

- Global run, per-agent run, Webhook-delivery, and project-build concurrency are configurable at runtime.
- Sessions and conversations serialize their work.
- Within a Webhook subscription, events for one Task are delivered in order; different Tasks may run in parallel, and retries block only their own Task.
- Duplicate sync requests for one project environment are coalesced.
- Events are persisted before clients query them; `seq` supports gap recovery.
- Disconnecting SSE does not cancel a run.
- Webhooks use at-least-once delivery, so receivers deduplicate by stable `eventId`.
- Queued work resumes after a service restart. Interrupted runs fail without replaying their input.
- A failed provider-session recovery keeps the workspace and history until an operator rebuilds the executor session.

Concurrency limits belong to one process. Multiple instances do not share quotas and must not operate on the same SQLite database or workspace roots.

## Usage ledger and capability attribution

Console resource lists use `Page<T>` (items, page, pageSize, total, totalPages) or explicit event cursors. Database lists filter and count before `LIMIT/OFFSET`; usage source lists always page and select display fields without loading recovery checkpoints. Runtime/filesystem discovery uses bounded-lifetime catalog snapshots, and MCP tool pages reuse a check snapshot without launching another process. References needed only for a label use summary projections without child collections. Editing preserves off-page values; atomic configuration saves remain distinct from browsing resource pages. Management Run events default to 100 rows, allow at most 500, and continue with `afterSeq`. SSE retains its existing bounded replay and backpressure.

Observed conversation content uses Run and event-sequence identities for idempotent, body-free counts. Live collection and historical backfill share this projection. Five distinct capability kinds—`user_prompt`, `configured_instructions`, `system_prompt`, `assistant_output` and `assistant_thought`—share filtering, ranking and pagination with tools. Instructions count once per Run and messages by persisted fragment, using `contentObservations` instead of tool `calls`. Model-request normalization maps system/developer, user and assistant roles to system prompts, user prompts and assistant output. The same capability row exposes observed content and actual model-input evidence, while keeping both measurements independent of each other and the provider-reported ledger. Runtime content evidence uses time and stable-identity cursor pagination; details never return bodies.

`src/agent-usage/core` and SQLite projections use opaque string identities; `HostUsageCollector` maps host Agent/Session/Run identities and validates epoch bindings. Source observations, deduplication and selected ledger projections share the existing database. Each collected event, derived context attribution and checkpoint commits atomically. Cache fields are input subsets. Unknown scopes/semantics and legacy Session/Run snapshots remain evidence rather than additive totals; parent aggregates and detail select a non-overlapping accounting basis per metric. When newer detail exceeds a stale parent range, detail wins and the range is reported as conflicting.

Codex ACP reports per-prompt usage in the terminal `_meta.quota.token_count`. The adapter validates counts and totals, combines uncached input with cache reads and writes, and projects only allowlisted counts. The executor records a final Run snapshot in the same epoch, replacing interim observations while retaining context occupancy. On timeout or abort it accepts counts available by the end of bounded cleanup without extending the wait or revising a finished Run.

MCP wrappers send body-free metadata over a private Unix socket for the host to persist. Ownership freezes at call start and is marked inferred when no explicit execution identity is available. Structured Runtime events supply CLI, Skill read/script and plugin evidence; catalog projection alone is not a call. Generic Context Snapshots supply model-visible definitions, arguments and results, estimated with model-specific local `@huggingface/tokenizers` profiles. Executions and context evidence stay separate when their identities cannot be linked. Skill/plugin views overlap and must not be summed into a bill.

Default cumulative attribution incrementally reconstructs Codex and Claude Code transcripts. Increasing Codex usage counters define estimated boundaries; repeated rate-limit snapshots do not add exposures. Claude revisions share message.id. A response is excluded from its own input and becomes history for later requests; recorded compaction replaces that history. Visible Codex reasoning content takes precedence over an empty summary and enters later requests as observed reasoning. Runtime MCP profiles freeze allowed tool definitions; arguments and results inherit tool and Skill/plugin ownership. Only measured groups, identities and a resumable cursor enter the checkpoint, without message bodies. Reconstructed evidence is inferred/partial. The input comparison deduplicates tags and leaves request framing, internal tool definitions and media absent from native logs in the difference. Known-vocabulary waits retain the cursor for retry. Parser upgrades skip unchanged completed native logs; when a log grows, reconstruction starts from the beginning and replaces earlier contexts with higher revisions. An operator can explicitly rebuild an unchanged completed Codex source through its collection API. Rebuild verifies the previously saved file prefix and replaces estimates by stable identity and higher context revision without duplicating reported usage.

Automatic model capture uses a loopback HTTP/SSE relay independent of business tables. A host adapter freezes Session generation, epoch and Run at request admission. It shares canonical normalization and attribution with manual snapshots for Responses, Chat Completions and Anthropic Messages. `USAGE_CAPTURE_UPSTREAMS` explicitly selects API-key upstreams; children receive local credentials and the service injects the named upstream key. Raw bodies stay in bounded memory; SQLite retains capture intent/status and body-free projections. Skill/plugin tags apply per call only when its actual arguments match a projected Skill path.

The usage-analysis switch lives in `system_settings.usage_analysis_enabled` (default 0, disabled; Runs from before the migration count as analyzed) and is frozen into `runs.usage_analysis_enabled` by the Run start transaction. When disabled, the host keeps only provider-reported ledger writes, dashboard accounting projections and retention cleanup. The executor writes no content, tool, capability or transcript profiles; Run completion, maintenance and shutdown neither discover nor collect native logs; background recovery queues no sources, backfill, rankings or context totals. MCP servers start without the observer and earlier tickets are revoked. The HTTP relay keeps forwarding without buffering or recording captures, and manual source registration and collection return `usage_analysis_disabled`. Historical backfill excludes Runs frozen as disabled, so re-enabling never replays them from retained events.

With usage analysis enabled, internal tool-start events include `contextSnapshot` once the Provider reports context usage. Its `usedTokens` and `peakTokens` are the latest and highest observations so far in this Run. They do not measure the cost of the tool call. Updates and approvals carry no snapshot.

Native plugin projection returns actual Skill names, versions and path aliases. The Runtime Session retains this mapping across handle reuse, and each Run registers it together with managed Skills before starting the turn. Claude transcript reconstruction associates injected instructions with their `Skill` call through `sourceToolUseID`. The association survives checkpoints until the next model-request boundary, then is released. Bodies are measured once and counted in each later request; input comparisons deduplicate overlapping tags by content position.

Managed launch adapters currently support Codex Responses and Claude Messages. Hermes and DeepSeek Harness automatic-capture configuration is rejected; a reusable Chat Completions parser does not establish Hermes runtime integration. OAuth/Bedrock/Vertex routes keep existing log and execution sources. Actual captured requests take precedence over native cumulative intervals for the dated basis of each epoch/metric, without adding both. Cumulative parent scopes can still complete all-time totals, with uncovered residual usage left unplaced.

Input evidence is queried directly from exposures by capability and model request, without requiring an execution or primary-tool invocation row. Skill/plugin tags, unused MCP definitions and unattributed input remain inspectable. A fixed set of filter bindings joins contexts with exposures, avoiding SQLite's parameter limit as history grows; a transactional first-result index preserves lifetime classification across date filters, late records and revisions. Separate global/runtime scopes retain their original semantics. Evidence pagination first selects a bounded set of matching contexts by persistent sort keys, then groups their exposures; invocation pages are SQL-bounded and MCP completion reads only its primary-key execution record.

Native logs and HTTP observations reconcile through common Provider identity; Claude uses the native message ID. Codex cumulative totals remain parent ranges, with validated deltas represented as intervals rather than fabricated model requests or import-day usage. `calls` contains execution evidence only; `contextOnlyCalls` separately describes tools in model inputs. MCP ACP mirrors do not create CLI calls. Discovery/collection failures remain persisted, and startup harvesting covers crashes before initial source registration.

Reset/cleanup stop producers, drain admitted HTTP captures, then freeze file sources and harvest pending data before purging. Reset still requires successful collection. Cleanup continues after collection, legacy-import or discovery failures and collection timeouts, retaining sanitized gaps and warnings. For cleanup, ready means the collection attempt ended, not that accounting is complete; retries reuse it without reading partially purged files. Terminal cleanup retains old mappings, excludes them from automatic retries and preserves existing statistics and failure reasons. Reset advances the epoch in the terminal transaction. Explicit Session deletion revokes subjects/mappings and clears ledger and attribution data; late writes and replays validate generation and epoch fences. Shutdown waits for admitted cleanup, stops Runtime, drains request capture and harvests final logs before closing collectors and the database.

The HTTP relay tracks observation work per route, so revocation waits only for that route. Processing has a 30-second deadline from transport completion, including serialization within the Session. Expiration cancels tokenization, retains `capture_processing_timeout` and releases waiters; late results check cancellation before persistence. Collection preparation before maintenance also has a 30-second deadline. Managed discovery and registration receive its cancellation signal and recheck it after path I/O. Starting maintenance cancels older harvests so their late success or failure cannot overwrite cleanup results. Queries expose both total and retryable failure counts and a retryable flag per failure. Only recoverable failures continue polling, independently of pagination.

Management queries share Agent/Session/date/Runtime filters, UTC storage and calendar grouping and `[from,to)` intervals. Unplaced aggregates remain separate; tool start times and model-input times are distinct. This release does not infer Provider-internal subagent trees or unobserved model calls inside tools. Per-Run `usage` retains its observation semantics. Agent/Session cumulative displays use the same `/api/usage/*` ledger; the paged Session list reads its current IDs in one read-only Worker query. Usage data never enters public event projections. The new ledger retains counts, identities, hashes and source metadata only, with no diagnostic body-retention option.

The dashboard uses the management endpoints `/api/usage/dashboard` and `/api/usage/session-trend`. A host query layer combines Session creation and Run start records with existing reconciled facts without coupling business tables into the reusable ledger. Daily averages first combine all epochs of each Session, then divide known daily total tokens by distinct Sessions reporting a total that UTC day. Missing usage is not zero; undated and cross-day ranges are not distributed. New sessions use creation dates; active sessions are deduplicated by Run start date, with a separately deduplicated period total. The session chart selects Sessions created in the range, paginates stably by creation time/ID, and batches lifetime totals for the current page.

Both endpoints require `from/to`, limited to 366 UTC days after normalization; session pages allow at most 100 items. File databases reuse the existing read-only Worker, consistent snapshot and bounded queue/deadline/retirement behavior, returning actual `asOf` timestamps. Session creation/renaming and Run transitions do not advance the ledger revision, so dashboard requests always read a fresh snapshot instead of reusing revision-keyed results or adding host-table statistics triggers. Daily and session sections load independently and show separate snapshot times; cancelled requests cannot overwrite a newer filter. Responses contain no prompts, replies, Workspace paths or Provider-private state.

Routes validate, delegate and project responses. `UsageAnalysis` owns reconciliation, containment, unknown counts, conflicts and date allocation, exporting body-free accounting facts stored compressed per namespace/Session/epoch and Runtime view. Initial schema creation, historical job seeding and trigger installation are transactional, so interrupted initialization can retry. Ledger changes register epoch revisions transactionally. A background read-only Worker reconciles dirty epochs; the writer accepts a projection only if its revision still matches. Continuously changing epochs do not starve other epochs. Queries combine completed projections with dirty-epoch facts, preserving cumulative parents, crossing intervals and unplaced usage; Session lists retain batched reads for current IDs. Capability inputs group by context, capability, block kind, evidence, tokenizer and lifetime/per-Runtime first-use classification, retaining numeric totals, known/missing counts and tool associations. Context writes and first-use changes repair affected projections in the same transaction. Latest-first background batches fill at most five old contexts; unfinished query scopes use the detailed path.

Capability rankings maintain a single set of incremental aggregates by Session and UTC calendar day, covering input counts, deduplicated coverage and conversation content. Completed days use indexed summary columns. Sorting reads the required metric before pagination; full metrics and estimate profiles are loaded only for the selected capabilities. Late data, revisions and deletion invalidate affected partitions, which remain queryable from current source counts while rebuilding. Cross-day invocation deduplication and P50/P95 still use the original invocation algorithms; daily distinct counts and percentiles are not added together. Management queries floor `from` to the start of its UTC day and ceil a non-aligned `to` to the next day; an aligned `to` remains exclusive. Responses return the actual range. The management page has no timezone selector, and the API no longer accepts or returns `timezone`.

Daily ranking jobs use `agent_usage_ranking_days`, keyed by `(namespace, agent_id, session_id, day)`. Numeric inputs, coverage, latest display metadata and content categories live in separate summary tables clustered by partition and capability/category. A single row in `agent_usage_ranking_discovery` stores historical discovery progress. Historical discovery reads at most 500 context and 500 content metadata rows per batch, resuming from durable cursors after restart. The existing projection Worker rebuilds one dirty partition per cycle. Readiness and source aggregation share a read-only snapshot; the writer atomically replaces all summary rows only if the partition revision still matches. Source triggers invalidate old and new dates within the source transaction; existing context projection refreshes propagate first-use reclassification. Rebuilding an empty partition removes its job and summary rows. Explicit Session deletion removes its partitions and aggregates immediately in the deletion transaction, and obsolete worker results cannot republish them. Reads combine completed partitions with current aggregation of dirty partitions, using the original path until initial historical discovery completes. Missing timestamps contribute only to unbounded queries. Internal non-day-aligned time ranges retain the original path unless they touch archived history. Separate timed and NULL-time joins allow indexed date ranges. `recovery.dailyRankingProjectionPending` checks durable discovery/jobs without scanning numeric inputs and never determines raw-event cleanup eligibility. An atomic upgrade preserves existing UTC partition IDs, revisions, summaries and discovery cursors, removes duplicate calendars and their registry, and replaces source triggers without resetting UTC backfill progress or collecting bodies again. The partition ID sequence remains monotonic so stale Worker results for deleted partitions cannot target new partitions.

File-backed overview and capability queries execute in separate read-only Workers using consistent snapshots of the same WAL database; another lazy Worker prepares accounting and daily ranking projections. Read-only constructors never migrate. Each Worker has at most 16 queued jobs, an 8 MiB page cache and a 60-second idle lifetime. The 30-second query deadline includes its queue wait: queued expiration removes the job; active expiration returns sanitized `503 usage_query_timeout` and requests Worker termination. A native SQLite call can delay thread exit and snapshot release. Queued deadlines remain active during termination, and no replacement starts until exit is confirmed. Shutdown clears all deadlines and awaits both active and already-terminating threads. `UsageQueryCache` retains at most 32 entries/4 MiB, with a 512 KiB entry limit. Relevant-table triggers maintain the analysis revision; ordinary events, checkpoints and redundant-copy compaction do not invalidate statistics. Identical in-flight reads coalesce across ordinary revisions and retain their original snapshot identity; relevant changes allow at most 30 seconds of reuse. `fresh=1` bypasses completed snapshots while sharing identical in-flight work. Session deletion advances a separate generation, immediately clearing old snapshots and preventing pre-deletion reads from being cached. Lightweight metadata independently detects local and external writes without the statistics TTL.

Raw Runtime events and statistics share SQLite but have separate lifecycles. New conversation counts reference shared tokenizer metadata; old rows are compacted on a best-effort basis within retirement batches; compaction failures do not block deleting raw bodies. `USAGE_EVENT_RETENTION_DAYS` defaults to 7 days from Run completion, with 0 disabling retirement. Only idle Sessions without maintenance or queued/running Runs qualify. The cleanup transaction requires a completed, error-free content backfill in the current namespace, including conversation counting, whose cursor covers the retained message/tool events. Missing, pending, failed or lagging jobs are skipped as `backfill_incomplete`. Null conversation counts or null tool-payload counts for the same Run are skipped as `counting_incomplete`; only media explicitly marked unsupported by counting may remain NULL without blocking retirement. Known zero counts qualify. An independent cleanup scheduler locates one Run by primary key per step and checks its progress and counts through indexes, without waiting for other Runs or statistical projections. Deletion still uses the retirement cursor. Consecutive batches revisit the same Run, and a sweep pauses for five minutes after reaching the end before reconsidering Runs that have expired, become idle or finished backfill. Each transaction retires up to 100 message/tool events with a 4 MiB budget (one larger event may occupy a batch) and advances the Run expiry marker and highest retired sequence atomically, preserving the completed backfill status. Inputs, final replies, status/error events, counts and attribution survive. Expired cursors receive `410 run_events_expired`, and future event sequences remain monotonic. Runs with expired bodies cannot register, schedule or commit further raw-content backfills. The expiry check before committing still rejects late results for jobs retired by older versions. Existing counts, gap reasons and unknown values survive without substituting zero. There is no full-table rewrite, physical database split or automatic VACUUM; freed pages remain reusable.

Storage compaction has a separately budgeted continuation owned by the same lifecycle as recovery. Upgrade records legacy rowid upper bounds: batches visit at most 100 old usage events and 250 old exposures with durable cursors. New writes no longer duplicate event payloads or identity hashes; reads reconstruct the same hash and preserve distinct historical values. Once all ranking inputs are ready, batches check at most 100 estimate profiles and remove only those without input, frozen daily-projection, invocation-payload or conversation references. Fully revoked sources without active collection lose large checkpoints and input/config copies while retaining source/mapping identities; retained sources for unarchived Sessions remain rebuildable. These compactions preserve historical usage and evidence and do not run online VACUUM.

Request input summaries retain numeric values, grouping identities and representative exposure positions without copying capability display JSON. After choosing a representative row, ranking queries read the original metadata through the `(context_id, position, capability_key)` primary key. Daily summaries still retain the latest display record per capability. Background compaction clears historical request JSON in batches of at most 250 rows up to the upgrade-time rowid bound, committing changes and its cursor together and resuming after restart. It does not advance the analysis revision, recount tokens or invalidate completed daily summaries. Original exposures, accounting facts and evidence remain intact.

`/api/usage/status` returns the revision, source/capture/failure counts and backfill progress, plus unfiltered process-local recovery phase and raw-event retirement counts, duration, skip reasons and failure time. The latter reset on restart and do not scan the database to count all pending work. It does not compute ledger totals or capability rankings. Page sections load independently. Recovery polls lightweight status without rescanning heavy projections for every checkpoint write, then refreshes them when collection completes. Hidden pages pause polling and resume when visible; existing pagination and request cancellation remain in place. Source management uses `UsageError.code` for domain errors and returns a sanitized 500 for unexpected internal errors.

Explicit Provider tool-name adapters give recognized HTTP built-ins and CLI calls the same capability identities as Runtime events. MCP mappings take precedence and arbitrary unknown names remain unknown. Structured executables and literal single shell commands identify CLIs; compound or dynamic shell expressions remain opaque. The per-call cache preserves the first confirmed Skill/plugin ownership and version, including an empty ownership set; later Run configuration affects new calls only.

Usage detail retention reuses the independent compaction scheduler through `UsageDetailRetention`, defaulting to 7 days; `USAGE_DETAIL_RETENTION_DAYS=0` pauses it without changing Session storage retention. Only idle Sessions with `storage_cleaned_at`, no maintenance and no active Runs qualify. The transaction rechecks the age of every Run and the latest context/conversation timestamp, absence of active source mappings, and error-free, complete backfills for Runs with retained bodies. Null conversation counts or unfinished request totals, inputs or daily projections defer publication. Empty contexts do not require a nonempty daily partition.

Publication inserts `(namespace, session_id)` into `agent_usage_detail_archives` and advances the query generation atomically, invalidating old caches. All relevant daily partitions must already be ready. Their numeric counts, coverage, latest display metadata and estimate references become frozen historical facts. Invalidation triggers and projection scheduling skip archived Sessions; stale Worker commits recheck the marker. Reads combine frozen history, ready live projections and current counts for dirty or undiscovered partitions, even when a newer context is not yet projected. Internal sub-day queries touching archived history fail explicitly instead of returning approximate totals; management queries retain UTC calendar-day semantics.

The marker immediately expires input/conversation evidence. Subsequent short transactions delete at most 250 rows from one of exposures, context inputs or conversation content, then set `completed_at` after all rows are gone. The marker and remaining rows form durable resume state; no cross-batch cursor depends on implicit rowids surviving VACUUM. Context request totals, context-call links, invocations/payloads, first-use identities, Provider accounting and daily summaries remain. Cross-day deduplication and exact percentiles keep their original algorithms; NULL is never replaced with zero. Estimate-profile GC includes frozen projection references. Explicit Session deletion removes the archive and daily summaries together and stale results cannot recreate them.

Binding checks reject further measurements for archived Sessions. Runtime backfill discovery, upgrade scheduling, explicit scheduling and asynchronous commits also check expiry, as does new source registration. Existing gaps and source states survive without rebuilding partial history from retired details. Evidence lists report scoped `detailsExpired`; old context/content links return 410, while invocation details retain calls and identify expired input evidence. Retention does not shrink the database or disk image automatically. Recovering details requires a consistent historical backup.

See the [usage guide](agent-usage.md) for source registration, snapshot contracts and limits. Core/host separation permits later extraction; execution remains in one process today.

On startup, the source coordinator marks persisted `collecting` states from the previous process as `failed / usage_collection_interrupted`, preserving committed checkpoints, collection IDs and usage. Sources with active mappings resume through the existing queue and reuse the interrupted collection ID. Sources with only retained mappings are not retried automatically; detail retention still checks every other publication condition. A collection actually in progress remains a publication barrier.

First/repeated-result sorting distinguishes no matching inputs (zero) from matching inputs whose counts are all unknown (NULL). Raw queries count matching rows to identify an empty set, matching request projections and frozen daily summaries. Known zero values retain the stable tie order and unknown values sort last, without changing classification, counts, coverage or percentiles.

The coordinator filters sources by subject/source identity, then loads mappings in one batch; callers no longer load all sources and query mappings individually. Recovery excludes completed sessions in SQL. Session maintenance imports only that Session's legacy counters and Runs, and reuses a ready capture barrier without rereading partially purged files. The evidence sheet follows scope/capability identity, derives its cursor from one history stack, and cancels stale detail requests on close or navigation.

Manual tokenizer profiles use `USAGE_TOKENIZERS`, matched by exact model ID and optional model-provider identity. Startup validates local asset sizes and SHA-256 hashes. Known models without a manual override lazily fetch pinned official JSON vocabularies, verify SHA-256, and atomically cache assets under `DATA_DIR/tokenizers`. Concurrent downloads coalesce. An official-source failure retries HF-Mirror with the same pinned SHA-256, then backs off for 60 seconds if both fail. Known-model measurements remain `tokenizer_pending` without a text fallback. Runtime persists retry cursors and continues model execution while downloads run. Automatic loading and large-text measurements run serially in one Worker, released after 60 idle seconds and terminated on shutdown. Unmapped models use a versioned Unicode-weighted text fallback; reported usage remains independent. Each exposure persists engine/vocabulary fingerprints, model identity and missing-count reasons; identical vocabulary revisions share one engine and numeric count cache while each profile retains its own provenance. A metadata dictionary deduplicates estimate provenance; exposure projections return the same complete metadata. Historical estimates migrate as `legacy_reference`. Mixed model/profile and fallback measurements retain separate breakdowns and an approximate subtotal for ranking. Complete estimate coverage means every exposure has a value, not equal accuracy. Missing model configuration or failed tokenization does not imply uncaptured input; byte ranking remains available.

Managed JSONL sources persist byte/line/sub-entry cursors and body-free parser state, including Codex cumulative baselines. A fixed 64 KiB buffer verifies the full old prefix, then streams unread lines. Whole logs no longer have a 16 MiB cap; at most one bounded line is retained, while snapshots retain the whole-file limit. Complete JSON without a final LF is accepted; incomplete JSON/UTF-8 stays behind the checkpoint and requires a retry. Each completed request context commits with its checkpoint before collection advances. If the same log line emits additional counters, a checkpoint marker flushes them before parsing the next line. Counter-only batches still commit at most 100 entries with their checkpoint; cancellation never commits pending work. Context measurement finishes before opening the database transaction, which rechecks source authority and Session state. HTTP reported usage persists before independent vocabulary preparation and context counting. Completions serialize per subject, with pending measurements cancelled on close or revocation; call-cache persistence updates only changed/evicted entries and publishes memory state after commit. Session-indexed MCP tickets are released after maintenance/deletion, or between serialized Runs when a server is removed.

Default rankings compare each invocation's one-time content estimate with cumulative input exposures across observed model requests. Definitions and arguments count whenever present; result input distinguishes first and repeated appearances. MCP wrappers use a local text heuristic and send only counts, bytes, partial flags and bounded reason codes through the private socket. Runtime events select a tokenizer using the resolved Run model. Invocation payload projections retain counts and shared estimate metadata without copying bodies. Captured text is measured in full without per-block or per-context tokenization byte quotas. The 64K UTF-16 threshold only changes scheduling to a Worker; it never samples text or changes the counting method; binary media is excluded. Transcript reconstruction supplies inferred exposure estimates when direct request capture is not configured.

Background recovery replays retained events from terminal Runs and explicitly scheduled active Runs awaiting vocabulary measurement, newest first, using 100-event batches and a 4 MiB payload budget; one event up to 16 MiB may occupy its own batch. It checks a 25 ms soft work budget between records. Measurement takes place outside transactions; a batch of prepared projections and its cursor commit together in one short transaction. Nested sink transactions isolate individual failures. Background cycles pause for three times their elapsed work, bounded to 50–1,000 ms. When discovery finds no backfill work, it waits at least five seconds before rechecking; source recovery has a 30-second cooldown after each drained round, then rediscovers retryable sources in a subsequent batch even if event or projection backfill remains pending. An entirely idle recovery queue waits for that same retry deadline. Raw-event retirement runs in the independent cleanup scheduler, checking only the target Run’s committed backfill and counts without performing tokenization or accounting queries in the cleanup step. Individual records, source collection and SQLite commits can exceed the soft budget, so this is not a hard CPU limit. Shutdown cancels in-flight measurements; uncommitted batches resume from the saved cursor. A fresh tokenizer worker checks and loads verified disk assets before returning a pending download result, avoiding another retry after idle recycling. Malformed records leave sanitized gaps without stopping subsequent records. Run epochs stay fixed, dates use original event timestamps, and completion-only calls use their known end time for date filtering without inventing latency. Historical MCP mirrors enrich only an unambiguous wrapper matching Run, Server/Tool and time; ambiguous evidence cannot add duplicate calls. Models that gain a vocabulary get one deferred replay to replace retained Runtime fallback measurements. Each Run stores the applied model, cursor and retry time without adding calls. Missing events or Skill projections cannot reconstruct missing bodies or ownership. Session deletion clears progress and prevents resurrection.

Runtime and HTTP capture share a bounded literal shell parser for structured argv, single commands and common wrappers. It never executes commands, expands variables or splits pipelines/compound statements. Explicit cat/head/tail/sed reads and interpreter script paths may associate projected Skills and plugins; overlapping capability views are not additive bills.

## 10. Security boundary

Management routes use one global `API_TOKEN`. The general Task API uses a separate endpoint token whose hash is stored by the server. Native webhook receivers use independently encrypted per-endpoint secrets for GitHub HMAC-SHA256 or GitLab Signing token / legacy `X-Gitlab-Token` verification. Outgoing webhook subscriptions each have a separate HMAC-SHA256 signing secret.

Per-task `runtimeOverrides` can only narrow capabilities: tool lists are intersected, MCP headers can be added but never replace configured credentials, hop-by-hop and proxy headers are rejected, and timeouts can only shrink.

Agents run with the operating-system permissions of the service user. They can execute commands, modify their workspace, call MCP tools, and reach files and networks available to that user. `approve-all` is a provider interaction policy and provides no sandbox boundary. Production deployments use a dedicated unprivileged user, trusted repositories and MCP servers, plus a trusted network or TLS reverse proxy.

The bundled Codex ACP adapter defaults `agent` mode to `workspaceWrite` with `networkAccess: true`, retaining the existing writable-root and temporary-directory rules. New, loaded, and resumed Provider Sessions use this preset, and subsequent ordinary Runs explicitly send it on every turn. Networking does not depend on model-requested escalation or the host's `sandbox_workspace_write.network_access` default. The `read-only`, `workspace-write`, and `agent-full-access` presets retain upstream policies. Version `2.2.2` retains upstream's default `auto_review` approval mode. acpx's `approve-all` only handles requests forwarded to the client and does not bypass automatic review. The default file sandbox is still not an isolation guarantee against escalation.

## 11. Deployment boundary

`pnpm run init` generates a private `0600` `.env`, defaults to a loopback listener, and expands one storage root into database, environment, and Session paths. It reuses WorkspaceManager to verify native creation, cloning/snapshotting, independent writes, and cleanup before exclusively creating the configuration file. Existing files and tokens are preserved. `pnpm run doctor` reuses those checks without writing configuration, creating business records, or invoking a Provider. Both commands may create missing base directories and remove their temporary probe directories afterward.

The server entrypoint reads `.env` from its working directory, with the process environment taking precedence. Node's dotenv parser treats the file as data without shell execution or variable expansion. A configuration snapshot retains the management token for authentication; the live environment removes management and Smoke credentials before loading the login-shell PATH or starting work processes. Vite uses the same loading rules only to resolve its development proxy port and does not expose service configuration to the browser.

The current release targets a self-hosted, single-machine, single-process deployment:

- macOS uses a logged-in user, APFS, and LaunchAgent;
- Linux uses a dedicated service user, Btrfs, and systemd;
- SQLite, the encryption key, project environments, and session roots require persistent storage;
- headed browsers require a real desktop or X display.

See the [deployment and acceptance guide](deployment.md) for commands, filesystem preflight checks, provider authentication, and smoke tests.

## 12. Current scope

Remote Agent Server focuses on the single-machine execution gateway. The calling system or another service owns:

- business workflows, ticket state machines, and approval rules;
- multi-host scheduling and distributed quotas;
- strong isolation for untrusted tenants;
- agent reasoning frameworks, model routing across Cores, model gateways, and custom tool loops;
- Git-host business rules and deployment orchestration.

This boundary gives external systems a stable API for existing coding agents while preserving their own business model.

## Message attachments

Messages retain their existing text field and may include structured `attachments`. Shared boundary validation limits counts, decoded sizes, canonical base64, filenames, and MIME types, and checks PNG/JPEG/GIF/WebP headers. Only message submission routes receive a larger JSON body limit.

`message_attachments` separates BLOB payloads from history metadata and references the owning Session and Task/Run. Task admission inserts attachments in the same transaction. Dispatch binds attachments while creating the Run and linking the Task, without duplicate payloads on retry. Lists and history query only metadata; execution and authenticated downloads load bytes. Attachment digests participate in request fingerprints; requests without attachments retain their original fingerprint.

After a Run starts, it creates a fresh exclusive random directory in the Session workspace and writes files using attachment IDs plus filenames, without reusing existing paths or overwriting files. The runtime prompt includes JSON file references; supported images also become native acpx image attachments. Original user text does not contain internal paths. Files remain available in later turns until Session cleanup or deletion. Failed or aborted preparation removes its incomplete directory.

Session cleanup clears attachment BLOBs within the existing maintenance transaction while retaining metadata; workspace files use the established cleanup flow. Context reset retains attachments. Session deletion cascades attachment records. Downloads require management authentication and force attachment disposition, no caching, and no MIME sniffing. The frontend previews only supported raster images through Blob URLs. Public event projection does not add attachment bytes or internal paths.

The JSON message envelope excluding `attachments` remains limited to 1 MiB, including text and parameters.

### Executor switching and native execution contexts

An Agent's current Provider identifies the target executor for subsequent work. The business Session continues to own its Workspace and history. Native execution contexts separately record their Provider, native session ID, and lifecycle. Runs retain their actual Provider and context; historical reporting and backfill must not infer ownership from the Agent's current Provider.

Switching requires a boundary without queued or running work or maintenance. Existing Sessions create a target context on subsequent execution while preserving Conversation links, Workspaces, and history. New contexts have distinct acpx persistence keys and Provider storage identities. Business Session IDs still govern serialization, cancellation, MCP, and usage ownership. Codex → DeepSeek → Codex creates a fresh native context rather than silently restoring an earlier Codex state that missed intervening work.

Reset targets the current context. Session storage cleanup handles all contexts owned by that Session while preserving business metadata and usage statistics. Migration retains the legacy storage identity of a known existing native session; historical Runs can retain Provider attribution without inventing an unprovable native-context association. Model policies are retained per Provider. Plugins retain their complete native installation and are not decomposed into standalone Skills, MCP or hooks. Preflight matches the full plugin identifier (including marketplace) against the target Core’s native catalog; matching display names are insufficient. The Agent selection is retained and the target’s existing cache, registration and enablement flow installs the complete native package. Standalone hooks are not converted across Cores. A missing native counterpart or installer returns `agent_extension_incompatible` without changing the Agent or its configuration. Native extension management currently integrates Codex and Claude Code. Hermes and DeepSeek use different native plugin formats and are not integrated into this management flow; decomposing plugins is not a fallback. Unselected plugins are never enabled automatically. Independent Skills, MCP and Session parameters are retained. Preflight and management UI share instruction and RTK support declarations; native installation remains owned by the existing adapters. Handoff text does not automatically import private thoughts, tool payloads or credentials.

Preflight and normal startup both resolve native plugins against the explicit target Core, rather than the Agent Provider that has not yet changed. When all contexts are retired, repeated reset, retry and restart recovery do not fall back to the legacy Session storage key. Full storage cleanup still handles every context.
