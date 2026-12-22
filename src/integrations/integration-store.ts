import { AttachmentStore } from "../attachments/attachment-store.js";
import type { AttachmentInput } from "../attachments/attachment-types.js";
import { createHash, randomUUID } from "node:crypto";

import type Database from "better-sqlite3";

import { insertedId } from "../db.js";
import { pageResult } from "../pagination.js";
import type { Page, Run, RunStatus } from "../domain.js";
import type {
  IntegrationConversation,
  IntegrationConversationStatus,
  IntegrationEndpoint,
  IntegrationTask,
  IntegrationTaskStatus,
  ParameterMapping,
  WebhookDelivery,
  WebhookDeliveryStatus,
  WebhookReceiver,
  WebhookReceipt,
  WebhookReceiptDetail,
  WebhookSubscription
} from "./integration-types.js";
import type { WebhookBatch } from "./integration-types.js";

type NewWebhookReceipt = Omit<WebhookReceipt, "id" | "createdAt" | "batchId"> & { batchId?: number };

type EndpointRow = {
  id: number;
  name: string;
  slug: string;
  agent_id: number;
  enabled: 0 | 1;
  token_hash: string;
  prompt_prefix: string;
  parameter_mappings_json: string;
  encrypted_fixed_values: string | null;
  next_delivery_order: number;
  created_at: string;
  updated_at: string;
};

type ConversationRow = {
  id: number;
  endpoint_id: number;
  conversation_key: string;
  session_id: number;
  status: IntegrationConversationStatus;
  created_at: string;
  ended_at: string | null;
};

type TaskRow = {
  id: number;
  endpoint_id: number;
  conversation_id: number | null;
  session_id: number;
  run_id: number | null;
  request_id: string;
  request_fingerprint: string;
  message: string;
  effective_prompt: string;
  encrypted_parameters: string | null;
  encrypted_runtime_overrides: string | null;
  status: IntegrationTaskStatus;
  result: string | null;
  error: string | null;
  stop_reason: string | null;
  structured_output_json: string | null;
  usage_json: string | null;
  event_sequence: number;
  event_sequences_json: string;
  event_dispatch_orders_json: string;
  public_notice_code: string | null;
  public_notice_message: string | null;
  public_notice_event_seq: number | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
};

type SubscriptionRow = {
  id: number;
  endpoint_id: number;
  name: string;
  url: string;
  enabled: 0 | 1;
  events_json: string;
  encrypted_headers: string | null;
  encrypted_signing_secret: string;
  timeout_seconds: number;
  created_at: string;
  updated_at: string;
};

type DeliveryRow = {
  id: number;
  event_id: string;
  event_key: string;
  sequence: number;
  dispatch_order: number;
  subscription_id: number;
  task_id: number | null;
  event_type: string;
  payload_json: string;
  status: WebhookDeliveryStatus;
  attempt_count: number;
  next_attempt_at: string;
  last_status_code: number | null;
  last_duration_ms: number | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
};

type TaskEventRow = {
  id: number;
  task_id: number;
  event_key: string;
  event_type: string;
  sequence: number;
  dispatch_order: number;
  event_id: string;
  occurred_at: string;
  payload_json: string;
  created_at: string;
};

type LinkedRunRow = {
  id: number;
  session_id: number;
  status: RunStatus;
  input: string;
  result: string | null;
  error: string | null;
  resolved_model: string | null;
  skills_revision: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
};

type EndpointManagementSummaryRow = {
  endpoint_id: number;
  active_conversation_count: number;
  queued_task_count: number;
  running_task_count: number;
  latest_task_id: number | null;
  latest_task_request_id: string | null;
  latest_task_status: IntegrationTaskStatus | null;
  latest_task_created_at: string | null;
};

export type EndpointManagementSummary = {
  endpointId: number;
  activeConversationCount: number;
  queuedTaskCount: number;
  runningTaskCount: number;
  activeTaskCount: number;
  latestTask: Pick<IntegrationTask, "id" | "requestId" | "status" | "createdAt"> | null;
};

export type EndpointPersistenceInput = {
  name: string;
  slug: string;
  agentId: number;
  enabled: boolean;
  tokenHash: string;
  promptPrefix: string;
  parameterMappings: ParameterMapping[];
  encryptedFixedValues: string | null;
};

export type CreateIntegrationConversationInput = {
  endpointId: number;
  conversationKey: string;
  sessionId: number;
};

export type CreateIntegrationTaskInput = {
  attachments?: AttachmentInput[];
  endpointId: number;
  conversationId: number | null;
  sessionId: number;
  requestId: string;
  requestFingerprint: string;
  message: string;
  effectivePrompt: string;
  encryptedParameters: string | null;
  encryptedRuntimeOverrides?: string | null;
};

export type CreateWebhookSubscriptionInput = {
  endpointId: number;
  name: string;
  url: string;
  enabled: boolean;
  eventsJson: string;
  encryptedHeaders: string | null;
  encryptedSigningSecret: string;
  timeoutSeconds: number;
};

export type UpdateWebhookSubscriptionInput = Omit<CreateWebhookSubscriptionInput, "id" | "endpointId">;

export type CreateWebhookDeliveryInput = {
  eventId: string;
  eventKey: string;
  sequence: number;
  subscriptionId: number;
  taskId: number | null;
  eventType: string;
  payloadJson: string;
  nextAttemptAt: string;
};

type PersistedWebhookDeliveryInput = CreateWebhookDeliveryInput & { dispatchOrder: number };

export type ListWebhookDeliveriesInput = {
  page: number;
  pageSize: number;
  query?: string;
  status?: WebhookDeliveryStatus;
  subscriptionId?: number;
  taskId?: number;
  subscriptionPage?: number;
  subscriptionPageSize?: number;
};

export type WebhookDeliveryPage = Page<WebhookDelivery> & { latest: WebhookDelivery[] };

export type AppendTaskEventInput = {
  taskId: number;
  eventType: string;
  eventKey?: string;
  occurredAt?: string;
  payload: Record<string, unknown>;
};

export const webhookEventId = (endpointId: number, eventKey: string): string =>
  `evt_${createHash("sha256").update(`${endpointId}:${eventKey}`, "utf8").digest("hex").slice(0, 32)}`;

const publicToolPayload = (eventType: string, input: Record<string, unknown>): Record<string, unknown> => {
  const payload: Record<string, unknown> = {
    toolCallId: typeof input.toolCallId === "string" ? input.toolCallId : "",
    status: eventType.slice("tool.".length)
  };
  if (typeof input.kind === "string" && input.kind !== "") payload.kind = input.kind;
  return payload;
};

const toEndpoint = (row: EndpointRow): IntegrationEndpoint => ({
  id: row.id,
  name: row.name,
  slug: row.slug,
  agentId: row.agent_id,
  enabled: row.enabled === 1,
  promptPrefix: row.prompt_prefix,
  parameterMappings: JSON.parse(row.parameter_mappings_json) as ParameterMapping[],
  createdAt: row.created_at,
  updatedAt: row.updated_at
});

const toConversation = (row: ConversationRow): IntegrationConversation => ({
  id: row.id,
  endpointId: row.endpoint_id,
  conversationKey: row.conversation_key,
  sessionId: row.session_id,
  status: row.status,
  createdAt: row.created_at,
  endedAt: row.ended_at
});

const toTask = (row: TaskRow): IntegrationTask => ({
  id: row.id,
  endpointId: row.endpoint_id,
  conversationId: row.conversation_id,
  sessionId: row.session_id,
  runId: row.run_id,
  requestId: row.request_id,
  requestFingerprint: row.request_fingerprint,
  message: row.message,
  effectivePrompt: row.effective_prompt,
  encryptedParameters: row.encrypted_parameters,
  encryptedRuntimeOverrides: row.encrypted_runtime_overrides,
  status: row.status,
  result: row.result,
  error: row.error,
  stopReason: row.stop_reason,
  structuredOutputJson: row.structured_output_json,
  usageJson: row.usage_json,
  eventSequence: row.event_sequence,
  publicNoticeCode: row.public_notice_code,
  publicNoticeMessage: row.public_notice_message,
  publicNoticeEventSeq: row.public_notice_event_seq,
  createdAt: row.created_at,
  startedAt: row.started_at,
  finishedAt: row.finished_at
});

const toSubscription = (row: SubscriptionRow): WebhookSubscription => ({
  id: row.id,
  endpointId: row.endpoint_id,
  name: row.name,
  url: row.url,
  enabled: row.enabled === 1,
  eventsJson: row.events_json,
  encryptedHeaders: row.encrypted_headers,
  encryptedSigningSecret: row.encrypted_signing_secret,
  timeoutSeconds: row.timeout_seconds,
  createdAt: row.created_at,
  updatedAt: row.updated_at
});

const toDelivery = (row: DeliveryRow): WebhookDelivery => ({
  id: row.id,
  eventId: row.event_id,
  eventKey: row.event_key,
  sequence: row.sequence,
  dispatchOrder: row.dispatch_order,
  subscriptionId: row.subscription_id,
  taskId: row.task_id,
  eventType: row.event_type,
  payloadJson: row.payload_json,
  status: row.status,
  attemptCount: row.attempt_count,
  nextAttemptAt: row.next_attempt_at,
  lastStatusCode: row.last_status_code,
  lastDurationMs: row.last_duration_ms,
  lastError: row.last_error,
  createdAt: row.created_at,
  updatedAt: row.updated_at
});

const toRun = (row: LinkedRunRow): Run => ({
  id: row.id,
  sessionId: row.session_id,
  executionContextId: null,
  provider: null,
  status: row.status,
  input: row.input,
  result: row.result,
  error: row.error,
  resolvedModel: row.resolved_model,
  skillsRevision: row.skills_revision,
  createdAt: row.created_at,
  startedAt: row.started_at,
  finishedAt: row.finished_at,
  usage: null
});

/** Stores integration state; InTransaction methods join a caller-owned SQLite transaction. */
export class IntegrationStore {
  readonly attachments: AttachmentStore;
  private toTask = (row: TaskRow): IntegrationTask => ({ ...toTask(row), ...this.attachments.projection({ taskId: row.id }) });
  private readonly taskListeners = new Map<number, Set<() => unknown>>();
  private readonly deliveryListeners = new Set<() => unknown>();
  private readonly webhookBatchListeners = new Set<() => void>();

  constructor(private readonly dependencies: { db: Database.Database }) {
    this.attachments = new AttachmentStore(dependencies.db);
  }

  private get db(): Database.Database {
    return this.dependencies.db;
  }

  getWebhookReceiver(endpointId: number): WebhookReceiver | undefined {
    const row = this.db.prepare(`
      SELECT provider, auth_mode AS authMode, enabled, encrypted_secret AS encryptedSecret,
        filter_json AS filterJson, filter_version AS filterVersion, debounce_seconds AS debounceSeconds
      FROM integration_webhook_receivers WHERE endpoint_id = ?
    `).get(endpointId) as (Omit<WebhookReceiver, "enabled" | "filter"> & { enabled: 0 | 1; filterJson: string | null }) | undefined;
    if (row === undefined) return undefined;
    const { filterJson, ...receiver } = row;
    return { ...receiver, enabled: receiver.enabled === 1, filter: filterJson === null ? null : JSON.parse(filterJson) as WebhookReceiver["filter"] };
  }

  setWebhookReceiver(endpointId: number, receiver: WebhookReceiver): void {
    this.db.prepare(`
      INSERT INTO integration_webhook_receivers (endpoint_id, provider, auth_mode, enabled, encrypted_secret, filter_json, filter_version, debounce_seconds)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(endpoint_id) DO UPDATE SET
        provider = excluded.provider, auth_mode = excluded.auth_mode,
        enabled = excluded.enabled, encrypted_secret = excluded.encrypted_secret,
        filter_json = excluded.filter_json, filter_version = excluded.filter_version, debounce_seconds = excluded.debounce_seconds
    `).run(endpointId, receiver.provider, receiver.authMode, receiver.enabled ? 1 : 0, receiver.encryptedSecret,
      receiver.filter === null ? null : JSON.stringify(receiver.filter), receiver.filterVersion, receiver.debounceSeconds);
    this.notifyWebhookBatchesChanged();
  }

  getWebhookReceipt(endpointId: number, provider: string, deliveryId: string): WebhookReceipt | undefined {
    return this.db.prepare(`SELECT id, provider, delivery_id AS deliveryId, event_type AS eventType,
      fingerprint, filter_version AS filterVersion, decision, reason, created_at AS createdAt, batch_id AS batchId
      FROM integration_webhook_receipts WHERE endpoint_id = ? AND provider = ? AND delivery_id = ?
    `).get(endpointId, provider, deliveryId) as WebhookReceipt | undefined;
  }

  createWebhookReceipt(endpointId: number, receipt: NewWebhookReceipt): WebhookReceipt {
    this.db.prepare(`INSERT INTO integration_webhook_receipts
      (endpoint_id, provider, delivery_id, event_type, fingerprint, filter_version, decision, reason, created_at, batch_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(endpointId, receipt.provider, receipt.deliveryId, receipt.eventType, receipt.fingerprint,
      receipt.filterVersion, receipt.decision, receipt.reason, new Date().toISOString(), receipt.batchId ?? null);
    return this.getWebhookReceipt(endpointId, receipt.provider, receipt.deliveryId)!;
  }

  listWebhookReceiptsPage(endpointId: number, input: { page: number; pageSize: number }): Page<WebhookReceiptDetail> {
    const total = (this.db.prepare("SELECT COUNT(*) AS total FROM integration_webhook_receipts WHERE endpoint_id = ?").get(endpointId) as { total: number }).total;
    return pageResult(this.listWebhookReceipts(endpointId, input), total, input);
  }

  listWebhookReceipts(endpointId: number, input?: { page: number; pageSize: number }): WebhookReceiptDetail[] {
    return (this.db.prepare(`SELECT receipt.id, receipt.provider, receipt.delivery_id AS deliveryId,
      receipt.event_type AS eventType, receipt.filter_version AS filterVersion, receipt.decision,
      receipt.reason, receipt.created_at AS createdAt, task.id AS taskId, receipt.batch_id AS batchId,
      batch.status AS batchStatus, batch.due_at AS dueAt, batch.last_error AS dispatchError
      FROM integration_webhook_receipts receipt
      LEFT JOIN integration_webhook_batches batch ON batch.id = receipt.batch_id
      LEFT JOIN integration_tasks task ON task.endpoint_id = receipt.endpoint_id
        AND task.request_id = COALESCE(batch.request_id, receipt.provider || ':' || receipt.delivery_id)
      WHERE receipt.endpoint_id = ? ORDER BY receipt.id DESC LIMIT ? OFFSET ?
    `).all(endpointId, input?.pageSize ?? 30, input ? (input.page - 1) * input.pageSize : 0) as (Omit<WebhookReceiptDetail, "scheduledAt"> & { dueAt: number | null })[])
      .map(({ dueAt, ...receipt }) => ({ ...receipt, scheduledAt: dueAt === null ? null : new Date(dueAt).toISOString() }));
  }

  /** Queue payload and receipt atomically, so an acknowledged delivery survives a restart. */
  enqueueWebhookBatch(endpointId: number, receipt: NewWebhookReceipt, input: {
    groupKey: string; encryptedInput: string; debounceSeconds: number; now: number;
  }): WebhookReceipt {
    const saved = this.db.transaction(() => {
      let pending = this.db.prepare(`SELECT id, due_at AS dueAt, first_received_at AS firstReceivedAt
        FROM integration_webhook_batches WHERE endpoint_id = ? AND provider = ? AND group_key = ? AND status = 'pending'
      `).get(endpointId, receipt.provider, input.groupKey) as Pick<WebhookBatch, "id" | "dueAt" | "firstReceivedAt"> | undefined;
      // A deadline that already elapsed closes the batch even if dispatch is temporarily busy.
      if (pending !== undefined && pending.dueAt <= input.now) {
        this.db.prepare("UPDATE integration_webhook_batches SET status = 'dispatching' WHERE id = ?").run(pending.id);
        pending = undefined;
      }
      const dueAt = Math.min(input.now + input.debounceSeconds * 1_000, (pending?.firstReceivedAt ?? input.now) + 300_000);
      let batchId: number;
      if (pending === undefined) {
        batchId = insertedId(this.db.prepare(`INSERT INTO integration_webhook_batches
          (endpoint_id, provider, group_key, request_id, status, encrypted_input, first_received_at, due_at)
          VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)
        `).run(endpointId, receipt.provider, input.groupKey, `webhook-batch:${randomUUID()}`, input.encryptedInput, input.now, dueAt));
      } else {
        batchId = pending.id;
        this.db.prepare("UPDATE integration_webhook_batches SET encrypted_input = ?, due_at = ? WHERE id = ?")
          .run(input.encryptedInput, dueAt, batchId);
      }
      return this.createWebhookReceipt(endpointId, { ...receipt, batchId });
    })();
    this.notifyWebhookBatchesChanged();
    return saved;
  }

  getWebhookBatch(id: number): WebhookBatch | undefined {
    return this.db.prepare(`SELECT id, endpoint_id AS endpointId, provider, group_key AS groupKey,
      request_id AS requestId, status, encrypted_input AS encryptedInput,
      first_received_at AS firstReceivedAt, due_at AS dueAt, last_error AS lastError
      FROM integration_webhook_batches WHERE id = ?`).get(id) as WebhookBatch | undefined;
  }

  listDueWebhookBatchIds(now: number): number[] {
    return (this.db.prepare(`SELECT batch.id FROM integration_webhook_batches batch
      JOIN integration_endpoints endpoint ON endpoint.id = batch.endpoint_id AND endpoint.enabled = 1
      JOIN integration_webhook_receivers receiver ON receiver.endpoint_id = batch.endpoint_id
        AND receiver.enabled = 1 AND receiver.provider = batch.provider
      WHERE batch.status != 'completed' AND batch.due_at <= ? ORDER BY batch.due_at, batch.id LIMIT 10
    `).all(now) as { id: number }[]).map(({ id }) => id);
  }

  nextWebhookBatchDueAt(): number | undefined {
    const row = this.db.prepare(`SELECT batch.due_at AS dueAt FROM integration_webhook_batches batch
      JOIN integration_endpoints endpoint ON endpoint.id = batch.endpoint_id AND endpoint.enabled = 1
      JOIN integration_webhook_receivers receiver ON receiver.endpoint_id = batch.endpoint_id
        AND receiver.enabled = 1 AND receiver.provider = batch.provider
      WHERE batch.status != 'completed' ORDER BY batch.due_at, batch.id LIMIT 1
    `).get() as { dueAt: number } | undefined;
    return row?.dueAt;
  }

  subscribeWebhookBatches(listener: () => void): () => void {
    this.webhookBatchListeners.add(listener);
    return () => { this.webhookBatchListeners.delete(listener); };
  }

  private notifyWebhookBatchesChanged(): void {
    for (const listener of this.webhookBatchListeners) {
      try { listener(); } catch { /* Observers cannot invalidate committed admission. */ }
    }
  }

  claimWebhookBatch(id: number): WebhookBatch | undefined {
    this.db.prepare("UPDATE integration_webhook_batches SET status = 'dispatching' WHERE id = ? AND status = 'pending'").run(id);
    return this.getWebhookBatch(id);
  }

  completeWebhookBatch(id: number): void {
    this.db.prepare("UPDATE integration_webhook_batches SET status = 'completed', encrypted_input = NULL, last_error = NULL WHERE id = ?").run(id);
  }

  retryWebhookBatch(id: number, dueAt: number): void {
    this.db.prepare("UPDATE integration_webhook_batches SET due_at = ?, last_error = 'webhook_dispatch_failed' WHERE id = ? AND status = 'dispatching'")
      .run(dueAt, id);
  }

  listEndpoints(): IntegrationEndpoint[] {
    return (this.db.prepare("SELECT * FROM integration_endpoints ORDER BY created_at ASC, id ASC").all() as EndpointRow[]).map(toEndpoint);
  }

  listEndpointsPage(input: { page: number; pageSize: number; query?: string; agentId?: number }): Page<IntegrationEndpoint> {
    const query = `%${input.query?.trim() ?? ""}%`;
    const where = `(name LIKE ? OR slug LIKE ?)${input.agentId === undefined ? "" : " AND agent_id = ?"}`;
    const params = [query, query, ...(input.agentId === undefined ? [] : [input.agentId])];
    const total = (this.db.prepare(`SELECT COUNT(*) AS count FROM integration_endpoints WHERE ${where}`).get(...params) as { count: number }).count;
    const items = (this.db.prepare(`SELECT id,name,slug,agent_id,enabled,prompt_prefix,'[]' AS parameter_mappings_json,created_at,updated_at FROM integration_endpoints WHERE ${where}
      ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`).all(...params, input.pageSize, (input.page - 1) * input.pageSize) as EndpointRow[]).map(toEndpoint);
    return pageResult(items, total, input);
  }

  /** Aggregates management counters and one latest Task per Endpoint without materializing history. */
  listEndpointManagementSummaries(endpointIds?: number[]): EndpointManagementSummary[] {
    if (endpointIds?.length === 0) return [];
    const rows = this.db.prepare(`
      SELECT endpoint.id AS endpoint_id,
        (SELECT COUNT(*) FROM integration_conversations conversation
          WHERE conversation.endpoint_id = endpoint.id AND conversation.status = 'active') AS active_conversation_count,
        (SELECT COUNT(*) FROM integration_tasks queued_task
          WHERE queued_task.endpoint_id = endpoint.id AND queued_task.status = 'queued') AS queued_task_count,
        (SELECT COUNT(*) FROM integration_tasks running_task
          WHERE running_task.endpoint_id = endpoint.id AND running_task.status = 'running') AS running_task_count,
        latest.id AS latest_task_id,
        latest.request_id AS latest_task_request_id,
        latest.status AS latest_task_status,
        latest.created_at AS latest_task_created_at
      FROM integration_endpoints endpoint
      LEFT JOIN integration_tasks latest ON latest.id = (
        SELECT recent.id FROM integration_tasks recent
        WHERE recent.endpoint_id = endpoint.id
        ORDER BY recent.created_at DESC, recent.id DESC LIMIT 1
      )
      ${endpointIds === undefined ? "" : `WHERE endpoint.id IN (${endpointIds.map(() => "?").join(",")})`}
      ORDER BY endpoint.created_at ASC, endpoint.id ASC
    `).all(...(endpointIds ?? [])) as EndpointManagementSummaryRow[];
    return rows.map((row) => ({
      endpointId: row.endpoint_id,
      activeConversationCount: row.active_conversation_count,
      queuedTaskCount: row.queued_task_count,
      runningTaskCount: row.running_task_count,
      activeTaskCount: row.queued_task_count + row.running_task_count,
      latestTask: row.latest_task_id === null ? null : {
        id: row.latest_task_id,
        requestId: row.latest_task_request_id!,
        status: row.latest_task_status!,
        createdAt: row.latest_task_created_at!
      }
    }));
  }

  getEndpointWithoutMappings(id: number): IntegrationEndpoint | undefined {
    const row = this.db.prepare(`SELECT id,name,slug,agent_id,enabled,prompt_prefix,'[]' AS parameter_mappings_json,created_at,updated_at
      FROM integration_endpoints WHERE id=?`).get(id) as EndpointRow | undefined;
    return row ? toEndpoint(row) : undefined;
  }

  getEndpoint(id: number): IntegrationEndpoint | undefined {
    const row = this.endpointRow(id);
    return row === undefined ? undefined : toEndpoint(row);
  }

  getEndpointBySlug(slug: string): IntegrationEndpoint | undefined {
    const row = this.db.prepare("SELECT * FROM integration_endpoints WHERE slug = ?").get(slug) as EndpointRow | undefined;
    return row === undefined ? undefined : toEndpoint(row);
  }

  endpointTokenHash(id: number): string | undefined {
    return (this.db.prepare("SELECT token_hash FROM integration_endpoints WHERE id = ?").get(id) as { token_hash: string } | undefined)?.token_hash;
  }

  endpointBySlugWithTokenHash(slug: string): { endpoint: IntegrationEndpoint; tokenHash: string } | undefined {
    const row = this.db.prepare("SELECT * FROM integration_endpoints WHERE slug = ?").get(slug) as EndpointRow | undefined;
    return row === undefined ? undefined : { endpoint: toEndpoint(row), tokenHash: row.token_hash };
  }

  getEndpointByTokenHash(tokenHash: string): IntegrationEndpoint | undefined {
    const row = this.db.prepare("SELECT * FROM integration_endpoints WHERE token_hash = ?").get(tokenHash) as
      | EndpointRow
      | undefined;
    return row === undefined ? undefined : toEndpoint(row);
  }

  endpointEncryptedFixedValues(id: number): string | null | undefined {
    const row = this.db.prepare("SELECT encrypted_fixed_values FROM integration_endpoints WHERE id = ?").get(id) as
      | { encrypted_fixed_values: string | null }
      | undefined;
    return row?.encrypted_fixed_values;
  }

  createEndpoint(input: EndpointPersistenceInput): IntegrationEndpoint {
    return this.immediateTransaction(() => this.createEndpointInTransaction(input));
  }

  createEndpointInTransaction(input: EndpointPersistenceInput): IntegrationEndpoint {
    const now = new Date().toISOString();
    const id = insertedId(this.db.prepare(`
      INSERT INTO integration_endpoints
        (name, slug, agent_id, enabled, token_hash, prompt_prefix, parameter_mappings_json, encrypted_fixed_values, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.name, input.slug, input.agentId, input.enabled ? 1 : 0, input.tokenHash, input.promptPrefix,
      JSON.stringify(input.parameterMappings), input.encryptedFixedValues, now, now
    ));
    return this.getEndpoint(id)!;
  }

  updateEndpoint(id: number, input: EndpointPersistenceInput): IntegrationEndpoint | undefined {
    const endpoint = this.immediateTransaction(() => this.updateEndpointInTransaction(id, input));
    this.notifyWebhookBatchesChanged();
    return endpoint;
  }

  updateEndpointInTransaction(id: number, input: EndpointPersistenceInput): IntegrationEndpoint | undefined {
    const result = this.db.prepare(`
      UPDATE integration_endpoints SET
        name = ?, slug = ?, agent_id = ?, enabled = ?, token_hash = ?, prompt_prefix = ?,
        parameter_mappings_json = ?, encrypted_fixed_values = ?, updated_at = ?
      WHERE id = ?
    `).run(
      input.name, input.slug, input.agentId, input.enabled ? 1 : 0, input.tokenHash, input.promptPrefix,
      JSON.stringify(input.parameterMappings), input.encryptedFixedValues, new Date().toISOString(), id
    );
    return result.changes === 0 ? undefined : this.getEndpoint(id)!;
  }

  rotateEndpointToken(id: number, tokenHash: string): IntegrationEndpoint | undefined {
    return this.immediateTransaction(() => this.rotateEndpointTokenInTransaction(id, tokenHash));
  }

  rotateEndpointTokenInTransaction(id: number, tokenHash: string): IntegrationEndpoint | undefined {
    const result = this.db.prepare("UPDATE integration_endpoints SET token_hash = ?, updated_at = ? WHERE id = ?")
      .run(tokenHash, new Date().toISOString(), id);
    return result.changes === 0 ? undefined : this.getEndpoint(id)!;
  }

  deleteEndpoint(id: number): boolean {
    const deleted = this.immediateTransaction(() => this.deleteEndpointInTransaction(id));
    this.notifyWebhookBatchesChanged();
    return deleted;
  }

  deleteEndpointInTransaction(id: number): boolean {
    return this.db.prepare("DELETE FROM integration_endpoints WHERE id = ?").run(id).changes === 1;
  }

  listConversations(endpointId: number): IntegrationConversation[] {
    return (this.db.prepare(`
      SELECT * FROM integration_conversations WHERE endpoint_id = ? ORDER BY created_at ASC, id ASC
    `).all(endpointId) as ConversationRow[]).map(toConversation);
  }

  listConversationsPage(endpointId: number, input: { page: number; pageSize: number }): Page<IntegrationConversation> {
    const total = (this.db.prepare("SELECT COUNT(*) AS count FROM integration_conversations WHERE endpoint_id = ?").get(endpointId) as { count: number }).count;
    const items = (this.db.prepare(`SELECT * FROM integration_conversations WHERE endpoint_id = ? ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`)
      .all(endpointId, input.pageSize, (input.page - 1) * input.pageSize) as ConversationRow[]).map(toConversation);
    return pageResult(items, total, input);
  }

  getActiveConversation(endpointId: number, conversationKey: string): IntegrationConversation | undefined {
    const row = this.db.prepare(`
      SELECT * FROM integration_conversations
      WHERE endpoint_id = ? AND conversation_key = ? AND status = 'active'
    `).get(endpointId, conversationKey) as ConversationRow | undefined;
    return row === undefined ? undefined : toConversation(row);
  }

  getLatestConversation(endpointId: number, conversationKey: string): IntegrationConversation | undefined {
    const row = this.db.prepare(`
      SELECT * FROM integration_conversations
      WHERE endpoint_id = ? AND conversation_key = ?
      ORDER BY created_at DESC, id DESC
      LIMIT 1
    `).get(endpointId, conversationKey) as ConversationRow | undefined;
    return row === undefined ? undefined : toConversation(row);
  }

  getConversation(id: number): IntegrationConversation | undefined {
    const row = this.conversationRow(id);
    return row === undefined ? undefined : toConversation(row);
  }

  createConversation(input: CreateIntegrationConversationInput): IntegrationConversation {
    return this.immediateTransaction(() => this.createConversationInTransaction(input));
  }

  createConversationInTransaction(input: CreateIntegrationConversationInput): IntegrationConversation {
    const now = new Date().toISOString();
    const id = insertedId(this.db.prepare(`
      INSERT INTO integration_conversations (endpoint_id, conversation_key, session_id, status, created_at, ended_at)
      VALUES (?, ?, ?, 'active', ?, NULL)
    `).run(input.endpointId, input.conversationKey, input.sessionId, now));
    return toConversation(this.conversationRow(id)!);
  }

  endConversationInTransaction(id: number): IntegrationConversation | undefined {
    const result = this.db.prepare(`
      UPDATE integration_conversations SET status = 'ended', ended_at = ? WHERE id = ? AND status = 'active'
    `).run(new Date().toISOString(), id);
    return result.changes === 0 ? undefined : toConversation(this.conversationRow(id)!);
  }

  endConversation(id: number): IntegrationConversation | undefined {
    return this.immediateTransaction(() => this.endConversationInTransaction(id));
  }

  listTasks(endpointId: number): IntegrationTask[] {
    return (this.db.prepare(`
      SELECT * FROM integration_tasks WHERE endpoint_id = ? ORDER BY created_at ASC, id ASC
    `).all(endpointId) as TaskRow[]).map(this.toTask);
  }

  listTasksPage(endpointId: number, input: { page: number; pageSize: number }): Page<IntegrationTask> {
    const total = (this.db.prepare("SELECT COUNT(*) AS count FROM integration_tasks WHERE endpoint_id = ?").get(endpointId) as { count: number }).count;
    const items = (this.db.prepare(`SELECT * FROM integration_tasks WHERE endpoint_id = ? ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`)
      .all(endpointId, input.pageSize, (input.page - 1) * input.pageSize) as TaskRow[]).map(this.toTask);
    return pageResult(items, total, input);
  }

  getTask(id: number): IntegrationTask | undefined {
    const row = this.taskRow(id);
    return row === undefined ? undefined : this.toTask(row);
  }

  getTaskByRequestId(endpointId: number, requestId: string): IntegrationTask | undefined {
    const row = this.db.prepare(`
      SELECT * FROM integration_tasks WHERE endpoint_id = ? AND request_id = ?
    `).get(endpointId, requestId) as TaskRow | undefined;
    return row === undefined ? undefined : this.toTask(row);
  }

  getTaskForEndpoint(id: number, endpointId: number): IntegrationTask | undefined {
    const row = this.db.prepare(`
      SELECT * FROM integration_tasks WHERE id = ? AND endpoint_id = ?
    `).get(id, endpointId) as TaskRow | undefined;
    return row === undefined ? undefined : this.toTask(row);
  }

  getTaskByRun(runId: number): IntegrationTask | undefined {
    const row = this.db.prepare("SELECT * FROM integration_tasks WHERE run_id = ?").get(runId) as TaskRow | undefined;
    return row === undefined ? undefined : this.toTask(row);
  }

  /** Returns only the first unlinked queued Task for each free Conversation, plus every one-off Task. */
  listDispatchableTasks(): IntegrationTask[] {
    const rows = this.db.prepare(`
      SELECT task.*
      FROM integration_tasks task
      WHERE task.status = 'queued'
        AND task.run_id IS NULL
        AND (
          task.conversation_id IS NULL
          OR (
            NOT EXISTS (
              SELECT 1 FROM integration_tasks active
              WHERE active.conversation_id = task.conversation_id
                AND (
                  active.status = 'running'
                  OR (active.status = 'queued' AND active.run_id IS NOT NULL)
                )
            )
            AND task.id = (
              SELECT queued.id FROM integration_tasks queued
              WHERE queued.conversation_id = task.conversation_id AND queued.status = 'queued'
              ORDER BY queued.created_at ASC, queued.id ASC
              LIMIT 1
            )
          )
        )
      ORDER BY task.created_at ASC, task.id ASC
    `).all() as TaskRow[];
    return rows.map(this.toTask);
  }

  /** Links an unclaimed queued Task to a newly-inserted Run in the caller's transaction. */
  linkTaskRunInTransaction(taskId: number, runId: number): IntegrationTask {
    const result = this.db.prepare(`
      UPDATE integration_tasks SET run_id = ?
      WHERE id = ? AND status = 'queued' AND run_id IS NULL
    `).run(runId, taskId);
    if (result.changes !== 1) throw new Error("integration_task_not_dispatchable");
    this.attachments.linkTaskRun(taskId, runId);
    return this.toTask(this.taskRow(taskId)!);
  }

  /** Notifies in-process Task observers after the owning transaction has committed. */
  notifyTaskChanged(taskId: number): void {
    for (const listener of [...(this.taskListeners.get(taskId) ?? [])]) {
      try {
        void Promise.resolve(listener()).catch(() => undefined);
      } catch (_error) {
        // A listener observes committed state and cannot affect persistence or other listeners.
      }
    }
  }

  /** Notifies delivery observers only after the owning transaction has committed. */
  notifyDeliveriesChanged(): void {
    for (const listener of [...this.deliveryListeners]) {
      try {
        void Promise.resolve(listener()).catch(() => undefined);
      } catch (_error) {
        // Delivery observers cannot affect persisted business state or other observers.
      }
    }
  }

  subscribeDeliveries(listener: () => unknown): () => void {
    this.deliveryListeners.add(listener);
    return () => this.deliveryListeners.delete(listener);
  }

  subscribeTask(taskId: number, listener: () => unknown): () => void {
    let listeners = this.taskListeners.get(taskId);
    if (listeners === undefined) {
      listeners = new Set();
      this.taskListeners.set(taskId, listeners);
    }
    listeners.add(listener);
    return () => {
      listeners!.delete(listener);
      if (listeners!.size === 0) this.taskListeners.delete(taskId);
    };
  }

  markTaskRunningInTransaction(runId: number, startedAt: string): IntegrationTask | undefined {
    const result = this.db.prepare(`
      UPDATE integration_tasks SET status = 'running', started_at = ?
      WHERE run_id = ? AND status = 'queued'
    `).run(startedAt, runId);
    return result.changes === 0 ? undefined : this.getTaskByRun(runId);
  }

  finishTaskInTransaction(
    run: Run,
    notice?: { code: string; message: string; eventSeq: number | null },
    metadata?: { stopReason?: string | null; structuredOutputJson?: string | null; usageJson?: string | null }
  ): IntegrationTask | undefined {
    const result = this.db.prepare(`
      UPDATE integration_tasks
      SET status = ?, result = ?, error = ?, finished_at = ?,
          public_notice_code = ?, public_notice_message = ?, public_notice_event_seq = ?,
          stop_reason = ?, structured_output_json = ?, usage_json = ?
      WHERE run_id = ? AND status IN ('queued', 'running')
    `).run(
      run.status,
      run.result,
      run.error,
      run.finishedAt,
      notice?.code ?? null,
      notice?.message ?? null,
      notice?.eventSeq ?? null,
      metadata?.stopReason ?? null,
      metadata?.structuredOutputJson ?? null,
      metadata?.usageJson ?? null,
      run.id
    );
    return result.changes === 0 ? undefined : this.getTaskByRun(run.id);
  }

  /** Terminates a queued Task that cannot create a Run. */
  failTaskBeforeRun(id: number, failure: { code: string; message: string }): IntegrationTask | undefined {
    const failed = this.immediateTransaction(() => {
      const finishedAt = new Date().toISOString();
      const result = this.db.prepare(`
        UPDATE integration_tasks SET status = 'failed', error = ?, finished_at = ?,
          public_notice_code = ?, public_notice_message = ?
        WHERE id = ? AND status = 'queued' AND run_id IS NULL
      `).run(failure.code, finishedAt, failure.code, failure.message, id);
      if (result.changes === 0) return undefined;
      this.appendTaskEventInTransaction({
        taskId: id,
        eventType: "task.failed",
        eventKey: `${id}:task.failed`,
        occurredAt: finishedAt,
        payload: {
          status: "failed",
          error: failure.code,
          notice: { code: failure.code, message: failure.message }
        }
      });
      this.appendTaskEventInTransaction({
        taskId: id,
        eventType: "message.system.notice",
        eventKey: `${id}:message.system.notice:dispatch_failed`,
        occurredAt: finishedAt,
        payload: { code: failure.code, message: failure.message }
      });
      return this.getTask(id);
    });
    if (failed !== undefined) {
      this.notifyTaskChanged(failed.id);
      this.notifyDeliveriesChanged();
    }
    return failed;
  }

  /** Cancels only an unlinked queued Task and emits its Webhook event atomically. */
  cancelUnlinkedQueuedTask(id: number, endpointId: number): IntegrationTask | undefined {
    const cancelled = this.immediateTransaction(() => {
      const finishedAt = new Date().toISOString();
      const result = this.db.prepare(`
        UPDATE integration_tasks
        SET status = 'cancelled', finished_at = ?
        WHERE id = ? AND endpoint_id = ? AND status = 'queued' AND run_id IS NULL
      `).run(finishedAt, id, endpointId);
      if (result.changes === 0) return undefined;
      this.appendTaskEventInTransaction({
        taskId: id,
        eventType: "task.cancelled",
        eventKey: `${id}:task.cancelled`,
        occurredAt: finishedAt,
        payload: { status: "cancelled", finishedAt }
      });
      return this.getTaskForEndpoint(id, endpointId);
    });
    if (cancelled !== undefined) {
      this.notifyTaskChanged(cancelled.id);
      this.notifyDeliveriesChanged();
    }
    return cancelled;
  }

  /** Finds linked Runs whose current state has not yet been projected to their Task. */
  listRunsNeedingProjection(): Run[] {
    const rows = this.db.prepare(`
      SELECT run.*
      FROM runs run
      JOIN integration_tasks task ON task.run_id = run.id
      WHERE task.status IN ('queued', 'running')
        AND ((run.status = 'running' AND task.status = 'queued')
          OR run.status IN ('succeeded', 'failed', 'cancelled'))
      ORDER BY run.created_at ASC, run.id ASC
    `).all() as LinkedRunRow[];
    return rows.map(toRun);
  }

  /** Lists retained Runs for explicit projection repair; cleaned deliveries must stay removed. */
  listLinkedRuns(): Run[] {
    const rows = this.db.prepare(`
      SELECT run.*
      FROM runs run
      JOIN integration_tasks task ON task.run_id = run.id
      JOIN sessions session ON session.id = task.session_id
      WHERE session.storage_cleaned_at IS NULL
      ORDER BY run.created_at ASC, run.id ASC
    `).all() as LinkedRunRow[];
    return rows.map(toRun);
  }

  createTask(input: CreateIntegrationTaskInput): IntegrationTask {
    return this.immediateTransaction(() => this.createTaskInTransaction(input));
  }

  createTaskInTransaction(input: CreateIntegrationTaskInput): IntegrationTask {
    const now = new Date().toISOString();
    const id = insertedId(this.db.prepare(`
      INSERT INTO integration_tasks
        (endpoint_id, conversation_id, session_id, run_id, request_id, request_fingerprint, message, effective_prompt,
         encrypted_parameters, encrypted_runtime_overrides, status, result, error, event_sequence, created_at, started_at, finished_at)
      VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, 'queued', NULL, NULL, 0, ?, NULL, NULL)
    `).run(
      input.endpointId, input.conversationId, input.sessionId, input.requestId, input.requestFingerprint,
      input.message, input.effectivePrompt, input.encryptedParameters, input.encryptedRuntimeOverrides ?? null, now
    ));
    this.attachments.insert(input.sessionId, { taskId: id }, input.attachments);
    return this.toTask(this.taskRow(id)!);
  }

  conversationHasActiveTasks(conversationId: number): boolean {
    return this.db.prepare(`
      SELECT 1 FROM integration_tasks
      WHERE conversation_id = ? AND status IN ('queued', 'running')
      LIMIT 1
    `).get(conversationId) !== undefined;
  }

  listSubscriptions(endpointId: number): WebhookSubscription[] {
    return (this.db.prepare(`
      SELECT * FROM webhook_subscriptions WHERE endpoint_id = ? ORDER BY created_at ASC, id ASC
    `).all(endpointId) as SubscriptionRow[]).map(toSubscription);
  }

  listSubscriptionsPage(endpointId: number, input: { page: number; pageSize: number; query?: string }): Page<WebhookSubscription> {
    const query = `%${input.query?.trim() ?? ""}%`;
    const total = (this.db.prepare("SELECT COUNT(*) AS count FROM webhook_subscriptions WHERE endpoint_id = ? AND name LIKE ?").get(endpointId, query) as { count: number }).count;
    const items = (this.db.prepare(`SELECT * FROM webhook_subscriptions WHERE endpoint_id = ? AND name LIKE ? ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`)
      .all(endpointId, query, input.pageSize, (input.page - 1) * input.pageSize) as SubscriptionRow[]).map(toSubscription);
    return pageResult(items, total, input);
  }

  getSubscription(id: number): WebhookSubscription | undefined {
    const row = this.subscriptionRow(id);
    return row === undefined ? undefined : toSubscription(row);
  }

  getSubscriptionForEndpoint(id: number, endpointId: number): WebhookSubscription | undefined {
    const row = this.db.prepare(`
      SELECT * FROM webhook_subscriptions WHERE id = ? AND endpoint_id = ?
    `).get(id, endpointId) as SubscriptionRow | undefined;
    return row === undefined ? undefined : toSubscription(row);
  }

  createSubscription(input: CreateWebhookSubscriptionInput): WebhookSubscription {
    return this.immediateTransaction(() => this.createSubscriptionInTransaction(input));
  }

  createSubscriptionInTransaction(input: CreateWebhookSubscriptionInput): WebhookSubscription {
    const now = new Date().toISOString();
    const id = insertedId(this.db.prepare(`
      INSERT INTO webhook_subscriptions
        (endpoint_id, name, url, enabled, events_json, encrypted_headers, encrypted_signing_secret, timeout_seconds, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.endpointId, input.name, input.url, input.enabled ? 1 : 0, input.eventsJson,
      input.encryptedHeaders, input.encryptedSigningSecret, input.timeoutSeconds, now, now
    ));
    return toSubscription(this.subscriptionRow(id)!);
  }

  updateSubscription(id: number, input: UpdateWebhookSubscriptionInput): WebhookSubscription | undefined {
    const subscription = this.immediateTransaction(() => {
      const result = this.db.prepare(`
        UPDATE webhook_subscriptions SET
          name = ?, url = ?, enabled = ?, events_json = ?, encrypted_headers = ?,
          encrypted_signing_secret = ?, timeout_seconds = ?, updated_at = ?
        WHERE id = ?
      `).run(
        input.name,
        input.url,
        input.enabled ? 1 : 0,
        input.eventsJson,
        input.encryptedHeaders,
        input.encryptedSigningSecret,
        input.timeoutSeconds,
        new Date().toISOString(),
        id
      );
      return result.changes === 0 ? undefined : toSubscription(this.subscriptionRow(id)!);
    });
    if (subscription?.enabled === true) this.notifyDeliveriesChanged();
    return subscription;
  }

  deleteSubscription(id: number): boolean {
    return this.immediateTransaction(() => {
      this.db.prepare("DELETE FROM webhook_deliveries WHERE subscription_id = ?").run(id);
      return this.db.prepare("DELETE FROM webhook_subscriptions WHERE id = ?").run(id).changes === 1;
    });
  }

  listDeliveries(subscriptionId: number): WebhookDelivery[] {
    return (this.db.prepare(`
      SELECT * FROM webhook_deliveries
      WHERE subscription_id = ?
      ORDER BY dispatch_order ASC, id ASC
    `).all(subscriptionId) as DeliveryRow[]).map(toDelivery);
  }

  listDeliveriesForEndpoint(endpointId: number, input: ListWebhookDeliveriesInput): WebhookDeliveryPage {
    const joins = `
      FROM webhook_deliveries delivery
      JOIN webhook_subscriptions subscription ON subscription.id = delivery.subscription_id
      LEFT JOIN integration_tasks task ON task.id = delivery.task_id
    `;
    const clauses = ["subscription.endpoint_id = ?"];
    const parameters: Array<string | number> = [endpointId];
    if (input.status !== undefined) {
      clauses.push("delivery.status = ?");
      parameters.push(input.status);
    }
    if (input.subscriptionId !== undefined) {
      clauses.push("delivery.subscription_id = ?");
      parameters.push(input.subscriptionId);
    }
    if (input.taskId !== undefined) {
      clauses.push("delivery.task_id = ?");
      parameters.push(input.taskId);
    }
    const query = input.query?.trim().toLowerCase();
    if (query !== undefined && query !== "") {
      clauses.push(`
        LOWER(
          delivery.event_type || ' ' || delivery.event_id || ' ' || delivery.status || ' ' ||
          COALESCE(task.request_id, '') || ' ' || COALESCE(delivery.last_error, '')
        ) LIKE ?
      `);
      parameters.push(`%${query}%`);
    }
    const where = `WHERE ${clauses.join(" AND ")}`;
    const total = (this.db.prepare(`SELECT COUNT(*) AS count ${joins} ${where}`)
      .get(...parameters) as { count: number }).count;
    const items = (this.db.prepare(`
      SELECT delivery.*
      ${joins}
      ${where}
      ORDER BY delivery.created_at DESC, delivery.id DESC
      LIMIT ? OFFSET ?
    `).all(...parameters, input.pageSize, (input.page - 1) * input.pageSize) as DeliveryRow[]).map(toDelivery);
    // Look up one indexed head per subscription, not once per historical delivery.
    const latest = (this.db.prepare(`
      SELECT delivery.*
      FROM (SELECT * FROM webhook_subscriptions WHERE endpoint_id = ?
        ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?) subscription
      JOIN webhook_deliveries delivery ON delivery.id = (
        SELECT recent.id FROM webhook_deliveries recent
        WHERE recent.subscription_id = subscription.id
        ORDER BY recent.created_at DESC, recent.id DESC
        LIMIT 1
      )
      ORDER BY delivery.created_at DESC, delivery.id DESC
    `).all(endpointId, input.subscriptionPageSize ?? 20, ((input.subscriptionPage ?? 1) - 1) * (input.subscriptionPageSize ?? 20)) as DeliveryRow[]).map(toDelivery);
    return {
      items,
      latest,
      page: input.page,
      pageSize: input.pageSize,
      total,
      totalPages: Math.ceil(total / input.pageSize)
    };
  }

  getDelivery(id: number): WebhookDelivery | undefined {
    const row = this.deliveryRow(id);
    return row === undefined ? undefined : toDelivery(row);
  }

  findDeliveryByEventKey(subscriptionId: number, eventKey: string): WebhookDelivery | undefined {
    const row = this.db.prepare(`
      SELECT * FROM webhook_deliveries WHERE subscription_id = ? AND event_key = ?
    `).get(subscriptionId, eventKey) as DeliveryRow | undefined;
    return row === undefined ? undefined : toDelivery(row);
  }

  /** Checks whether an enabled subscriber is missing all equivalent keys for one Task event. */
  needsTaskEventDelivery(taskId: number, eventType: string, eventKeys: string[]): boolean {
    const task = this.taskRow(taskId);
    if (task === undefined) return false;
    const subscriptions = this.db.prepare(`
      SELECT * FROM webhook_subscriptions WHERE endpoint_id = ? AND enabled = 1
    `).all(task.endpoint_id) as SubscriptionRow[];
    return subscriptions.some((subscription) => {
      const events = JSON.parse(subscription.events_json) as string[];
      if (!events.includes(eventType)) return false;
      return eventKeys.every((eventKey) => this.db.prepare(`
        SELECT 1 FROM webhook_deliveries WHERE subscription_id = ? AND event_key = ? LIMIT 1
      `).get(subscription.id, eventKey) === undefined);
    });
  }

  /** Appends one Task event and its subscribed Deliveries inside the caller's transaction. */
  appendTaskEventInTransaction(input: AppendTaskEventInput): WebhookDelivery[] {
    const task = this.taskRow(input.taskId);
    if (task === undefined) return [];
    const provisionalSequence = task.event_sequence + 1;
    const eventKey = input.eventKey ?? `${task.id}:${provisionalSequence}`;
    let taskEvent = this.db.prepare(`
      SELECT * FROM integration_task_events WHERE task_id = ? AND event_key = ?
    `).get(task.id, eventKey) as TaskEventRow | undefined;
    if (taskEvent === undefined) {
      const legacySequences = JSON.parse(task.event_sequences_json) as Record<string, number>;
      const legacyDispatchOrders = JSON.parse(task.event_dispatch_orders_json) as Record<string, number>;
      const existing = this.db.prepare(`
        SELECT * FROM webhook_deliveries
        WHERE task_id = ? AND event_key = ?
        ORDER BY id ASC
      `).all(task.id, eventKey) as DeliveryRow[];
      const firstExisting = existing[0];
      const sequence = firstExisting?.sequence ?? legacySequences[eventKey] ?? provisionalSequence;
      const dispatchOrder = firstExisting?.dispatch_order
        ?? legacyDispatchOrders[eventKey]
        ?? this.allocateEndpointDeliveryOrderInTransaction(task.endpoint_id);
      const eventId = firstExisting?.event_id ?? webhookEventId(task.endpoint_id, eventKey);
      const occurredAt = firstExisting === undefined
        ? input.occurredAt ?? new Date().toISOString()
        : (JSON.parse(firstExisting.payload_json) as { occurredAt: string }).occurredAt;
      const payloadJson = firstExisting?.payload_json
        ?? this.publicTaskPayloadJson(task, { ...input, eventKey }, eventId, sequence, occurredAt);
      const id = insertedId(this.db.prepare(`
        INSERT INTO integration_task_events
          (task_id, event_key, event_type, sequence, dispatch_order, event_id, occurred_at, payload_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        task.id,
        eventKey,
        input.eventType,
        sequence,
        dispatchOrder,
        eventId,
        occurredAt,
        payloadJson,
        new Date().toISOString()
      ));
      this.db.prepare(`
        UPDATE integration_tasks SET event_sequence = MAX(event_sequence, ?) WHERE id = ?
      `).run(sequence, task.id);
      taskEvent = this.db.prepare("SELECT * FROM integration_task_events WHERE id = ?").get(id) as TaskEventRow;
    }

    // Recovery may still repair public Task history after retention removed its deliveries.
    const subscriptions = this.db.prepare(`
      SELECT subscription.* FROM webhook_subscriptions subscription
      JOIN sessions session ON session.id = ?
      WHERE subscription.endpoint_id = ? AND subscription.enabled = 1
        AND session.storage_cleaned_at IS NULL
      ORDER BY subscription.created_at ASC, subscription.id ASC
    `).all(task.session_id, task.endpoint_id) as SubscriptionRow[];
    const deliveries = subscriptions.flatMap((row) => {
      const events = JSON.parse(row.events_json) as string[];
      if (!events.includes(input.eventType)) return [];
      return [this.createDeliveryInTransaction({
        eventId: taskEvent.event_id,
        eventKey: taskEvent.event_key,
        sequence: taskEvent.sequence,
        dispatchOrder: taskEvent.dispatch_order,
        subscriptionId: row.id,
        taskId: task.id,
        eventType: input.eventType,
        payloadJson: taskEvent.payload_json,
        nextAttemptAt: taskEvent.occurred_at
      })];
    });
    return deliveries;
  }

  createDelivery(input: CreateWebhookDeliveryInput): WebhookDelivery {
    const delivery = this.immediateTransaction(() => {
      const subscription = this.subscriptionRow(input.subscriptionId)!;
      const dispatchOrder = this.allocateEndpointDeliveryOrderInTransaction(subscription.endpoint_id);
      return this.createDeliveryInTransaction({ ...input, dispatchOrder });
    });
    this.notifyDeliveriesChanged();
    return delivery;
  }

  createDeliveryInTransaction(input: PersistedWebhookDeliveryInput): WebhookDelivery {
    const now = new Date().toISOString();
    const result = this.db.prepare(`
      INSERT INTO webhook_deliveries
        (event_id, event_key, sequence, dispatch_order, subscription_id, task_id, event_type, payload_json,
         status, attempt_count,
         next_attempt_at, last_status_code, last_duration_ms, last_error, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, NULL, NULL, NULL, ?, ?)
      ON CONFLICT(subscription_id, event_key) DO NOTHING
    `).run(
      input.eventId, input.eventKey, input.sequence, input.dispatchOrder, input.subscriptionId, input.taskId,
      input.eventType, input.payloadJson, input.nextAttemptAt, now, now
    );
    const row = result.changes === 1 ? this.deliveryRow(insertedId(result)) : this.db.prepare(`
      SELECT * FROM webhook_deliveries WHERE subscription_id = ? AND event_key = ?
    `).get(input.subscriptionId, input.eventKey) as DeliveryRow | undefined;
    return toDelivery(row!);
  }

  /** Returns one due head Delivery for each Task stream in an enabled Subscription. */
  listDueDeliveries(now: string): WebhookDelivery[] {
    const rows = this.db.prepare(`
      SELECT delivery.*
      FROM webhook_deliveries delivery
      JOIN webhook_subscriptions subscription ON subscription.id = delivery.subscription_id
      WHERE delivery.status = 'pending'
        AND delivery.next_attempt_at <= ?
        AND subscription.enabled = 1
        AND delivery.id = (
          SELECT earlier.id
          FROM webhook_deliveries earlier
          WHERE earlier.subscription_id = delivery.subscription_id
            AND (
              (delivery.task_id IS NOT NULL AND earlier.task_id = delivery.task_id)
              OR (delivery.task_id IS NULL AND earlier.id = delivery.id)
            )
            AND earlier.status IN ('pending', 'delivering')
          ORDER BY earlier.dispatch_order ASC, earlier.id ASC
          LIMIT 1
        )
      ORDER BY delivery.dispatch_order ASC, delivery.id ASC
    `).all(now) as DeliveryRow[];
    return rows.map(toDelivery);
  }

  nextPendingDeliveryAt(): string | undefined {
    const row = this.db.prepare(`
      SELECT MIN(delivery.next_attempt_at) AS next_attempt_at
      FROM webhook_deliveries delivery
      JOIN webhook_subscriptions subscription ON subscription.id = delivery.subscription_id
      WHERE delivery.status = 'pending'
        AND subscription.enabled = 1
        AND delivery.id = (
          SELECT earlier.id
          FROM webhook_deliveries earlier
          WHERE earlier.subscription_id = delivery.subscription_id
            AND (
              (delivery.task_id IS NOT NULL AND earlier.task_id = delivery.task_id)
              OR (delivery.task_id IS NULL AND earlier.id = delivery.id)
            )
            AND earlier.status IN ('pending', 'delivering')
          ORDER BY earlier.dispatch_order ASC, earlier.id ASC
          LIMIT 1
        )
    `).get() as { next_attempt_at: string | null };
    return row.next_attempt_at ?? undefined;
  }

  /** Atomically claims a due head Delivery and increments its persisted attempt count. */
  claimDelivery(id: number, now = new Date().toISOString()): WebhookDelivery | undefined {
    return this.immediateTransaction(() => {
      const candidate = this.db.prepare(`
        SELECT delivery.id
        FROM webhook_deliveries delivery
        JOIN webhook_subscriptions subscription ON subscription.id = delivery.subscription_id
        WHERE delivery.id = ?
          AND delivery.status = 'pending'
          AND delivery.next_attempt_at <= ?
          AND subscription.enabled = 1
          AND delivery.id = (
            SELECT earlier.id
            FROM webhook_deliveries earlier
            WHERE earlier.subscription_id = delivery.subscription_id
              AND (
                (delivery.task_id IS NOT NULL AND earlier.task_id = delivery.task_id)
                OR (delivery.task_id IS NULL AND earlier.id = delivery.id)
              )
              AND earlier.status IN ('pending', 'delivering')
            ORDER BY earlier.dispatch_order ASC, earlier.id ASC
            LIMIT 1
          )
      `).get(id, now) as { id: number } | undefined;
      if (candidate === undefined) return undefined;
      const result = this.db.prepare(`
        UPDATE webhook_deliveries
        SET status = 'delivering', attempt_count = attempt_count + 1, updated_at = ?
        WHERE id = ? AND status = 'pending'
      `).run(now, id);
      return result.changes === 0 ? undefined : toDelivery(this.deliveryRow(id)!);
    });
  }

  markDeliverySucceeded(id: number, input: { statusCode: number; durationMs: number }): WebhookDelivery | undefined {
    return this.immediateTransaction(() => {
      const result = this.db.prepare(`
        UPDATE webhook_deliveries
        SET status = 'succeeded', last_status_code = ?, last_duration_ms = ?, last_error = NULL, updated_at = ?
        WHERE id = ? AND status = 'delivering'
      `).run(input.statusCode, input.durationMs, new Date().toISOString(), id);
      return result.changes === 0 ? undefined : toDelivery(this.deliveryRow(id)!);
    });
  }

  markDeliveryFailed(id: number, input: {
    terminal: boolean;
    nextAttemptAt: string;
    statusCode: number | null;
    durationMs: number;
    error: string;
  }): WebhookDelivery | undefined {
    return this.immediateTransaction(() => {
      const result = this.db.prepare(`
        UPDATE webhook_deliveries
        SET status = ?, next_attempt_at = ?, last_status_code = ?, last_duration_ms = ?, last_error = ?, updated_at = ?
        WHERE id = ? AND status = 'delivering'
      `).run(
        input.terminal ? "failed" : "pending",
        input.nextAttemptAt,
        input.statusCode,
        input.durationMs,
        input.error,
        new Date().toISOString(),
        id
      );
      return result.changes === 0 ? undefined : toDelivery(this.deliveryRow(id)!);
    });
  }

  releaseDelivery(id: number, nextAttemptAt = new Date().toISOString()): WebhookDelivery | undefined {
    return this.immediateTransaction(() => {
      const result = this.db.prepare(`
        UPDATE webhook_deliveries SET status = 'pending', next_attempt_at = ?, updated_at = ?
        WHERE id = ? AND status = 'delivering'
      `).run(nextAttemptAt, new Date().toISOString(), id);
      return result.changes === 0 ? undefined : toDelivery(this.deliveryRow(id)!);
    });
  }

  retryDelivery(id: number): WebhookDelivery | undefined {
    const delivery = this.immediateTransaction(() => {
      const now = new Date().toISOString();
      const result = this.db.prepare(`
        UPDATE webhook_deliveries
        SET status = 'pending', attempt_count = 0, next_attempt_at = ?, last_status_code = NULL,
            last_duration_ms = NULL, last_error = NULL, updated_at = ?
        WHERE id = ? AND status IN ('succeeded', 'failed')
      `).run(now, now, id);
      return result.changes === 0 ? undefined : toDelivery(this.deliveryRow(id)!);
    });
    if (delivery !== undefined) this.notifyDeliveriesChanged();
    return delivery;
  }

  recoverDeliveries(): number {
    const changes = this.immediateTransaction(() => {
      const now = new Date().toISOString();
      return this.db.prepare(`
        UPDATE webhook_deliveries SET status = 'pending', next_attempt_at = ?, updated_at = ?
        WHERE status = 'delivering'
      `).run(now, now).changes;
    });
    if (changes > 0) this.notifyDeliveriesChanged();
    return changes;
  }

  endpointHasHistory(id: number): boolean {
    return this.db.prepare(`
      SELECT 1 FROM integration_conversations WHERE endpoint_id = ?
      UNION ALL
      SELECT 1 FROM integration_tasks WHERE endpoint_id = ?
      UNION ALL
      SELECT 1 FROM webhook_subscriptions WHERE endpoint_id = ?
      LIMIT 1
    `).get(id, id, id) !== undefined;
  }

  endpointHasActiveWork(id: number): boolean {
    return this.db.prepare(`
      SELECT 1 FROM integration_conversations WHERE endpoint_id = ? AND status = 'active'
      UNION ALL
      SELECT 1 FROM integration_tasks WHERE endpoint_id = ? AND status IN ('queued', 'running')
      LIMIT 1
    `).get(id, id) !== undefined;
  }

  private endpointRow(id: number): EndpointRow | undefined {
    return this.db.prepare("SELECT * FROM integration_endpoints WHERE id = ?").get(id) as EndpointRow | undefined;
  }

  private conversationRow(id: number): ConversationRow | undefined {
    return this.db.prepare("SELECT * FROM integration_conversations WHERE id = ?").get(id) as ConversationRow | undefined;
  }

  private taskRow(id: number): TaskRow | undefined {
    return this.db.prepare("SELECT * FROM integration_tasks WHERE id = ?").get(id) as TaskRow | undefined;
  }

  private subscriptionRow(id: number): SubscriptionRow | undefined {
    return this.db.prepare("SELECT * FROM webhook_subscriptions WHERE id = ?").get(id) as SubscriptionRow | undefined;
  }

  private deliveryRow(id: number): DeliveryRow | undefined {
    return this.db.prepare("SELECT * FROM webhook_deliveries WHERE id = ?").get(id) as DeliveryRow | undefined;
  }

  private allocateEndpointDeliveryOrderInTransaction(endpointId: number): number {
    const row = this.db.prepare(`
      UPDATE integration_endpoints
      SET next_delivery_order = next_delivery_order + 1
      WHERE id = ?
      RETURNING next_delivery_order
    `).get(endpointId) as { next_delivery_order: number } | undefined;
    if (row === undefined) throw new Error("integration_endpoint_not_found");
    return row.next_delivery_order;
  }

  private publicTaskPayloadJson(
    task: TaskRow,
    input: AppendTaskEventInput & { eventKey: string },
    eventId: string,
    sequence: number,
    occurredAt: string
  ): string {
    const endpoint = this.endpointRow(task.endpoint_id)!;
    const conversationKey = task.conversation_id === null
      ? null
      : this.conversationRow(task.conversation_id)?.conversation_key ?? null;
    const publicTaskStatus = input.eventType === "task.queued" || input.eventType === "message.user.received"
      ? "queued"
      : input.eventType === "task.started" || input.eventType.startsWith("tool.")
        ? "running"
        : input.eventType.startsWith("task.")
          ? input.eventType.slice("task.".length)
          : task.status;
    const taskPayload: Record<string, unknown> = {
      id: task.id,
      requestId: task.request_id,
      conversationKey,
      sessionId: task.session_id,
      runId: task.run_id,
      status: publicTaskStatus
    };
    if (input.eventType === "task.succeeded" || input.eventType === "task.failed" || input.eventType === "task.cancelled") {
      if (typeof input.payload.stopReason === "string" && input.payload.stopReason.length > 0) {
        taskPayload.stopReason = input.payload.stopReason;
      }
      if (typeof input.payload.usage === "object" && input.payload.usage !== null && !Array.isArray(input.payload.usage)) {
        taskPayload.usage = input.payload.usage;
      }
    }
    const payload: Record<string, unknown> = {
      eventId,
      eventType: input.eventType,
      sequence,
      occurredAt,
      endpoint: { id: endpoint.id, slug: endpoint.slug },
      task: taskPayload
    };
    if (input.eventType === "task.succeeded") {
      const structuredOutput = input.payload.structuredOutput;
      if (typeof structuredOutput === "object" && structuredOutput !== null && !Array.isArray(structuredOutput)) {
        payload.result = { structuredOutput };
      }
    } else if (input.eventType === "message.user.received" || input.eventType === "message.agent.reply") {
      payload.message = {
        role: input.eventType === "message.agent.reply" ? "agent" : "user",
        content: typeof input.payload.message === "string" ? input.payload.message : "",
        runStatus: publicTaskStatus
      };
    } else if (input.eventType === "message.system.notice") {
      payload.notice = {
        code: typeof input.payload.code === "string" ? input.payload.code : "system_notice",
        message: typeof input.payload.message === "string" ? input.payload.message : "System notice"
      };
    } else if (input.eventType === "task.failed") {
      const notice = input.payload.notice;
      if (typeof notice === "object" && notice !== null && !Array.isArray(notice)) {
        const record = notice as Record<string, unknown>;
        if (typeof record.code === "string" && record.code.length > 0 && typeof record.message === "string") {
          payload.notice = { code: record.code, message: record.message };
        }
      }
    } else if (input.eventType.startsWith("tool.")) {
      payload.tool = publicToolPayload(input.eventType, input.payload);
    }
    return JSON.stringify(payload);
  }

  private immediateTransaction<T>(operation: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}
