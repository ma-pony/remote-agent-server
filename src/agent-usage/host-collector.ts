import { pageResult, type PaginationQuery } from "../pagination.js";
import { UsageError } from "./core/errors.js";
import { ModelTokenizers } from "./core/tokenizers.js";
import type Database from "better-sqlite3";
import type { HostUsageCapture } from "./capture/host-capture.js";
import type { McpUsageObserver } from "./mcp-observer.js";
import type { Run, TokenUsage } from "../domain.js";
import type { UsageBinding, UsageFilter, UsageMetrics, UsageObservation } from "./core/types.js";
import { UsageStore } from "./storage/usage-store.js";
import { completeUsage, isAccountable, reconcileSources, sumUsage } from "./core/usage.js";
import type { UsageRecord } from "./core/types.js";
import { UsageSourceCoordinator, type UsageSourceAdapter } from "./source-coordinator.js";
import { AttributionStore } from "./storage/attribution-store.js";
import { RuntimeCapabilityCollector } from "./runtime-capabilities.js";
import { RuntimeContentBackfill } from "./runtime-backfill.js";
import { RuntimeEventRetention } from "./runtime-retention.js";
import { UsageDetailRetention } from "./detail-retention.js";
import { RuntimeConversationCollector } from "./runtime-conversation.js";
import { TranscriptProfiles } from "./transcript-profiles.js";
import { UsageQueryWorker } from "./query-worker.js";
import { trackUsageQueryChanges } from "./storage/query-version.js";
import type { AccountingProjectionJob } from "./storage/accounting-projection.js";
import { readUsageAnalysisEnabled } from "../settings/usage-analysis-settings-store.js";

export type RunUsageObservation = UsageObservation
  | Pick<UsageObservation, "sourceId" | "semantics" | "finality" | "normalizationProfile">;

export type CapturedRunUsage = {
  tokens: Partial<TokenUsage>;
  completeness: "complete" | "partial";
};

const USAGE_NAMESPACE = "remote-agent-server";

const hasSqliteTable = (db: Database.Database, tableName: string): boolean =>
  db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName) !== undefined;

export const inspectCapturedRunUsage = (
  db: Database.Database,
  namespace: string,
  sessionId: number,
  runId: number
): CapturedRunUsage | undefined => {
  if (!hasSqliteTable(db, "agent_usage_ledger")) return undefined;
  const rows = db.prepare(`SELECT payload_json FROM agent_usage_ledger
    WHERE namespace = ? AND session_id = ? AND scope = 'model_request'
      AND json_extract(payload_json, '$.executionId') = ?`)
    .all(namespace, String(sessionId), String(runId)) as Array<{ payload_json: string }>;
  if (rows.length === 0) return undefined;
  const parsed = rows.map((row) => JSON.parse(row.payload_json) as UsageRecord);
  const accountable = parsed.filter(isAccountable);
  if (accountable.length === 0) return undefined;
  const reconciled = reconcileSources(accountable);
  const totals = sumUsage(reconciled.records);
  const tokens: Partial<TokenUsage> = {};
  if (totals.inputTotalTokens !== null) tokens.inputTokens = totals.inputTotalTokens;
  if (totals.outputTotalTokens !== null) tokens.outputTokens = totals.outputTotalTokens;
  if (totals.cacheReadTokens !== null) tokens.cachedReadTokens = totals.cacheReadTokens;
  if (totals.cacheWriteTokens !== null) tokens.cachedWriteTokens = totals.cacheWriteTokens;
  if (totals.reasoningOutputTokens !== null) tokens.thoughtTokens = totals.reasoningOutputTokens;
  if (totals.totalTokens !== null) tokens.totalTokens = totals.totalTokens;
  if (Object.keys(tokens).length === 0) return undefined;

  let complete = false;
  if (
    tokens.totalTokens !== undefined
    && accountable.length === parsed.length
    && reconciled.conflicts === 0
    && hasSqliteTable(db, "agent_usage_captures")
  ) {
    const stats = db.prepare(`
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN status = 'observed' AND error_code IS NULL THEN 1 ELSE 0 END) AS observed
      FROM agent_usage_captures
      WHERE namespace = ? AND session_id = ? AND execution_id = ?
    `).get(namespace, String(sessionId), String(runId)) as { total: number; observed: number | null };
    complete = stats.total > 0
      && stats.observed === stats.total
      && reconciled.records.length === stats.total
      && reconciled.records.every((row) =>
        row.sourceId === "http_capture"
        && completeUsage(row)
        && row.finality === "final"
        && (row.issues?.length ?? 0) === 0
      );
  }
  return { tokens, completeness: complete ? "complete" : "partial" };
};

export const resolveRunUsageCompleteness = (
  db: Database.Database,
  run: Pick<Run, "id" | "sessionId" | "status" | "usage">
): "complete" | "partial" | undefined => {
  const usage = run.usage;
  if (usage === null) return undefined;
  const hasTokens = [
    usage.inputTokens,
    usage.outputTokens,
    usage.cachedReadTokens,
    usage.cachedWriteTokens,
    usage.thoughtTokens,
    usage.totalTokens
  ].some((value) => typeof value === "number");
  if (!hasTokens) return undefined;
  if (!hasSqliteTable(db, "agent_usage_ledger")) return "complete";

  const turnRow = db.prepare(`
    SELECT json_extract(payload_json, '$.finality') AS finality
    FROM agent_usage_ledger
    WHERE namespace = ? AND session_id = ? AND scope = 'turn' AND coverage_id = ?
    ORDER BY revision DESC
    LIMIT 1
  `).get(USAGE_NAMESPACE, String(run.sessionId), `run:${run.id}`) as { finality: string | null } | undefined;

  if (turnRow !== undefined) {
    if (run.status === "succeeded" || turnRow.finality === "final" || !hasSqliteTable(db, "agent_usage_captures")) {
      return "complete";
    }
    const incompleteCapture = db.prepare(`
      SELECT 1 FROM agent_usage_captures
      WHERE namespace = ? AND session_id = ? AND execution_id = ?
        AND (status <> 'observed' OR error_code IS NOT NULL)
      LIMIT 1
    `).get(USAGE_NAMESPACE, String(run.sessionId), String(run.id));
    return incompleteCapture === undefined ? "complete" : "partial";
  }

  return inspectCapturedRunUsage(db, USAGE_NAMESPACE, run.sessionId, run.id)?.completeness ?? "complete";
};

type CollectionFailure = { sessionId: string; status: string; errorCode: string | null; retryable: boolean };

/** The only layer that translates business-table IDs into the reusable usage module. */
export class HostUsageCollector {
  readonly namespace = "remote-agent-server";
  capture?: HostUsageCapture;
  observer?: McpUsageObserver;
  private readonly producers = new Set<number>();
  private readonly harvests = new Set<{ sessionId: number; controller: AbortController }>();
  private recoveryTimer?: ReturnType<typeof setTimeout>;
  private compactionTimer?: ReturnType<typeof setTimeout>;
  private recoveryWork?: Promise<void>;
  private recoveryStopped = true;
  private recoveryController?: AbortController;
  private recoveryQueue: Array<() => Promise<void>> = [];
  private recoveryPhase: "stopped" | "idle" | "backfill" | "retention" | "sources" | "retrying" = "stopped";
  private recoveryPhaseSince = new Date().toISOString();
  private lastRecoveryErrorAt: string | null = null;
  private lastBackfillMs: number | null = null;
  private lastBackfillAt: string | null = null;
  private nextBackfillCheckAt = 0;
  private nextContextTotalsCheckAt = 0;
  private nextSourceRetryAt = 0;
  private projectionReader?: UsageQueryWorker;
  private lastAccountingJob?: AccountingProjectionJob;
  private compactedEventPayloads = 0;
  private reclaimedEstimateProfiles = 0;
  private compactedRevokedSources = 0;
  private compactedExposureIdentities = 0;
  private compactedRankingInputMetadata = 0;
  readonly store: UsageStore;
  readonly sources: UsageSourceCoordinator;
  readonly attribution: AttributionStore;
  readonly runtimeCapabilities: RuntimeCapabilityCollector;
  readonly contentBackfill: RuntimeContentBackfill;
  readonly conversationContent: RuntimeConversationCollector;
  readonly eventRetention: RuntimeEventRetention;
  readonly detailRetention: UsageDetailRetention;
  readonly transcriptProfiles: TranscriptProfiles;
  constructor(readonly db: Database.Database, adapters: Record<string, UsageSourceAdapter> = {},
    private readonly discoverManagedSources?: (sessionId: number, signal?: AbortSignal) => Promise<void>, tokenizers = new ModelTokenizers(), eventRetentionMs = 7 * 24 * 60 * 60 * 1000,
    detailRetentionMs = 7 * 86_400_000) {
    this.store = new UsageStore(db);
    db.exec(`CREATE TABLE IF NOT EXISTS agent_usage_harvests (
      namespace TEXT NOT NULL, session_id TEXT NOT NULL, status TEXT NOT NULL,
      error_code TEXT, attempted_at TEXT, PRIMARY KEY(namespace, session_id)
    )`);
    trackUsageQueryChanges(db,"agent_usage_harvests",["status","error_code"]);
    this.attribution = new AttributionStore(this.store, tokenizers);
    this.runtimeCapabilities = new RuntimeCapabilityCollector(this.store, this.attribution, this.namespace);
    this.transcriptProfiles = new TranscriptProfiles(db, this.namespace);
    this.conversationContent = new RuntimeConversationCollector(this.store, this.attribution, this.namespace);
    this.contentBackfill = new RuntimeContentBackfill(db, this.namespace,
      (runId, content, event, signal) => this.runtimeCapabilities.prepareTool(runId, content, event, signal), this.conversationContent, tokenizers.knownModels());
    this.sources = new UsageSourceCoordinator(this.store, adapters, 30_000, this.attribution);
    this.eventRetention = new RuntimeEventRetention(db, this.namespace, this.conversationContent, eventRetentionMs);
    this.detailRetention = new UsageDetailRetention(db, this.namespace, this.attribution.dailyRankings, detailRetentionMs);
  }
  /** Global switch for analysis pipelines. Reported-token ledger writes do not depend on it. */
  analysisEnabled(): boolean {
    return readUsageAnalysisEnabled(this.db);
  }

  /** The switch value frozen when the Run started; queued or unknown Runs follow the current switch. */
  runAnalysisEnabled(runId: number): boolean {
    const row = this.db.prepare("SELECT status, usage_analysis_enabled AS enabled FROM runs WHERE id = ?")
      .get(runId) as { status: string; enabled: number } | undefined;
    return row === undefined || row.status === "queued" ? this.analysisEnabled() : row.enabled === 1;
  }

  binding(sessionId: number): UsageBinding {
    const session = this.db.prepare("SELECT agent_id FROM sessions WHERE id = ?").get(sessionId) as { agent_id: number } | undefined;
    if (!session) throw new UsageError("usage_session_not_found");
    return this.store.bindSession(this.namespace, String(session.agent_id), String(sessionId));
  }

  epoch(sessionId: number): string {
    this.binding(sessionId);
    const row = this.db.prepare("SELECT epoch FROM agent_usage_subjects WHERE namespace = ? AND kind = 'session' AND subject_id = ?")
      .get(this.namespace, String(sessionId)) as { epoch: number };
    return `session:${sessionId}:epoch:${row.epoch}`;
  }

  recordRunUsage(runId: number, usage: Partial<TokenUsage>, observation?: RunUsageObservation): void {
    const run = this.db.prepare(`SELECT r.session_id, r.started_at, COALESCE(r.provider, a.provider) AS provider,
      context.usage_epoch_id FROM runs r JOIN sessions s ON s.id = r.session_id
      JOIN agents a ON a.id = s.agent_id LEFT JOIN execution_contexts context ON context.id = r.execution_context_id WHERE r.id = ?`)
      .get(runId) as { session_id: number; started_at: string | null; provider: string; usage_epoch_id: string | null } | undefined;
    if (!run) throw new UsageError("usage_run_not_found");
    this.producers.add(run.session_id);
    const binding = this.binding(run.session_id);
    const epoch = run.usage_epoch_id ?? this.epoch(run.session_id);
    const sourceId = observation?.sourceId ?? "runtime";
    const previous = this.db.prepare(`SELECT MAX(revision) AS revision FROM agent_usage_ledger
      WHERE namespace = ? AND source_id = ? AND session_id = ? AND epoch_id = ? AND coverage_id = ?`)
      .get(this.namespace, sourceId, binding.sessionId, epoch, `run:${runId}`) as { revision: number | null };
    const revision = (previous.revision ?? 0) + 1;
    this.store.observe(binding, {
      eventId: `${runId}:${revision}`, sourceId, sourceVersion: "1", scope: "turn", semantics: "unknown",
      coverageId: `run:${runId}`, invocationId: null, occurredAt: run.started_at, finality: "interim",
      revision, measurement: "reported", normalizationProfile: null, metrics: runtimeMetrics(usage),
      ...observation,
      executionId: String(runId), providerEpochId: epoch, runtimeKind: run.provider
    });
  }

  /** Sums already-captured per-request usage for a Run whose turn terminated before reporting final tokens. */
  capturedRunUsage(sessionId: number, runId: number): CapturedRunUsage | undefined {
    return inspectCapturedRunUsage(this.db, this.namespace, sessionId, runId);
  }

  importLegacy(sessionId?: number): void {
    const params = sessionId === undefined ? [] : [sessionId];
    const rows = this.db.prepare(`SELECT s.id, s.input_tokens, s.output_tokens, s.total_tokens,
      s.cached_read_tokens, s.cached_write_tokens, s.thought_tokens, a.provider
      FROM sessions s JOIN agents a ON a.id = s.agent_id
      WHERE ${sessionId === undefined ? "" : "s.id = ? AND "}(s.input_tokens IS NOT NULL OR s.output_tokens IS NOT NULL OR s.total_tokens IS NOT NULL
        OR s.cached_read_tokens IS NOT NULL OR s.cached_write_tokens IS NOT NULL OR s.thought_tokens IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM agent_usage_events e WHERE e.namespace=?
          AND e.source_id='legacy_session_snapshot' AND e.event_id='session:' || s.id)`)
      .all(...params, this.namespace) as Array<{ id: number; provider: string } & LegacyMetrics>;
    for (const row of rows) {
      try {
        this.store.observe(this.binding(row.id), {
          eventId: `session:${row.id}`, sourceId: "legacy_session_snapshot", sourceVersion: "1",
          scope: "provider_session", semantics: "unknown", coverageId: `legacy:${row.id}`,
          invocationId: null, executionId: null, providerEpochId: "legacy", occurredAt: null, finality: "unknown",
          revision: 1, measurement: "reported", normalizationProfile: null, runtimeKind: row.provider,
          metrics: legacyMetrics(row)
        });
      } catch (error) {
        if (!(error instanceof UsageError) || !["usage_subject_deleted","usage_details_expired"].includes(error.code)) throw error;
      }
    }
    const runs = this.db.prepare(`SELECT r.id, r.session_id, r.started_at, r.input_tokens, r.output_tokens, r.total_tokens,
      r.cached_read_tokens, r.cached_write_tokens, r.thought_tokens, COALESCE(r.provider, a.provider) AS provider FROM runs r
      JOIN sessions s ON s.id = r.session_id JOIN agents a ON a.id = s.agent_id
      WHERE ${sessionId === undefined ? "" : "r.session_id = ? AND "}(r.input_tokens IS NOT NULL OR r.output_tokens IS NOT NULL OR r.total_tokens IS NOT NULL
        OR r.cached_read_tokens IS NOT NULL OR r.cached_write_tokens IS NOT NULL OR r.thought_tokens IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM agent_usage_events e WHERE e.namespace=?
          AND e.source_id='legacy_run_snapshot' AND e.event_id='run:' || r.id)`)
      .all(...params, this.namespace) as Array<{ id: number; session_id: number; started_at: string | null; provider: string } & LegacyMetrics>;
    for (const row of runs) {
      try {
        this.store.observe(this.binding(row.session_id), {
          eventId: `run:${row.id}`, sourceId: "legacy_run_snapshot", sourceVersion: "1",
          scope: "turn", semantics: "unknown", coverageId: `legacy:run:${row.id}`,
          invocationId: null, executionId: String(row.id), providerEpochId: "legacy", occurredAt: row.started_at,
          finality: "unknown", revision: 1, measurement: "reported", normalizationProfile: null,
          runtimeKind: row.provider, metrics: legacyMetrics(row)
        });
      } catch (error) {
        if (!(error instanceof UsageError) || !["usage_subject_deleted","usage_details_expired"].includes(error.code)) throw error;
      }
    }
  }

  async prepareMaintenance(sessionId: number, operation: "reset" | "cleanup"): Promise<void> {
    this.cancelHarvests(sessionId);
    const binding = this.binding(sessionId);
    const pending = this.sources.maintenance(binding);
    if (pending && pending.operation !== operation) throw new UsageError("usage_maintenance_conflict");
    // A ready barrier already attempted collection. Its files may now be partially purged.
    if (pending?.state === "ready") return;
    const analysis = this.analysisEnabled();
    const collected = await this.sources.prepareMaintenance(binding, operation, pending?.id ?? `${this.epoch(sessionId)}:${operation}`, async signal => {
      await this.capture?.release(sessionId);
      signal.throwIfAborted();
      this.importLegacy(sessionId);
      if (analysis) await this.discover(sessionId, signal);
    }, analysis);
    if (!collected) {
      this.db.prepare(`INSERT INTO agent_usage_harvests (namespace,session_id,status,error_code,attempted_at)
        VALUES (?,?,'failed','usage_collection_failed',?) ON CONFLICT(namespace,session_id) DO UPDATE SET
        status='failed',error_code=COALESCE(agent_usage_harvests.error_code,excluded.error_code)`)
        .run(this.namespace, String(sessionId), new Date().toISOString());
      console.warn(`usage_cleanup_collection_failed sessionId=${sessionId}`);
    }
  }

  private async discover(sessionId: number, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    this.binding(sessionId);
    this.db.prepare(`INSERT INTO agent_usage_harvests (namespace, session_id, status, attempted_at)
      VALUES (?, ?, 'pending', ?) ON CONFLICT(namespace, session_id) DO UPDATE SET
      status = 'pending', error_code = NULL, attempted_at = excluded.attempted_at`)
      .run(this.namespace, String(sessionId), new Date().toISOString());
    try { await this.discoverManagedSources?.(sessionId, signal); signal.throwIfAborted(); }
    catch (error) {
      if (!signal.aborted) this.db.prepare("UPDATE agent_usage_harvests SET status = 'failed', error_code = 'usage_discovery_failed' WHERE namespace = ? AND session_id = ?")
        .run(this.namespace, String(sessionId));
      throw error;
    }
  }

  async collectSession(sessionId: number): Promise<void> {
    if (!this.analysisEnabled()) return;
    this.producers.add(sessionId);
    await this.harvestSession(sessionId);
  }

  private async harvestSession(sessionId: number): Promise<void> {
    if (!this.db.prepare("SELECT 1 FROM sessions WHERE id=? AND storage_cleaned_at IS NULL AND pending_operation IS NULL").get(sessionId)) return;
    const harvest = { sessionId, controller: new AbortController() };
    this.harvests.add(harvest);
    const { signal } = harvest.controller;
    try {
      await this.discover(sessionId, signal);
      signal.throwIfAborted();
      const sources = this.sources.listSources(this.namespace, { sessionId: String(sessionId), mappingState: "active" });
      for (const source of sources) {
        await this.sources.collect(source.id);
        signal.throwIfAborted();
      }
      this.db.prepare("UPDATE agent_usage_harvests SET status = 'completed', error_code = NULL WHERE namespace = ? AND session_id = ?")
        .run(this.namespace, String(sessionId));
    } catch (error) {
      if (signal.aborted) return;
      this.db.prepare("UPDATE agent_usage_harvests SET status = 'failed', error_code = COALESCE(error_code,'usage_collection_failed') WHERE namespace = ? AND session_id = ?")
        .run(this.namespace, String(sessionId));
      throw error;
    } finally { this.harvests.delete(harvest); }
  }

  private cancelHarvests(sessionId: number): void {
    for (const harvest of this.harvests) if (harvest.sessionId === sessionId) harvest.controller.abort();
  }

  private eligibleSessions(includeCompleted = true): Array<{ id: number }> {
    this.db.prepare(`INSERT INTO agent_usage_harvests (namespace, session_id, status)
      SELECT ?, CAST(s.id AS TEXT), 'pending' FROM sessions s JOIN agents a ON a.id = s.agent_id
      WHERE (EXISTS (SELECT 1 FROM execution_contexts c WHERE c.session_id=s.id AND c.provider IN ('codex', 'claude_code') AND c.provider_session_id IS NOT NULL) OR (a.provider IN ('codex', 'claude_code') AND s.provider_session_id IS NOT NULL))
        AND s.storage_cleaned_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM agent_usage_subjects u WHERE u.namespace = ?
          AND ((u.kind = 'session' AND u.subject_id = CAST(s.id AS TEXT))
            OR (u.kind = 'agent' AND u.subject_id = CAST(a.id AS TEXT))) AND u.state != 'active')
      ON CONFLICT(namespace, session_id) DO NOTHING`).run(this.namespace, this.namespace);
    return this.db.prepare(`SELECT s.id FROM sessions s JOIN agents a ON a.id = s.agent_id
      JOIN agent_usage_harvests h ON h.namespace = ? AND h.session_id = CAST(s.id AS TEXT)
      WHERE (EXISTS (SELECT 1 FROM execution_contexts c WHERE c.session_id=s.id AND c.provider IN ('codex', 'claude_code') AND c.provider_session_id IS NOT NULL) OR (a.provider IN ('codex', 'claude_code') AND s.provider_session_id IS NOT NULL)) AND s.storage_cleaned_at IS NULL
        AND (? OR h.status != 'completed')
        AND NOT EXISTS (SELECT 1 FROM agent_usage_subjects u WHERE u.namespace = ?
          AND ((u.kind = 'session' AND u.subject_id = CAST(s.id AS TEXT))
            OR (u.kind = 'agent' AND u.subject_id = CAST(a.id AS TEXT))) AND u.state != 'active')
      ORDER BY h.attempted_at ASC, s.id ASC`).all(this.namespace, Number(includeCompleted), this.namespace) as Array<{ id: number }>;
  }

  /** A single owned continuation performs bounded batches; readiness never waits for source I/O. */
  startRecovery(): void {
    if (!this.recoveryStopped) return;
    this.recoveryStopped = false;
    this.nextBackfillCheckAt = 0;
    this.nextContextTotalsCheckAt = 0;
    this.setRecoveryPhase("idle");
    this.recoveryController = new AbortController();
    if (this.analysisEnabled()) this.queueRecovery(true);
    this.scheduleRecovery(0);
    this.scheduleCompaction(0);
  }

  recoveryStatus() {
    return { phase: this.recoveryPhase, phaseSince: this.recoveryPhaseSince,
      pendingSources: this.recoveryQueue.length, lastErrorAt: this.lastRecoveryErrorAt,
      lastBackfillMs: this.lastBackfillMs, lastBackfillAt: this.lastBackfillAt,
      accountingProjectionPending: this.store.nextAccountingProjection() !== undefined,
      rankingInputProjectionPending: this.attribution.rankingInputProjectionPending(),
      dailyRankingProjectionPending: this.attribution.dailyRankings.pending(),
      eventPayloadCompactionPending: this.store.eventPayloadCompactionPending(),
      exposureIdentityCompactionPending: this.attribution.exposureIdentityCompactionPending(),
      rankingInputMetadataCompactionPending: this.attribution.rankingInputMetadataCompactionPending(),
      compactedEventPayloads: this.compactedEventPayloads, reclaimedEstimateProfiles: this.reclaimedEstimateProfiles,
      compactedRevokedSources: this.compactedRevokedSources, compactedExposureIdentities: this.compactedExposureIdentities,
      compactedRankingInputMetadata: this.compactedRankingInputMetadata };
  }

  private setRecoveryPhase(phase: typeof this.recoveryPhase): void {
    if (phase === this.recoveryPhase) return;
    this.recoveryPhase = phase;
    this.recoveryPhaseSince = new Date().toISOString();
  }

  private queueRecovery(initial: boolean): void {
    this.nextSourceRetryAt = performance.now() + 30_000;
    const sessions = this.eligibleSessions(initial);
    const managedIds = new Set(sessions.map(({ id }) => String(id)));
    this.recoveryQueue.push(...sessions.map(({ id }) => () => this.harvestSession(id)));
    // Registered imports without managed discovery are owned by the same continuation.
    this.recoveryQueue.push(...this.sources.recoverySources().filter((source) => !source.sessionIds.some((id) => managedIds.has(id)))
      .map((source) => async () => {
        if (this.sources.listSources(this.namespace, { id: source.id, mappingState: "active" }).length) await this.sources.collect(source.id);
      }));
  }

  private scheduleRecovery(delay: number): void {
    if (this.recoveryStopped) return;
    this.recoveryTimer = setTimeout(() => {
      this.recoveryTimer = undefined;
      this.recoveryWork = this.recoveryBatch().catch(() => {
        if (!this.recoveryStopped) {
          this.lastRecoveryErrorAt = new Date().toISOString();
          this.setRecoveryPhase("retrying");
          this.scheduleRecovery(30_000);
        }
      }).finally(() => { this.recoveryWork = undefined; });
    }, delay);
    this.recoveryTimer.unref();
  }

  private lastDailyRankingJob = 0;

  private async recoveryBatch(): Promise<void> {
    const started = performance.now();
    try {
      // Disabled analysis keeps only reported-token accounting projections for the dashboard.
      const analysis = this.analysisEnabled();
      if (!analysis) this.recoveryQueue = [];
      let contentPending = false, contextTotalsPending = false;
      if (analysis && (performance.now() >= this.nextBackfillCheckAt || performance.now() >= this.nextContextTotalsCheckAt)) {
        this.setRecoveryPhase("backfill");
        const backfillStarted = performance.now();
        try {
          if (performance.now() >= this.nextBackfillCheckAt) {
            contentPending = await this.contentBackfill.step(this.recoveryController?.signal);
            this.nextBackfillCheckAt = contentPending ? 0 : performance.now() + 5_000;
          }
          if (!this.recoveryStopped && performance.now() >= this.nextContextTotalsCheckAt) {
            contextTotalsPending = this.attribution.backfillContextTotals(20);
            this.nextContextTotalsCheckAt = contextTotalsPending ? 0 : performance.now() + 5_000;
          }
        }
        finally {
          this.lastBackfillMs = Math.round((performance.now() - backfillStarted) * 1_000) / 1_000;
          this.lastBackfillAt = new Date().toISOString();
        }
      }
      if (this.recoveryStopped) return;
      const rankingInputsPending = analysis && this.attribution.backfillRankingInputs(5);
      const dailyDiscoveryPending = analysis && this.attribution.dailyRankings.discover();
      this.setRecoveryPhase("sources");
      // Source retries have their own deadline; historical projection work may never become idle.
      if (analysis && this.recoveryQueue.length === 0 && performance.now() >= this.nextSourceRetryAt) this.queueRecovery(false);
      const deadline = performance.now() + 25;
      let admitted = 0;
      while (!this.recoveryStopped && this.recoveryQueue.length > 0 && admitted++ < 100 && performance.now() < deadline) {
        const work = this.recoveryQueue.shift()!;
        await work().catch(() => undefined);
        if (this.recoveryQueue.length === 0) this.nextSourceRetryAt = performance.now() + 30_000;
      }
      if (this.recoveryStopped) return;
      const projectionJob = this.store.nextAccountingProjection(this.lastAccountingJob);
      if (projectionJob) {
        this.lastAccountingJob = projectionJob;
        this.projectionReader ??= new UsageQueryWorker(this);
        this.setRecoveryPhase("backfill");
        const projectionStarted = performance.now();
        const batch = await this.projectionReader.read("accountingProjection",[projectionJob]);
        this.lastBackfillMs = Math.round((performance.now()-projectionStarted)*1_000)/1_000;
        this.lastBackfillAt = new Date().toISOString();
        if (this.recoveryStopped) return;
        this.store.commitAccountingProjection(batch);
      }
      if (this.recoveryStopped) return;
      const dailyJob = analysis ? this.attribution.dailyRankings.nextJob(this.lastDailyRankingJob) : undefined;
      if (dailyJob) {
        this.lastDailyRankingJob = dailyJob.id;
        this.projectionReader ??= new UsageQueryWorker(this);
        this.setRecoveryPhase("backfill");
        const batch = await this.projectionReader.read("dailyRankingProjection", [dailyJob]);
        if (this.recoveryStopped) return;
        this.attribution.dailyRankings.commit(batch);
      }
      // Yield real idle time, not just an event-loop turn. Large individual records can still
      // exceed the soft work budget; the worker keeps their tokenization off the main thread.
      if (this.recoveryQueue.length > 0 || contentPending || contextTotalsPending || rankingInputsPending || projectionJob || dailyDiscoveryPending || dailyJob) this.scheduleRecovery(Math.max(50, Math.min(1_000, (performance.now() - started) * 3)));
      else this.scheduleRecovery(analysis ? Math.max(50, this.nextSourceRetryAt - performance.now()) : 30_000);
    } finally {
      if (!this.recoveryStopped) this.setRecoveryPhase("idle");
    }
  }

  /** Cleanup has its own budget so a slow read-only accounting job cannot starve it. */
  private scheduleCompaction(delay: number): void {
    if (this.recoveryStopped) return;
    this.compactionTimer = setTimeout(() => {
      this.compactionTimer = undefined;
      if (this.recoveryStopped) return;
      const started = performance.now();
      try {
        const retentionPending = this.eventRetention.step() !== "idle";
        const detailPending = this.detailRetention.step() !== "idle";
        this.compactedEventPayloads += this.store.compactEventPayloads(100);
        this.compactedExposureIdentities += this.attribution.compactExposureIdentities(250);
        this.compactedRankingInputMetadata += this.attribution.compactRankingInputMetadata(250);
        this.reclaimedEstimateProfiles += this.attribution.cleanupUnusedEstimates(100);
        this.compactedRevokedSources += this.sources.compactRevokedSources(100);
        const pending = retentionPending || detailPending || this.store.eventPayloadCompactionPending() || this.attribution.exposureIdentityCompactionPending()
          || this.attribution.rankingInputMetadataCompactionPending();
        this.scheduleCompaction(pending ? Math.max(50,Math.min(1_000,(performance.now()-started)*3)) : 30_000);
      } catch {
        this.lastRecoveryErrorAt = new Date().toISOString();
        this.scheduleCompaction(30_000);
      }
    },delay);
    this.compactionTimer.unref();
  }

  async stopRecovery(): Promise<void> {
    this.recoveryStopped = true;
    this.setRecoveryPhase("stopped");
    this.recoveryController?.abort();
    if (this.recoveryTimer) clearTimeout(this.recoveryTimer);
    if (this.compactionTimer) clearTimeout(this.compactionTimer);
    this.recoveryTimer = undefined;
    this.compactionTimer = undefined;
    this.recoveryQueue = [];
    this.sources.cancelCollections();
    const reader = this.projectionReader; this.projectionReader = undefined;
    await reader?.close();
    await this.recoveryWork;
  }

  async harvestFinalSessions(): Promise<void> {
    if (!this.analysisEnabled()) return;
    const eligible = new Set(this.eligibleSessions().map(({ id }) => id));
    const sessions = [...this.producers].filter((id) => eligible.has(id));
    // Persist the finite producer barrier before starting any awaited final collection.
    for (const id of sessions) this.db.prepare(
      "UPDATE agent_usage_harvests SET status = 'pending', error_code = NULL WHERE namespace = ? AND session_id = ?"
    ).run(this.namespace, String(id));
    for (const id of sessions) await this.harvestSession(id).catch(() => undefined);
  }

  private collectionFailureQuery(filter: UsageFilter) {
    return {
      from: `FROM agent_usage_harvests h JOIN sessions s ON CAST(s.id AS TEXT) = h.session_id
        JOIN agents a ON a.id = s.agent_id WHERE h.namespace = ? AND h.status != 'completed'
        AND (? IS NULL OR h.session_id = ?)
        AND (? IS NULL OR CAST(s.agent_id AS TEXT) = ?) AND (? IS NULL OR a.provider = ?)`,
      parameters: [this.namespace, filter.sessionId ?? null, filter.sessionId ?? null, filter.agentId ?? null,
        filter.agentId ?? null, filter.runtimeKind ?? null, filter.runtimeKind ?? null]
    };
  }

  collectionFailures(filter: UsageFilter = {}): CollectionFailure[] {
    const query = this.collectionFailureQuery(filter);
    const rows = this.db.prepare(`SELECT h.session_id AS sessionId, h.status, h.error_code AS errorCode,
      s.storage_cleaned_at IS NULL AS retryable ${query.from} ORDER BY s.id`)
      .all(...query.parameters) as Array<Omit<CollectionFailure, "retryable"> & { retryable: number }>;
    return rows.map(row => ({ ...row, retryable: Boolean(row.retryable) }));
  }

  collectionFailureCount(filter: UsageFilter = {}, retryableOnly = false): number {
    const query = this.collectionFailureQuery(filter);
    return (this.db.prepare(`SELECT COUNT(*) AS total ${query.from} ${retryableOnly ? "AND s.storage_cleaned_at IS NULL" : ""}`)
      .get(...query.parameters) as { total: number }).total;
  }

  collectionFailurePage(filter: UsageFilter, pagination: Pick<PaginationQuery, "page" | "pageSize">) {
    const query = this.collectionFailureQuery(filter);
    const rows = this.db.prepare(`SELECT h.session_id AS sessionId, h.status, h.error_code AS errorCode,
      s.storage_cleaned_at IS NULL AS retryable ${query.from} ORDER BY s.id LIMIT ? OFFSET ?`)
      .all(...query.parameters, pagination.pageSize, (pagination.page - 1) * pagination.pageSize) as Array<Omit<CollectionFailure, "retryable"> & { retryable: number }>;
    return pageResult(rows.map(row => ({ ...row, retryable: Boolean(row.retryable) })), this.collectionFailureCount(filter), pagination);
  }

  finishMaintenance(sessionId: number): void {
    this.db.transaction(() => {
      const binding = this.binding(sessionId);
      const cleanup = this.sources.maintenance(binding)?.operation === "cleanup";
      this.sources.finishMaintenance(binding);
      this.db.prepare(`UPDATE agent_usage_harvests SET status = 'completed', error_code = NULL
        WHERE namespace = ? AND session_id = ? AND (? = 0 OR status != 'failed')`)
        .run(this.namespace, String(sessionId), Number(cleanup));
    })();
    this.producers.delete(sessionId);
    this.observer?.revokeSession(sessionId);
  }
  deleteSession(sessionId: number): void {
    this.cancelHarvests(sessionId);
    this.producers.delete(sessionId);
    this.capture?.deleteSession(sessionId);
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM agent_usage_harvests WHERE namespace = ? AND session_id = ?").run(this.namespace, String(sessionId));
      this.runtimeCapabilities.deleteSession(this.namespace, String(sessionId));
      this.contentBackfill.deleteSession(String(sessionId));
      this.conversationContent.deleteSession(String(sessionId));
      this.db.prepare("DELETE FROM agent_usage_context_profiles WHERE namespace=? AND session_id=?").run(this.namespace, String(sessionId));
      this.sources.revokeSubject(this.namespace, String(sessionId));
      this.attribution.dailyRankings.deleteSession(this.namespace, String(sessionId));
    })();
    this.observer?.revokeSession(sessionId);
  }
}

const runtimeMetrics = (usage: Partial<TokenUsage>): Partial<UsageMetrics> => ({
  inputTotalTokens: usage.inputTokens ?? null, outputTotalTokens: usage.outputTokens ?? null,
  cacheReadTokens: usage.cachedReadTokens ?? null, cacheWriteTokens: usage.cachedWriteTokens ?? null,
  reasoningOutputTokens: usage.thoughtTokens ?? null, totalTokens: usage.totalTokens ?? null
});
type LegacyMetrics = { input_tokens: number | null; output_tokens: number | null; total_tokens: number | null;
  cached_read_tokens: number | null; cached_write_tokens: number | null; thought_tokens: number | null };
const legacyMetrics = (row: LegacyMetrics): Partial<UsageMetrics> => runtimeMetrics({
  inputTokens: row.input_tokens, outputTokens: row.output_tokens, totalTokens: row.total_tokens,
  cachedReadTokens: row.cached_read_tokens, cachedWriteTokens: row.cached_write_tokens, thoughtTokens: row.thought_tokens
});
