import { prepareAttachments } from "../attachments/prepare-attachments.js";
import type { HostUsageCollector, RunUsageObservation } from "../agent-usage/host-collector.js";
import { UsageError } from "../agent-usage/core/errors.js";
import { dirname, join } from "node:path";

import { resolveModelPolicy } from "../agents/model-policy.js";
import type { EventType, Run, TokenUsage } from "../domain.js";
import type { EventStore } from "../events/event-store.js";
import type { RunMcpPreparer } from "../mcp/run-mcp-preparer.js";
import type { ProviderExtensionManager } from "../provider-extensions/provider-extension-manager.js";
import type { AgentRuntime, RuntimeEvent, RuntimeTurn, RuntimeTurnResult } from "../runtime/agent-runtime.js";
import { settleBestEffort } from "../runtime/bounded-operation.js";
import { executionContextStorageKey } from "../runtime/execution-context-storage.js";
import type { SkillProjector } from "../runtime/skill-projector.js";
import { SessionManagerError, type SessionManager } from "../sessions/session-manager.js";
import type { ConcurrencySettingsStore } from "../settings/concurrency-settings-store.js";
import { RunRepositoryError, type RunRepository } from "./run-repository.js";
import {
  classifyUpstreamHttpStatus,
  extractHttpStatusFromError,
  type UpstreamGatewayNoticeCode
} from "./upstream-gateway-error.js";
import type { RtkManager } from "../rtk/rtk-manager.js";
import type { TaskRuntimeOverrides } from "../integrations/runtime-overrides.js";

export type RunExecutorDependencies = {
  rtkManager?: Pick<RtkManager, "resolveForRun">;
  runtime: AgentRuntime;
  skillProjector: Pick<SkillProjector, "prepare">;
  runRepository: RunRepository;
  eventStore: EventStore;
  sessionManager: SessionManager;
  mcpPreparer: Pick<RunMcpPreparer, "prepare">;
  providerExtensionManager: Pick<ProviderExtensionManager, "revision" | "enabledSkills">;
  runtimeSettings?: Pick<ConcurrencySettingsStore, "getRuntime">;
  runTimeoutMs?: number;
  usageCollector?: HostUsageCollector;
  runtimeOverridesResolver?: (runId: number) => TaskRuntimeOverrides | undefined;
};

const errorMessage = (error: unknown): string => error instanceof Error ? error.message : String(error);

const MESSAGE_BATCH_INTERVAL_MS = 100;
const MESSAGE_BATCH_MAX_BYTES = 4 * 1024;
const DEFAULT_RUN_TIMEOUT_MS = 60 * 60 * 1000;

class RunTimedOutError extends Error {
  constructor() {
    super("run_timed_out");
  }
}

class RunMaxStepsExceededError extends Error {
  constructor(maxSteps: number) {
    super(`run_max_steps_exceeded:${maxSteps}`);
  }
}

const persistedEvent = (event: Exclude<RuntimeEvent, { type: "usage" }>): { type: EventType; content: unknown } => {
  switch (event.type) {
    case "message":
      return { type: "message", content: { stream: event.stream, text: event.text } };
    case "tool":
      return { type: "tool", content: { ...event.content, ...(event.isApproval === true ? { isApproval: true } : {}) } };
    case "status":
      return { type: "status", content: { text: event.text } };
    case "error":
      return {
        type: "error",
        content: { ...(event.code === undefined ? {} : { code: event.code }), message: event.message }
      };
  }
};

type TurnRace =
  | { source: "event"; iteration: IteratorResult<RuntimeEvent> }
  | { source: "event_error"; error: unknown }
  | { source: "result"; result: RuntimeTurnResult }
  | { source: "result_error"; error: unknown }
  | { source: "message_flush" }
  | { source: "timeout" };

/**
 * Executes one persisted Run against the provider-neutral Runtime boundary.
 */
export class RunExecutor {
  private readonly rtkManager?: Pick<RtkManager, "resolveForRun">;
  private readonly runtime: AgentRuntime;
  private readonly skillProjector: Pick<SkillProjector, "prepare">;
  private readonly runRepository: RunRepository;
  private readonly eventStore: EventStore;
  private readonly sessionManager: SessionManager;
  private readonly mcpPreparer: Pick<RunMcpPreparer, "prepare">;
  private readonly providerExtensionManager: Pick<ProviderExtensionManager, "revision" | "enabledSkills">;
  private readonly runtimeSettings: Pick<ConcurrencySettingsStore, "getRuntime"> | undefined;
  private readonly runTimeoutMs: number;
  private readonly usageCollector: HostUsageCollector;
  private readonly runtimeOverridesResolver?: (runId: number) => TaskRuntimeOverrides | undefined;
  private readonly cancellationIntents = new Set<number>();
  private readonly usageCancellations = new Map<number, AbortController>();

  constructor({
    rtkManager,
    runtime,
    skillProjector,
    runRepository,
    eventStore,
    sessionManager,
    mcpPreparer,
    providerExtensionManager,
    runtimeSettings,
    runTimeoutMs = DEFAULT_RUN_TIMEOUT_MS,
    usageCollector,
    runtimeOverridesResolver
  }: RunExecutorDependencies) {
    this.rtkManager = rtkManager;
    this.runtime = runtime;
    this.skillProjector = skillProjector;
    this.runRepository = runRepository;
    this.eventStore = eventStore;
    this.sessionManager = sessionManager;
    this.mcpPreparer = mcpPreparer;
    this.providerExtensionManager = providerExtensionManager;
    this.runtimeSettings = runtimeSettings;
    this.runTimeoutMs = runTimeoutMs;
    this.usageCollector = usageCollector ?? sessionManager.usageCollector;
    this.runtimeOverridesResolver = runtimeOverridesResolver;
  }

  /**
   * Marks the Run running before projecting files or touching the Runtime.
   */
  async execute(runId: number): Promise<Run> {
    const run = this.runRepository.markRunning(runId);
    // Frozen at start: a later switch change never alters what this Run records.
    const analysis = this.usageCollector.runAnalysisEnabled(run.id);
    let liveTurn: RuntimeTurn | undefined;
    let liveIterator: AsyncIterator<RuntimeEvent> | undefined;
    let liveNextEvent: Promise<TurnRace> | undefined;
    let publicNoticeCode: "mcp_preflight_failed" | "run_timed_out" | "run_max_steps_exceeded" | UpstreamGatewayNoticeCode | undefined;
    let usage: Partial<TokenUsage> = {};
    let contextSnapshot: { usedTokens: number; peakTokens: number } | undefined;
    let usageClosed = false;
    let finalUsage: RuntimeTurnResult["finalUsage"];
    const recordUsage = (tokens: Partial<TokenUsage>, observation?: RunUsageObservation): void => {
      if (usageClosed) return;
      usage = { ...usage, ...tokens };
      try {
        this.usageCollector.recordRunUsage(run.id, usage, observation);
      } catch {
        // Metering must not change execution or expose provider payloads.
        console.error(`usage_persistence_failed runId=${run.id}`);
      }
    };
    const applyFinalUsage = (): void => {
      if (finalUsage) {
        recordUsage(finalUsage.tokens, {
          sourceId: "runtime", semantics: "snapshot", finality: "final", normalizationProfile: finalUsage.normalizationProfile
        });
        finalUsage = undefined;
      }
      if (usage.totalTokens === undefined && usage.inputTokens === undefined && usage.outputTokens === undefined) {
        try {
          const captured = this.usageCollector.capturedRunUsage?.(run.sessionId, run.id);
          if (captured !== undefined) usage = { ...usage, ...captured.tokens };
        } catch {
          console.error(`usage_fallback_read_failed runId=${run.id}`);
        }
      }
      usageClosed = true;
    };
    let messageBatch: { stream: "output" | "thought"; text: string; bytes: number } | undefined;
    let messageFlushTimer: ReturnType<typeof setTimeout> | undefined;
    let messageFlushSignal: Promise<TurnRace> | undefined;
    let runTimeoutTimer: ReturnType<typeof setTimeout> | undefined;
    const runAbortController = new AbortController();
    const usageController = new AbortController();
    this.usageCancellations.set(run.id, usageController);

    const clearMessageFlushTimer = (): void => {
      if (messageFlushTimer !== undefined) clearTimeout(messageFlushTimer);
      messageFlushTimer = undefined;
      messageFlushSignal = undefined;
    };
    const flushMessageBatch = async (): Promise<void> => {
      const batch = messageBatch;
      if (batch === undefined) return;
      messageBatch = undefined;
      clearMessageFlushTimer();
      const content = { stream: batch.stream, text: batch.text };
      const event = this.eventStore.append(run.id, "message", content);
      if (!analysis) return;
      try { await this.usageCollector.conversationContent.recordMessage(run.id, content, { sequence: event.seq, occurredAt: event.createdAt }, usageController.signal); }
      catch (error) {
        if (usageController.signal.aborted) this.usageCollector.contentBackfill.schedule(run.id, null);
        else if (error instanceof UsageError && error.code === "usage_tokenizer_pending") this.usageCollector.contentBackfill.schedule(run.id);
        else console.error(`runtime_content_persistence_failed runId=${run.id}`);
      }
    };
    const startMessageFlushTimer = (): void => {
      messageFlushSignal = new Promise<TurnRace>((resolve) => {
        messageFlushTimer = setTimeout(() => resolve({ source: "message_flush" }), MESSAGE_BATCH_INTERVAL_MS);
        messageFlushTimer.unref();
      });
    };
    const bufferMessage = async (event: Extract<RuntimeEvent, { type: "message" }>): Promise<void> => {
      if (messageBatch !== undefined && messageBatch.stream !== event.stream) await flushMessageBatch();
      if (messageBatch === undefined) {
        messageBatch = { stream: event.stream, text: event.text, bytes: Buffer.byteLength(event.text) };
        startMessageFlushTimer();
      } else {
        messageBatch.text += event.text;
        messageBatch.bytes += Buffer.byteLength(event.text);
      }
      if (messageBatch.bytes >= MESSAGE_BATCH_MAX_BYTES) await flushMessageBatch();
    };

    try {
      const runtimeOverrides = this.runtimeOverridesResolver?.(run.id);
      const configuredTimeoutMs = this.runtimeSettings === undefined
        ? this.runTimeoutMs
        : this.runtimeSettings.getRuntime().runTimeoutMinutes * 60 * 1000;
      const overrideTimeoutMs = runtimeOverrides?.execution?.timeoutSeconds !== undefined
        ? runtimeOverrides.execution.timeoutSeconds * 1000
        : undefined;
      const runTimeoutMs = overrideTimeoutMs === undefined
        ? configuredTimeoutMs
        : Math.min(configuredTimeoutMs, overrideTimeoutMs);
      const timeoutOutcome = new Promise<{ source: "timeout" }>((resolve) => {
        runTimeoutTimer = setTimeout(() => {
          usageController.abort();
          runAbortController.abort();
          resolve({ source: "timeout" });
        }, runTimeoutMs);
        runTimeoutTimer.unref();
      });
      const withinRunTimeout = async <T>(operation: Promise<T>): Promise<T> => {
        const outcome = await Promise.race([
          operation.then((value) => ({ source: "value" as const, value })),
          timeoutOutcome
        ]);
        if (outcome.source === "timeout") {
          publicNoticeCode = "run_timed_out";
          throw new RunTimedOutError();
        }
        return outcome.value;
      };
      const contextId = runtimeOverrides?.execution?.resetProviderContext === true
        ? await withinRunTimeout(this.sessionManager.resetProviderContextForRun(run.id))
        : run.executionContextId;
      const { agent, session, executionContext } = this.sessionManager.getRuntimeContext(run.sessionId, contextId);
      const rtk = await this.rtkManager?.resolveForRun(executionContext.provider);
      if (rtk) {
        const { binaryPath: _privatePath, ...snapshot } = rtk;
        this.runRepository.setRtkSnapshot(run.id, snapshot);
      }
      if (session.projectEnvironmentRevisionId !== null) {
        await withinRunTimeout(this.sessionManager.ensureWorkspacePrepared(session.id, runAbortController.signal));
      }
      const browserProfilePath = join(dirname(session.workspacePath), "browser");
      let mcpServers: Awaited<ReturnType<RunMcpPreparer["prepare"]>>;
      try {
        const mcpPreparation = this.mcpPreparer.prepare({
          agentId: agent.id,
          sessionId: session.id,
          runId: run.id,
          workspacePath: session.workspacePath,
          browserProfilePath
        });
        mcpServers = mcpPreparation instanceof Promise
          ? await withinRunTimeout(mcpPreparation)
          : mcpPreparation;
      } catch (error) {
        if (error instanceof RunTimedOutError) throw error;
        publicNoticeCode = "mcp_preflight_failed";
        throw error;
      }
      const providerMatchesAgent = agent.provider === executionContext.provider;
      const pluginSkills = providerMatchesAgent
        ? await withinRunTimeout(this.providerExtensionManager.enabledSkills(agent.id))
        : [];
      const skillSession = {
        ...session,
        storageKey: executionContext.legacyStorageSessionId === null
          ? executionContextStorageKey(executionContext.id)
          : String(executionContext.legacyStorageSessionId)
      };
      const { memory, revision: skillsRevision, projectedSkills } = this.skillProjector.prepare(
        agent,
        skillSession,
        pluginSkills
      );
      this.runRepository.setSkillsRevision(run.id, skillsRevision);
      if (analysis) try {
        this.usageCollector.runtimeCapabilities.recordRun(run.id);
        this.usageCollector.transcriptProfiles.record(session.id, run.id, mcpServers);
      } catch {
        console.error(`runtime_capability_run_failed runId=${run.id}`);
      }
      if (analysis && projectedSkills !== undefined) {
        try {
          this.usageCollector.runtimeCapabilities.recordProjection(run.id, projectedSkills);
        } catch {
          // Observability failure must not change the model's business result or expose payloads.
          console.error(`runtime_capability_projection_failed runId=${run.id}`);
        }
      }
      const extensionsRevision = providerMatchesAgent
        ? await withinRunTimeout(this.providerExtensionManager.revision(agent.id))
        : "";
      const resolvedModel = resolveModelPolicy(agent.modelPolicy, new Date()) ?? agent.providerDefaultModel ?? undefined;
      this.runRepository.setResolvedModel(run.id, resolvedModel ?? null);
      if (analysis) try { await this.usageCollector.conversationContent.recordRun(run.id, usageController.signal); }
      catch (error) {
        if (usageController.signal.aborted) this.usageCollector.contentBackfill.schedule(run.id, null);
        else if (error instanceof UsageError && error.code === "usage_tokenizer_pending") this.usageCollector.contentBackfill.schedule(run.id);
        else console.error(`runtime_content_persistence_failed runId=${run.id}`);
      }
      const runtimeSessionPromise = this.runtime.ensureSession({
        signal: runAbortController.signal,
        ...(rtk ? { rtk } : {}),
        sessionId: session.id,
        executionContextId: executionContext.id,
        storageKey: executionContext.legacyStorageSessionId === null
          ? executionContextStorageKey(executionContext.id)
          : String(executionContext.legacyStorageSessionId),
        agentId: agent.id,
        provider: executionContext.provider,
        workspacePath: session.workspacePath,
        browserProfilePath,
        providerSessionId: executionContext.providerSessionId,
        instructions: session.instructionsSnapshot,
        memory,
        skillsRevision,
        extensionsRevision,
        mcpServers,
        ...(resolvedModel === undefined ? {} : { model: resolvedModel })
      });
      let runtimeSession;
      try {
        runtimeSession = await withinRunTimeout(runtimeSessionPromise);
      } catch (error) {
        if (error instanceof RunTimedOutError) {
          void runtimeSessionPromise.then(
            () => this.runtime.releaseSession?.(session.id, executionContext.id).catch(() => undefined),
            () => undefined
          );
        }
        throw error;
      }
      this.sessionManager.saveExecutionContextProviderSessionId(executionContext.id, runtimeSession.providerSessionId);
      const handoff = this.sessionManager.pendingExecutionContextHandoff(executionContext.id);
      if (analysis && runtimeSession.projectedSkills?.length) {
        try {
          this.usageCollector.runtimeCapabilities.recordProjection(run.id, [...(projectedSkills ?? []), ...runtimeSession.projectedSkills]);
        } catch {
          console.error(`runtime_capability_projection_failed runId=${run.id}`);
        }
      }

      if (this.cancellationIntents.has(run.id)) {
        await this.releaseSessionBestEffort(session.id);
        return this.finishRun(run.id, { status: "cancelled" }, usage);
      }
      const input = handoff === null ? run.input : `Context handed off by an operator:\n${handoff}\n\nUser request:\n${run.input}`;
      const prompt = await withinRunTimeout(prepareAttachments(this.runRepository.attachments, run.id, session.workspacePath, input, runAbortController.signal));
      if (this.cancellationIntents.has(run.id)) {
        await this.releaseSessionBestEffort(session.id);
        return this.finishRun(run.id, { status: "cancelled" }, usage);
      }
      const turn = this.runtime.startTurn({ sessionId: session.id, requestId: run.id, ...prompt });
      if (handoff !== null) this.sessionManager.markExecutionContextHandoffDelivered(executionContext.id, run.id);
      liveTurn = turn;
      let output = "";
      const iterator = turn.events[Symbol.asyncIterator]();
      liveIterator = iterator;
      const resultOutcome = turn.result.then<TurnRace, TurnRace>(
        (result) => {
          // Cancellation can settle the prompt during bounded cleanup. Never write after Run completion.
          finalUsage = result.finalUsage;
          return { source: "result", result };
        },
        (error: unknown) => ({ source: "result_error", error })
      );
      const maxSteps = runtimeOverrides?.execution?.maxSteps;
      const seenToolCalls = new Set<string>();
      let anonymousToolStepCounter = 0;
      let nextEvent = this.nextEvent(iterator);
      liveNextEvent = nextEvent;
      let result: RuntimeTurnResult | undefined;

      while (result === undefined) {
        const outcome = await Promise.race([
          nextEvent,
          resultOutcome,
          timeoutOutcome,
          ...(messageFlushSignal === undefined ? [] : [messageFlushSignal])
        ]);
        if (outcome.source === "timeout") {
          publicNoticeCode = "run_timed_out";
          throw new RunTimedOutError();
        }
        if (outcome.source === "message_flush") {
          await flushMessageBatch();
          continue;
        }
        if (outcome.source === "result") {
          await flushMessageBatch();
          result = outcome.result;
          const closeOutcome = await settleBestEffort(() => turn.closeEvents());
          const iteratorOutcome = await settleBestEffort(async () => iterator.return?.());
          if (closeOutcome.status !== "fulfilled" || iteratorOutcome.status !== "fulfilled") {
            await this.releaseSessionBestEffort(session.id);
          }
          liveTurn = undefined;
          liveIterator = undefined;
          liveNextEvent = undefined;
          break;
        }
        if (outcome.source === "result_error") {
          await flushMessageBatch();
          throw outcome.error;
        }
        if (outcome.source === "event_error") {
          await flushMessageBatch();
          throw outcome.error;
        }
        if (outcome.iteration.done) {
          await flushMessageBatch();
          const canonical = await Promise.race([resultOutcome, timeoutOutcome]);
          if (canonical.source === "timeout") {
            publicNoticeCode = "run_timed_out";
            throw new RunTimedOutError();
          }
          if (canonical.source === "result") result = canonical.result;
          else if (canonical.source === "result_error") throw canonical.error;
          else throw new Error("Unexpected turn outcome");
          liveTurn = undefined;
          liveIterator = undefined;
          liveNextEvent = undefined;
          break;
        }

        const runtimeEvent = outcome.iteration.value;
        if (runtimeEvent.type === "message") {
          if (runtimeEvent.stream === "output") output += runtimeEvent.text;
          await bufferMessage(runtimeEvent);
          nextEvent = this.nextEvent(iterator);
          liveNextEvent = nextEvent;
          continue;
        }
        await flushMessageBatch();
        if (runtimeEvent.type === "usage") {
          recordUsage(runtimeEvent.usage, runtimeEvent.observation);
          const used = runtimeEvent.usage.contextUsedTokens;
          if (analysis && typeof used === "number" && Number.isSafeInteger(used) && used >= 0) {
            contextSnapshot = { usedTokens: used, peakTokens: Math.max(used, contextSnapshot?.peakTokens ?? 0) };
          }
          nextEvent = this.nextEvent(iterator);
          liveNextEvent = nextEvent;
          continue;
        }
        // Only enrich the internal event copy, never the capability tokenizer input.
        const event = persistedEvent(runtimeEvent.type === "tool" && contextSnapshot
          && runtimeEvent.content.tag !== "tool_call_update" && !runtimeEvent.isApproval
          ? { ...runtimeEvent, content: { ...runtimeEvent.content, contextSnapshot } }
          : runtimeEvent);
        this.eventStore.append(run.id, event.type, event.content);
        if (runtimeEvent.type === "tool") {
          if (analysis) {
            try {
              await this.usageCollector.runtimeCapabilities.recordTool(run.id, runtimeEvent.content, undefined, usageController.signal);
            } catch (error) {
              // Observability failure must not change the model's business result or expose payloads.
              if (usageController.signal.aborted) this.usageCollector.contentBackfill.schedule(run.id, null);
              else if (error instanceof UsageError && error.code === "usage_tokenizer_pending") this.usageCollector.contentBackfill.schedule(run.id);
              else console.error(`runtime_capability_persistence_failed runId=${run.id}`);
            }
          }
          if (maxSteps !== undefined && !runtimeEvent.isApproval) {
            const rawToolCallId = runtimeEvent.content.toolCallId;
            const stepKey = typeof rawToolCallId === "string" && rawToolCallId.trim() !== ""
              ? rawToolCallId.trim()
              : `anon:${anonymousToolStepCounter += 1}`;
            seenToolCalls.add(stepKey);
            if (seenToolCalls.size > maxSteps) {
              publicNoticeCode = "run_max_steps_exceeded";
              usageController.abort();
              runAbortController.abort();
              throw new RunMaxStepsExceededError(maxSteps);
            }
          }
        }
        nextEvent = this.nextEvent(iterator);
        liveNextEvent = nextEvent;
      }

      applyFinalUsage();
      return this.finishFromCanonicalResult(run.id, output, result, usage);
    } catch (error) {
      clearMessageFlushTimer();
      await this.cleanupFailedTurn(liveTurn, liveIterator, liveNextEvent, recordUsage);
      if ((error instanceof RunTimedOutError || error instanceof RunMaxStepsExceededError) && run.executionContextId !== null) {
        await this.releaseSessionBestEffort(run.sessionId);
      }
      applyFinalUsage();
      const message = errorMessage(error);
      const gatewayFailure = classifyUpstreamHttpStatus(extractHttpStatusFromError(error));
      const stableNoticeCode = publicNoticeCode
        ?? (error instanceof SessionManagerError && error.code === "agent_disabled" ? "agent_disabled" : undefined)
        ?? gatewayFailure?.code;
      if (stableNoticeCode !== undefined) {
        this.appendBestEffort(run.id, "status", { status: "failed", publicNoticeCode: stableNoticeCode });
      }
      this.appendBestEffort(run.id, "error", {
        ...(stableNoticeCode === undefined ? {} : { code: stableNoticeCode }),
        ...(gatewayFailure === undefined ? {} : { httpStatus: gatewayFailure.httpStatus }),
        message
      });
      return this.finishRun(run.id, { status: "failed", error: message }, usage);
    } finally {
      clearMessageFlushTimer();
      if (runTimeoutTimer !== undefined) clearTimeout(runTimeoutTimer);
      this.cancellationIntents.delete(run.id);
      this.usageCancellations.delete(run.id);
      usageController.abort();
      if (analysis) try { await this.usageCollector.collectSession(run.sessionId); }
      catch { console.error(`usage_collection_failed sessionId=${run.sessionId}`); }
    }
  }

  /**
   * Cancels queued Runs locally and delegates running cancellation to the Runtime.
   */
  async cancel(runId: number): Promise<Run> {
    let run = this.requireRun(runId);
    if (run.status === "queued") {
      try {
        return this.runRepository.cancelQueued(run.id);
      } catch (error) {
        if (!(error instanceof RunRepositoryError) || error.code !== "invalid_run_state") throw error;
        run = this.requireRun(runId);
      }
    }
    if (run.status === "running") {
      this.cancellationIntents.add(run.id);
      this.usageCancellations.get(run.id)?.abort();
      if (run.executionContextId !== null) await this.runtime.cancel(run.sessionId);
    }
    return this.requireRun(runId);
  }

  private finishFromCanonicalResult(
    runId: number,
    output: string,
    result: RuntimeTurnResult,
    usage: Partial<TokenUsage>
  ): Run {
    if (result.status === "completed") {
      const gatewayFailure = classifyUpstreamHttpStatus(result.httpStatus);
      if (gatewayFailure !== undefined) {
        this.appendBestEffort(runId, "status", { status: "failed", publicNoticeCode: gatewayFailure.code });
        this.appendBestEffort(runId, "error", {
          code: gatewayFailure.code,
          httpStatus: gatewayFailure.httpStatus,
          message: gatewayFailure.message
        });
        return this.finishRun(runId, { status: "failed", error: gatewayFailure.message }, usage);
      }
      return this.finishRun(runId, { status: "succeeded", result: output }, usage);
    }
    if (result.status === "cancelled") {
      return this.finishRun(runId, { status: "cancelled" }, usage);
    }

    const gatewayFailure = classifyUpstreamHttpStatus(result.httpStatus);
    if (gatewayFailure !== undefined) {
      this.appendBestEffort(runId, "status", { status: "failed", publicNoticeCode: gatewayFailure.code });
    }
    const errorCode = result.code ?? gatewayFailure?.code;
    this.appendBestEffort(runId, "error", {
      ...(errorCode === undefined ? {} : { code: errorCode }),
      ...(gatewayFailure === undefined ? {} : { httpStatus: gatewayFailure.httpStatus }),
      message: result.message
    });
    return this.finishRun(runId, { status: "failed", error: result.message }, usage);
  }

  private finishRun(
    runId: number,
    result: { status: "succeeded"; result: string } | { status: "failed"; error: string } | { status: "cancelled" },
    usage: Partial<TokenUsage> = {}
  ): Run {
    this.appendBestEffort(runId, "status", { status: result.status });
    return this.runRepository.finish(runId, {
      ...result,
      ...(Object.keys(usage).length === 0 ? {} : { usage })
    });
  }

  private appendBestEffort(runId: number, type: EventType, content: unknown): void {
    try {
      this.eventStore.append(runId, type, content);
    } catch (_error) {
      // Event persistence cannot leave the canonical Run and Session active.
    }
  }

  private nextEvent(iterator: AsyncIterator<RuntimeEvent>): Promise<TurnRace> {
    return Promise.resolve().then(() => iterator.next()).then<TurnRace, TurnRace>(
      (iteration) => ({ source: "event", iteration }),
      (error: unknown) => ({ source: "event_error", error })
    );
  }

  private async cleanupFailedTurn(
    turn: RuntimeTurn | undefined,
    iterator: AsyncIterator<RuntimeEvent> | undefined,
    pendingEvent?: Promise<TurnRace>,
    onUsage?: (tokens: Partial<TokenUsage>, observation?: RunUsageObservation) => void
  ): Promise<void> {
    if (turn === undefined) return;
    let cleanupActive = true;
    let closeStarted = false;
    const closeStream = (): Promise<void> => {
      closeStarted = true;
      return Promise.resolve().then(() => turn.closeEvents());
    };
    await settleBestEffort(async () => {
      try {
        await turn.cancel();
        if (cleanupActive && iterator !== undefined && pendingEvent !== undefined && onUsage !== undefined) {
          let candidate: Promise<TurnRace> | undefined = pendingEvent;
          const pending = Symbol("pending");
          for (let drained = 0; drained < 256 && candidate !== undefined && cleanupActive; drained += 1) {
            for (let tick = 0; tick < 8; tick += 1) await Promise.resolve();
            if (!cleanupActive) break;
            const settled = await Promise.race([candidate, Promise.resolve(pending)]);
            if (!cleanupActive || settled === pending || settled.source !== "event" || settled.iteration.done) break;
            if (settled.iteration.value.type === "usage") {
              onUsage(settled.iteration.value.usage, settled.iteration.value.observation);
            }
            candidate = iterator.next().then<TurnRace, TurnRace>(
              (iteration) => ({ source: "event", iteration }),
              (error: unknown) => ({ source: "event_error", error })
            );
          }
        }
      } finally {
        if (cleanupActive) await closeStream();
      }
    });
    cleanupActive = false;
    if (!closeStarted) void closeStream().catch(() => undefined);
    if (iterator !== undefined) await settleBestEffort(async () => iterator.return?.());
  }

  private async releaseSessionBestEffort(sessionId: number): Promise<void> {
    if (this.runtime.releaseSession === undefined) return;
    await settleBestEffort(() => this.runtime.releaseSession!(sessionId));
  }

  private requireRun(id: number): Run {
    const run = this.runRepository.get(id);
    if (run === undefined) throw new RunRepositoryError("run_not_found");
    return run;
  }
}
