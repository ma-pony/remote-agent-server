import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import * as attachmentPreparation from "../src/attachments/prepare-attachments.js";
import { AgentManager } from "../src/agents/agent-manager.js";
import { HostUsageCollector } from "../src/agent-usage/host-collector.js";
import { UsageAnalysisSettingsStore } from "../src/settings/usage-analysis-settings-store.js";
import { ModelTokenizers } from "../src/agent-usage/core/tokenizers.js";
import { EventStore } from "../src/events/event-store.js";
import type {
  AgentRuntime,
  RuntimeEvent,
  RuntimeSession,
  RuntimeTurn,
  RuntimeTurnResult
} from "../src/runtime/agent-runtime.js";
import { BEST_EFFORT_TIMEOUT_MS } from "../src/runtime/bounded-operation.js";
import { RunExecutor } from "../src/runs/run-executor.js";
import { RunRepository } from "../src/runs/run-repository.js";
import { SessionManager } from "../src/sessions/session-manager.js";
import { BtrfsWorkspaceManager } from "../src/workspaces/btrfs-workspace.js";
import { createFakeRuntime, createTestDatabase } from "./helpers.js";

const tempDirectories: string[] = [];
const TEST_SESSION_ID = 1;

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
};

const setup = (
  runtime: AgentRuntime,
  prepare = vi.fn(() => ({ memory: "remember this", revision: "skills-v1" })),
  mcpPrepare = vi.fn(async () => []),
  runRepositoryOptions: Record<string, unknown> = {},
  providerExtensionRevision = vi.fn(async () => "extensions-v1"),
  runTimeoutMs?: number,
  runtimeSettings?: { getRuntime(): { runTimeoutMinutes: number; sessionStorageRetentionHours: number } },
  rtkManager?: import("../src/runs/run-executor.js").RunExecutorDependencies["rtkManager"],
  runtimeOverridesResolver?: import("../src/runs/run-executor.js").RunExecutorDependencies["runtimeOverridesResolver"]
) => {
  const root = mkdtempSync(join(tmpdir(), "remote-agent-executor-"));
  tempDirectories.push(root);
  const { db, seed } = createTestDatabase();
  const dataDir = join(root, "data");
  const workspacePath = join(root, "sessions", String(TEST_SESSION_ID), "workspace");
  mkdirSync(workspacePath, { recursive: true });
  mkdirSync(join(dirname(workspacePath), "browser"), { recursive: true });
  const agentManager = new AgentManager({ db, dataDir, runtime });
  const agent = agentManager.create({
    name: "Codex",
    provider: "codex",
    projectEnvironmentId: seed.projectEnvironment.id
  });
  const createdAt = "2026-08-12T00:00:00.000Z";
  db.prepare(
    "INSERT INTO sessions (id, agent_id, title, status, workspace_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
  ).run(TEST_SESSION_ID, agent.id, "Test session", "idle", workspacePath, createdAt, createdAt);
  const workspaceManager = new BtrfsWorkspaceManager({
    projectEnvironmentsRoot: join(root, "environments"),
    sessionsRoot: join(root, "sessions"),
    commandRunner: { run: async () => ({ stdout: "", stderr: "" }) }
  });
  const sessionManager = new SessionManager({ db, dataDir, agentManager, runtime, workspaceManager });
  const runRepository = new RunRepository({ db, ...runRepositoryOptions });
  const eventStore = new EventStore({ db });
  const run = runRepository.create({ sessionId: TEST_SESSION_ID, input: "修复问题" });
  const skillProjector = { prepare };
  const usageCollector = new HostUsageCollector(db);
  const executor = new RunExecutor({
    rtkManager,
    runtime,
    skillProjector,
    runRepository,
    eventStore,
    sessionManager,
    mcpPreparer: { prepare: mcpPrepare },
    providerExtensionManager: { revision: providerExtensionRevision, enabledSkills: vi.fn(async () => []) },
    runtimeSettings,
    runTimeoutMs,
    usageCollector,
    runtimeOverridesResolver
  });
  return {
    db,
    eventStore,
    executor,
    prepare,
    providerExtensionRevision,
    run,
    runRepository,
    sessionManager,
    usageCollector,
    workspacePath
  };
};

afterEach(() => {
  tempDirectories.splice(0).forEach((directory) => rmSync(directory, { force: true, recursive: true }));
});

describe("RunExecutor", () => {
  it("resets only the Provider context when a Task requests it", async () => {
    const runtime = createFakeRuntime({ providerSessionId: "fresh-provider-session" });
    runtime.reset = vi.fn(async () => undefined);
    const h = setup(runtime, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      () => ({ execution: { resetProviderContext: true } }));
    try {
      h.sessionManager.saveExecutionContextProviderSessionId(h.run.executionContextId!, "old-provider-session");
      const completed = await h.executor.execute(h.run.id);
      expect(completed).toMatchObject({ status: "succeeded" });
      expect(runtime.reset).toHaveBeenCalledWith(expect.objectContaining({
        sessionId: TEST_SESSION_ID, executionContextId: expect.any(Number), providerSessionId: "old-provider-session"
      }));
      expect(h.runRepository.get(h.run.id)).toMatchObject({ status: "succeeded" });
      expect(h.sessionManager.get(TEST_SESSION_ID)).toMatchObject({
        status: "idle", workspacePath: h.workspacePath, providerSessionId: "fresh-provider-session"
      });
      const contexts = h.db.prepare("SELECT id, retired_at, usage_epoch_id FROM execution_contexts WHERE session_id = ? ORDER BY id").all(TEST_SESSION_ID) as Array<{ id: number; retired_at: string | null; usage_epoch_id: string }>;
      expect(contexts).toHaveLength(2);
      expect(contexts[0]).toMatchObject({ id: h.run.executionContextId, retired_at: expect.any(String) });
      expect(contexts[1]).toMatchObject({ retired_at: null, usage_epoch_id: expect.any(String) });
      expect(contexts[1]!.usage_epoch_id).not.toBe(contexts[0]!.usage_epoch_id);
    } finally { h.db.close(); }
  });

  it("does not resume a discarded Provider context after reset fails", async () => {
    const runtime = createFakeRuntime();
    runtime.reset = vi.fn(async () => { throw new Error("reset failed"); });
    runtime.ensureSession = vi.fn(runtime.ensureSession);
    const h = setup(runtime, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      () => ({ execution: { resetProviderContext: true } }));
    try {
      h.sessionManager.saveExecutionContextProviderSessionId(h.run.executionContextId!, "old-provider-session");
      expect(await h.executor.execute(h.run.id)).toMatchObject({ status: "failed", error: "runtime_reset_failed" });
      expect(runtime.ensureSession).not.toHaveBeenCalled();
      const contexts = h.db.prepare("SELECT provider_session_id, retired_at FROM execution_contexts WHERE session_id = ? ORDER BY id").all(TEST_SESSION_ID) as Array<{ provider_session_id: string | null; retired_at: string | null }>;
      expect(contexts).toEqual([{ provider_session_id: "old-provider-session", retired_at: expect.any(String) }, { provider_session_id: null, retired_at: null }]);
    } finally { h.db.close(); }
  });

  it("does not reset a queued Run's Provider context after its Agent is disabled", async () => {
    const runtime = createFakeRuntime();
    runtime.reset = vi.fn(async () => undefined);
    runtime.ensureSession = vi.fn(runtime.ensureSession);
    const h = setup(runtime, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      () => ({ execution: { resetProviderContext: true } }));
    try {
      h.sessionManager.saveExecutionContextProviderSessionId(h.run.executionContextId!, "old-provider-session");
      h.db.prepare("UPDATE agents SET enabled = 0 WHERE id = (SELECT agent_id FROM sessions WHERE id = ?)").run(TEST_SESSION_ID);

      expect(await h.executor.execute(h.run.id)).toMatchObject({ status: "failed", error: "agent_disabled" });
      expect(runtime.reset).not.toHaveBeenCalled();
      expect(runtime.ensureSession).not.toHaveBeenCalled();
      expect(h.db.prepare("SELECT provider_session_id, retired_at FROM execution_contexts WHERE id = ?").get(h.run.executionContextId))
        .toEqual({ provider_session_id: "old-provider-session", retired_at: null });
      expect(h.sessionManager.get(TEST_SESSION_ID)?.providerSessionId).toBe("old-provider-session");
    } finally { h.db.close(); }
  });

  it("does not let a late reset after timeout alter the next queued Run", async () => {
    vi.useFakeTimers();
    const reset = deferred<void>();
    const runtime = createFakeRuntime({ providerSessionId: "fresh-provider-session" });
    runtime.reset = vi.fn(() => reset.promise);
    runtime.ensureSession = vi.fn(runtime.ensureSession);
    let resetRunId = 0;
    const h = setup(runtime, undefined, undefined, undefined, undefined, 100, undefined, undefined,
      (runId) => runId === resetRunId ? { execution: { resetProviderContext: true } } : undefined);
    resetRunId = h.run.id;
    try {
      h.sessionManager.saveExecutionContextProviderSessionId(h.run.executionContextId!, "old-provider-session");
      const first = h.executor.execute(h.run.id);
      await vi.advanceTimersByTimeAsync(100);
      expect(await first).toMatchObject({ status: "failed", error: "run_timed_out" });
      reset.resolve();
      await Promise.resolve();
      const second = h.runRepository.create({ sessionId: TEST_SESSION_ID, input: "next" });
      expect(await h.executor.execute(second.id)).toMatchObject({ status: "succeeded" });
      const lastInput = (runtime.ensureSession as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0] as { executionContextId: number; providerSessionId: string | null };
      expect(lastInput).toMatchObject({ providerSessionId: null });
      expect(lastInput.executionContextId).not.toBe(h.run.executionContextId);
    } finally {
      h.db.close();
      vi.useRealTimers();
    }
  });
  it("binds A→B→A Runs to fresh native contexts and delivers a manual handoff only to B's first Turn", async () => {
    const runtime = createFakeRuntime({ result: { status: "completed" }, providerSessionId: "native" });
    runtime.ensureSession = vi.fn(runtime.ensureSession);
    runtime.startTurn = vi.fn(runtime.startTurn);
    const resolveForRun = vi.fn(async (provider: "codex" | "deepseek_harness") => ({
      requested: true,
      enabled: provider === "codex",
      version: "1.1.0",
      binaryPath: provider === "codex" ? "/private/rtk" : null,
      mode: provider === "codex" ? "hook" as const : "off" as const,
      reason: provider === "codex" ? null : "unsupported" as const
    }));
    const mcpServers = [{ name: "preserved", command: "node", args: ["server.js"], env: { API_TOKEN: "secret" } }];
    const mcpPrepare = vi.fn(async () => mcpServers);
    const h = setup(runtime, undefined, mcpPrepare, {}, undefined, undefined, undefined, { resolveForRun });

    await h.executor.execute(h.run.id);
    const first = h.runRepository.get(h.run.id)!;
    h.db.prepare("UPDATE agents SET provider = 'deepseek_harness' WHERE id = (SELECT agent_id FROM sessions WHERE id = ?)")
      .run(TEST_SESSION_ID);
    const b = h.runRepository.create({ sessionId: TEST_SESSION_ID, input: "continue B" });
    h.db.prepare("UPDATE execution_contexts SET handoff = ? WHERE id = ?").run("carry the checked findings", b.executionContextId);
    await h.executor.execute(b.id);
    const bSecond = h.runRepository.create({ sessionId: TEST_SESSION_ID, input: "second B" });
    await h.executor.execute(bSecond.id);
    h.db.prepare("UPDATE agents SET provider = 'codex' WHERE id = (SELECT agent_id FROM sessions WHERE id = ?)")
      .run(TEST_SESSION_ID);
    const aAgain = h.runRepository.create({ sessionId: TEST_SESSION_ID, input: "back to A" });
    await h.executor.execute(aAgain.id);

    const contexts = [first, b, bSecond, aAgain].map(run => run.executionContextId);
    expect(new Set(contexts).size).toBe(3);
    expect([first.provider, b.provider, bSecond.provider, aAgain.provider]).toEqual(["codex", "deepseek_harness", "deepseek_harness", "codex"]);
    expect(resolveForRun.mock.calls.map(([provider]) => provider)).toEqual(["codex", "deepseek_harness", "deepseek_harness", "codex"]);
    expect(runtime.ensureSession).toHaveBeenNthCalledWith(1, expect.objectContaining({ provider: "codex", executionContextId: first.executionContextId, storageKey: `context-${first.executionContextId}` }));
    expect(runtime.ensureSession).toHaveBeenNthCalledWith(2, expect.objectContaining({ provider: "deepseek_harness", executionContextId: b.executionContextId, storageKey: `context-${b.executionContextId}` }));
    expect(mcpPrepare).toHaveBeenCalledTimes(4);
    for (const [input] of (runtime.ensureSession as ReturnType<typeof vi.fn>).mock.calls) {
      expect(input.mcpServers).toEqual(mcpServers);
    }
    const texts = (runtime.startTurn as ReturnType<typeof vi.fn>).mock.calls.map(([input]) => input.text);
    expect(texts[1]).toContain("carry the checked findings");
    expect(texts[2]).not.toContain("carry the checked findings");
    expect(h.db.prepare("SELECT handoff_delivered_run_id FROM execution_contexts WHERE id = ?").get(b.executionContextId))
      .toEqual({ handoff_delivered_run_id: b.id });
    h.db.close();
  });

  it("resolves RTK when execution begins, passes the plan to Runtime, and persists a path-free snapshot", async () => {
    const runtime = createFakeRuntime();
    const ensure = vi.spyOn(runtime, "ensureSession");
    let enabled = false;
    const resolveForRun = vi.fn(async () => ({ requested: enabled, enabled, version: "1.1.0", mode: enabled ? "hook" as const : "off" as const,
      reason: enabled ? null : "disabled" as const, binaryPath: "/private-managed/1.1.0/rtk" }));
    const context = setup(runtime, undefined, undefined, {}, undefined, undefined, undefined, { resolveForRun });
    enabled = true;
    try {
      await context.executor.execute(context.run.id);
      expect(resolveForRun).toHaveBeenCalledOnce();
      expect(ensure).toHaveBeenCalledWith(expect.objectContaining({ rtk: expect.objectContaining({ enabled: true, binaryPath: "/private-managed/1.1.0/rtk" }) }));
      expect(context.runRepository.get(context.run.id)?.rtk).toEqual({ requested: true, enabled: true, version: "1.1.0", mode: "hook", reason: null });
      const stored = context.db.prepare("SELECT rtk_snapshot_json FROM runs WHERE id=?").get(context.run.id) as { rtk_snapshot_json: string };
      expect(stored.rtk_snapshot_json).not.toContain("private-managed");
    } finally { context.db.close(); }
  });

  it.each(["cancel", "timeout"] as const)("interrupts content counting on %s and leaves retained evidence for backfill", async mode => {
    vi.useFakeTimers();
    const waiting = deferred<void>();
    const result = deferred<RuntimeTurnResult>();
    const original = ModelTokenizers.prototype.countAsync;
    let countingSignal: AbortSignal | undefined;
    const count = vi.spyOn(ModelTokenizers.prototype, "countAsync").mockImplementation(function(text, model, provider, signal) {
      if (text !== "tool result awaiting counting") return original.call(this, text, model, provider, signal);
      countingSignal = signal;
      waiting.resolve();
      return new Promise((_, reject) => signal?.addEventListener("abort", () => reject(new Error("cancelled")), { once: true }));
    });
    const runtime = createFakeRuntime();
    runtime.startTurn = () => ({
      events: { async *[Symbol.asyncIterator]() {
        yield { type: "tool" as const, content: { toolCallId: "counting", kind: "read", status: "completed", rawOutput: "tool result awaiting counting" } };
      } },
      result: result.promise, cancel: async () => undefined, closeEvents: async () => undefined
    });
    runtime.cancel = async () => result.resolve({ status: "cancelled" });
    const h = setup(runtime, undefined, undefined, undefined, undefined, 1000);
    try {
      const execution = h.executor.execute(h.run.id);
      await vi.advanceTimersByTimeAsync(0);
      await waiting.promise;
      expect(countingSignal).toBeInstanceOf(AbortSignal);
      if (mode === "cancel") await h.executor.cancel(h.run.id);
      else await vi.advanceTimersByTimeAsync(1000);
      expect(await execution).toMatchObject(mode === "cancel" ? { status: "cancelled" } : { status: "failed", error: "run_timed_out" });
      expect(countingSignal?.aborted).toBe(true);
      expect(h.usageCollector.contentBackfill.status().status).toBe("pending");
      count.mockRestore();
      h.db.prepare("UPDATE agent_usage_runtime_backfills SET retry_after=0").run();
      await h.usageCollector.contentBackfill.step();
      expect(h.usageCollector.attribution.rankings({}, "builtin_tool")).toMatchObject([{ calls: 1, observedResultTokens: expect.any(Number) }]);
    } finally { count.mockRestore(); h.db.close(); vi.useRealTimers(); }
  });
  it("records prompt estimates after persisting the resolved model", async () => {
    const h = setup(createFakeRuntime());
    h.db.prepare("UPDATE agents SET provider_default_model = 'resolved-fixture-model'").run();
    try {
      await h.executor.execute(h.run.id);
      const row = h.db.prepare("SELECT COALESCE(t.estimate_json,c.estimate_json) AS estimate_json FROM agent_usage_conversation_content c LEFT JOIN agent_usage_token_estimates t ON t.id=c.estimate_id WHERE run_id=? AND category='user_prompt'").get(h.run.id) as { estimate_json: string };
      expect(JSON.parse(row.estimate_json)).toMatchObject({ model: "resolved-fixture-model" });
    } finally { h.db.close(); }
  });
  it("accounts for each terminal prompt once with analysis off and preserves context usage", async () => {
    const tokens = { inputTokens: 2000, cachedReadTokens: 1400, cachedWriteTokens: 100,
      outputTokens: 100, thoughtTokens: 30, totalTokens: 2100 };
    const runtime = createFakeRuntime({
      events: [{ type: "usage", usage: { contextUsedTokens: 555, totalTokens: 500 } }],
      result: { status: "cancelled", finalUsage: { normalizationProfile: "codex-acp-prompt-v1", tokens } }
    });
    const h = setup(runtime);
    new UsageAnalysisSettingsStore(h.db).update({ enabled: false });
    for (const n of [1, 2]) {
      const run = n === 1 ? h.run : h.runRepository.create({ sessionId: TEST_SESSION_ID, input: "again" });
      expect(await h.executor.execute(run.id)).toMatchObject({ status: "cancelled", usage: { ...tokens, contextUsedTokens: 555 } });
      expect(h.usageCollector.store.summary()).toMatchObject({
        accountingBasis: "turn_totals", unverifiedObservations: 0,
        usage: { totalTokens: 2100 * n, inputTotalTokens: 2000 * n, inputUncachedTokens: 500 * n, cacheReadTokens: 1400 * n }
      });
    }
    const [turn] = h.usageCollector.store.records();
    h.usageCollector.store.observe(h.usageCollector.binding(TEST_SESSION_ID), {
      ...turn!, sourceId: "native", eventId: "session-total", scope: "provider_session", semantics: "cumulative",
      executionId: null, coverageId: "session-total", occurredAt: null,
      metrics: { inputTotalTokens: 4000, outputTotalTokens: 200, totalTokens: 4200 }
    });
    expect(h.usageCollector.store.summary().usage.totalTokens).toBe(4200);
    h.db.close();
  });

  it.each([true, false])("uses quota only if available by timeout cleanup (during cleanup: %s)", async (settlesDuringCleanup) => {
    vi.useFakeTimers();
    const runtime = createFakeRuntime();
    const result = deferred<RuntimeTurnResult>();
    const settle = () => result.resolve({ status: "cancelled", finalUsage: {
      normalizationProfile: "test", tokens: { inputTokens: 9, outputTokens: 1, totalTokens: 10 }
    } });
    runtime.startTurn = () => ({
      events: { async *[Symbol.asyncIterator]() { yield { type: "usage" as const, usage: { contextUsedTokens: 400 } }; } },
      result: result.promise,
      cancel: async () => { if (settlesDuringCleanup) settle(); },
      closeEvents: async () => undefined
    });
    const h = setup(runtime, undefined, undefined, undefined, undefined, 100);
    try {
      const execution = h.executor.execute(h.run.id);
      await vi.advanceTimersByTimeAsync(100);
      expect(await execution).toMatchObject({ status: "failed", error: "run_timed_out",
        usage: { contextUsedTokens: 400, totalTokens: settlesDuringCleanup ? 10 : null } });
      settle();
      await result.promise;
      expect(h.usageCollector.store.summary().usage.totalTokens).toBe(settlesDuringCleanup ? 10 : null);
    } finally {
      h.db.close();
      vi.useRealTimers();
    }
  });

  it("persists usage immediately even when the following runtime event fails", async () => {
    const runtime = createFakeRuntime();
    const h = setup(runtime);
    runtime.startTurn = () => ({
      events: { async *[Symbol.asyncIterator]() {
        yield { type: "usage" as const, usage: { inputTokens: 123 } };
        expect(h.usageCollector.store.records({ namespace: h.usageCollector.namespace })[0]?.metrics.inputTotalTokens).toBe(123);
        throw new Error("runtime stream interrupted");
      } },
      result: new Promise<RuntimeTurnResult>(() => undefined), cancel: async () => undefined, closeEvents: async () => undefined
    });
    try {
      const result = await h.executor.execute(h.run.id);
      expect(result.status).toBe("failed");
      expect(h.usageCollector.store.records({ namespace: h.usageCollector.namespace })[0]?.metrics.inputTotalTokens).toBe(123);
      expect(h.eventStore.list(h.run.id, 0).some((event) => String(event.type) === "usage")).toBe(false);
    } finally { h.db.close(); }
  });
  it("records only reported tokens for a Run started while usage analysis is disabled", async () => {
    const h = setup(createFakeRuntime({ events: [
      { type: "message", stream: "output", text: "private reply" },
      { type: "tool", content: { toolCallId: "read-1", kind: "read", status: "completed", rawOutput: "private tool result" } },
      { type: "usage", usage: { inputTokens: 123, outputTokens: 7 } }
    ] }));
    const settings = new UsageAnalysisSettingsStore(h.db);
    settings.update({ enabled: false });
    try {
      expect(await h.executor.execute(h.run.id)).toMatchObject({ status: "succeeded" });
      expect(h.usageCollector.store.records({ namespace: h.usageCollector.namespace })[0]?.metrics)
        .toMatchObject({ inputTotalTokens: 123, outputTotalTokens: 7 });
      expect(h.db.prepare("SELECT usage_analysis_enabled AS enabled FROM runs WHERE id = ?").get(h.run.id)).toEqual({ enabled: 0 });
      expect(h.db.prepare("SELECT COUNT(*) AS total FROM agent_usage_conversation_content WHERE run_id = ?").get(h.run.id)).toEqual({ total: 0 });
      expect(h.usageCollector.attribution.rankings({}, "builtin_tool")).toEqual([]);
      expect(h.usageCollector.runtimeCapabilities.stageCounts({ namespace: h.usageCollector.namespace })).toEqual([]);
      // Re-enabling never replays the disabled Run from its retained events.
      settings.update({ enabled: true });
      expect(await h.usageCollector.contentBackfill.step()).toBe(false);
      expect(h.db.prepare("SELECT COUNT(*) AS total FROM agent_usage_runtime_backfills WHERE run_id = ?").get(h.run.id)).toEqual({ total: 0 });
      expect(h.usageCollector.attribution.rankings({}, "builtin_tool")).toEqual([]);
    } finally { h.db.close(); }
  });
  it("persists the projected Skill fingerprint on the executed Run", async () => {
    const runtime = createFakeRuntime();
    const result = setup(runtime);
    try {
      expect(result.runRepository.get(result.run.id)?.skillsRevision).toBeNull();
      await result.executor.execute(result.run.id);
      expect(result.runRepository.get(result.run.id)).toMatchObject({ status: "succeeded", skillsRevision: "skills-v1" });
    } finally { result.db.close(); }
  });
  it("registers managed and native plugin Skills before the turn and feeds tool evidence", async () => {
    const skillDirectory = "/projected/skills/review";
    const nativeDirectory = "/projected/plugins/review/skills/native";
    const runtime = createFakeRuntime({ events: [
      { type: "tool", content: {
        toolCallId: "read-skill", kind: "read", status: "in_progress",
        rawInput: { path: `${skillDirectory}/SKILL.md` }
      } },
      { type: "tool", content: {
        toolCallId: "read-skill", status: "completed", rawOutput: "done"
      } },
      { type: "tool", content: {
        toolCallId: "read-native-skill", kind: "read", status: "completed",
        rawInput: { path: `${nativeDirectory}/SKILL.md` }, rawOutput: "native"
      } }
    ] });
    const prepare = vi.fn(() => ({
      memory: "remember this",
      revision: "skills-v1",
      projectedSkills: [{
        id: "review",
        name: "Review",
        revision: "a".repeat(64),
        source: "git",
        skillMdPath: `${skillDirectory}/SKILL.md`,
        directoryAliases: [skillDirectory]
      }]
    }));
    const result = setup(runtime, prepare);
    runtime.ensureSession = vi.fn(async () => {
      expect(result.usageCollector.runtimeCapabilities.stageCounts({ namespace: result.usageCollector.namespace }))
        .toContainEqual(expect.objectContaining({ stage: "catalog_visible", count: 1 }));
      return { providerSessionId: null, projectedSkills: [{
        id: "native", name: "Native", revision: "native-v1", source: "plugin",
        pluginId: "review@official", pluginName: "Review plugin",
        skillMdPath: `${nativeDirectory}/SKILL.md`, directoryAliases: [nativeDirectory]
      }] };
    });
    try {
      await result.executor.execute(result.run.id);
      expect(result.usageCollector.attribution.rankings({ namespace: result.usageCollector.namespace }, "skill"))
        .toEqual(expect.arrayContaining([
          expect.objectContaining({ capability: expect.objectContaining({ id: "review" }), calls: 1, successes: 1, rawResultBytes: 4 }),
          expect.objectContaining({ capability: expect.objectContaining({ id: "native" }), calls: 1, successes: 1, rawResultBytes: 6 })
        ]));
      expect(result.usageCollector.attribution.rankings({ namespace: result.usageCollector.namespace }, "plugin"))
        .toEqual([expect.objectContaining({ calls: 1, rawResultBytes: 6 })]);
      expect(result.usageCollector.runtimeCapabilities.stageCounts({ namespace: result.usageCollector.namespace }))
        .toEqual(expect.arrayContaining([
          expect.objectContaining({ stage: "catalog_visible", count: 1 }),
          expect.objectContaining({ stage: "body_read", count: 1 })
        ]));
    } finally { result.db.close(); }
  });
  it("使用在线配置的 Run 硬超时终止 Turn、释放 Runtime 并稳定失败", async () => {
    vi.useFakeTimers();
    try {
      const cancel = vi.fn(async () => undefined);
      const closeEvents = vi.fn(async () => undefined);
      const releaseSession = vi.fn(async () => undefined);
      const runtime = createFakeRuntime();
      runtime.releaseSession = releaseSession;
      runtime.startTurn = (): RuntimeTurn => ({
        events: {
          [Symbol.asyncIterator]() {
            return { next: () => new Promise<IteratorResult<RuntimeEvent>>(() => undefined) };
          }
        },
        result: new Promise<RuntimeTurnResult>(() => undefined),
        cancel,
        closeEvents
      });
      const runtimeSettings = {
        getRuntime: vi.fn(() => ({ runTimeoutMinutes: 1, sessionStorageRetentionHours: 168 }))
      };
      const setupResult = setup(runtime, undefined, undefined, undefined, undefined, 10 * 60_000, runtimeSettings);

      const execution = setupResult.executor.execute(setupResult.run.id);
      await vi.advanceTimersByTimeAsync(60_000 + BEST_EFFORT_TIMEOUT_MS * 3);
      await execution;

      expect(cancel).toHaveBeenCalledTimes(1);
      expect(closeEvents).toHaveBeenCalledTimes(1);
      expect(runtimeSettings.getRuntime).toHaveBeenCalledTimes(1);
      expect(releaseSession).toHaveBeenCalledWith(TEST_SESSION_ID);
      expect(setupResult.runRepository.get(setupResult.run.id)).toMatchObject({
        status: "failed",
        error: "run_timed_out"
      });
      expect(setupResult.sessionManager.get(TEST_SESSION_ID)?.status).toBe("idle");
      expect(vi.getTimerCount()).toBe(0);
      setupResult.db.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("Run 硬超时后回填取消阶段排出的 usage 事件或已采集的请求账本用量", async () => {
    vi.useFakeTimers();
    try {
      let emitOnCancel: ((value: IteratorResult<RuntimeEvent>) => void) | undefined;
      let closed = false;
      const runtime = createFakeRuntime();
      runtime.releaseSession = vi.fn(async () => undefined);
      runtime.startTurn = (): RuntimeTurn => ({
        events: {
          [Symbol.asyncIterator]() {
            return {
              next: () => closed
                ? Promise.resolve({ done: true as const, value: undefined })
                : new Promise<IteratorResult<RuntimeEvent>>((resolve) => { emitOnCancel = resolve; })
            };
          }
        },
        result: new Promise<RuntimeTurnResult>(() => undefined),
        cancel: async () => {
          emitOnCancel?.({
            done: false,
            value: {
              type: "usage",
              usage: { inputTokens: 120_000, cachedReadTokens: 100_000, outputTokens: 3_000, totalTokens: 123_000 }
            }
          });
          emitOnCancel = undefined;
        },
        closeEvents: async () => { closed = true; }
      });
      const setupResult = setup(runtime, undefined, undefined, undefined, undefined, 60_000);

      const execution = setupResult.executor.execute(setupResult.run.id);
      await vi.advanceTimersByTimeAsync(60_000 + BEST_EFFORT_TIMEOUT_MS * 3);
      const finished = await execution;

      expect(finished).toMatchObject({
        status: "failed",
        error: "run_timed_out",
        usage: expect.objectContaining({ inputTokens: 120_000, cachedReadTokens: 100_000, outputTokens: 3_000, totalTokens: 123_000 })
      });
      setupResult.db.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("Run 硬超时且子进程未返回最终 usage 时从已采集的 model_request 账本回填 Token", async () => {
    vi.useFakeTimers();
    try {
      const runtime = createFakeRuntime();
      runtime.releaseSession = vi.fn(async () => undefined);
      let observedRunId = 0;
      let collector: InstanceType<typeof import("../src/agent-usage/host-collector.js").HostUsageCollector> | undefined;
      runtime.startTurn = (input): RuntimeTurn => {
        observedRunId = input.requestId;
        const binding = collector!.binding(TEST_SESSION_ID);
        const epoch = collector!.epoch(TEST_SESSION_ID);
        collector!.store.observe(binding, {
          eventId: "req-1", sourceId: "http_capture", sourceVersion: "1", sourcePriority: 10,
          scope: "model_request", semantics: "delta", coverageId: "req-1", invocationId: "openai:req-1",
          executionId: String(observedRunId), providerEpochId: epoch, occurredAt: new Date().toISOString(),
          finality: "final", revision: 1, measurement: "reported", normalizationProfile: "openai-chat-v1",
          runtimeKind: "hermes",
          metrics: {
            inputTotalTokens: 200_000, inputUncachedTokens: 20_000, cacheReadTokens: 180_000, cacheWriteTokens: 0,
            outputTotalTokens: 5_000, reasoningOutputTokens: 1_000, totalTokens: 205_000
          }
        });
        return {
          events: {
            [Symbol.asyncIterator]() {
              return { next: () => new Promise<IteratorResult<RuntimeEvent>>(() => undefined) };
            }
          },
          result: new Promise<RuntimeTurnResult>(() => undefined),
          cancel: async () => undefined,
          closeEvents: async () => undefined
        };
      };
      const setupResult = setup(runtime, undefined, undefined, undefined, undefined, 60_000);
      collector = setupResult.usageCollector;

      const execution = setupResult.executor.execute(setupResult.run.id);
      await vi.advanceTimersByTimeAsync(60_000 + BEST_EFFORT_TIMEOUT_MS * 3);
      const finished = await execution;

      expect(finished).toMatchObject({
        status: "failed",
        error: "run_timed_out",
        usage: expect.objectContaining({
          inputTokens: 200_000, cachedReadTokens: 180_000, outputTokens: 5_000, thoughtTokens: 1_000, totalTokens: 205_000
        })
      });
      expect(collector.capturedRunUsage(TEST_SESSION_ID, setupResult.run.id)).toMatchObject({
        completeness: "partial",
        tokens: expect.objectContaining({ totalTokens: 205_000 })
      });
      setupResult.db.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("Run 硬超时取消期间队列中先有普通事件再有 usage 事件时仍能排空，且取消超时后禁止迟到写入", async () => {
    vi.useFakeTimers();
    try {
      const queued: RuntimeEvent[] = [];
      let resumeNext: ((value: IteratorResult<RuntimeEvent>) => void) | undefined;
      let closed = false;
      const runtime = createFakeRuntime();
      runtime.releaseSession = vi.fn(async () => undefined);
      runtime.startTurn = (): RuntimeTurn => ({
        events: {
          [Symbol.asyncIterator]() {
            return {
              next: () => {
                if (queued.length > 0) return Promise.resolve({ done: false as const, value: queued.shift()! });
                if (closed) return Promise.resolve({ done: true as const, value: undefined });
                return new Promise<IteratorResult<RuntimeEvent>>((resolve) => { resumeNext = resolve; });
              }
            };
          }
        },
        result: new Promise<RuntimeTurnResult>(() => undefined),
        cancel: async () => {
          queued.push(
            { type: "tool", content: { toolCallId: "call-1", status: "failed" } },
            {
              type: "usage",
              usage: { inputTokens: 80_000, cachedReadTokens: 60_000, outputTokens: 2_000, totalTokens: 82_000 }
            }
          );
          resumeNext?.({ done: false, value: { type: "message", stream: "output", text: "partial tail" } });
          resumeNext = undefined;
        },
        closeEvents: async () => { closed = true; }
      });
      const setupResult = setup(runtime, undefined, undefined, undefined, undefined, 60_000);

      const execution = setupResult.executor.execute(setupResult.run.id);
      await vi.advanceTimersByTimeAsync(60_000 + BEST_EFFORT_TIMEOUT_MS * 3);
      const finished = await execution;

      expect(finished).toMatchObject({
        status: "failed",
        error: "run_timed_out",
        usage: expect.objectContaining({ inputTokens: 80_000, cachedReadTokens: 60_000, outputTokens: 2_000, totalTokens: 82_000 })
      });
      setupResult.db.close();
    } finally {
      vi.useRealTimers();
    }

    vi.useFakeTimers();
    try {
      let releaseHungCancel: (() => void) | undefined;
      let lateNext: ((value: IteratorResult<RuntimeEvent>) => void) | undefined;
      const runtime = createFakeRuntime();
      runtime.releaseSession = vi.fn(async () => undefined);
      runtime.startTurn = (): RuntimeTurn => ({
        events: {
          [Symbol.asyncIterator]() {
            return {
              next: () => new Promise<IteratorResult<RuntimeEvent>>((resolve) => { lateNext = resolve; })
            };
          }
        },
        result: new Promise<RuntimeTurnResult>(() => undefined),
        cancel: () => new Promise<void>((resolve) => {
          releaseHungCancel = () => {
            lateNext?.({
              done: false,
              value: { type: "usage", usage: { inputTokens: 99_000, outputTokens: 1_000, totalTokens: 100_000 } }
            });
            resolve();
          };
        }),
        closeEvents: async () => undefined
      });
      const setupResult = setup(runtime, undefined, undefined, undefined, undefined, 60_000);
      const recordSpy = vi.spyOn(setupResult.usageCollector, "recordRunUsage");

      const execution = setupResult.executor.execute(setupResult.run.id);
      await vi.advanceTimersByTimeAsync(60_000 + BEST_EFFORT_TIMEOUT_MS * 4);
      const finished = await execution;
      expect(finished.usage).toBeNull();
      expect(recordSpy).not.toHaveBeenCalled();

      releaseHungCancel?.();
      for (let tick = 0; tick < 16; tick += 1) await Promise.resolve();
      expect(recordSpy).not.toHaveBeenCalled();
      expect(setupResult.runRepository.get(setupResult.run.id)?.usage).toBeNull();
      setupResult.db.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("capturedRunUsage 与对外 Task usage 投影区分完整请求覆盖与部分已观测下限", () => {
    const setupResult = setup(createFakeRuntime());
    try {
      setupResult.db.exec(`CREATE TABLE IF NOT EXISTS agent_usage_captures (
        id TEXT PRIMARY KEY, namespace TEXT NOT NULL, agent_id TEXT NOT NULL, session_id TEXT NOT NULL, epoch_id TEXT NOT NULL,
        execution_id TEXT, runtime_kind TEXT NOT NULL, started_at TEXT NOT NULL, status TEXT NOT NULL, error_code TEXT)`);
      const binding = setupResult.usageCollector.binding(TEST_SESSION_ID);
      const epoch = setupResult.usageCollector.epoch(TEST_SESSION_ID);
      const runId = setupResult.run.id;
      setupResult.usageCollector.store.observe(binding, {
        eventId: "cap-1", sourceId: "http_capture", sourceVersion: "1", sourcePriority: 10,
        scope: "model_request", semantics: "delta", coverageId: "cap-1", invocationId: "responses:resp-1",
        executionId: String(runId), providerEpochId: epoch, occurredAt: new Date().toISOString(),
        finality: "final", revision: 1, measurement: "reported", normalizationProfile: "openai-responses-v1",
        runtimeKind: "codex",
        metrics: {
          inputTotalTokens: 50_000, inputUncachedTokens: 10_000, cacheReadTokens: 40_000, cacheWriteTokens: 0,
          outputTotalTokens: 2_000, reasoningOutputTokens: 500, totalTokens: 52_000
        }
      });

      setupResult.db.prepare("INSERT INTO agent_usage_captures VALUES (?, ?, ?, ?, ?, ?, 'codex', ?, 'observed', NULL)")
        .run("cap-1", binding.namespace, binding.agentId, binding.sessionId, epoch, String(runId), new Date().toISOString());
      expect(setupResult.usageCollector.capturedRunUsage(TEST_SESSION_ID, runId)).toEqual({
        completeness: "complete",
        tokens: {
          inputTokens: 50_000, cachedReadTokens: 40_000, cachedWriteTokens: 0,
          outputTokens: 2_000, thoughtTokens: 500, totalTokens: 52_000
        }
      });

      setupResult.db.prepare("INSERT INTO agent_usage_captures VALUES (?, ?, ?, ?, ?, ?, 'codex', ?, 'pending', NULL)")
        .run("cap-2", binding.namespace, binding.agentId, binding.sessionId, epoch, String(runId), new Date().toISOString());
      expect(setupResult.usageCollector.capturedRunUsage(TEST_SESSION_ID, runId)?.completeness).toBe("partial");
    } finally {
      setupResult.db.close();
    }
  });

  it("Run 硬超时覆盖 Workspace 和 MCP 等 Turn 前准备阶段", async () => {
    vi.useFakeTimers();
    const preparation = deferred<void>();
    let execution: Promise<unknown> | undefined;
    try {
      const runtime = createFakeRuntime({ result: { status: "completed" } });
      runtime.startTurn = vi.fn(runtime.startTurn);
      const setupResult = setup(runtime, undefined, undefined, undefined, undefined, 60_000);
      const revision = setupResult.db.prepare(
        "SELECT current_revision_id AS id FROM project_environments LIMIT 1"
      ).get() as { id: number };
      setupResult.db.prepare("UPDATE sessions SET project_environment_revision_id = ? WHERE id = ?")
        .run(revision.id, TEST_SESSION_ID);
      const ensureWorkspacePrepared = vi.spyOn(setupResult.sessionManager, "ensureWorkspacePrepared")
        .mockImplementation(() => preparation.promise);

      execution = setupResult.executor.execute(setupResult.run.id);
      await vi.waitFor(() => expect(ensureWorkspacePrepared).toHaveBeenCalledWith(TEST_SESSION_ID, expect.any(AbortSignal)));
      await vi.advanceTimersByTimeAsync(60_000 + BEST_EFFORT_TIMEOUT_MS);

      expect(setupResult.runRepository.get(setupResult.run.id)).toMatchObject({
        status: "failed",
        error: "run_timed_out"
      });
      expect(runtime.startTurn).not.toHaveBeenCalled();
      setupResult.db.close();
    } finally {
      preparation.resolve();
      await execution;
      vi.useRealTimers();
    }
  });

  it.each(["runtime initialization", "attachment preparation"] as const)("releases the Runtime Session when cancelled during %s", async stage => {
    const entered = deferred<void>();
    const ensured = deferred<RuntimeSession>();
    const attachments = deferred<Awaited<ReturnType<typeof attachmentPreparation.prepareAttachments>>>();
    const runtime = createFakeRuntime();
    if (stage === "runtime initialization") runtime.ensureSession = vi.fn(() => {
      entered.resolve();
      return ensured.promise;
    });
    const prepare = stage === "attachment preparation" ? vi.spyOn(attachmentPreparation, "prepareAttachments").mockImplementation(() => {
      entered.resolve();
      return attachments.promise;
    }) : undefined;
    runtime.releaseSession = vi.fn(async () => undefined);
    runtime.startTurn = vi.fn(runtime.startTurn);
    const h = setup(runtime);
    const execution = h.executor.execute(h.run.id);
    try {
      await entered.promise;
      await h.executor.cancel(h.run.id);
      ensured.resolve({ providerSessionId: "cancelled-provider-session" });
      attachments.resolve({ text: h.run.input });
      expect(await execution).toMatchObject({ status: "cancelled" });
      expect(runtime.startTurn).not.toHaveBeenCalled();
      expect(runtime.releaseSession).toHaveBeenCalledExactlyOnceWith(TEST_SESSION_ID);
      expect(h.sessionManager.get(TEST_SESSION_ID)).toMatchObject({ status: "idle", workspacePath: h.workspacePath });
    } finally {
      ensured.resolve({ providerSessionId: "cancelled-provider-session" });
      attachments.resolve({ text: h.run.input });
      await execution;
      prepare?.mockRestore();
      h.db.close();
    }
  });

  it("Runtime Session 在 Run 超时后才创建完成时仍会被释放", async () => {
    vi.useFakeTimers();
    const ensured = deferred<RuntimeSession>();
    try {
      const runtime = createFakeRuntime();
      runtime.ensureSession = vi.fn(() => ensured.promise);
      runtime.releaseSession = vi.fn(async () => undefined);
      runtime.startTurn = vi.fn(runtime.startTurn);
      const setupResult = setup(runtime, undefined, undefined, undefined, undefined, 60_000);

      const execution = setupResult.executor.execute(setupResult.run.id);
      await vi.waitFor(() => expect(runtime.ensureSession).toHaveBeenCalledTimes(1));
      await vi.advanceTimersByTimeAsync(60_000 + BEST_EFFORT_TIMEOUT_MS);
      await execution;

      expect(setupResult.runRepository.get(setupResult.run.id)).toMatchObject({
        status: "failed",
        error: "run_timed_out"
      });
      expect(runtime.releaseSession).toHaveBeenCalledTimes(1);
      ensured.resolve({ providerSessionId: "late-provider-session" });
      await vi.waitFor(() => expect(runtime.releaseSession).toHaveBeenCalledTimes(2));
      expect(runtime.startTurn).not.toHaveBeenCalled();
      setupResult.db.close();
    } finally {
      ensured.resolve({ providerSessionId: "late-provider-session" });
      vi.useRealTimers();
    }
  });

  it("MCP 预检阶段触发 Run 硬超时时保留 run_timed_out 分类", async () => {
    vi.useFakeTimers();
    const preparation = deferred<[]>();
    try {
      const runtime = createFakeRuntime();
      runtime.ensureSession = vi.fn(runtime.ensureSession);
      const setupResult = setup(
        runtime,
        undefined,
        vi.fn(() => preparation.promise),
        undefined,
        undefined,
        60_000
      );

      const execution = setupResult.executor.execute(setupResult.run.id);
      await vi.advanceTimersByTimeAsync(60_000 + BEST_EFFORT_TIMEOUT_MS);
      await execution;

      expect(runtime.ensureSession).not.toHaveBeenCalled();
      expect(setupResult.runRepository.get(setupResult.run.id)).toMatchObject({
        status: "failed",
        error: "run_timed_out"
      });
      expect(setupResult.eventStore.list(setupResult.run.id, 0).map((event) => JSON.parse(event.contentJson)))
        .toContainEqual({ status: "failed", publicNoticeCode: "run_timed_out" });
      setupResult.db.close();
    } finally {
      preparation.resolve([]);
      vi.useRealTimers();
    }
  });

  it("事件流已结束但最终结果挂起时仍受 Run 硬超时约束", async () => {
    vi.useFakeTimers();
    try {
      const cancel = vi.fn(async () => undefined);
      const closeEvents = vi.fn(async () => undefined);
      const releaseSession = vi.fn(async () => undefined);
      const runtime = createFakeRuntime();
      runtime.releaseSession = releaseSession;
      runtime.startTurn = (): RuntimeTurn => ({
        events: {
          async *[Symbol.asyncIterator]() {
            // The ACP event stream may end before its canonical result settles.
          }
        },
        result: new Promise<RuntimeTurnResult>(() => undefined),
        cancel,
        closeEvents
      });
      const setupResult = setup(runtime, undefined, undefined, undefined, undefined, 60_000);

      const execution = setupResult.executor.execute(setupResult.run.id);
      await vi.advanceTimersByTimeAsync(60_000 + BEST_EFFORT_TIMEOUT_MS * 3);
      await execution;

      expect(cancel).toHaveBeenCalledTimes(1);
      expect(closeEvents).toHaveBeenCalledTimes(1);
      expect(releaseSession).toHaveBeenCalledWith(TEST_SESSION_ID);
      expect(setupResult.runRepository.get(setupResult.run.id)).toMatchObject({
        status: "failed",
        error: "run_timed_out"
      });
      expect(setupResult.sessionManager.get(TEST_SESSION_ID)?.status).toBe("idle");
      expect(vi.getTimerCount()).toBe(0);
      setupResult.db.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("把当前 Agent 的 Provider 扩展版本传给 Runtime", async () => {
    const runtime = createFakeRuntime({ result: { status: "completed" } });
    runtime.ensureSession = vi.fn(runtime.ensureSession);
    const setupResult = setup(runtime);

    await setupResult.executor.execute(setupResult.run.id);

    expect(setupResult.providerExtensionRevision).toHaveBeenCalledTimes(1);
    expect(runtime.ensureSession).toHaveBeenCalledWith(expect.objectContaining({
      extensionsRevision: "extensions-v1"
    }));
    setupResult.db.close();
  });

  it("在 Run 实际启动时按 UTC 策略选择模型并记录到 Run", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-09-01T09:30:00Z"));
      const runtime = createFakeRuntime({ result: { status: "completed" } });
      runtime.ensureSession = vi.fn(runtime.ensureSession);
      const setupResult = setup(runtime);
      setupResult.db.prepare(`
        UPDATE agents SET model_policy_json = ?
        WHERE id = (SELECT agent_id FROM sessions WHERE id = ?)
      `).run(JSON.stringify({
        mode: "schedule",
        defaultModel: "deepseek-v4-flash",
        windows: [{
          days: ["tue"],
          start: "08:00",
          end: "20:00",
          model: "glm-4.5"
        }]
      }), TEST_SESSION_ID);

      const result = await setupResult.executor.execute(setupResult.run.id);

      expect(runtime.ensureSession).toHaveBeenCalledWith(expect.objectContaining({ model: "glm-4.5" }));
      expect(result).toMatchObject({ resolvedModel: "glm-4.5", status: "succeeded" });
      expect(setupResult.runRepository.get(setupResult.run.id)).toMatchObject({ resolvedModel: "glm-4.5" });
      setupResult.db.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("启动 Runtime 前确保旧 Session 的项目环境已经修复", async () => {
    const runtime = createFakeRuntime({ result: { status: "completed" } });
    runtime.startTurn = vi.fn(runtime.startTurn);
    let prepared = false;
    const mcpPrepare = vi.fn(async () => {
      expect(prepared).toBe(true);
      return [];
    });
    const setupResult = setup(runtime, undefined, mcpPrepare);
    const revision = setupResult.db.prepare(
      "SELECT current_revision_id AS id FROM project_environments LIMIT 1"
    ).get() as { id: number };
    setupResult.db.prepare("UPDATE sessions SET project_environment_revision_id = ? WHERE id = ?")
      .run(revision.id, TEST_SESSION_ID);
    const ensureWorkspacePrepared = vi.spyOn(setupResult.sessionManager, "ensureWorkspacePrepared")
      .mockImplementation(async () => { prepared = true; });

    await setupResult.executor.execute(setupResult.run.id);

    expect(ensureWorkspacePrepared).toHaveBeenCalledWith(TEST_SESSION_ID, expect.any(AbortSignal));
    expect(runtime.startTurn).toHaveBeenCalledTimes(1);
    setupResult.db.close();
  });

  it("terminal post-commit notifier 同步异常不改变成功 Run 或 Session", async () => {
    const runtime = createFakeRuntime({ result: { status: "completed" } });
    const onPostCommitError = vi.fn();
    const setupResult = setup(runtime, undefined, undefined, {
      projection: {
        onStarted: () => undefined,
        onFinished: () => undefined,
        afterCommit: (run: { status: string }) => {
          if (run.status === "succeeded") throw new Error("notification secret must stay internal");
          return undefined;
        }
      },
      onPostCommitError
    });

    const result = await setupResult.executor.execute(setupResult.run.id);

    expect(result).toMatchObject({ status: "succeeded" });
    expect(setupResult.runRepository.get(setupResult.run.id)).toMatchObject({ status: "succeeded" });
    expect(setupResult.sessionManager.get(TEST_SESSION_ID)?.status).toBe("idle");
    expect(onPostCommitError).toHaveBeenCalledWith(setupResult.run.id, "finished");
    setupResult.db.close();
  });

  it("既有 Session 的 Agent 被禁用后稳定失败且不启动 Runtime", async () => {
    const runtime = createFakeRuntime();
    runtime.ensureSession = vi.fn(runtime.ensureSession);
    runtime.startTurn = vi.fn(runtime.startTurn);
    const prepare = vi.fn(() => ({ memory: "remember this", revision: "skills-v1" }));
    const mcpPrepare = vi.fn(async () => []);
    const setupResult = setup(runtime, prepare, mcpPrepare);
    setupResult.db.prepare(`
      UPDATE agents SET enabled = 0
      WHERE id = (SELECT agent_id FROM sessions WHERE id = 1)
    `).run();

    await setupResult.executor.execute(setupResult.run.id);

    expect(mcpPrepare).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
    expect(runtime.ensureSession).not.toHaveBeenCalled();
    expect(runtime.startTurn).not.toHaveBeenCalled();
    expect(setupResult.runRepository.get(setupResult.run.id)).toMatchObject({
      status: "failed",
      error: "agent_disabled"
    });
    expect(setupResult.eventStore.list(setupResult.run.id, 0).map((event) => JSON.parse(event.contentJson)))
      .toContainEqual({ status: "failed", publicNoticeCode: "agent_disabled" });
    expect(setupResult.sessionManager.get(TEST_SESSION_ID)?.status).toBe("idle");
    setupResult.db.close();
  });

  it("MCP 预检失败时不投影 Skill、不创建 Runtime Session 且安全失败 Run", async () => {
    const runtime = createFakeRuntime();
    runtime.ensureSession = vi.fn(runtime.ensureSession);
    runtime.startTurn = vi.fn(runtime.startTurn);
    const prepare = vi.fn(() => ({ memory: "remember this", revision: "skills-v1" }));
    const mcpPrepare = vi.fn(async () => { throw new Error("MCP private_mcp check failed"); });
    const setupResult = setup(runtime, prepare, mcpPrepare);

    await setupResult.executor.execute(setupResult.run.id);

    expect(mcpPrepare).toHaveBeenCalledWith(expect.objectContaining({
      agentId: expect.any(Number),
      sessionId: TEST_SESSION_ID,
      runId: setupResult.run.id,
      workspacePath: setupResult.workspacePath,
      browserProfilePath: join(dirname(setupResult.workspacePath), "browser")
    }));
    expect(prepare).not.toHaveBeenCalled();
    expect(runtime.ensureSession).not.toHaveBeenCalled();
    expect(runtime.startTurn).not.toHaveBeenCalled();
    expect(setupResult.runRepository.get(setupResult.run.id)).toMatchObject({
      status: "failed", error: "MCP private_mcp check failed"
    });
    expect(setupResult.eventStore.list(setupResult.run.id, 0).map((event) => JSON.parse(event.contentJson)))
      .toContainEqual({ status: "failed", publicNoticeCode: "mcp_preflight_failed" });
    setupResult.db.close();
  });

  it("preparation 期间按 runId 记录取消且不影响同 Session 后续 Run", async () => {
    const ensured = deferred<RuntimeSession>();
    const runtime = createFakeRuntime();
    const originalEnsureSession = runtime.ensureSession.bind(runtime);
    const originalStartTurn = runtime.startTurn.bind(runtime);
    let ensureCalls = 0;
    runtime.ensureSession = vi.fn((input) => {
      ensureCalls += 1;
      return ensureCalls === 1 ? ensured.promise : originalEnsureSession(input);
    });
    runtime.startTurn = vi.fn(originalStartTurn);
    runtime.cancel = vi.fn(async () => undefined);
    const setupResult = setup(runtime);

    const firstExecution = setupResult.executor.execute(setupResult.run.id);
    await vi.waitFor(() => expect(runtime.ensureSession).toHaveBeenCalledTimes(1));
    await setupResult.executor.cancel(setupResult.run.id);
    ensured.resolve({ providerSessionId: "provider-session-1" });
    await firstExecution;

    expect(runtime.cancel).toHaveBeenCalledWith(TEST_SESSION_ID);
    expect(runtime.startTurn).not.toHaveBeenCalled();
    expect(setupResult.runRepository.get(setupResult.run.id)?.status).toBe("cancelled");

    const nextRun = setupResult.runRepository.create({ sessionId: TEST_SESSION_ID, input: "继续执行" });
    await setupResult.executor.execute(nextRun.id);

    expect(runtime.startTurn).toHaveBeenCalledTimes(1);
    expect(runtime.startTurn).toHaveBeenCalledWith({
      sessionId: TEST_SESSION_ID,
      requestId: nextRun.id,
      text: "继续执行"
    });
    expect(setupResult.runRepository.get(nextRun.id)?.status).toBe("succeeded");
    setupResult.db.close();
  });

  it("Event append 失败时有界清理仍在运行的 Turn 和 iterator", async () => {
    vi.useFakeTimers();
    try {
      const cancel = vi.fn(() => new Promise<void>(() => undefined));
      const closeEvents = vi.fn(() => new Promise<void>(() => undefined));
      const returnIterator = vi.fn(() => new Promise<IteratorResult<RuntimeEvent>>(() => undefined));
      let nextCalls = 0;
      const runtime = createFakeRuntime();
      runtime.startTurn = (): RuntimeTurn => ({
        events: {
          [Symbol.asyncIterator]() {
            return {
              next: () => {
                nextCalls += 1;
                if (nextCalls === 1) {
                  return Promise.resolve({
                    done: false,
                    value: { type: "message", stream: "output", text: "partial" } satisfies RuntimeEvent
                  });
                }
                return new Promise<IteratorResult<RuntimeEvent>>(() => undefined);
              },
              return: returnIterator
            };
          }
        },
        result: new Promise<RuntimeTurnResult>(() => undefined),
        cancel,
        closeEvents
      });
      const setupResult = setup(runtime);
      const append = setupResult.eventStore.append.bind(setupResult.eventStore);
      vi.spyOn(setupResult.eventStore, "append").mockImplementation((runId, type, content) => {
        if (type === "message") throw new Error("event append failed");
        return append(runId, type, content);
      });

      const execution = setupResult.executor.execute(setupResult.run.id);
      await vi.advanceTimersByTimeAsync(BEST_EFFORT_TIMEOUT_MS * 3);
      await execution;

      expect(cancel).toHaveBeenCalledTimes(1);
      expect(closeEvents).toHaveBeenCalledTimes(1);
      expect(returnIterator).toHaveBeenCalledTimes(1);
      expect(setupResult.runRepository.get(setupResult.run.id)).toMatchObject({
        status: "failed",
        error: "event append failed"
      });
      expect(setupResult.sessionManager.get(TEST_SESSION_ID)?.status).toBe("idle");
      expect(vi.getTimerCount()).toBe(0);
      setupResult.db.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("canonical result 先结束时停止无限事件迭代并完成 Run", async () => {
    vi.useFakeTimers();
    try {
      const result = deferred<RuntimeTurnResult>();
      const returnIterator = vi.fn(() => new Promise<IteratorResult<RuntimeEvent>>(() => undefined));
      const closeEvents = vi.fn(() => new Promise<void>(() => undefined));
      const releaseSession = vi.fn(async () => undefined);
      let nextCalls = 0;
      const runtime = createFakeRuntime();
      runtime.releaseSession = releaseSession;
      runtime.startTurn = (): RuntimeTurn => ({
        events: {
          [Symbol.asyncIterator]() {
            return {
              next: () => {
                nextCalls += 1;
                if (nextCalls === 1) {
                  return Promise.resolve({
                    done: false,
                    value: { type: "message", stream: "output", text: "final answer" } satisfies RuntimeEvent
                  });
                }
                result.resolve({ status: "completed", finalUsage: { normalizationProfile: "test", tokens: { inputTokens: 8, outputTokens: 2, totalTokens: 10 } } });
                return new Promise<IteratorResult<RuntimeEvent>>(() => undefined);
              },
              return: returnIterator
            };
          }
        },
        result: result.promise,
        cancel: async () => undefined,
        closeEvents
      });
      const setupResult = setup(runtime);

      const execution = setupResult.executor.execute(setupResult.run.id);
      await vi.advanceTimersByTimeAsync(BEST_EFFORT_TIMEOUT_MS * 2);
      await execution;

      expect(closeEvents).toHaveBeenCalledTimes(1);
      expect(returnIterator).toHaveBeenCalledTimes(1);
      expect(releaseSession).toHaveBeenCalledWith(TEST_SESSION_ID);
      expect(closeEvents.mock.invocationCallOrder[0]).toBeLessThan(returnIterator.mock.invocationCallOrder[0]!);
      expect(setupResult.runRepository.get(setupResult.run.id)).toMatchObject({
        status: "succeeded",
        result: "final answer", usage: { totalTokens: 10 }
      });
      expect(setupResult.sessionManager.get(TEST_SESSION_ID)?.status).toBe("idle");
      expect(vi.getTimerCount()).toBe(0);
      setupResult.db.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("iterator.next 同步抛错时 bounded cancel 和 closeEvents 后失败 Run", async () => {
    vi.useFakeTimers();
    try {
      const cancel = vi.fn(() => new Promise<void>(() => undefined));
      const closeEvents = vi.fn(() => new Promise<void>(() => undefined));
      const runtime = createFakeRuntime();
      runtime.startTurn = (): RuntimeTurn => ({
        events: {
          [Symbol.asyncIterator]() {
            return {
              next: () => { throw new Error("sync next exploded"); }
            };
          }
        },
        result: new Promise<RuntimeTurnResult>(() => undefined),
        cancel,
        closeEvents
      });
      const setupResult = setup(runtime);

      const execution = setupResult.executor.execute(setupResult.run.id);
      await vi.advanceTimersByTimeAsync(BEST_EFFORT_TIMEOUT_MS);
      await execution;

      expect(cancel).toHaveBeenCalledTimes(1);
      expect(closeEvents).toHaveBeenCalledTimes(1);
      expect(setupResult.runRepository.get(setupResult.run.id)).toMatchObject({
        status: "failed",
        error: "sync next exploded"
      });
      expect(vi.getTimerCount()).toBe(0);
      setupResult.db.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("先标记 running，再投影环境并按 canonical completed 保存输出", async () => {
    let setupResult!: ReturnType<typeof setup>;
    const runtime = createFakeRuntime({
      providerSessionId: "provider-session-1",
      events: [
        { type: "status", text: "working" },
        { type: "message", stream: "output", text: "最终回复" },
        { type: "message", stream: "thought", text: "思考过程" },
        { type: "tool", content: { title: "Read", status: "completed" } }
      ],
      result: { status: "completed" }
    });
    const prepare = vi.fn(() => {
      expect(setupResult.runRepository.get(setupResult.run.id)?.status).toBe("running");
      return { memory: "remember this", revision: "skills-v1" };
    });
    setupResult = setup(runtime, prepare);
    const startTurn = runtime.startTurn.bind(runtime);
    runtime.startTurn = (input): RuntimeTurn => {
      expect(setupResult.sessionManager.get(TEST_SESSION_ID)?.providerSessionId).toBe("provider-session-1");
      return startTurn(input);
    };

    await setupResult.executor.execute(setupResult.run.id);

    const events = setupResult.eventStore.list(setupResult.run.id, 0);
    expect(events.map((event) => event.type)).toEqual(["status", "message", "message", "tool", "status"]);
    expect(events.map((event) => JSON.parse(event.contentJson))).toEqual([
      { text: "working" },
      { stream: "output", text: "最终回复" },
      { stream: "thought", text: "思考过程" },
      { title: "Read", status: "completed" },
      { status: "succeeded" }
    ]);
    expect(setupResult.runRepository.get(setupResult.run.id)).toMatchObject({
      status: "succeeded",
      result: "最终回复",
      error: null
    });
    expect(setupResult.sessionManager.get(TEST_SESSION_ID)).toMatchObject({
      providerSessionId: "provider-session-1",
      status: "idle"
    });
    expect(prepare).toHaveBeenCalledWith(
      expect.objectContaining({ id: expect.any(Number), provider: "codex" }),
      expect.objectContaining({ workspacePath: setupResult.workspacePath }),
      []
    );
    setupResult.db.close();
  });

  it("连续文本帧合并后落库并在非消息边界保持事件顺序", async () => {
    const setupResult = setup(createFakeRuntime({
      events: [
        { type: "message", stream: "output", text: "你" },
        { type: "message", stream: "output", text: "好" },
        { type: "message", stream: "thought", text: "思" },
        { type: "message", stream: "thought", text: "考" },
        { type: "status", text: "working" },
        { type: "message", stream: "output", text: "完" },
        { type: "message", stream: "output", text: "成" }
      ],
      result: { status: "completed" }
    }));

    await setupResult.executor.execute(setupResult.run.id);

    const events = setupResult.eventStore.list(setupResult.run.id, 0);
    expect(events.map((event) => event.type)).toEqual([
      "message", "message", "status", "message", "status"
    ]);
    expect(events.map((event) => JSON.parse(event.contentJson))).toEqual([
      { stream: "output", text: "你好" },
      { stream: "thought", text: "思考" },
      { text: "working" },
      { stream: "output", text: "完成" },
      { status: "succeeded" }
    ]);
    expect(setupResult.runRepository.get(setupResult.run.id)?.result).toBe("你好完成");
    setupResult.db.close();
  });

  it("持续运行的 Turn 在 100ms 内持久化合并消息供 SSE 重放", async () => {
    vi.useFakeTimers();
    try {
      const result = deferred<RuntimeTurnResult>();
      const pendingEvent = deferred<IteratorResult<RuntimeEvent>>();
      let nextCalls = 0;
      const runtime = createFakeRuntime();
      runtime.startTurn = (): RuntimeTurn => ({
        events: {
          [Symbol.asyncIterator]() {
            return {
              next: () => {
                nextCalls += 1;
                if (nextCalls === 1) {
                  return Promise.resolve({
                    done: false,
                    value: { type: "message", stream: "output", text: "你" } satisfies RuntimeEvent
                  });
                }
                if (nextCalls === 2) {
                  return Promise.resolve({
                    done: false,
                    value: { type: "message", stream: "output", text: "好" } satisfies RuntimeEvent
                  });
                }
                return pendingEvent.promise;
              },
              return: async () => ({ done: true, value: undefined })
            };
          }
        },
        result: result.promise,
        cancel: async () => undefined,
        closeEvents: async () => undefined
      });
      const setupResult = setup(runtime);
      const execution = setupResult.executor.execute(setupResult.run.id);

      for (let iteration = 0; iteration < 100 && nextCalls < 2; iteration += 1) await Promise.resolve();
      expect(nextCalls).toBeGreaterThanOrEqual(2);
      await vi.advanceTimersByTimeAsync(99);
      expect(setupResult.eventStore.list(setupResult.run.id, 0).filter(({ type }) => type === "message"))
        .toHaveLength(0);

      await vi.advanceTimersByTimeAsync(1);
      expect(setupResult.eventStore.list(setupResult.run.id, 0)
        .filter(({ type }) => type === "message")
        .map((event) => JSON.parse(event.contentJson)))
        .toEqual([{ stream: "output", text: "你好" }]);

      result.resolve({ status: "completed" });
      await execution;
      expect(vi.getTimerCount()).toBe(0);
      setupResult.db.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([true, false])("samples reported context at tool starts only (analysis=%s)", async (enabled) => {
    const h = setup(createFakeRuntime({ events: [
      { type: "tool", content: { tag: "tool_call", toolCallId: "a" } },
      { type: "usage", usage: { contextUsedTokens: 400 } },
      { type: "tool", content: { tag: "tool_call_update", toolCallId: "a", status: "completed" } },
      { type: "tool", isApproval: true, content: { tag: "tool_call", toolCallId: "guardian_assessment:r" } },
      { type: "tool", content: { tag: "tool_call", toolCallId: "b" } },
      { type: "usage", usage: { contextUsedTokens: 80 } },
      { type: "usage", usage: { outputTokens: 20 } },
      { type: "tool", content: { tag: "tool_call", toolCallId: "c" } }
    ] }));
    try {
      new UsageAnalysisSettingsStore(h.db).update({ enabled });
      expect(await h.executor.execute(h.run.id)).toMatchObject({ status: "succeeded", usage: { contextUsedTokens: 80 } });
      const snapshots = h.eventStore.list(h.run.id, 0).filter(event => event.type === "tool")
        .map(event => JSON.parse(event.contentJson).contextSnapshot);
      expect(snapshots).toEqual(enabled
        ? [undefined, undefined, undefined, { usedTokens: 400, peakTokens: 400 }, { usedTokens: 80, peakTokens: 400 }]
        : [undefined, undefined, undefined, undefined, undefined]);
    } finally { h.db.close(); }
  });

  it("合并多次部分用量更新并只在 Run 终态保存最终快照", async () => {
    const setupResult = setup(createFakeRuntime({
      events: [
        { type: "usage", usage: { inputTokens: 100, outputTokens: 40, totalTokens: 140 } },
        {
          type: "usage",
          usage: { inputTokens: 120, cachedReadTokens: 30, contextUsedTokens: 1_000, contextWindowTokens: 8_000 }
        },
        { type: "message", stream: "output", text: "完成" }
      ],
      result: { status: "completed" }
    }));

    await setupResult.executor.execute(setupResult.run.id);

    expect(setupResult.runRepository.get(setupResult.run.id)).toMatchObject({
      status: "succeeded",
      usage: {
        inputTokens: 120,
        outputTokens: 40,
        cachedReadTokens: 30,
        cachedWriteTokens: null,
        thoughtTokens: null,
        totalTokens: 140,
        contextUsedTokens: 1_000,
        contextWindowTokens: 8_000
      }
    });
    expect(setupResult.eventStore.list(setupResult.run.id, 0).map((event) => event.type))
      .toEqual(["message", "status"]);
    setupResult.db.close();
  });


  it("保存 Runtime error 事件，但仍只用 canonical result 决定终态", async () => {
    const setupResult = setup(createFakeRuntime({
      events: [{ type: "error", code: "transient", message: "reported by provider" }],
      result: { status: "completed" }
    }));

    await setupResult.executor.execute(setupResult.run.id);

    expect(setupResult.eventStore.list(setupResult.run.id, 0)).toMatchObject([
      { type: "error", contentJson: JSON.stringify({ code: "transient", message: "reported by provider" }) },
      { type: "status", contentJson: JSON.stringify({ status: "succeeded" }) }
    ]);
    expect(setupResult.runRepository.get(setupResult.run.id)?.status).toBe("succeeded");
    setupResult.db.close();
  });

  it("canonical result Promise 异常时失败 Run 并释放 Session", async () => {
    const runtime = createFakeRuntime();
    runtime.startTurn = (): RuntimeTurn => ({
      events: { async *[Symbol.asyncIterator]() {} },
      result: Promise.reject(new Error("result exploded")),
      cancel: async () => undefined,
      closeEvents: async () => undefined
    });
    const setupResult = setup(runtime);

    await setupResult.executor.execute(setupResult.run.id);

    expect(setupResult.runRepository.get(setupResult.run.id)).toMatchObject({
      status: "failed",
      error: "result exploded"
    });
    expect(setupResult.eventStore.list(setupResult.run.id, 0).map((event) => ({
      type: event.type,
      content: JSON.parse(event.contentJson)
    }))).toEqual([
      { type: "error", content: { message: "result exploded" } },
      { type: "status", content: { status: "failed" } }
    ]);
    expect(setupResult.sessionManager.get(TEST_SESSION_ID)?.status).toBe("idle");
    setupResult.db.close();
  });

  it.each([
    [{ status: "failed", code: "provider_failed", message: "provider crashed" } as const, "failed", "provider crashed"],
    [{ status: "cancelled" } as const, "cancelled", null]
  ])("按 canonical %s 结束 Run 并释放 Session", async (result, status, error) => {
    const setupResult = setup(createFakeRuntime({ result }));

    await setupResult.executor.execute(setupResult.run.id);

    expect(setupResult.runRepository.get(setupResult.run.id)).toMatchObject({ status, error });
    const terminalEvents = setupResult.eventStore.list(setupResult.run.id, 0).filter((event) => {
      const content = JSON.parse(event.contentJson) as { status?: string };
      return event.type === "status" && content.status !== undefined;
    });
    expect(terminalEvents).toHaveLength(1);
    expect(JSON.parse(terminalEvents[0]!.contentJson)).toEqual({ status });
    expect(setupResult.sessionManager.get(TEST_SESSION_ID)?.status).toBe("idle");
    setupResult.db.close();
  });

  it("事件迭代异常时保存 error 并让 Session 回到 idle", async () => {
    const runtime = createFakeRuntime();
    runtime.startTurn = (): RuntimeTurn => ({
      events: {
        async *[Symbol.asyncIterator]() {
          yield { type: "message", stream: "output", text: "partial" } satisfies RuntimeEvent;
          throw new Error("stream exploded");
        }
      },
      result: new Promise<RuntimeTurnResult>(() => undefined),
      cancel: async () => undefined,
      closeEvents: async () => undefined
    });
    const setupResult = setup(runtime);

    await setupResult.executor.execute(setupResult.run.id);

    expect(setupResult.runRepository.get(setupResult.run.id)).toMatchObject({
      status: "failed",
      error: "stream exploded"
    });
    expect(setupResult.eventStore.list(setupResult.run.id, 0).map((item) => ({
      type: item.type,
      content: JSON.parse(item.contentJson)
    })).slice(-2)).toEqual([
      { type: "error", content: { message: "stream exploded" } },
      { type: "status", content: { status: "failed" } }
    ]);
    expect(setupResult.sessionManager.get(TEST_SESSION_ID)?.status).toBe("idle");
    setupResult.db.close();
  });

  it("terminal status Event 写入失败时仍按 canonical result 收尾数据库", async () => {
    const setupResult = setup(createFakeRuntime({ result: { status: "completed" } }));
    const append = setupResult.eventStore.append.bind(setupResult.eventStore);
    const appendSpy = vi.spyOn(setupResult.eventStore, "append").mockImplementation((runId, type, content) => {
      if (type === "status" && (content as { status?: string }).status !== undefined) {
        throw new Error("terminal event write failed");
      }
      return append(runId, type, content);
    });

    await setupResult.executor.execute(setupResult.run.id);

    expect(setupResult.runRepository.get(setupResult.run.id)).toMatchObject({ status: "succeeded", error: null });
    expect(appendSpy.mock.calls.filter(([, type, content]) =>
      type === "status" && (content as { status?: string }).status !== undefined
    )).toHaveLength(1);
    expect(setupResult.sessionManager.get(TEST_SESSION_ID)?.status).toBe("idle");
    setupResult.db.close();
  });

  it("事件迭代异常时 cancel 永不结束也会有界失败 Run", async () => {
    vi.useFakeTimers();
    try {
      const cancel = vi.fn(() => new Promise<void>(() => undefined));
      const runtime = createFakeRuntime();
      runtime.startTurn = (): RuntimeTurn => ({
        events: {
          async *[Symbol.asyncIterator]() {
            throw new Error("stream exploded");
          }
        },
        result: new Promise<RuntimeTurnResult>(() => undefined),
        cancel,
        closeEvents: async () => undefined
      });
      const setupResult = setup(runtime);

      const execution = setupResult.executor.execute(setupResult.run.id);
      await vi.advanceTimersByTimeAsync(BEST_EFFORT_TIMEOUT_MS);
      await execution;

      expect(cancel).toHaveBeenCalledTimes(1);
      expect(setupResult.runRepository.get(setupResult.run.id)).toMatchObject({
        status: "failed",
        error: "stream exploded"
      });
      expect(setupResult.sessionManager.get(TEST_SESSION_ID)?.status).toBe("idle");
      setupResult.db.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("queued 取消与 markRunning 竞态时改为取消 Runtime Turn", async () => {
    const runtime = createFakeRuntime();
    runtime.cancel = vi.fn(async () => undefined);
    const setupResult = setup(runtime);
    const cancelQueued = setupResult.runRepository.cancelQueued.bind(setupResult.runRepository);
    vi.spyOn(setupResult.runRepository, "cancelQueued").mockImplementationOnce((runId) => {
      setupResult.runRepository.markRunning(runId);
      return cancelQueued(runId);
    });

    const run = await setupResult.executor.cancel(setupResult.run.id);

    expect(run.status).toBe("running");
    expect(runtime.cancel).toHaveBeenCalledWith(TEST_SESSION_ID);
    setupResult.runRepository.finish(run.id, { status: "cancelled" });
    setupResult.db.close();
  });

  it("取消 running Run 时请求 Runtime cancel，并由 canonical cancelled 决定终态", async () => {
    const result = deferred<RuntimeTurnResult>();
    const cancel = vi.fn(async () => result.resolve({ status: "cancelled" }));
    const runtime = createFakeRuntime();
    runtime.startTurn = (): RuntimeTurn => ({
      events: {
        async *[Symbol.asyncIterator]() {}
      },
      result: result.promise,
      cancel: async () => undefined,
      closeEvents: async () => undefined
    });
    runtime.cancel = cancel;
    const setupResult = setup(runtime);

    const execution = setupResult.executor.execute(setupResult.run.id);
    await vi.waitFor(() => expect(setupResult.runRepository.get(setupResult.run.id)?.status).toBe("running"));
    await setupResult.executor.cancel(setupResult.run.id);
    await execution;

    expect(cancel).toHaveBeenCalledWith(TEST_SESSION_ID);
    expect(setupResult.runRepository.get(setupResult.run.id)?.status).toBe("cancelled");
    expect(setupResult.sessionManager.get(TEST_SESSION_ID)?.status).toBe("idle");
    setupResult.db.close();
  });

  it("上游 HTTP 状态码为 402 时即使 Runtime 返回 completed 也转为 failed 并标记 upstream_payment_required", async () => {
    const result = deferred<RuntimeTurnResult>();
    const runtime = createFakeRuntime();
    runtime.startTurn = (): RuntimeTurn => ({
      events: {
        async *[Symbol.asyncIterator]() {
          yield { type: "message", stream: "output", text: "provider returned error" };
          result.resolve({ status: "completed", httpStatus: 402 });
        }
      },
      result: result.promise,
      cancel: async () => undefined,
      closeEvents: async () => undefined
    });
    const setupResult = setup(runtime);

    const run = await setupResult.executor.execute(setupResult.run.id);

    expect(run.status).toBe("failed");
    expect(run.error).toContain("402");
    expect(setupResult.eventStore.list(setupResult.run.id, 0).map((event) => JSON.parse(event.contentJson)))
      .toContainEqual({ status: "failed", publicNoticeCode: "upstream_payment_required" });
    setupResult.db.close();
  });

  it("上游 HTTP 状态码为 200 或未上报时，即使回复文本包含 API Error: 402 或 503 也不误判失败（不做文本正则匹配）", async () => {
    for (const [text, httpStatus] of [
      ['API Error: 402 {"error":{"message":"Insufficient Balance"}}', 200],
      ["目标站返回 503 Service Unavailable，已暂停等待确认", undefined]
    ] as const) {
      const result = deferred<RuntimeTurnResult>();
      const runtime = createFakeRuntime();
      runtime.startTurn = (): RuntimeTurn => ({
        events: {
          async *[Symbol.asyncIterator]() {
            yield { type: "message", stream: "output", text };
            result.resolve(httpStatus === undefined ? { status: "completed" } : { status: "completed", httpStatus });
          }
        },
        result: result.promise,
        cancel: async () => undefined,
        closeEvents: async () => undefined
      });
      const setupResult = setup(runtime);

      const run = await setupResult.executor.execute(setupResult.run.id);

      expect(run.status).toBe("succeeded");
      expect(run.result).toBe(text);
      setupResult.db.close();
    }
  });

  it("Runtime 返回 httpStatus=429 或抛出带结构化 statusCode=503 的异常时记录对应 publicNoticeCode", async () => {
    const runtime429 = createFakeRuntime();
    runtime429.startTurn = (): RuntimeTurn => ({
      events: { async *[Symbol.asyncIterator]() {} },
      result: Promise.resolve({ status: "failed", httpStatus: 429, message: "rate limited" }),
      cancel: async () => undefined,
      closeEvents: async () => undefined
    });
    const setup429 = setup(runtime429);
    const run429 = await setup429.executor.execute(setup429.run.id);
    expect(run429.status).toBe("failed");
    expect(setup429.eventStore.list(setup429.run.id, 0).map((event) => JSON.parse(event.contentJson)))
      .toContainEqual({ status: "failed", publicNoticeCode: "upstream_rate_limited" });
    setup429.db.close();

    const runtime503 = createFakeRuntime();
    const error503 = Object.assign(new Error("upstream failure"), { data: { httpStatus: 503 } });
    runtime503.startTurn = (): RuntimeTurn => ({
      events: { async *[Symbol.asyncIterator]() {} },
      result: Promise.reject(error503),
      cancel: async () => undefined,
      closeEvents: async () => undefined
    });
    const setup503 = setup(runtime503);
    const run503 = await setup503.executor.execute(setup503.run.id);
    expect(run503.status).toBe("failed");
    expect(setup503.eventStore.list(setup503.run.id, 0).map((event) => JSON.parse(event.contentJson)))
      .toContainEqual({ status: "failed", publicNoticeCode: "upstream_gateway_error" });
    setup503.db.close();
  });
});
