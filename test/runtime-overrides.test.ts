import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { buildApp } from "../src/app.js";
import { IntegrationStore } from "../src/integrations/integration-store.js";
import {
  extractStructuredOutput,
  fingerprintRuntimeOverrides,
  runtimeOverridesSchema
} from "../src/integrations/runtime-overrides.js";
import { isCurrentWebhookPayload } from "../src/integrations/webhook-contract.js";
import type { WorkspaceManager } from "../src/workspaces/workspace-manager.js";
import { createFakeRuntime, createTestDatabase } from "./helpers.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe("runtimeOverrides contract, execution caps & webhook projection", () => {
  it("validates runtimeOverrides (execution + outputSchema) and rejects unknown fields", () => {
    const valid = runtimeOverridesSchema.safeParse({
      execution: { timeoutSeconds: 120, maxSteps: 20 },
      outputSchema: {
        name: "triage_verdict_v1",
        strict: true,
        schema: {
          type: "object",
          required: ["decision", "confidence"],
          properties: {
            decision: { type: "string", enum: ["close", "escalate"] },
            confidence: { type: "number", minimum: 0, maximum: 1 }
          }
        }
      }
    });
    expect(valid.success).toBe(true);

    expect(runtimeOverridesSchema.safeParse({
      skills: ["triage-skill"]
    }).success).toBe(false);

    expect(runtimeOverridesSchema.safeParse({
      mcpHeaders: { "ops-mcp": { "X-Ticket-Lease": "lease-123" } }
    }).success).toBe(false);

    expect(runtimeOverridesSchema.safeParse({
      toolAllowlist: { mcp: { "ops-mcp": ["read_alert"] } }
    }).success).toBe(false);

    expect(runtimeOverridesSchema.safeParse({
      execution: { modelProfile: "fast" }
    }).success).toBe(false);

    const fp1 = fingerprintRuntimeOverrides({ execution: { timeoutSeconds: 60 }, outputSchema: { name: "a", schema: { type: "object" } } });
    const fp2 = fingerprintRuntimeOverrides({ execution: { timeoutSeconds: 120 }, outputSchema: { name: "a", schema: { type: "object" } } });
    expect(fp1).not.toEqual(fp2);
  });

  it("extracts and validates structuredOutput from fenced JSON blocks", () => {
    const schema = {
      name: "verdict_v1",
      schema: {
        type: "object",
        required: ["action_tier", "confidence", "summary"],
        properties: {
          action_tier: { type: "string", enum: ["direct_close", "dispatch_ticket", "manual_confirm"] },
          confidence: { type: "number", minimum: 0, maximum: 1 },
          summary: { type: "string" }
        }
      }
    };
    const reply = "Investigation done.\n```json\n{\"action_tier\":\"direct_close\",\"confidence\":0.92,\"summary\":\"Recovered\"}\n```";
    expect(extractStructuredOutput(reply, schema)).toEqual({
      action_tier: "direct_close",
      confidence: 0.92,
      summary: "Recovered"
    });

    const invalidReply = "```json\n{\"action_tier\":\"unknown_tier\",\"confidence\":2.5,\"summary\":\"Bad\"}\n```";
    expect(extractStructuredOutput(invalidReply, schema)).toBeUndefined();
  });

  it("treats object schemas as closed under strict and honors explicit additionalProperties", () => {
    const base = {
      type: "object",
      required: ["summary"],
      properties: {
        summary: { type: "string" },
        target: { type: "object", properties: { project_key: { type: "string" } } }
      }
    };
    const extraTopLevel = "```json\n{\"summary\":\"ok\",\"note\":\"extra\"}\n```";
    const extraNested = "```json\n{\"summary\":\"ok\",\"target\":{\"project_key\":\"svc\",\"why\":\"x\"}}\n```";

    // Non-strict schemas stay open unless additionalProperties is explicitly false.
    expect(extractStructuredOutput(extraTopLevel, { name: "open", schema: base })).toEqual({ summary: "ok", note: "extra" });
    expect(extractStructuredOutput(extraTopLevel, { name: "closed", schema: { ...base, additionalProperties: false } })).toBeUndefined();

    // strict=true closes every object schema that declares properties, including nested ones.
    expect(extractStructuredOutput(extraTopLevel, { name: "strict", strict: true, schema: base })).toBeUndefined();
    expect(extractStructuredOutput(extraNested, { name: "strict", strict: true, schema: base })).toBeUndefined();
    expect(extractStructuredOutput("```json\n{\"summary\":\"ok\"}\n```", { name: "strict", strict: true, schema: base })).toEqual({ summary: "ok" });

    // An explicit additionalProperties schema validates extra keys even under strict.
    const typedExtras = { ...base, additionalProperties: { type: "string" } };
    expect(extractStructuredOutput(extraTopLevel, { name: "typed", strict: true, schema: typedExtras })).toEqual({ summary: "ok", note: "extra" });
    expect(extractStructuredOutput("```json\n{\"summary\":\"ok\",\"n\":1}\n```", { name: "typed", strict: true, schema: typedExtras })).toBeUndefined();
  });

  it("persists encrypted runtimeOverrides and emits stopReason, usage, and structuredOutput in webhook payload", async () => {
    const { db, seed } = createTestDatabase();
    const dataDir = mkdtempSync(join(tmpdir(), "remote-agent-overrides-e2e-"));
    const runtime = createFakeRuntime({
      events: [
        { type: "tool", isApproval: true, content: { toolCallId: "guardian_assessment:r", status: "completed" } },
        { type: "tool", content: { toolCallId: "lookup-1", status: "started" } },
        { type: "tool", content: { toolCallId: "lookup-1", status: "completed" } },
        {
          type: "message",
          stream: "output",
          text: "Done.\n```json\n{\"action_tier\":\"direct_close\",\"confidence\":0.95,\"summary\":\"Self-healed\"}\n```"
        }
      ],
      result: { status: "completed", finalUsage: {
        normalizationProfile: "codex-acp-prompt-v1",
        tokens: { inputTokens: 100, outputTokens: 5, totalTokens: 105, cachedReadTokens: 70, cachedWriteTokens: 10, thoughtTokens: 2 }
      } }
    });
    const integrationStore = new IntegrationStore({ db });
    const workspaceManager: WorkspaceManager = {
      check: async () => undefined,
      createSession: async (id) => {
        const ws = join(dataDir, "sessions", String(id), "workspace");
        mkdirSync(ws, { recursive: true });
        return {
          workspacePath: ws,
          runtimePath: join(dataDir, "sessions", String(id), "runtime"),
          browserProfilePath: join(dataDir, "sessions", String(id), "browser")
        };
      },
      deleteSession: async () => undefined,
      createRevision: async () => undefined,
      removeRevision: async () => undefined
    };

    const app = await buildApp({
      config: {
        host: "127.0.0.1",
        port: 3000,
        apiToken: "admin-token",
        dataDir,
        databasePath: ":memory:",
        projectEnvironmentsRoot: "/unused/env",
        sessionsRoot: "/unused/sessions",
        maxConcurrentRuns: 2,
        runTimeoutMs: 30_000,
        idleEvictMs: 60_000,
        sessionRetentionDays: 30,
        projectEnvironmentCheckIntervalMs: 3_600_000,
        usageCaptureUpstreams: {}
      },
      db,
      runtime,
      integrationStore,
      workspaceManager,
      webhookFetch: vi.fn(async () => new Response(null, { status: 204 }))
    });
    cleanups.push(async () => {
      await app.close();
      db.close();
      rmSync(dataDir, { recursive: true, force: true });
    });

    const createEndpoint = await app.inject({
      method: "POST",
      url: "/api/integration-endpoints",
      headers: { authorization: "Bearer admin-token" },
      payload: {
        name: "Triage Endpoint",
        slug: "triage-ep",
        agentId: seed.agent.id,
        enabled: true,
        promptPrefix: "",
        parameterMappings: []
      }
    });
    expect(createEndpoint.statusCode).toBe(201);
    const { endpoint, token } = createEndpoint.json() as { endpoint: { id: number; slug: string }; token: string };

    const createSub = await app.inject({
      method: "POST",
      url: `/api/integration-endpoints/${endpoint.id}/webhooks`,
      headers: { authorization: "Bearer admin-token" },
      payload: {
        name: "Receiver",
        url: "https://receiver.example.test/webhook",
        enabled: true,
        events: ["task.succeeded", "task.failed"],
        headers: {},
        timeoutSeconds: 10
      }
    });
    expect(createSub.statusCode).toBe(201);

    const submit = await app.inject({
      method: "POST",
      url: "/integration/v1/endpoints/triage-ep/tasks",
      headers: { authorization: `Bearer ${token}` },
      payload: {
        requestId: "req-override-1",
        conversationKey: "conv-override-1",
        message: "Inspect alert #42",
        parameters: {},
        runtimeOverrides: {
          execution: { timeoutSeconds: 15 },
          outputSchema: {
            name: "triage_verdict_v1",
            schema: {
              type: "object",
              required: ["action_tier", "confidence", "summary"],
              properties: {
                action_tier: { type: "string", enum: ["direct_close", "dispatch_ticket", "manual_confirm"] },
                confidence: { type: "number" },
                summary: { type: "string" }
              }
            }
          }
        }
      }
    });
    expect(submit.statusCode).toBe(202);
    const { taskId } = submit.json() as { taskId: number };

    // Stored runtimeOverrides must be encrypted at rest.
    const rawRow = db.prepare("SELECT encrypted_runtime_overrides FROM integration_tasks WHERE id = ?")
      .get(taskId) as { encrypted_runtime_overrides: string };
    expect(rawRow.encrypted_runtime_overrides).toBeTruthy();
    expect(rawRow.encrypted_runtime_overrides).not.toContain("triage_verdict_v1");

    // Wait for completion.
    let taskStatus = "queued";
    for (let i = 0; i < 40; i += 1) {
      const poll = await app.inject({
        method: "GET",
        url: `/integration/v1/tasks/${taskId}`,
        headers: { authorization: `Bearer ${token}` }
      });
      const body = poll.json() as { status: string; stopReason?: string };
      taskStatus = body.status;
      if (taskStatus === "succeeded") {
        expect(body.stopReason).toBe("completed");
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(taskStatus).toBe("succeeded");

    const deliveries = db.prepare("SELECT * FROM webhook_deliveries WHERE task_id = ? ORDER BY id ASC").all(taskId) as Array<{
      event_id: string;
      event_type: string;
      sequence: number;
      payload_json: string;
    }>;
    const succeededDelivery = deliveries.find((d) => d.event_type === "task.succeeded");
    expect(succeededDelivery).toBeDefined();
    expect(isCurrentWebhookPayload(succeededDelivery!.payload_json, {
      eventId: succeededDelivery!.event_id,
      eventType: "task.succeeded",
      sequence: succeededDelivery!.sequence,
      endpointId: endpoint.id
    })).toBe(true);

    const payload = JSON.parse(succeededDelivery!.payload_json) as {
      task: { stopReason?: string; usage?: Record<string, number | string> };
      result?: { structuredOutput?: Record<string, unknown> };
    };
    expect(payload.task.stopReason).toBe("completed");
    expect(payload.task.usage).toEqual({
      inputTokens: 100, cachedReadTokens: 70, cachedWriteTokens: 10, thoughtTokens: 2,
      outputTokens: 5, totalTokens: 105, toolCalls: 1, durationMs: expect.any(Number)
    });
    expect(payload.result?.structuredOutput).toEqual({
      action_tier: "direct_close",
      confidence: 0.95,
      summary: "Self-healed"
    });
  });

  it("enforces execution.maxSteps and flags invalid_structured_output when outputSchema validation fails", async () => {
    const createHarness = async (runtime: ReturnType<typeof createFakeRuntime>) => {
      const { db, seed } = createTestDatabase();
      const dataDir = mkdtempSync(join(tmpdir(), "remote-agent-enforce-"));
      const integrationStore = new IntegrationStore({ db });
      const workspaceManager: WorkspaceManager = {
        check: async () => undefined,
        createSession: async (id) => {
          const ws = join(dataDir, "sessions", String(id), "workspace");
          mkdirSync(ws, { recursive: true });
          return {
            workspacePath: ws,
            runtimePath: join(dataDir, "sessions", String(id), "runtime"),
            browserProfilePath: join(dataDir, "sessions", String(id), "browser")
          };
        },
        deleteSession: async () => undefined,
        createRevision: async () => undefined,
        removeRevision: async () => undefined
      };
      const app = await buildApp({
        config: {
          host: "127.0.0.1",
          port: 3000,
          apiToken: "admin-token",
          dataDir,
          databasePath: ":memory:",
          projectEnvironmentsRoot: "/unused/env",
          sessionsRoot: "/unused/sessions",
          maxConcurrentRuns: 2,
          runTimeoutMs: 30_000,
          idleEvictMs: 60_000,
          sessionRetentionDays: 30,
          projectEnvironmentCheckIntervalMs: 3_600_000,
          usageCaptureUpstreams: {}
        },
        db,
        runtime,
        integrationStore,
        workspaceManager,
        webhookFetch: vi.fn(async () => new Response(null, { status: 204 }))
      });
      cleanups.push(async () => {
        await app.close();
        db.close();
        rmSync(dataDir, { recursive: true, force: true });
      });
      const ep = await app.inject({
        method: "POST",
        url: "/api/integration-endpoints",
        headers: { authorization: "Bearer admin-token" },
        payload: { name: "Enforce EP", slug: "enforce-ep", agentId: seed.agent.id, enabled: true, promptPrefix: "", parameterMappings: [] }
      });
      const { endpoint, token } = ep.json() as { endpoint: { id: number }; token: string };
      await app.inject({
        method: "POST",
        url: `/api/integration-endpoints/${endpoint.id}/webhooks`,
        headers: { authorization: "Bearer admin-token" },
        payload: { name: "Hook", url: "https://hook.example.test/cb", enabled: true, events: ["task.succeeded", "task.failed"], headers: {}, timeoutSeconds: 10 }
      });
      return { app, db, token };
    };

    // 1. maxSteps=1 with 2 distinct tool calls -> failed + stopReason=max_steps
    const maxStepsHarness = await createHarness(createFakeRuntime({
      events: [
        { type: "tool", content: { toolCallId: "tc-1", kind: "read", status: "completed" } },
        { type: "tool", content: { toolCallId: "tc-2", kind: "read", status: "started" } }
      ],
      result: { status: "completed", output: "should not complete" }
    }));
    const submit1 = await maxStepsHarness.app.inject({
      method: "POST",
      url: "/integration/v1/endpoints/enforce-ep/tasks",
      headers: { authorization: `Bearer ${maxStepsHarness.token}` },
      payload: {
        requestId: "req-max-steps",
        conversationKey: "conv-max-steps",
        message: "Do bounded work",
        parameters: {},
        runtimeOverrides: { execution: { maxSteps: 1 } }
      }
    });
    expect(submit1.statusCode).toBe(202);
    const { taskId: taskId1 } = submit1.json() as { taskId: number };
    let body1: { status: string; stopReason?: string } = { status: "queued" };
    for (let i = 0; i < 40; i += 1) {
      body1 = (await maxStepsHarness.app.inject({
        method: "GET",
        url: `/integration/v1/tasks/${taskId1}`,
        headers: { authorization: `Bearer ${maxStepsHarness.token}` }
      })).json() as { status: string; stopReason?: string };
      if (body1.status === "failed") break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(body1.status).toBe("failed");
    expect(body1.stopReason).toBe("max_steps");

    // One reviewed call fits maxSteps=1, so the Task reaches output validation.
    const invalidOutHarness = await createHarness(createFakeRuntime({
      events: [
        { type: "tool", content: { toolCallId: "tc-1", kind: "execute", status: "started" } },
        { type: "tool", isApproval: true, content: { toolCallId: "guardian_assessment:r", kind: "think", status: "in_progress" } },
        { type: "tool", isApproval: true, content: { toolCallId: "guardian_assessment:r", status: "completed" } },
        { type: "tool", content: { toolCallId: "tc-1", status: "completed" } },
        { type: "message", stream: "output", text: "Sorry, no structured JSON here." }
      ],
      result: { status: "completed", output: "Sorry, no structured JSON here." }
    }));
    const submit2 = await invalidOutHarness.app.inject({
      method: "POST",
      url: "/integration/v1/endpoints/enforce-ep/tasks",
      headers: { authorization: `Bearer ${invalidOutHarness.token}` },
      payload: {
        requestId: "req-invalid-schema",
        conversationKey: "conv-invalid-schema",
        message: "Return verdict",
        parameters: {},
        runtimeOverrides: {
          execution: { maxSteps: 1 },
          outputSchema: {
            name: "triage_verdict_v1",
            strict: true,
            schema: { type: "object", required: ["action_tier"], properties: { action_tier: { type: "string" } } }
          }
        }
      }
    });
    expect(submit2.statusCode).toBe(202);
    const { taskId: taskId2 } = submit2.json() as { taskId: number };
    let body2: { status: string; stopReason?: string } = { status: "queued" };
    for (let i = 0; i < 40; i += 1) {
      body2 = (await invalidOutHarness.app.inject({
        method: "GET",
        url: `/integration/v1/tasks/${taskId2}`,
        headers: { authorization: `Bearer ${invalidOutHarness.token}` }
      })).json() as { status: string; stopReason?: string };
      if (body2.status === "succeeded") break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(body2.status).toBe("succeeded");
    expect(body2.stopReason).toBe("invalid_structured_output");
    const reviews = invalidOutHarness.db.prepare(`
      SELECT json_extract(content_json, '$.status') AS status FROM events
      WHERE type = 'tool' AND json_extract(content_json, '$.toolCallId') = ?
      ORDER BY seq
    `).all("guardian_assessment:r");
    expect(reviews).toEqual([{ status: "in_progress" }, { status: "completed" }]);
  });
});
