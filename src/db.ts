import Database from "better-sqlite3";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

export type MigrationStorage = {
  dataDir: string;
  projectEnvironmentsRoot: string;
  sessionsRoot: string;
};

type IdMappings = Map<string, Map<string, number>>;

const mappedId = (mappings: IdMappings, table: string, value: unknown): unknown =>
  typeof value === "string" ? mappings.get(table)?.get(value) ?? value : value;

const moveDirectory = (source: string, destination: string, moved: Array<[string, string]>): void => {
  if (!existsSync(source) || source === destination) return;
  mkdirSync(dirname(destination), { recursive: true });
  renameSync(source, destination);
  moved.push([destination, source]);
};

const migrateAcpxSession = (
  storage: MigrationStorage,
  oldSessionId: string,
  newSessionId: number,
  oldWorkspaceRoot: string,
  newWorkspaceRoot: string,
  moved: Array<[string, string]>,
  rewrittenFiles: Array<[string, string]>
): void => {
  const oldKey = `remote-agent:${oldSessionId}`;
  const newKey = `remote-agent:${newSessionId}`;
  const oldRecord = join(storage.dataDir, "acpx", "sessions", `${encodeURIComponent(oldKey)}.json`);
  if (!existsSync(oldRecord)) return;
  const original = readFileSync(oldRecord, "utf8");
  const record = JSON.parse(original) as {
    name?: string;
    acpx_record_id?: string;
    cwd?: string;
    event_log?: { active_path?: string } | null;
  };
  record.name = newKey;
  record.acpx_record_id = newKey;
  if (typeof record.cwd === "string" && !relative(oldWorkspaceRoot, record.cwd).startsWith("..")) {
    record.cwd = resolve(newWorkspaceRoot, relative(oldWorkspaceRoot, record.cwd));
  }
  const activePath = record.event_log?.active_path;
  if (typeof activePath === "string") {
    const nextActivePath = activePath.replace(encodeURIComponent(oldKey), encodeURIComponent(newKey));
    const eventDirectory = dirname(activePath);
    if (existsSync(eventDirectory)) {
      for (const file of readdirSync(eventDirectory)) {
        if (!file.startsWith(`${encodeURIComponent(oldKey)}.stream`)) continue;
        moveDirectory(
          join(eventDirectory, file),
          join(eventDirectory, file.replace(encodeURIComponent(oldKey), encodeURIComponent(newKey))),
          moved
        );
      }
    }
    record.event_log!.active_path = nextActivePath;
  }
  writeFileSync(oldRecord, `${JSON.stringify(record, null, 2)}\n`, "utf8");
  rewrittenFiles.push([oldRecord, original]);
  moveDirectory(
    oldRecord,
    join(storage.dataDir, "acpx", "sessions", `${encodeURIComponent(newKey)}.json`),
    moved
  );
};

const rewriteTaskKey = (key: string, taskIds: Map<string, number>): string => {
  const separator = key.indexOf(":");
  if (separator === -1) return key;
  const taskId = taskIds.get(key.slice(0, separator));
  return taskId === undefined ? key : `${taskId}${key.slice(separator)}`;
};

const rewriteIntegrationState = (db: Database.Database, mappings: IdMappings): void => {
  const taskIds = mappings.get("integration_tasks") ?? new Map();
  const rewriteKeyObject = (serialized: string): string => {
    const entries = Object.entries(JSON.parse(serialized) as Record<string, number>);
    return JSON.stringify(Object.fromEntries(entries.map(([key, value]) => [rewriteTaskKey(key, taskIds), value])));
  };
  const taskRows = db.prepare(
    "SELECT id, event_sequences_json, event_dispatch_orders_json FROM integration_tasks"
  ).all() as Array<{ id: number; event_sequences_json: string; event_dispatch_orders_json: string }>;
  const updateTask = db.prepare(
    "UPDATE integration_tasks SET event_sequences_json = ?, event_dispatch_orders_json = ? WHERE id = ?"
  );
  for (const row of taskRows) {
    updateTask.run(rewriteKeyObject(row.event_sequences_json), rewriteKeyObject(row.event_dispatch_orders_json), row.id);
  }

  const deliveryRows = db.prepare("SELECT id, event_key, payload_json FROM webhook_deliveries").all() as Array<{
    id: number; event_key: string; payload_json: string;
  }>;
  const updateDelivery = db.prepare(
    "UPDATE webhook_deliveries SET event_key = ?, payload_json = ? WHERE id = ?"
  );
  for (const row of deliveryRows) {
    const payload = JSON.parse(row.payload_json) as {
      endpoint?: { id?: unknown };
      task?: { id?: unknown; sessionId?: unknown; runId?: unknown } | null;
    };
    if (payload.endpoint) payload.endpoint.id = mappedId(mappings, "integration_endpoints", payload.endpoint.id);
    if (payload.task) {
      payload.task.id = mappedId(mappings, "integration_tasks", payload.task.id);
      payload.task.sessionId = mappedId(mappings, "sessions", payload.task.sessionId);
      payload.task.runId = mappedId(mappings, "runs", payload.task.runId);
    }
    updateDelivery.run(rewriteTaskKey(row.event_key, taskIds), JSON.stringify(payload), row.id);
  }
};

const migrateStorage = (
  db: Database.Database,
  storage: MigrationStorage,
  mappings: IdMappings,
  moved: Array<[string, string]>,
  rewrittenFiles: Array<[string, string]>
): void => {
  for (const [oldId, newId] of mappings.get("agents") ?? []) {
    moveDirectory(join(storage.dataDir, "agents", oldId), join(storage.dataDir, "agents", String(newId)), moved);
  }
  const oldAgentByNewId = new Map(
    [...(mappings.get("agents") ?? [])].map(([oldId, newId]) => [newId, oldId])
  );
  for (const [oldId, newId] of mappings.get("sessions") ?? []) {
    const session = db.prepare("SELECT agent_id, workspace_path FROM sessions WHERE id = ?").get(newId) as
      | { agent_id: number; workspace_path: string }
      | undefined;
    const oldAgentId = session === undefined ? undefined : oldAgentByNewId.get(session.agent_id);
    if (session !== undefined && oldAgentId !== undefined) {
      const codexSessions = join(
        storage.dataDir, "agents", String(session.agent_id), "provider-home", "codex", "sessions"
      );
      moveDirectory(join(codexSessions, oldId), join(codexSessions, String(newId)), moved);
    }
    const source = resolve(storage.sessionsRoot, oldId);
    const destination = resolve(storage.sessionsRoot, String(newId));
    migrateAcpxSession(storage, oldId, newId, source, destination, moved, rewrittenFiles);
    moveDirectory(source, destination, moved);
    if (session !== undefined && !relative(source, session.workspace_path).startsWith("..")) {
      db.prepare("UPDATE sessions SET workspace_path = ? WHERE id = ?")
        .run(resolve(destination, relative(source, session.workspace_path)), newId);
    }
  }
  for (const [oldId, newId] of mappings.get("project_environments") ?? []) {
    const source = resolve(storage.projectEnvironmentsRoot, oldId);
    const destination = resolve(storage.projectEnvironmentsRoot, String(newId));
    moveDirectory(source, destination, moved);
    const revisions = db.prepare(
      "SELECT id, workspace_path FROM project_environment_revisions WHERE project_environment_id = ? AND workspace_path IS NOT NULL"
    ).all(newId) as Array<{ id: number; workspace_path: string }>;
    for (const revision of revisions) {
      if (relative(source, revision.workspace_path).startsWith("..")) continue;
      db.prepare("UPDATE project_environment_revisions SET workspace_path = ? WHERE id = ?")
        .run(resolve(destination, relative(source, revision.workspace_path)), revision.id);
    }
  }
};

const BUSINESS_TABLES = [
  "project_environments",
  "project_environment_revisions",
  "environment_repositories",
  "agents",
  "agent_mcp_servers",
  "agent_session_parameters",
  "agent_mcp_values",
  "sessions",
  "session_mcp_parameter_values",
  "runs",
  "events",
  "integration_endpoints",
  "integration_conversations",
  "integration_tasks",
  "integration_task_events",
  "webhook_subscriptions",
  "webhook_deliveries"
] as const;

const FOREIGN_ID_TABLES: Record<string, Record<string, string>> = {
  project_environments: { current_revision_id: "project_environment_revisions" },
  project_environment_revisions: { project_environment_id: "project_environments" },
  environment_repositories: { project_environment_id: "project_environments" },
  agents: { project_environment_id: "project_environments" },
  agent_mcp_servers: { agent_id: "agents", source_mcp_server_id: "agent_mcp_servers" },
  agent_session_parameters: { agent_id: "agents" },
  agent_mcp_values: {
    mcp_server_id: "agent_mcp_servers",
    session_parameter_id: "agent_session_parameters"
  },
  sessions: {
    agent_id: "agents",
    project_environment_revision_id: "project_environment_revisions"
  },
  session_mcp_parameter_values: {
    session_id: "sessions",
    parameter_id: "agent_session_parameters"
  },
  runs: { session_id: "sessions" },
  events: { run_id: "runs" },
  integration_endpoints: { agent_id: "agents" },
  integration_conversations: {
    endpoint_id: "integration_endpoints",
    session_id: "sessions"
  },
  integration_tasks: {
    endpoint_id: "integration_endpoints",
    conversation_id: "integration_conversations",
    session_id: "sessions",
    run_id: "runs"
  },
  integration_task_events: { task_id: "integration_tasks" },
  webhook_subscriptions: { endpoint_id: "integration_endpoints" },
  webhook_deliveries: {
    subscription_id: "webhook_subscriptions",
    task_id: "integration_tasks"
  }
};

const tableExists = (db: Database.Database, table: string): boolean =>
  db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== undefined;

const columnNames = (db: Database.Database, table: string): string[] =>
  (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(({ name }) => name);

const quote = (identifier: string): string => `"${identifier.replaceAll('"', '""')}"`;

export type ConcurrencyDefaults = {
  globalRunConcurrency: number;
  webhookConcurrency: number;
  environmentBuildConcurrency: number;
  runTimeoutMinutes?: number;
  sessionStorageRetentionHours?: number;
};

const DEFAULT_CONCURRENCY: ConcurrencyDefaults = {
  globalRunConcurrency: 4,
  webhookConcurrency: 4,
  environmentBuildConcurrency: 1,
  runTimeoutMinutes: 60,
  sessionStorageRetentionHours: 7 * 24
};

const migrateTextIds = (
  db: Database.Database,
  storage: MigrationStorage | undefined,
  concurrencyDefaults: ConcurrencyDefaults
): void => {
  const existingTables = BUSINESS_TABLES.filter((table) => tableExists(db, table));
  const moved: Array<[string, string]> = [];
  const rewrittenFiles: Array<[string, string]> = [];
  db.pragma("foreign_keys = OFF");
  try {
    db.transaction(() => {
      for (const index of [
        "one_preparing_revision_per_environment",
        "one_active_run_per_session",
        "one_active_conversation_per_key",
        "integration_tasks_dispatch_order",
        "webhook_deliveries_due",
        "runs_session_history",
        "runs_session_started",
        "sessions_recent",
        "events_run_completion",
        "integration_conversations_endpoint_status",
        "integration_conversations_session_recent",
        "integration_tasks_endpoint_status",
        "integration_tasks_endpoint_recent",
        "integration_tasks_session_recent",
        "webhook_deliveries_task_event",
        "webhook_deliveries_subscription_queue",
        "webhook_deliveries_subscription_recent",
        "webhook_deliveries_stream_queue"
      ]) {
        db.exec(`DROP INDEX IF EXISTS ${quote(index)}`);
      }
      for (const table of existingTables) {
        db.exec(`ALTER TABLE ${quote(table)} RENAME TO ${quote(`legacy_${table}`)}`);
      }

      migrate(db, undefined, concurrencyDefaults);

      const mappedTables = existingTables.filter((table) =>
        columnNames(db, `legacy_${table}`).includes("id")
      );
      const mappedTableSet = new Set<string>(mappedTables);
      for (const table of mappedTables) {
        db.exec(`
          CREATE TEMP TABLE ${quote(`id_map_${table}`)} AS
          SELECT id AS old_id, ROW_NUMBER() OVER (ORDER BY rowid) AS new_id
          FROM ${quote(`legacy_${table}`)}
        `);
        db.exec(`CREATE UNIQUE INDEX ${quote(`id_map_${table}_old`)} ON ${quote(`id_map_${table}`)}(old_id)`);
      }
      const mappings: IdMappings = new Map(mappedTables.map((table) => [
        table,
        new Map((db.prepare(`SELECT old_id, new_id FROM ${quote(`id_map_${table}`)}`).all() as Array<{
          old_id: string; new_id: number;
        }>).map(({ old_id: oldId, new_id: newId }) => [oldId, newId]))
      ]));

      for (const table of existingTables) {
        const legacyTable = `legacy_${table}`;
        const sourceColumns = columnNames(db, legacyTable);
        const targetColumns = columnNames(db, table);
        const ownMap = mappedTables.includes(table);
        const columns = targetColumns.filter((column) =>
          (column === "id" && ownMap) || sourceColumns.includes(column)
        );
        const joins: string[] = [];
        const selections = columns.map((column) => {
          if (column === "id" && ownMap) return "own_id.new_id";
          const referencedTable = FOREIGN_ID_TABLES[table]?.[column];
          if (referencedTable && mappedTableSet.has(referencedTable)) {
            const alias = `fk_${column}`;
            joins.push(
              `LEFT JOIN ${quote(`id_map_${referencedTable}`)} ${quote(alias)} ` +
              `ON source.${quote(column)} = ${quote(alias)}.old_id`
            );
            return `${quote(alias)}.new_id`;
          }
          return `source.${quote(column)}`;
        });
        const ownJoin = ownMap
          ? `JOIN ${quote(`id_map_${table}`)} own_id ON source.id = own_id.old_id`
          : "";
        db.exec(`
          INSERT INTO ${quote(table)} (${columns.map(quote).join(", ")})
          SELECT ${selections.join(", ")}
          FROM ${quote(legacyTable)} source
          ${ownJoin}
          ${joins.join("\n")}
        `);
        const sourceCount = (db.prepare(`SELECT COUNT(*) AS count FROM ${quote(legacyTable)}`).get() as { count: number }).count;
        const targetCount = (db.prepare(`SELECT COUNT(*) AS count FROM ${quote(table)}`).get() as { count: number }).count;
        if (sourceCount !== targetCount) throw new Error(`ID migration count mismatch for ${table}`);
      }

      const foreignKeyErrors = db.prepare("PRAGMA foreign_key_check").all();
      if (foreignKeyErrors.length > 0) throw new Error("ID migration produced invalid foreign keys");

      rewriteIntegrationState(db, mappings);
      if (storage !== undefined) migrateStorage(db, storage, mappings, moved, rewrittenFiles);

      for (const table of [...existingTables].reverse()) {
        db.exec(`DROP TABLE ${quote(`legacy_${table}`)}`);
      }
      for (const table of mappedTables) {
        db.exec(`DROP TABLE ${quote(`id_map_${table}`)}`);
      }
      db.pragma("user_version = 2");
    })();
  } catch (error) {
    for (const [source, destination] of moved.reverse()) {
      if (existsSync(source) && !existsSync(destination)) renameSync(source, destination);
    }
    for (const [path, original] of rewrittenFiles) writeFileSync(path, original, "utf8");
    throw error;
  } finally {
    db.pragma("foreign_keys = ON");
  }
};

/**
 * Opens a SQLite database with the service connection settings.
 */
export const openDatabase = (path: string): Database.Database => {
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  return db;
};

/** Returns the numeric primary key generated by SQLite. */
export const insertedId = (result: Database.RunResult): number => Number(result.lastInsertRowid);

const AGENT_COLUMNS = `
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('claude_code', 'codex', 'hermes', 'deepseek_harness')),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  instructions TEXT NOT NULL DEFAULT '',
  max_concurrent_runs INTEGER CHECK (max_concurrent_runs BETWEEN 1 AND 64),
  model_policy_json TEXT NOT NULL DEFAULT '{"mode":"provider_default"}',
  provider_default_model TEXT,
  project_environment_id INTEGER REFERENCES project_environments(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
`;

/** Check only relationships changed by rebuilding agents, including incoming references. */
const hasInvalidAgentForeignKeys = (db: Database.Database): boolean => {
  if (db.prepare("PRAGMA foreign_key_check(agents)").get() !== undefined) return true;
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'")
    .all() as Array<{ name: string }>;
  for (const { name } of tables) {
    const references = (db.prepare(`PRAGMA foreign_key_list(${quote(name)})`).all() as
      Array<{ table: string; from: string; to: string | null; seq: number }>)
      .filter(key => key.table.toLowerCase() === "agents");
    if (references.length === 0) continue;
    // The rebuilt agents table has exactly one parent key: its single-column id PK.
    if (references.some(key => key.seq !== 0 || (key.to !== null && key.to.toLowerCase() !== "id"))) return true;
    const missingParent = references.map(key =>
      `(child.${quote(key.from)} IS NOT NULL AND NOT EXISTS
        (SELECT 1 FROM agents AS parent WHERE parent.id = +child.${quote(key.from)}))`).join(" OR ");
    // Unary + removes child affinity; SQLite foreign keys use the parent's affinity/collation.
    // Do not check other foreign keys on these child tables or read unrelated usage tables.
    if (db.prepare(`SELECT 1 FROM ${quote(name)} AS child WHERE ${missingParent} LIMIT 1`).get() !== undefined) return true;
  }
  return false;
};

/** SQLite requires rebuilding the table to extend a Provider CHECK constraint. */
const migrateAgentProviders = (db: Database.Database): void => {
  const { sql } = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'agents'")
    .get() as { sql: string };
  if (!/CHECK\s*\(\s*provider\s+IN\b/i.test(sql) || sql.includes("'deepseek_harness'")) return;

  const foreignKeys = db.pragma("foreign_keys", { simple: true });
  db.pragma("foreign_keys = OFF");
  try {
    db.transaction(() => {
      const sequence = (db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'agents'").get() as
        { seq: number } | undefined)?.seq ?? 0;
      const columns = columnNames(db, "agents").map(quote).join(", ");
      db.exec(`
        CREATE TABLE agents_new (${AGENT_COLUMNS});
        INSERT INTO agents_new (${columns}) SELECT ${columns} FROM agents;
        DROP TABLE agents;
        ALTER TABLE agents_new RENAME TO agents;
      `);
      db.prepare("UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = 'agents'").run(sequence);
      if (hasInvalidAgentForeignKeys(db)) {
        throw new Error("Agent Provider migration violated foreign keys");
      }
    })();
  } finally {
    db.pragma(`foreign_keys = ${foreignKeys ? "ON" : "OFF"}`);
  }
};

/**
 * Creates the first-version database schema.
 */
export const migrate = (
  db: Database.Database,
  storage?: MigrationStorage,
  concurrencyDefaults: ConcurrencyDefaults = DEFAULT_CONCURRENCY
): void => {
  if (tableExists(db, "agents")) {
    const idColumn = (db.prepare("PRAGMA table_info(agents)").all() as Array<{ name: string; type: string }>)
      .find(({ name }) => name === "id");
    if (idColumn?.type.toUpperCase() === "TEXT") {
      migrateTextIds(db, storage, concurrencyDefaults);
      return;
    }
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS project_environments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      current_revision_id INTEGER,
      last_checked_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS project_environment_revisions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_environment_id INTEGER NOT NULL REFERENCES project_environments(id),
      status TEXT NOT NULL CHECK (status IN ('preparing', 'ready', 'failed')),
      workspace_path TEXT UNIQUE,
      input_fingerprint TEXT NOT NULL,
      failure_stage TEXT,
      error TEXT,
      created_at TEXT NOT NULL,
      finished_at TEXT
    );

    CREATE UNIQUE INDEX IF NOT EXISTS one_preparing_revision_per_environment
    ON project_environment_revisions(project_environment_id) WHERE status = 'preparing';

    CREATE TABLE IF NOT EXISTS environment_repositories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_environment_id INTEGER NOT NULL REFERENCES project_environments(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      git_url TEXT NOT NULL,
      prepare_command TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(project_environment_id, name)
    );

    CREATE TABLE IF NOT EXISTS agents (${AGENT_COLUMNS});

    CREATE TABLE IF NOT EXISTS system_settings (
      scope TEXT PRIMARY KEY CHECK (scope = 'global'),
      global_run_concurrency INTEGER NOT NULL CHECK (global_run_concurrency BETWEEN 1 AND 64),
      webhook_concurrency INTEGER NOT NULL CHECK (webhook_concurrency BETWEEN 1 AND 64),
      environment_build_concurrency INTEGER NOT NULL CHECK (environment_build_concurrency BETWEEN 1 AND 64),
      run_timeout_minutes INTEGER NOT NULL CHECK (run_timeout_minutes BETWEEN 1 AND 1440),
      session_storage_retention_hours INTEGER NOT NULL CHECK (session_storage_retention_hours BETWEEN 0 AND 8760),
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS agent_mcp_servers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      source_mcp_server_id INTEGER,
      name TEXT NOT NULL,
      transport TEXT NOT NULL CHECK (transport IN ('http', 'stdio')),
      enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
      url TEXT,
      command TEXT,
      allowed_tools_json TEXT,
      check_timeout_seconds INTEGER NOT NULL DEFAULT 30,
      last_checked_at TEXT,
      last_check_status TEXT CHECK (last_check_status IN ('passed', 'failed')),
      last_check_message TEXT,
      last_tool_count INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(agent_id, name)
    );

    CREATE TABLE IF NOT EXISTS agent_session_parameters (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      key TEXT NOT NULL,
      label TEXT NOT NULL,
      description TEXT,
      required INTEGER NOT NULL CHECK (required IN (0, 1)),
      secret INTEGER NOT NULL CHECK (secret IN (0, 1)),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(agent_id, key)
    );

    CREATE TABLE IF NOT EXISTS agent_provider_extensions (
      agent_id INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      provider TEXT NOT NULL CHECK (provider IN ('claude_code', 'codex')),
      kind TEXT NOT NULL CHECK (kind IN ('plugin', 'hook')),
      extension_id TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      source_fingerprint TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY(agent_id, extension_id)
    );

    CREATE TABLE IF NOT EXISTS agent_mcp_values (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      mcp_server_id INTEGER NOT NULL REFERENCES agent_mcp_servers(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('argument', 'header', 'environment')),
      position INTEGER NOT NULL,
      target_name TEXT,
      source_type TEXT NOT NULL CHECK (source_type IN ('fixed', 'session_parameter', 'runtime')),
      plain_value TEXT,
      encrypted_value TEXT,
      secret INTEGER NOT NULL DEFAULT 0 CHECK (secret IN (0, 1)),
      session_parameter_id INTEGER REFERENCES agent_session_parameters(id),
      runtime_key TEXT,
      UNIQUE(mcp_server_id, kind, position)
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id INTEGER NOT NULL REFERENCES agents(id),
      title TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('idle', 'running')),
      provider_session_id TEXT,
      storage_cleaned_at TEXT,
      pending_operation TEXT CHECK (pending_operation IN ('cleanup', 'delete', 'reset')),
      workspace_path TEXT NOT NULL UNIQUE,
      project_environment_revision_id INTEGER REFERENCES project_environment_revisions(id),
      instructions_snapshot TEXT NOT NULL DEFAULT '',
      input_tokens INTEGER,
      output_tokens INTEGER,
      cached_read_tokens INTEGER,
      cached_write_tokens INTEGER,
      thought_tokens INTEGER,
      total_tokens INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS session_mcp_parameter_values (
      session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      parameter_id INTEGER NOT NULL REFERENCES agent_session_parameters(id) ON DELETE RESTRICT,
      plain_value TEXT,
      encrypted_value TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY(session_id, parameter_id)
    );

    CREATE TABLE IF NOT EXISTS runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id INTEGER NOT NULL REFERENCES sessions(id),
      execution_context_id INTEGER,
      provider TEXT CHECK (provider IN ('claude_code', 'codex', 'hermes', 'deepseek_harness')),
      status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
      input TEXT NOT NULL,
      result TEXT,
      error TEXT,
      resolved_model TEXT,
      skills_revision TEXT,
      created_at TEXT NOT NULL,
      started_at TEXT,
      finished_at TEXT,
      input_tokens INTEGER,
      output_tokens INTEGER,
      cached_read_tokens INTEGER,
      cached_write_tokens INTEGER,
      thought_tokens INTEGER,
      total_tokens INTEGER,
      context_used_tokens INTEGER,
      context_window_tokens INTEGER
    );

    CREATE TABLE IF NOT EXISTS execution_contexts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      provider TEXT NOT NULL CHECK (provider IN ('claude_code', 'codex', 'hermes', 'deepseek_harness')),
      provider_session_id TEXT,
      handoff TEXT,
      created_at TEXT NOT NULL,
      retired_at TEXT
    );
    CREATE INDEX IF NOT EXISTS execution_contexts_session_recent
      ON execution_contexts(session_id, id DESC);

    CREATE UNIQUE INDEX IF NOT EXISTS one_active_run_per_session
    ON runs(session_id) WHERE status IN ('queued', 'running');

    CREATE INDEX IF NOT EXISTS runs_session_history
    ON runs(session_id, created_at, id);

    CREATE INDEX IF NOT EXISTS runs_session_started
    ON runs(session_id, started_at DESC, id DESC);

    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id INTEGER NOT NULL REFERENCES runs(id),
      seq INTEGER NOT NULL,
      type TEXT NOT NULL CHECK (type IN ('message', 'tool', 'status', 'error')),
      content_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(run_id, seq)
    );

    CREATE INDEX IF NOT EXISTS events_run_completion
    ON events(run_id, seq) WHERE type IN ('message', 'status', 'error');

    CREATE TABLE IF NOT EXISTS integration_endpoints (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      agent_id INTEGER NOT NULL REFERENCES agents(id),
      enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
      token_hash TEXT NOT NULL UNIQUE,
      prompt_prefix TEXT NOT NULL DEFAULT '',
      parameter_mappings_json TEXT NOT NULL DEFAULT '[]',
      encrypted_fixed_values TEXT,
      next_delivery_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS integration_webhook_receivers (
      endpoint_id INTEGER PRIMARY KEY REFERENCES integration_endpoints(id) ON DELETE CASCADE,
      provider TEXT NOT NULL,
      auth_mode TEXT NOT NULL,
      enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
      encrypted_secret TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS integration_webhook_receipts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      endpoint_id INTEGER NOT NULL REFERENCES integration_endpoints(id) ON DELETE CASCADE,
      provider TEXT NOT NULL,
      delivery_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      filter_version INTEGER NOT NULL,
      decision TEXT NOT NULL CHECK (decision IN ('accepted', 'ignored')),
      reason TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(endpoint_id, provider, delivery_id)
    );
    CREATE INDEX IF NOT EXISTS integration_webhook_receipts_recent
    ON integration_webhook_receipts(endpoint_id, id DESC);

    CREATE TABLE IF NOT EXISTS integration_webhook_batches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      endpoint_id INTEGER NOT NULL REFERENCES integration_endpoints(id) ON DELETE CASCADE,
      provider TEXT NOT NULL,
      group_key TEXT NOT NULL,
      request_id TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'dispatching', 'completed')),
      encrypted_input TEXT,
      first_received_at INTEGER NOT NULL,
      due_at INTEGER NOT NULL,
      last_error TEXT,
      UNIQUE(endpoint_id, request_id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS integration_webhook_batch_pending
      ON integration_webhook_batches(endpoint_id, provider, group_key) WHERE status = 'pending';
    CREATE INDEX IF NOT EXISTS integration_webhook_batches_due
      ON integration_webhook_batches(due_at, id) WHERE status != 'completed';

    CREATE TABLE IF NOT EXISTS integration_conversations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      endpoint_id INTEGER NOT NULL REFERENCES integration_endpoints(id),
      conversation_key TEXT NOT NULL,
      session_id INTEGER NOT NULL REFERENCES sessions(id),
      status TEXT NOT NULL CHECK (status IN ('active', 'ended')),
      created_at TEXT NOT NULL,
      ended_at TEXT
    );

    CREATE UNIQUE INDEX IF NOT EXISTS one_active_conversation_per_key
    ON integration_conversations(endpoint_id, conversation_key) WHERE status = 'active';

    CREATE INDEX IF NOT EXISTS integration_conversations_endpoint_status
    ON integration_conversations(endpoint_id, status);

    CREATE INDEX IF NOT EXISTS integration_conversations_session_recent
    ON integration_conversations(session_id, created_at DESC, id DESC);

    CREATE TABLE IF NOT EXISTS integration_tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      endpoint_id INTEGER NOT NULL REFERENCES integration_endpoints(id),
      conversation_id INTEGER REFERENCES integration_conversations(id),
      session_id INTEGER NOT NULL REFERENCES sessions(id),
      run_id INTEGER UNIQUE REFERENCES runs(id),
      request_id TEXT NOT NULL,
      request_fingerprint TEXT NOT NULL,
      message TEXT NOT NULL,
      effective_prompt TEXT NOT NULL,
      encrypted_parameters TEXT,
      encrypted_runtime_overrides TEXT,
      status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
      result TEXT,
      error TEXT,
      stop_reason TEXT,
      structured_output_json TEXT,
      usage_json TEXT,
      event_sequence INTEGER NOT NULL DEFAULT 0,
      event_sequences_json TEXT NOT NULL DEFAULT '{}',
      event_dispatch_orders_json TEXT NOT NULL DEFAULT '{}',
      public_notice_code TEXT,
      public_notice_message TEXT,
      public_notice_event_seq INTEGER,
      created_at TEXT NOT NULL,
      started_at TEXT,
      finished_at TEXT,
      UNIQUE(endpoint_id, request_id)
    );

    CREATE TABLE IF NOT EXISTS message_attachments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      run_id INTEGER REFERENCES runs(id) ON DELETE CASCADE,
      task_id INTEGER REFERENCES integration_tasks(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      media_type TEXT NOT NULL,
      byte_size INTEGER NOT NULL,
      data BLOB,
      CHECK (run_id IS NOT NULL OR task_id IS NOT NULL)
    );
    CREATE INDEX IF NOT EXISTS message_attachments_run ON message_attachments(run_id);
    CREATE INDEX IF NOT EXISTS message_attachments_task ON message_attachments(task_id);
    CREATE INDEX IF NOT EXISTS message_attachments_session ON message_attachments(session_id);

    CREATE TABLE IF NOT EXISTS integration_task_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id INTEGER NOT NULL REFERENCES integration_tasks(id) ON DELETE CASCADE,
      event_key TEXT NOT NULL,
      event_type TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      dispatch_order INTEGER NOT NULL,
      event_id TEXT NOT NULL,
      occurred_at TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(task_id, event_key),
      UNIQUE(task_id, sequence)
    );

    CREATE INDEX IF NOT EXISTS integration_tasks_dispatch_order
    ON integration_tasks(status, created_at, id);

    CREATE INDEX IF NOT EXISTS integration_tasks_endpoint_status
    ON integration_tasks(endpoint_id, status);

    CREATE INDEX IF NOT EXISTS integration_tasks_endpoint_recent
    ON integration_tasks(endpoint_id, created_at DESC, id DESC);

    CREATE INDEX IF NOT EXISTS integration_tasks_session_recent
    ON integration_tasks(session_id, created_at DESC, id DESC);

    CREATE TABLE IF NOT EXISTS webhook_subscriptions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      endpoint_id INTEGER NOT NULL REFERENCES integration_endpoints(id),
      name TEXT NOT NULL,
      url TEXT NOT NULL,
      enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
      events_json TEXT NOT NULL,
      encrypted_headers TEXT,
      encrypted_signing_secret TEXT NOT NULL,
      timeout_seconds INTEGER NOT NULL DEFAULT 10,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS webhook_subscriptions_endpoint_recent
    ON webhook_subscriptions(endpoint_id, created_at DESC, id DESC);

    CREATE TABLE IF NOT EXISTS webhook_deliveries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id TEXT NOT NULL,
      event_key TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      dispatch_order INTEGER NOT NULL,
      subscription_id INTEGER NOT NULL REFERENCES webhook_subscriptions(id),
      task_id INTEGER REFERENCES integration_tasks(id),
      event_type TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'delivering', 'succeeded', 'failed')),
      attempt_count INTEGER NOT NULL DEFAULT 0,
      next_attempt_at TEXT NOT NULL,
      last_status_code INTEGER,
      last_duration_ms INTEGER,
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(subscription_id, event_key)
    );

    CREATE INDEX IF NOT EXISTS webhook_deliveries_due
    ON webhook_deliveries(status, next_attempt_at, dispatch_order);

    CREATE INDEX IF NOT EXISTS sessions_recent
    ON sessions(created_at DESC, id DESC);

    CREATE INDEX IF NOT EXISTS webhook_deliveries_task_event
    ON webhook_deliveries(task_id, event_key, id);

    CREATE INDEX IF NOT EXISTS webhook_deliveries_subscription_queue
    ON webhook_deliveries(subscription_id, dispatch_order, id, status);

    CREATE INDEX IF NOT EXISTS webhook_deliveries_subscription_recent
    ON webhook_deliveries(subscription_id, created_at DESC, id DESC);

    CREATE INDEX IF NOT EXISTS webhook_deliveries_stream_queue
    ON webhook_deliveries(subscription_id, task_id, status, dispatch_order, id);
  `);

  const hasColumn = (table: string, column: string): boolean =>
    (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some((item) => item.name === column);

  if (!hasColumn("sessions", "pending_operation")) {
    db.exec("ALTER TABLE sessions ADD COLUMN pending_operation TEXT CHECK (pending_operation IN ('cleanup', 'delete', 'reset'))");
  }

  if (!hasColumn("system_settings", "run_timeout_minutes")) {
    db.exec("ALTER TABLE system_settings ADD COLUMN run_timeout_minutes INTEGER NOT NULL DEFAULT 60 CHECK (run_timeout_minutes BETWEEN 1 AND 1440)");
    db.prepare("UPDATE system_settings SET run_timeout_minutes = ? WHERE scope = 'global'")
      .run(concurrencyDefaults.runTimeoutMinutes ?? DEFAULT_CONCURRENCY.runTimeoutMinutes);
  }
  if (!hasColumn("system_settings", "usage_analysis_enabled")) {
    db.exec("ALTER TABLE system_settings ADD COLUMN usage_analysis_enabled INTEGER NOT NULL DEFAULT 0 CHECK (usage_analysis_enabled IN (0, 1))");
  }
  if (!hasColumn("system_settings", "session_storage_retention_hours")) {
    db.exec("ALTER TABLE system_settings ADD COLUMN session_storage_retention_hours INTEGER NOT NULL DEFAULT 168 CHECK (session_storage_retention_hours BETWEEN 0 AND 8760)");
    db.prepare("UPDATE system_settings SET session_storage_retention_hours = ? WHERE scope = 'global'")
      .run(concurrencyDefaults.sessionStorageRetentionHours ?? DEFAULT_CONCURRENCY.sessionStorageRetentionHours);
  }

  db.prepare(`
    INSERT INTO system_settings
      (scope, global_run_concurrency, webhook_concurrency, environment_build_concurrency,
       run_timeout_minutes, session_storage_retention_hours, updated_at)
    VALUES ('global', ?, ?, ?, ?, ?, ?)
    ON CONFLICT(scope) DO NOTHING
  `).run(
    concurrencyDefaults.globalRunConcurrency,
    concurrencyDefaults.webhookConcurrency,
    concurrencyDefaults.environmentBuildConcurrency,
    concurrencyDefaults.runTimeoutMinutes ?? DEFAULT_CONCURRENCY.runTimeoutMinutes,
    concurrencyDefaults.sessionStorageRetentionHours ?? DEFAULT_CONCURRENCY.sessionStorageRetentionHours,
    new Date().toISOString()
  );

  if (!hasColumn("agents", "project_environment_id")) {
    db.exec("ALTER TABLE agents ADD COLUMN project_environment_id INTEGER REFERENCES project_environments(id)");
  }
  if (!hasColumn("agents", "instructions")) {
    db.exec("ALTER TABLE agents ADD COLUMN instructions TEXT NOT NULL DEFAULT ''");
  }
  if (!hasColumn("agents", "max_concurrent_runs")) {
    db.exec("ALTER TABLE agents ADD COLUMN max_concurrent_runs INTEGER CHECK (max_concurrent_runs BETWEEN 1 AND 64)");
  }
  if (!hasColumn("agents", "model_policy_json")) {
    db.exec("ALTER TABLE agents ADD COLUMN model_policy_json TEXT NOT NULL DEFAULT '{\"mode\":\"provider_default\"}'");
  }
  if (!hasColumn("agents", "provider_default_model")) {
    db.exec("ALTER TABLE agents ADD COLUMN provider_default_model TEXT");
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_provider_model_policies (
      agent_id INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      provider TEXT NOT NULL CHECK (provider IN ('codex', 'claude_code', 'hermes', 'deepseek_harness')),
      model_policy_json TEXT NOT NULL,
      PRIMARY KEY (agent_id, provider)
    )
  `);
  if (!hasColumn("agent_provider_extensions", "enabled")) {
    db.exec("ALTER TABLE agent_provider_extensions ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1))");
  }
  migrateAgentProviders(db);
  if (!hasColumn("agent_mcp_servers", "source_mcp_server_id")) {
    db.exec("ALTER TABLE agent_mcp_servers ADD COLUMN source_mcp_server_id INTEGER");
  }
  if (!hasColumn("agent_mcp_servers", "allowed_tools_json")) {
    db.exec("ALTER TABLE agent_mcp_servers ADD COLUMN allowed_tools_json TEXT");
  }
  if (hasColumn("agent_mcp_servers", "core")) {
    db.exec("ALTER TABLE agent_mcp_servers DROP COLUMN core");
  }
  if (!hasColumn("sessions", "project_environment_revision_id")) {
    db.exec("ALTER TABLE sessions ADD COLUMN project_environment_revision_id INTEGER REFERENCES project_environment_revisions(id)");
  }
  if (!hasColumn("sessions", "instructions_snapshot")) {
    db.exec("ALTER TABLE sessions ADD COLUMN instructions_snapshot TEXT NOT NULL DEFAULT ''");
  }
  if (!hasColumn("sessions", "storage_cleaned_at")) {
    db.exec("ALTER TABLE sessions ADD COLUMN storage_cleaned_at TEXT");
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS sessions_storage_cleanup_due
    ON sessions(updated_at, id)
    WHERE status = 'idle' AND storage_cleaned_at IS NULL
  `);
  for (const column of [
    "input_tokens",
    "output_tokens",
    "cached_read_tokens",
    "cached_write_tokens",
    "thought_tokens",
    "total_tokens"
  ]) {
    if (!hasColumn("sessions", column)) db.exec(`ALTER TABLE sessions ADD COLUMN ${column} INTEGER`);
  }
  if (!hasColumn("integration_webhook_receivers", "filter_json")) {
    db.exec("ALTER TABLE integration_webhook_receivers ADD COLUMN filter_json TEXT");
  }
  if (!hasColumn("integration_webhook_receivers", "filter_version")) {
    db.exec("ALTER TABLE integration_webhook_receivers ADD COLUMN filter_version INTEGER NOT NULL DEFAULT 1");
  }
  if (!hasColumn("integration_webhook_receivers", "debounce_seconds")) {
    db.exec("ALTER TABLE integration_webhook_receivers ADD COLUMN debounce_seconds INTEGER NOT NULL DEFAULT 60");
  }
  if (!hasColumn("integration_webhook_receipts", "batch_id")) {
    db.exec("ALTER TABLE integration_webhook_receipts ADD COLUMN batch_id INTEGER REFERENCES integration_webhook_batches(id)");
  }
  if (!hasColumn("integration_tasks", "event_sequences_json")) {
    db.exec("ALTER TABLE integration_tasks ADD COLUMN event_sequences_json TEXT NOT NULL DEFAULT '{}'");
  }
  if (!hasColumn("integration_endpoints", "next_delivery_order")) {
    db.exec("ALTER TABLE integration_endpoints ADD COLUMN next_delivery_order INTEGER NOT NULL DEFAULT 0");
  }
  if (!hasColumn("integration_tasks", "event_dispatch_orders_json")) {
    db.exec("ALTER TABLE integration_tasks ADD COLUMN event_dispatch_orders_json TEXT NOT NULL DEFAULT '{}'");
  }
  if (!hasColumn("webhook_deliveries", "dispatch_order")) {
    db.exec("ALTER TABLE webhook_deliveries ADD COLUMN dispatch_order INTEGER NOT NULL DEFAULT 0");
  }
  if (!hasColumn("integration_tasks", "public_notice_code")) {
    db.exec("ALTER TABLE integration_tasks ADD COLUMN public_notice_code TEXT");
  }
  if (!hasColumn("integration_tasks", "public_notice_message")) {
    db.exec("ALTER TABLE integration_tasks ADD COLUMN public_notice_message TEXT");
  }
  if (!hasColumn("integration_tasks", "public_notice_event_seq")) {
    db.exec("ALTER TABLE integration_tasks ADD COLUMN public_notice_event_seq INTEGER");
  }
  if (!hasColumn("integration_tasks", "encrypted_runtime_overrides")) {
    db.exec("ALTER TABLE integration_tasks ADD COLUMN encrypted_runtime_overrides TEXT");
  }
  if (!hasColumn("integration_tasks", "stop_reason")) {
    db.exec("ALTER TABLE integration_tasks ADD COLUMN stop_reason TEXT");
  }
  if (!hasColumn("integration_tasks", "structured_output_json")) {
    db.exec("ALTER TABLE integration_tasks ADD COLUMN structured_output_json TEXT");
  }
  if (!hasColumn("integration_tasks", "usage_json")) {
    db.exec("ALTER TABLE integration_tasks ADD COLUMN usage_json TEXT");
  }
  for (const column of [
    "input_tokens",
    "output_tokens",
    "cached_read_tokens",
    "cached_write_tokens",
    "thought_tokens",
    "total_tokens",
    "context_used_tokens",
    "context_window_tokens"
  ]) {
    if (!hasColumn("runs", column)) db.exec(`ALTER TABLE runs ADD COLUMN ${column} INTEGER`);
  }
  if (!hasColumn("runs", "resolved_model")) {
    db.exec("ALTER TABLE runs ADD COLUMN resolved_model TEXT");
  }
  if (!hasColumn("runs", "execution_context_id")) db.exec("ALTER TABLE runs ADD COLUMN execution_context_id INTEGER");
  if (!hasColumn("runs", "provider")) db.exec("ALTER TABLE runs ADD COLUMN provider TEXT");
  db.exec(`CREATE TABLE IF NOT EXISTS execution_contexts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    provider TEXT NOT NULL CHECK (provider IN ('claude_code', 'codex', 'hermes', 'deepseek_harness')),
    provider_session_id TEXT,
    legacy_storage_session_id INTEGER,
    usage_epoch_id TEXT,
    handoff TEXT,
    handoff_delivered_run_id INTEGER REFERENCES runs(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    retired_at TEXT
  )`);
  if (!hasColumn("execution_contexts", "legacy_storage_session_id")) {
    db.exec("ALTER TABLE execution_contexts ADD COLUMN legacy_storage_session_id INTEGER");
  }
  if (!hasColumn("execution_contexts", "handoff_delivered_run_id")) {
    db.exec("ALTER TABLE execution_contexts ADD COLUMN handoff_delivered_run_id INTEGER REFERENCES runs(id) ON DELETE SET NULL");
  }
  if (!hasColumn("execution_contexts", "usage_epoch_id")) {
    db.exec("ALTER TABLE execution_contexts ADD COLUMN usage_epoch_id TEXT");
  }
  db.exec(`CREATE TRIGGER IF NOT EXISTS execution_context_usage_epoch
    AFTER INSERT ON execution_contexts
    WHEN NEW.legacy_storage_session_id IS NULL AND NEW.usage_epoch_id IS NULL
    BEGIN
      UPDATE execution_contexts SET usage_epoch_id = 'session:' || NEW.session_id || ':context:' || NEW.id
      WHERE id = NEW.id;
    END`);
  db.exec("CREATE INDEX IF NOT EXISTS execution_contexts_session_recent ON execution_contexts(session_id, id DESC)");
  // A legacy native identity belongs to the business Session's current Provider
  // only. Historical Runs deliberately remain unbound: resets could have replaced
  // that native identity before this migration.
  db.exec(`INSERT INTO execution_contexts (session_id, provider, provider_session_id, legacy_storage_session_id, created_at)
    SELECT session.id, agent.provider, session.provider_session_id, session.id, session.updated_at
    FROM sessions session JOIN agents agent ON agent.id = session.agent_id
    WHERE session.provider_session_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM execution_contexts context WHERE context.session_id = session.id)`);
  // Historical Runs keep their immutable historical Provider but are not assigned a native context:
  // session.provider_session_id may have been reset and cannot prove ownership of an old Run.
  db.exec(`UPDATE runs SET provider = (
    SELECT agent.provider FROM sessions session JOIN agents agent ON agent.id = session.agent_id
    WHERE session.id = runs.session_id
  ) WHERE provider IS NULL`);
  if (!hasColumn("runs", "skills_revision")) {
    db.exec("ALTER TABLE runs ADD COLUMN skills_revision TEXT");
  }
  if (!hasColumn("runs", "rtk_snapshot_json")) db.exec("ALTER TABLE runs ADD COLUMN rtk_snapshot_json TEXT");
  if (!hasColumn("runs", "events_pruned_at")) db.exec("ALTER TABLE runs ADD COLUMN events_pruned_at TEXT");
  if (!hasColumn("runs", "events_pruned_through_seq")) db.exec("ALTER TABLE runs ADD COLUMN events_pruned_through_seq INTEGER NOT NULL DEFAULT 0");
  // Snapshot of the global usage-analysis switch when the Run starts; historical Runs were analyzed.
  if (!hasColumn("runs", "usage_analysis_enabled")) db.exec("ALTER TABLE runs ADD COLUMN usage_analysis_enabled INTEGER NOT NULL DEFAULT 1 CHECK (usage_analysis_enabled IN (0, 1))");
  // Recovery and legacy accounting must not read historical prompt/result bodies.
  db.exec(`
    CREATE INDEX IF NOT EXISTS runs_status_queue ON runs(status, created_at, id, session_id);
    CREATE INDEX IF NOT EXISTS runs_legacy_usage ON runs(
      session_id, id, started_at, input_tokens, output_tokens, total_tokens,
      cached_read_tokens, cached_write_tokens, thought_tokens)
      WHERE input_tokens IS NOT NULL OR output_tokens IS NOT NULL OR total_tokens IS NOT NULL
        OR cached_read_tokens IS NOT NULL OR cached_write_tokens IS NOT NULL OR thought_tokens IS NOT NULL;
    CREATE INDEX IF NOT EXISTS sessions_legacy_usage ON sessions(
      agent_id, id, input_tokens, output_tokens, total_tokens,
      cached_read_tokens, cached_write_tokens, thought_tokens)
      WHERE input_tokens IS NOT NULL OR output_tokens IS NOT NULL OR total_tokens IS NOT NULL
        OR cached_read_tokens IS NOT NULL OR cached_write_tokens IS NOT NULL OR thought_tokens IS NOT NULL;
  `);
};
