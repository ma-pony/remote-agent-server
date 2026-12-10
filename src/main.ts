import { HostUsageCapture } from "./agent-usage/capture/host-capture.js";
import { takeCaptureSecrets } from "./agent-usage/capture/config.js";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type Database from "better-sqlite3";
import type { FastifyInstance } from "fastify";
import { ZodError } from "zod";

import { buildApp } from "./app.js";
import { ManagedUsageSources } from "./agent-usage/managed-sources.js";
import { loadConfig, type AppConfig } from "./config.js";
import { migrate, openDatabase } from "./db.js";
import { readEnvironmentFile } from "./environment-file.js";
import { EventStore } from "./events/event-store.js";
import { IntegrationProjection } from "./integrations/integration-projection.js";
import { IntegrationStore } from "./integrations/integration-store.js";
import { WebhookDispatcher } from "./integrations/webhook-dispatcher.js";
import { McpManager } from "./mcp/mcp-manager.js";
import { SecretStore } from "./mcp/secret-store.js";
import { ConcurrencySettingsStore } from "./settings/concurrency-settings-store.js";
import { AcpxAgentRuntime } from "./runtime/acpx-runtime.js";
import { SystemProviderSessionCleaner } from "./runtime/provider-session-cleaner.js";
import { ProjectEnvironmentStore } from "./project-environments/project-environment-store.js";
import { ProviderExtensionManager } from "./provider-extensions/provider-extension-manager.js";
import type { AgentRuntime } from "./runtime/agent-runtime.js";
import { applyServicePath, removeServiceSecretsFromEnvironment } from "./runtime/service-path.js";
import { RunRepository } from "./runs/run-repository.js";
import { recoverIncompleteSessions } from "./sessions/session-manager.js";
import { recoverSessionMaintenance } from "./sessions/session-maintenance.js";
import { assertWebBuildAvailable } from "./web-build.js";
import { createWorkspaceManager } from "./workspaces/create-workspace-manager.js";
import { type FileSystemInspector } from "./workspaces/apfs-workspace.js";
import type { CommandRunner } from "./workspaces/workspace-manager.js";

export type StartServerOptions = {
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  runtime?: AgentRuntime;
  commandRunner?: CommandRunner;
  fileSystemInspector?: FileSystemInspector;
  listen?: (app: FastifyInstance, config: AppConfig) => Promise<unknown>;
  installSignalHandlers?: boolean;
  exitProcess?: (code: number) => void;
  webhookFetch?: typeof fetch;
};

export type RunningServer = {
  app: FastifyInstance;
  db: Database.Database;
  runRepository: RunRepository;
  close(): Promise<void>;
};

const defaultListen = (app: FastifyInstance, config: AppConfig): Promise<string> =>
  app.listen({ host: config.host, port: config.port });

/**
 * Boots the single-process service in recovery-safe order.
 */
export const startServer = async (options: StartServerOptions = {}): Promise<RunningServer> => {
  const config = loadConfig(options.env ?? process.env);
  const captureKeys = takeCaptureSecrets(config.usageCaptureUpstreams ?? {}, options.env ?? process.env);
  for (const upstream of Object.values(config.usageCaptureUpstreams ?? {})) delete process.env[upstream.apiKeyEnv];
  removeServiceSecretsFromEnvironment(process.env);
  mkdirSync(config.dataDir, { recursive: true });
  mkdirSync(dirname(config.databasePath), { recursive: true });
  mkdirSync(config.projectEnvironmentsRoot, { recursive: true });
  mkdirSync(config.sessionsRoot, { recursive: true });
  const db = openDatabase(config.databasePath);
  let app: FastifyInstance | undefined;

  try {
    migrate(db, {
      dataDir: config.dataDir,
      projectEnvironmentsRoot: config.projectEnvironmentsRoot,
      sessionsRoot: config.sessionsRoot
    }, {
      globalRunConcurrency: config.maxConcurrentRuns,
      webhookConcurrency: config.maxConcurrentWebhookDeliveries,
      environmentBuildConcurrency: config.maxConcurrentEnvironmentBuilds,
      runTimeoutMinutes: Math.round((config.runTimeoutMs ?? 60 * 60 * 1000) / (60 * 1000)),
      sessionStorageRetentionHours: Math.round(config.sessionRetentionMs / (60 * 60 * 1000))
    });
    const workspaceManager = createWorkspaceManager({
      platform: options.platform,
      projectEnvironmentsRoot: config.projectEnvironmentsRoot,
      sessionsRoot: config.sessionsRoot,
      commandRunner: options.commandRunner,
      fileSystemInspector: options.fileSystemInspector
    });
    await workspaceManager.check();
    const usageSources = new ManagedUsageSources(db, config);
    const usageCapture = new HostUsageCapture(usageSources.collector, config.usageCaptureUpstreams ?? {}, captureKeys);
    await recoverIncompleteSessions(db, workspaceManager);
    await recoverSessionMaintenance({
      db,
      workspaceManager,
      usageCollector: usageSources.collector,
      providerSessionCleaner: new SystemProviderSessionCleaner(config.dataDir)
    });

    const projectEnvironmentStore = new ProjectEnvironmentStore({ db });
    const interruptedRevisions = projectEnvironmentStore.recoverPreparing();
    for (const revision of interruptedRevisions) {
      if (revision.workspacePath === null) continue;
      try {
        await workspaceManager.removeRevision(revision.workspacePath);
        projectEnvironmentStore.clearRevisionWorkspacePath(revision.id);
      } catch (_error) {
        // The failed revision stays visible so its exact Workspace can be cleaned manually.
      }
    }
    const integrationStore = new IntegrationStore({ db });
    const concurrencySettingsStore = new ConcurrencySettingsStore(db);
    const secrets = SecretStore.open({ dataDir: config.dataDir });
    let eventStore!: EventStore;
    const integrationProjection = new IntegrationProjection({
      db,
      store: integrationStore,
      listEvents: (runId) => eventStore.list(runId, 0),
      decryptRuntimeOverrides: (encrypted) => {
        try {
          return JSON.parse(secrets.decrypt(encrypted)) as import("./integrations/runtime-overrides.js").TaskRuntimeOverrides;
        } catch {
          return undefined;
        }
      }
    });
    const runRepository = new RunRepository({ db, projection: integrationProjection });
    eventStore = new EventStore({ db, projection: integrationProjection });
    runRepository.recoverAfterRestart();
    integrationProjection.recover();
    const webhookDispatcher = new WebhookDispatcher({
      store: integrationStore,
      secrets,
      fetch: options.webhookFetch,
      concurrencySettings: concurrencySettingsStore
    });
    webhookDispatcher.recover();
    const providerExtensionManager = new ProviderExtensionManager({ db });
    const runtime = options.runtime ?? new AcpxAgentRuntime(config, undefined, providerExtensionManager, usageCapture);
    const mcpManager = new McpManager({ db, secrets });
    app = buildApp({
      usageSources,
      config,
      db,
      runtime,
      workspaceManager,
      runRepository,
      eventStore,
      projectEnvironmentStore,
      mcpManager,
      providerExtensionManager,
      integrationStore,
      integrationProjection,
      webhookDispatcher,
      concurrencySettingsStore,
      backgroundRtkChecks: options.runtime === undefined
    });

    let closing: Promise<void> | undefined;
    let onSignal: (() => void) | undefined;
    const close = (): Promise<void> => {
      closing ??= (async () => {
        try {
          await app!.close();
        } finally {
          if (onSignal !== undefined) {
            process.off("SIGINT", onSignal);
            process.off("SIGTERM", onSignal);
          }
          db.close();
        }
      })();
      return closing;
    };

    // Run readiness hooks (including queued-work dispatch) before binding the listener.
    // Background usage recovery schedules its owned continuation without blocking readiness.
    await app.ready();
    await (options.listen ?? defaultListen)(app, config);
    if (options.installSignalHandlers ?? true) {
      const exitProcess = options.exitProcess ?? ((code: number): never => process.exit(code));
      let signalHandled = false;
      onSignal = () => {
        if (signalHandled) return;
        signalHandled = true;
        process.off("SIGINT", onSignal!);
        process.off("SIGTERM", onSignal!);
        void close()
          .then(
            () => exitProcess(0),
            (error: unknown) => {
              console.error(error);
              exitProcess(1);
            }
          );
      };
      process.once("SIGINT", onSignal);
      process.once("SIGTERM", onSignal);
    }
    return { app, db, runRepository, close };
  } catch (error) {
    if (app !== undefined) {
      try {
        await app.close();
      } catch (_closeError) {
        // Startup failure remains authoritative.
      }
    }
    db.close();
    throw error;
  }
};

const isEntrypoint = process.argv[1] !== undefined
  && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  void (async () => {
    const environment = readEnvironmentFile(resolve(".env"), process.env);
    Object.assign(process.env, environment);
    removeServiceSecretsFromEnvironment(process.env);
    applyServicePath();
    if (process.env.NODE_ENV !== "development") {
      assertWebBuildAvailable(resolve(process.cwd(), "dist/web"));
    }
    await startServer({ env: environment });
  })().catch((error: unknown) => {
    console.error(error instanceof ZodError
      ? `Invalid configuration: ${error.issues.map((issue) => issue.path.join(".")).join(", ")}. Run pnpm run init for a new installation, or check .env and the service environment.`
      : error);
    process.exitCode = 1;
  });
}
