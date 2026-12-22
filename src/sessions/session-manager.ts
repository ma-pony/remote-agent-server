import type { PaginationQuery } from "../pagination.js";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import type Database from "better-sqlite3";
import { HostUsageCollector } from "../agent-usage/host-collector.js";

import type { AgentManager } from "../agents/agent-manager.js";
import { insertedId } from "../db.js";
import type { Agent, ExecutionContext, Page, Provider, Session, SessionListItem, SessionStatus } from "../domain.js";
import { McpManager } from "../mcp/mcp-manager.js";
import { SecretStore } from "../mcp/secret-store.js";
import type { SessionMcpStatus } from "../mcp/mcp-types.js";
import {
  SystemProjectEnvironmentCommands,
  type ProjectEnvironmentCommands
} from "../project-environments/project-environment-commands.js";
import { ProjectEnvironmentStore } from "../project-environments/project-environment-store.js";
import type { AgentRuntime, RuntimeSessionInput } from "../runtime/agent-runtime.js";
import {
  SystemProviderSessionCleaner,
  type ProviderSessionCleaner
} from "../runtime/provider-session-cleaner.js";
import { executionContextStorageKey } from "../runtime/execution-context-storage.js";
import { WorkspaceCreateError, type WorkspaceManager } from "../workspaces/workspace-manager.js";
import { completeSessionMaintenance, type SessionMaintenanceOperation } from "./session-maintenance.js";

type SessionRow = {
  id: number;
  agent_id: number;
  title: string;
  status: SessionStatus;
  provider_session_id: string | null;
  storage_cleaned_at: string | null;
  workspace_path: string;
  project_environment_revision_id: number | null;
  instructions_snapshot: string;
  created_at: string;
  updated_at: string;
};

type SessionListRow = SessionRow & {
  agent_name: string;
  agent_provider: Provider;
  project_environment_name: string | null;
  integration_endpoint_id: number | null;
  integration_endpoint_name: string | null;
  integration_endpoint_slug: string | null;
  integration_conversation_key: string | null;
  integration_latest_request_id: string | null;
};

const toSession = (row: SessionRow): Session => ({
  id: row.id,
  agentId: row.agent_id,
  title: row.title,
  status: row.status,
  providerSessionId: row.provider_session_id,
  storageCleanedAt: row.storage_cleaned_at,
  workspacePath: row.workspace_path,
  projectEnvironmentRevisionId: row.project_environment_revision_id,
  instructionsSnapshot: row.instructions_snapshot,
  createdAt: row.created_at,
  updatedAt: row.updated_at
});

const toSessionListItem = (row: SessionListRow): SessionListItem => ({
  ...toSession(row),
  agentName: row.agent_name,
  agentProvider: row.agent_provider,
  projectEnvironmentName: row.project_environment_name,
  integration: row.integration_endpoint_id === null ? null : {
    endpointId: row.integration_endpoint_id,
    endpointName: row.integration_endpoint_name!,
    endpointSlug: row.integration_endpoint_slug!,
    conversationKey: row.integration_conversation_key,
    latestRequestId: row.integration_latest_request_id
  }
});

export type CreateSessionInput = {
  agentId: number;
  title: string;
  mcpParameters: Record<string, string | null>;
};
export type SessionWithMcpStatus = Session & SessionMcpStatus;
export type SessionMcpSummary = { mcpParametersValid: boolean; missingMcpParameterCount: number };
export type SessionListItemWithMcpStatus = SessionListItem & SessionMcpSummary;
export type SessionRuntimeContext = { agent: Agent; session: Session; executionContext: ExecutionContext };
export type ListSessionsInput = {
  page: number;
  pageSize: number;
  query?: string;
  agentId?: number;
  status?: SessionStatus;
  storage?: "active";
};

export class SessionManagerError extends Error {
  constructor(
    readonly code: "agent_not_found" | "agent_disabled" | "project_environment_unavailable" | "session_not_found" | "session_busy" | "session_storage_cleaned" | "session_create_failed" | "runtime_reset_failed" | "session_delete_failed" | "session_cleanup_failed" | "usage_collection_pending",
    options?: ErrorOptions
  ) {
    super(code, options);
  }
}

export type SessionManagerDependencies = {
  db: Database.Database;
  dataDir: string;
  agentManager: AgentManager;
  runtime: AgentRuntime;
  workspaceManager: WorkspaceManager;
  projectEnvironmentStore?: ProjectEnvironmentStore;
  projectEnvironmentRevisionCleaner?: { cleanupOldRevisions(environmentId: number): Promise<void> };
  projectEnvironmentCommands?: ProjectEnvironmentCommands;
  projectPrepareTimeoutMs?: number;
  mcpManager?: McpManager;
  providerSessionCleaner?: ProviderSessionCleaner;
  usageCollector?: HostUsageCollector;
};

const ENVIRONMENT_PREPARED_MARKER = ".project-environment-prepared-v1";
const ENVIRONMENT_SNAPSHOT_MARKER = ".project-environment-snapshot-v2";
const DEFAULT_PROJECT_PREPARE_TIMEOUT_MS = 30 * 60 * 1000;

const cleanupIncompleteSession = async (db: Database.Database, workspaceManager: WorkspaceManager, id: number): Promise<void> => {
  try {
    await workspaceManager.deleteSession(id);
  } catch (_error) {
    // Keep the non-runnable record so the next recovery can retry workspace removal.
    return;
  }
  db.prepare("DELETE FROM sessions WHERE id = ? AND workspace_path LIKE 'pending:%'").run(id);
};

/** Removes Session creations interrupted before their Workspace became ready. */
export const recoverIncompleteSessions = async (
  db: Database.Database,
  workspaceManager: WorkspaceManager
): Promise<void> => {
  const incomplete = db.prepare(
    "SELECT id FROM sessions WHERE workspace_path LIKE 'pending:%' ORDER BY id"
  ).all() as Array<{ id: number }>;
  for (const { id } of incomplete) {
    await cleanupIncompleteSession(db, workspaceManager, id);
  }
};

/**
 * Persists Session records and coordinates their workspace and runtime lifecycle.
 */
export class SessionManager {
  readonly usageCollector: HostUsageCollector;
  private readonly db: Database.Database;
  private readonly maintenanceInProgress = new Set<number>();
  private readonly dataDir: string;
  private readonly agentManager: AgentManager;
  private readonly runtime: AgentRuntime;
  private readonly workspaceManager: WorkspaceManager;
  private readonly projectEnvironmentStore: ProjectEnvironmentStore;
  private readonly projectEnvironmentRevisionCleaner:
    | { cleanupOldRevisions(environmentId: number): Promise<void> }
    | undefined;
  private readonly projectEnvironmentCommands: ProjectEnvironmentCommands;
  private readonly projectPrepareTimeoutMs: number;
  private readonly mcpManager: McpManager;
  private readonly providerSessionCleaner: ProviderSessionCleaner;

  constructor({
    db,
    dataDir,
    agentManager,
    runtime,
    workspaceManager,
    projectEnvironmentStore,
    projectEnvironmentRevisionCleaner,
    projectEnvironmentCommands,
    projectPrepareTimeoutMs,
    mcpManager,
    providerSessionCleaner,
    usageCollector
  }: SessionManagerDependencies) {
    this.db = db;
    this.dataDir = dataDir;
    this.agentManager = agentManager;
    this.runtime = runtime;
    this.workspaceManager = workspaceManager;
    this.projectEnvironmentStore = projectEnvironmentStore ?? new ProjectEnvironmentStore({ db });
    this.projectEnvironmentRevisionCleaner = projectEnvironmentRevisionCleaner;
    this.projectEnvironmentCommands = projectEnvironmentCommands ?? new SystemProjectEnvironmentCommands();
    this.projectPrepareTimeoutMs = projectPrepareTimeoutMs ?? DEFAULT_PROJECT_PREPARE_TIMEOUT_MS;
    this.mcpManager = mcpManager ?? new McpManager({ db, secrets: SecretStore.open({ dataDir }) });
    this.providerSessionCleaner = providerSessionCleaner ?? new SystemProviderSessionCleaner(dataDir);
    this.usageCollector = usageCollector ?? new HostUsageCollector(db);
    this.usageCollector.importLegacy();
    // Legacy native homes predate context epochs. Freeze the current Session
    // epoch once so later reset/maintenance cannot relabel their retained logs.
    const legacyContexts = this.db.prepare(`SELECT id, session_id FROM execution_contexts
      WHERE legacy_storage_session_id IS NOT NULL AND usage_epoch_id IS NULL`).all() as Array<{ id: number; session_id: number }>;
    for (const context of legacyContexts) {
      const epoch = this.usageCollector.epoch(context.session_id);
      this.db.prepare("UPDATE execution_contexts SET usage_epoch_id = ? WHERE id = ? AND usage_epoch_id IS NULL")
        .run(epoch, context.id);
    }
  }

  /**
   * Creates the workspace before storing the Session record.
   */
  async create(input: CreateSessionInput): Promise<SessionWithMcpStatus> {
    const agent = this.agentManager.get(input.agentId);
    if (agent === undefined) throw new SessionManagerError("agent_not_found");
    if (!agent.enabled) throw new SessionManagerError("agent_disabled");
    if (agent.projectEnvironmentId === null) throw new SessionManagerError("project_environment_unavailable");
    const revision = this.projectEnvironmentStore.getCurrentRevision(agent.projectEnvironmentId);
    if (revision?.status !== "ready" || revision.workspacePath === null) {
      throw new SessionManagerError("project_environment_unavailable");
    }
    const mcpValues = this.mcpManager.normalizeSessionValues(agent.id, input.mcpParameters, true);

    const createdAt = new Date().toISOString();
    const id = insertedId(this.db.prepare(
      "INSERT INTO sessions (agent_id, title, status, provider_session_id, workspace_path, project_environment_revision_id, instructions_snapshot, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
    ).run(
      agent.id,
      input.title,
      "running",
      null,
      `pending:${randomUUID()}`,
      revision.id,
      agent.instructions,
      createdAt,
      createdAt
    ));
    let workspace;
    try {
      workspace = await this.workspaceManager.createSession(id, revision.workspacePath);
    } catch (error) {
      await cleanupIncompleteSession(this.db, this.workspaceManager, id);
      await this.cleanupEnvironmentRevisions(revision.projectEnvironmentId);
      if (error instanceof WorkspaceCreateError) throw error;
      throw new WorkspaceCreateError();
    }

    try {
      await mkdir(workspace.runtimePath, { recursive: true });
      await writeFile(join(workspace.runtimePath, ENVIRONMENT_SNAPSHOT_MARKER), "ready\n", "utf8");
    } catch (_error) {
      await cleanupIncompleteSession(this.db, this.workspaceManager, id);
      await this.cleanupEnvironmentRevisions(revision.projectEnvironmentId);
      throw new WorkspaceCreateError();
    }

    try {
      this.inImmediateTransaction(() => {
        const updated = this.db.prepare("UPDATE sessions SET workspace_path = ?, status = 'idle', updated_at = ? WHERE id = ? AND status = 'running'")
          .run(workspace.workspacePath, new Date().toISOString(), id);
        if (updated.changes !== 1) throw new Error("session_create_claim_lost");
        this.mcpManager.insertSessionValuesInTransaction(id, mcpValues);
      });
    } catch (_error) {
      await cleanupIncompleteSession(this.db, this.workspaceManager, id);
      await this.cleanupEnvironmentRevisions(revision.projectEnvironmentId);
      throw new SessionManagerError("session_create_failed");
    }

    await this.cleanupEnvironmentRevisions(revision.projectEnvironmentId);

    return this.withMcpStatus({
      id,
      agentId: agent.id,
      title: input.title,
      status: "idle",
      providerSessionId: null,
      storageCleanedAt: null,
      workspacePath: workspace.workspacePath,
      projectEnvironmentRevisionId: revision.id,
      instructionsSnapshot: agent.instructions,
      createdAt,
      updatedAt: createdAt
    });
  }

  /** Lists one page of persisted Sessions with the newest first. */
  list(input: ListSessionsInput): Page<SessionListItemWithMcpStatus> {
    const joins = `
      FROM sessions session
      JOIN agents agent ON agent.id = session.agent_id
      LEFT JOIN project_environment_revisions revision
        ON revision.id = session.project_environment_revision_id
      LEFT JOIN project_environments environment
        ON environment.id = revision.project_environment_id
      LEFT JOIN integration_conversations conversation ON conversation.id = (
        SELECT recent_conversation.id FROM integration_conversations recent_conversation
        WHERE recent_conversation.session_id = session.id
        ORDER BY recent_conversation.created_at DESC, recent_conversation.id DESC
        LIMIT 1
      )
      LEFT JOIN integration_tasks latest_task ON latest_task.id = (
        SELECT recent_task.id FROM integration_tasks recent_task
        WHERE recent_task.session_id = session.id
        ORDER BY recent_task.created_at DESC, recent_task.id DESC
        LIMIT 1
      )
      LEFT JOIN integration_endpoints endpoint
        ON endpoint.id = COALESCE(latest_task.endpoint_id, conversation.endpoint_id)
    `;
    const clauses: string[] = [];
    if (input.storage === "active") clauses.push("session.storage_cleaned_at IS NULL");
    const parameters: Array<string | number> = [];
    if (input.agentId !== undefined) {
      clauses.push("session.agent_id = ?");
      parameters.push(input.agentId);
    }
    if (input.status !== undefined) {
      clauses.push("session.status = ?");
      parameters.push(input.status);
    }
    const query = input.query?.trim().toLowerCase();
    if (query !== undefined && query !== "") {
      clauses.push(`
        LOWER(
          session.title || ' ' || CAST(session.id AS TEXT) || ' ' || agent.name || ' ' || agent.provider || ' ' ||
          COALESCE(environment.name, '') || ' ' || COALESCE(endpoint.name, '') || ' ' || COALESCE(endpoint.slug, '') || ' ' ||
          COALESCE(conversation.conversation_key, '') || ' ' || COALESCE(latest_task.request_id, '')
        ) LIKE ?
      `);
      parameters.push(`%${query}%`);
    }
    const where = clauses.length === 0 ? "" : `WHERE ${clauses.join(" AND ")}`;
    const total = (this.db.prepare(`SELECT COUNT(*) AS count ${joins} ${where}`).get(...parameters) as { count: number }).count;
    const rows = this.db.prepare(`
      SELECT session.*,
        agent.name AS agent_name,
        agent.provider AS agent_provider,
        environment.name AS project_environment_name,
        endpoint.id AS integration_endpoint_id,
        endpoint.name AS integration_endpoint_name,
        endpoint.slug AS integration_endpoint_slug,
        conversation.conversation_key AS integration_conversation_key,
        latest_task.request_id AS integration_latest_request_id
      ${joins}
      ${where}
      ORDER BY session.created_at DESC, session.id DESC
      LIMIT ? OFFSET ?
    `).all(...parameters, input.pageSize, (input.page - 1) * input.pageSize) as SessionListRow[];
    const sessions = rows.map(toSessionListItem);
    const statuses = this.mcpManager.getSessionsStatusSummary(sessions.map(({ id, agentId }) => ({ id, agentId })));
    return {
      items: sessions.map((session) => ({ ...session, ...statuses.get(session.id)! })),
      page: input.page,
      pageSize: input.pageSize,
      total,
      totalPages: Math.ceil(total / input.pageSize)
    };
  }

  /**
   * Looks up a Session by its identifier.
   */
  get(id: number): SessionWithMcpStatus | undefined {
    const row = this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as SessionRow | undefined;
    return row === undefined ? undefined : this.withMcpStatus(toSession(row));
  }

  getSummary(id: number): (Session & SessionMcpSummary) | undefined {
    const row = this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as SessionRow | undefined;
    if (row === undefined) return undefined;
    return { ...toSession(row), ...this.mcpManager.getSessionsStatusSummary([{ id, agentId: row.agent_id }]).get(id)! };
  }

  parameterPage(id: number, pagination: PaginationQuery) {
    return this.mcpManager.getSessionParametersPage(id, pagination);
  }

  /** Replaces all MCP values after a caller claims a Session in its own transaction. */
  replaceMcpParametersInTransaction(id: number, values: Record<string, string | null>): void {
    if (!this.db.inTransaction) throw new Error("session_mcp_transaction_required");
    const row = this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as SessionRow | undefined;
    if (row === undefined) throw new SessionManagerError("session_not_found");
    if (row.storage_cleaned_at !== null) throw new SessionManagerError("session_storage_cleaned");
    if (row.status !== "running") throw new SessionManagerError("session_busy");

    const normalized = this.mcpManager.normalizeSessionValues(row.agent_id, values, true);
    this.db.prepare("DELETE FROM session_mcp_parameter_values WHERE session_id = ?").run(id);
    this.mcpManager.insertSessionValuesInTransaction(id, normalized);
  }

  /** Updates only the supplied MCP parameter values while the Session is idle. */
  updateMcpParameters(id: number, values: Record<string, string | null>, includeParameters = true): SessionWithMcpStatus | (Session & SessionMcpSummary) {
    return this.inImmediateTransaction(() => {
      const row = this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as SessionRow | undefined;
      if (row === undefined) throw new SessionManagerError("session_not_found");
      if (row.storage_cleaned_at !== null) throw new SessionManagerError("session_storage_cleaned");
      const active = this.db.prepare(
        "SELECT 1 FROM runs WHERE session_id = ? AND status IN ('queued', 'running') LIMIT 1"
      ).get(id);
      if (row.status !== "idle" || active !== undefined) throw new SessionManagerError("session_busy");
      const normalized = this.mcpManager.normalizeSessionValues(row.agent_id, values, false);
      this.mcpManager.applySessionValuePatchInTransaction(id, normalized);
      return includeParameters ? this.withMcpStatus(toSession(row)) : this.getSummary(id)!;
    });
  }

  /** Repairs ignored generated files once when an older Session is first reused. */
  async ensureWorkspacePrepared(id: number, signal = new AbortController().signal): Promise<void> {
    const session = this.get(id);
    if (session === undefined) throw new SessionManagerError("session_not_found");
    if (session.projectEnvironmentRevisionId === null) return;
    const runtimePath = join(dirname(session.workspacePath), "runtime");
    for (const marker of [ENVIRONMENT_SNAPSHOT_MARKER, ENVIRONMENT_PREPARED_MARKER]) {
      try {
        if (await readFile(join(runtimePath, marker), "utf8") === "ready\n") return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    if (await this.prepareWorkspaceRevision(session.workspacePath, session.projectEnvironmentRevisionId, signal)) {
      await writeFile(join(runtimePath, ENVIRONMENT_PREPARED_MARKER), "ready\n", "utf8");
    }
  }

  /** Lists idle Sessions whose last activity is older than one exact cutoff. */
  listExpiredIds(cutoff: string): number[] {
    const rows = this.db.prepare(`
      SELECT id FROM sessions
      WHERE storage_cleaned_at IS NULL
        AND ((status = 'idle' AND pending_operation IS NULL AND updated_at < ?)
          OR (status = 'running' AND pending_operation = 'cleanup'))
        AND NOT EXISTS (
          SELECT 1 FROM runs
          WHERE session_id = sessions.id AND status IN ('queued', 'running')
        )
      ORDER BY updated_at ASC, id ASC
    `).all(cutoff) as Array<{ id: number }>;
    return rows.map(({ id }) => id);
  }

  /**
   * Loads the persisted Session and its Agent for one Runtime turn.
   */
  getRuntimeContext(id: number, executionContextId?: number | null): SessionRuntimeContext {
    const session = this.get(id);
    if (session === undefined) throw new SessionManagerError("session_not_found");
    if (session.storageCleanedAt !== null) throw new SessionManagerError("session_storage_cleaned");
    const agent = this.agentManager.get(session.agentId);
    if (agent === undefined) throw new SessionManagerError("agent_not_found");
    if (!agent.enabled) throw new SessionManagerError("agent_disabled");
    const row = executionContextId === undefined || executionContextId === null
      ? this.db.prepare(`SELECT id, session_id, provider, provider_session_id, legacy_storage_session_id, handoff, created_at, retired_at
        FROM execution_contexts WHERE session_id = ? ORDER BY id DESC LIMIT 1`).get(id)
      : this.db.prepare(`SELECT id, session_id, provider, provider_session_id, legacy_storage_session_id, handoff, created_at, retired_at
        FROM execution_contexts WHERE id = ? AND session_id = ?`).get(executionContextId, id);
    if (row === undefined) throw new SessionManagerError("session_not_found");
    const context = row as { id: number; session_id: number; provider: Provider; provider_session_id: string | null; legacy_storage_session_id: number | null;
      handoff: string | null; created_at: string; retired_at: string | null };
    return { agent, session, executionContext: {
      id: context.id, sessionId: context.session_id, provider: context.provider,
      providerSessionId: context.provider_session_id, legacyStorageSessionId: context.legacy_storage_session_id, handoff: context.handoff,
      createdAt: context.created_at, retiredAt: context.retired_at
    } };
  }

  /**
   * Creates a new accounting/context epoch for one already-running Run, then
   * discards only the retired Provider state. If discard fails the old epoch
   * remains retired, so a later Run cannot resume a partially discarded context.
   */
  async resetProviderContextForRun(runId: number): Promise<number> {
    const row = this.db.prepare(`SELECT run.id AS run_id, run.session_id, run.execution_context_id,
      session.workspace_path, session.instructions_snapshot, agent.id AS agent_id,
      context.provider, context.provider_session_id, context.legacy_storage_session_id
      FROM runs run
      JOIN sessions session ON session.id = run.session_id
      JOIN agents agent ON agent.id = session.agent_id
      JOIN execution_contexts context ON context.id = run.execution_context_id
      WHERE run.id = ? AND run.status = 'running' AND context.retired_at IS NULL`).get(runId) as {
        run_id: number; session_id: number; execution_context_id: number; workspace_path: string; instructions_snapshot: string;
        agent_id: number; provider: Provider; provider_session_id: string | null; legacy_storage_session_id: number | null;
      } | undefined;
    if (row === undefined) throw new SessionManagerError("session_busy");
    // A queued Run can outlive an Agent being disabled. Validate the live
    // Session/Agent before retiring its Provider context or touching Runtime.
    this.getRuntimeContext(row.session_id, row.execution_context_id);
    const resetInput: RuntimeSessionInput = {
      sessionId: row.session_id,
      executionContextId: row.execution_context_id,
      storageKey: row.legacy_storage_session_id === null ? executionContextStorageKey(row.execution_context_id) : String(row.legacy_storage_session_id),
      agentId: row.agent_id,
      provider: row.provider,
      workspacePath: row.workspace_path,
      browserProfilePath: join(dirname(row.workspace_path), "browser"),
      providerSessionId: row.provider_session_id,
      instructions: row.instructions_snapshot,
      memory: readFileSync(join(this.dataDir, "agents", String(row.agent_id), "MEMORY.md"), "utf8"),
      mcpServers: []
    };
    const nextContextId = this.inImmediateTransaction(() => {
      const current = this.db.prepare(`SELECT execution_context_id FROM runs WHERE id = ? AND status = 'running'`).get(runId) as { execution_context_id: number | null } | undefined;
      if (current?.execution_context_id !== row.execution_context_id) throw new SessionManagerError("session_busy");
      const retired = this.db.prepare("UPDATE execution_contexts SET retired_at = ? WHERE id = ? AND retired_at IS NULL")
        .run(new Date().toISOString(), row.execution_context_id);
      if (retired.changes !== 1) throw new SessionManagerError("session_busy");
      const contextId = insertedId(this.db.prepare(`INSERT INTO execution_contexts (session_id, provider, created_at) VALUES (?, ?, ?)`)
        .run(row.session_id, row.provider, new Date().toISOString()));
      this.db.prepare("UPDATE runs SET execution_context_id = ? WHERE id = ? AND status = 'running'").run(contextId, runId);
      this.db.prepare("UPDATE sessions SET provider_session_id = NULL, updated_at = ? WHERE id = ?")
        .run(new Date().toISOString(), row.session_id);
      return contextId;
    });
    try {
      await this.runtime.reset(resetInput);
      return nextContextId;
    } catch (error) {
      throw new SessionManagerError("runtime_reset_failed", { cause: error });
    }
  }

  saveExecutionContextProviderSessionId(contextId: number, providerSessionId: string | null): void {
    this.inImmediateTransaction(() => {
      this.db.prepare("UPDATE execution_contexts SET provider_session_id = ? WHERE id = ?").run(providerSessionId, contextId);
      // Retained only as a legacy compatibility projection; native identity ownership is the context row above.
      this.db.prepare(`UPDATE sessions SET provider_session_id = ?, updated_at = ?
        WHERE id = (SELECT session_id FROM execution_contexts WHERE id = ?)
          AND EXISTS (SELECT 1 FROM execution_contexts WHERE id = ? AND retired_at IS NULL)`)
        .run(providerSessionId, new Date().toISOString(), contextId, contextId);
    });
  }

  /** Returns a pending handoff without destroying its audit record. */
  pendingExecutionContextHandoff(contextId: number): string | null {
    const row = this.db.prepare(`SELECT handoff FROM execution_contexts
      WHERE id = ? AND handoff IS NOT NULL AND handoff_delivered_run_id IS NULL`).get(contextId) as { handoff: string } | undefined;
    return row?.handoff ?? null;
  }

  /** Records delivery only after the runtime has accepted the Turn. */
  markExecutionContextHandoffDelivered(contextId: number, runId: number): void {
    return this.inImmediateTransaction(() => {
      this.db.prepare(`UPDATE execution_contexts SET handoff_delivered_run_id = ?
        WHERE id = ? AND handoff IS NOT NULL AND handoff_delivered_run_id IS NULL`).run(runId, contextId);
    });
  }

  /**
   * Resets the Provider's persisted runtime state, then clears the recorded ID.
   */
  async resetProviderSession(id: number, includeParameters = true): Promise<Session> {
    return this.withMaintenance(id, async () => {
      const session = this.getSummary(id);
      if (session === undefined) throw new SessionManagerError("session_not_found");
      if (session.storageCleanedAt !== null) throw new SessionManagerError("session_storage_cleaned");
      const agent = this.agentManager.get(session.agentId);
      if (agent === undefined) throw new SessionManagerError("agent_not_found");
      const context = this.db.prepare(`
        SELECT id, provider, provider_session_id, legacy_storage_session_id, retired_at FROM execution_contexts
        WHERE session_id = ? ORDER BY id DESC LIMIT 1
      `).get(id) as { id: number; provider: Provider; provider_session_id: string | null; legacy_storage_session_id: number | null; retired_at: string | null } | undefined;
      const claim = this.claimMaintenance(id, "reset");
      await this.prepareUsageMaintenance(id, "reset");
      if (claim === "resuming") {
        try {
          await this.runtime.forgetSession(id);
          await completeSessionMaintenance({
            db: this.db, workspaceManager: this.workspaceManager, providerSessionCleaner: this.providerSessionCleaner, usageCollector: this.usageCollector
          }, id, "reset");
          return includeParameters ? this.get(id)! : this.getSummary(id)!;
        } catch (error) {
          throw new SessionManagerError("runtime_reset_failed", { cause: error });
        }
      }

      try {
        if (context === undefined) await this.runtime.reset({
          sessionId: session.id,
          agentId: agent.id,
          provider: agent.provider,
          workspacePath: session.workspacePath,
          browserProfilePath: join(dirname(session.workspacePath), "browser"),
          providerSessionId: session.providerSessionId,
          instructions: session.instructionsSnapshot,
          memory: readFileSync(join(this.dataDir, "agents", String(agent.id), "MEMORY.md"), "utf8"),
          mcpServers: []
        });
        else if (context.retired_at === null) await this.runtime.reset({
          sessionId: session.id,
          executionContextId: context.id,
          storageKey: context.legacy_storage_session_id === null ? `context-${context.id}` : String(context.legacy_storage_session_id),
          agentId: agent.id,
          provider: context.provider,
          workspacePath: session.workspacePath,
          browserProfilePath: join(dirname(session.workspacePath), "browser"),
          providerSessionId: context.provider_session_id,
          instructions: session.instructionsSnapshot,
          memory: readFileSync(join(this.dataDir, "agents", String(agent.id), "MEMORY.md"), "utf8"),
          mcpServers: []
        });
      } catch (error) {
        // A failed discard may have removed part of the Provider state. Keep the durable claim for recovery.
        throw new SessionManagerError("runtime_reset_failed", { cause: error });
      }
      try {
        await completeSessionMaintenance({
          db: this.db, workspaceManager: this.workspaceManager, providerSessionCleaner: this.providerSessionCleaner, usageCollector: this.usageCollector
        }, id, "reset");
        return includeParameters ? this.get(id)! : this.getSummary(id)!;
      } catch (error) {
        throw new SessionManagerError("runtime_reset_failed", { cause: error });
      }
    });
  }

  /** Permanently removes an idle Session and every resource it owns; failed deletion can be retried. */
  async delete(id: number): Promise<void> {
    return this.withMaintenance(id, async () => {
      const session = this.get(id);
      if (session === undefined) throw new SessionManagerError("session_not_found");
      const revision = session.projectEnvironmentRevisionId === null
        ? undefined
        : this.projectEnvironmentStore.getRevision(session.projectEnvironmentRevisionId);
      this.claimMaintenance(id, "delete");
      this.usageCollector.deleteSession(id);
      try {
        await this.runtime.forgetSession(id);
      } catch {
        // Runtime cleanup is best-effort; durable files still have to be removed successfully.
      }
      try {
        await completeSessionMaintenance({
          db: this.db, workspaceManager: this.workspaceManager, providerSessionCleaner: this.providerSessionCleaner, usageCollector: this.usageCollector
        }, id, "delete");
      } catch (error) {
        // Keep the claim: some storage may already be gone and must not be reused.
        throw new SessionManagerError("session_delete_failed", { cause: error });
      }
      if (revision !== undefined) await this.cleanupEnvironmentRevisions(revision.projectEnvironmentId);
    });
  }

  /** Releases storage only after atomically checking expiry, or resumes a previously admitted cleanup. */
  async cleanupStorage(id: number, cutoff: string, cleanedAt = new Date().toISOString()): Promise<void> {
    return this.withMaintenance(id, async () => {
      if (this.claimMaintenance(id, "cleanup", cutoff) === "skipped") return;
      await this.prepareUsageMaintenance(id, "cleanup");
      try {
        await this.runtime.forgetSession(id);
        await completeSessionMaintenance({
          db: this.db, workspaceManager: this.workspaceManager, providerSessionCleaner: this.providerSessionCleaner, usageCollector: this.usageCollector
        }, id, "cleanup", cleanedAt);
      } catch (error) {
        // The next scheduler pass retries this durable claim without reopening partially removed storage.
        throw new SessionManagerError("session_cleanup_failed", { cause: error });
      }
    });
  }

  private claimMaintenance(
    id: number,
    operation: SessionMaintenanceOperation,
    cutoff = ""
  ): "claimed" | "resuming" | "skipped" {
    return this.inImmediateTransaction(() => {
      const result = this.db.prepare(`
        UPDATE sessions SET status = 'running', pending_operation = ?,
          updated_at = CASE WHEN ? = 'cleanup' THEN updated_at ELSE ? END
        WHERE id = ? AND status = 'idle' AND pending_operation IS NULL
          AND (? = 'delete' OR storage_cleaned_at IS NULL)
          AND (? != 'cleanup' OR updated_at < ?)
          AND NOT EXISTS (SELECT 1 FROM runs WHERE session_id = sessions.id AND status IN ('queued', 'running'))
      `).run(operation, operation, new Date().toISOString(), id, operation, operation, cutoff);
      if (result.changes === 1) return "claimed";
      const row = this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as
        | (SessionRow & { pending_operation: SessionMaintenanceOperation | null })
        | undefined;
      if (row === undefined) throw new SessionManagerError("session_not_found");
      if (operation === "cleanup" && row.storage_cleaned_at !== null) return "skipped";
      const active = this.db.prepare("SELECT 1 FROM runs WHERE session_id = ? AND status IN ('queued', 'running')").get(id);
      if (active !== undefined) throw new SessionManagerError("session_busy");
      if (row.status === "running" && row.pending_operation === operation) return "resuming";
      if (operation === "cleanup" && row.status === "idle" && row.pending_operation === null && row.updated_at >= cutoff) {
        return "skipped";
      }
      throw new SessionManagerError("session_busy");
    });
  }

  private async prepareUsageMaintenance(id: number, operation: "reset" | "cleanup"): Promise<void> {
    try {
      await this.runtime.releaseSession?.(id);
      await this.usageCollector.prepareMaintenance(id, operation);
    } catch (error) {
      throw new SessionManagerError("usage_collection_pending", { cause: error });
    }
  }

  private async withMaintenance<T>(id: number, operation: () => Promise<T>): Promise<T> {
    if (this.maintenanceInProgress.has(id)) throw new SessionManagerError("session_busy");
    this.maintenanceInProgress.add(id);
    try {
      return await operation();
    } finally {
      this.maintenanceInProgress.delete(id);
    }
  }

  private async prepareWorkspaceRevision(
    workspacePath: string,
    revisionId: number | null,
    signal: AbortSignal
  ): Promise<boolean> {
    if (revisionId === null) return false;
    const revision = this.projectEnvironmentStore.getRevision(revisionId);
    if (revision === undefined) throw new SessionManagerError("project_environment_unavailable");
    const repositories = this.projectEnvironmentStore.listRepositories(revision.projectEnvironmentId);
    if (repositories.length === 0) return false;
    for (const repository of repositories) {
      const destination = join(workspacePath, repository.name);
      await this.projectEnvironmentCommands.cleanIgnored(repository, destination, signal);
      await this.projectEnvironmentCommands.prepare(
        repository,
        destination,
        this.projectPrepareTimeoutMs,
        signal
      );
    }
    return true;
  }

  private async cleanupEnvironmentRevisions(environmentId: number): Promise<void> {
    if (this.projectEnvironmentRevisionCleaner === undefined) return;
    try {
      await this.projectEnvironmentRevisionCleaner.cleanupOldRevisions(environmentId);
    } catch (error) {
      console.error(error);
    }
  }

  private inImmediateTransaction<T>(operation: () => T): T {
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

  private withMcpStatus(session: Session): SessionWithMcpStatus {
    return { ...session, ...this.mcpManager.getSessionStatus(session.id) };
  }
}
