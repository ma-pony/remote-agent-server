import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type {
  AcpAgentRegistry,
  AcpRuntime,
  AcpRuntimeDoctorReport,
  AcpRuntimeEvent,
  AcpRuntimeHandle,
  AcpRuntimeOptions,
  AcpRuntimeTurn,
  AcpRuntimeTurnResult
} from "acpx/runtime";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";

import type { AppConfig } from "../src/config.js";
import type { RuntimeSessionInput } from "../src/runtime/agent-runtime.js";
import type { RuntimeMcpServer } from "../src/mcp/mcp-types.js";
import { createFakeRuntime, createTestDatabase } from "./helpers.js";

const acpxMocks = vi.hoisted(() => ({
  createAcpRuntime: vi.fn(),
  createRuntimeStore: vi.fn(() => ({ load: vi.fn(), save: vi.fn() }))
}));

vi.mock("acpx/runtime", () => acpxMocks);

import {
  AcpxAgentRuntime,
  AgentRuntimeError,
  RUNTIME_RELEASE_RETRY_MS
} from "../src/runtime/acpx-runtime.js";
import { BEST_EFFORT_TIMEOUT_MS, settleBestEffort } from "../src/runtime/bounded-operation.js";
import { SkillProjector } from "../src/runtime/skill-projector.js";
import { SkillManager } from "../src/skills/skill-manager.js";
import { ProviderExtensionManager } from "../src/provider-extensions/provider-extension-manager.js";
import { ProviderExtensionProjector } from "../src/runtime/provider-extension-projector.js";
import { SystemProviderSessionCleaner } from "../src/runtime/provider-session-cleaner.js";

const AGENT_ID = 1;
const SECOND_AGENT_ID = 2;
const SESSION_ID = 1;
const REQUEST_ID = 1;
const AGENT_PATH_ID = String(AGENT_ID);
const SESSION_PATH_ID = String(SESSION_ID);

const tempDirs: string[] = [];

const makeRoot = (): string => {
  const root = mkdtempSync(join(tmpdir(), "remote-agent-runtime-"));
  tempDirs.push(root);
  return root;
};

const makeConfig = (root: string): AppConfig => ({
  host: "127.0.0.1",
  port: 3000,
  apiToken: "test-token",
  dataDir: join(root, "data"),
  databasePath: join(root, "data", "db.sqlite3"),
  projectEnvironmentsRoot: join(root, "environments"),
  sessionsRoot: join(root, "sessions"),
  maxConcurrentRuns: 4,
  maxConcurrentWebhookDeliveries: 4,
  maxConcurrentEnvironmentBuilds: 1,
  projectEnvironmentCheckIntervalMs: 3 * 60 * 60 * 1000,
  projectPrepareTimeoutMs: 30 * 60 * 1000,
  sessionRetentionMs: 0
});

const sessionInput = (root: string, overrides: Partial<RuntimeSessionInput> = {}): RuntimeSessionInput => ({
  sessionId: SESSION_ID,
  agentId: AGENT_ID,
  provider: "codex",
  workspacePath: join(root, "session's workspace"),
  browserProfilePath: join(root, "browser's profile"),
  providerSessionId: null,
  instructions: "只根据当前代码和测试给出结论。",
  memory: "Always inspect the current code.",
  skillsRevision: "skills-v1",
  mcpServers: [],
  ...overrides
});

type RuntimeStub = AcpRuntime & {
  ensureSession: ReturnType<typeof vi.fn>;
  startTurn: ReturnType<typeof vi.fn>;
  getStatus: ReturnType<typeof vi.fn>;
  setConfigOption: ReturnType<typeof vi.fn>;
  cancel: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  doctor: ReturnType<typeof vi.fn>;
};

const runtimeStub = (overrides: {
  handle?: Partial<AcpRuntimeHandle>;
  events?: AcpRuntimeEvent[];
  result?: AcpRuntimeTurnResult;
  cumulativeUsage?: {
    inputTokens?: number;
    outputTokens?: number;
    cachedReadTokens?: number;
    cachedWriteTokens?: number;
    thoughtTokens?: number;
    totalTokens?: number;
  };
  perRequestUsage?: Record<string, {
    inputTokens?: number;
    outputTokens?: number;
    cachedReadTokens?: number;
    cachedWriteTokens?: number;
    thoughtTokens?: number;
    totalTokens?: number;
  }>;
  doctor?: AcpRuntimeDoctorReport;
  models?: { currentModelId?: string; availableModelIds: string[] };
} = {}): RuntimeStub => {
  const handle: AcpRuntimeHandle = {
    sessionKey: `remote-agent:${SESSION_ID}`,
    backend: "acpx",
    runtimeSessionName: "encoded",
    agentSessionId: "provider-session-1",
    ...overrides.handle
  };
  const turn = {
    requestId: REQUEST_ID,
    promptStarted: Promise.resolve(),
    events: {
      async *[Symbol.asyncIterator]() {
        yield* overrides.events ?? [];
      }
    },
    result: Promise.resolve(overrides.result ?? { status: "completed" }),
    cancel: vi.fn(async () => undefined),
    closeStream: vi.fn(async () => undefined)
  } satisfies AcpRuntimeTurn;

  return {
    ensureSession: vi.fn(async () => handle),
    startTurn: vi.fn(() => turn),
    runTurn: vi.fn(),
    getStatus: vi.fn(async () => ({
      ...(overrides.models === undefined ? {} : { models: overrides.models }),
      usage: overrides.cumulativeUsage === undefined
        && overrides.perRequestUsage === undefined
        ? undefined
        : {
          ...(overrides.cumulativeUsage === undefined ? {} : { cumulative: overrides.cumulativeUsage }),
          ...(overrides.perRequestUsage === undefined ? {} : { perRequest: overrides.perRequestUsage })
        }
    })),
    setConfigOption: vi.fn(async () => undefined),
    cancel: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
    doctor: vi.fn(async () => overrides.doctor ?? ({ ok: true, message: "ready", details: [] }))
  } as unknown as RuntimeStub;
};

const codexTrustRuntimeFixture = (mode = "") => {
  const root = makeRoot(), config = makeConfig(root);
  const { db } = createTestDatabase();
  db.prepare("UPDATE agents SET provider='codex' WHERE id=?").run(AGENT_ID);
  const host = join(root, "host"); mkdirSync(host);
  writeFileSync(join(host, "hooks.json"), JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "unrelated-check" }] }] } }));
  const manager = new ProviderExtensionManager({ db, codexHome: host });
  for (const hook of manager.list(AGENT_ID)) manager.setEnabled(AGENT_ID, hook.id, true);
  const launcher = join(root, "codex");
  writeFileSync(launcher, `#!${process.execPath}\nrequire(${JSON.stringify(join(import.meta.dirname, "fixtures/codex-hook-trust.cjs"))});\n`); chmodSync(launcher, 0o700);
  const log = join(root, "requests.jsonl");
  vi.stubEnv("CODEX_PATH", launcher); vi.stubEnv("CODEX_CONFIG", ""); vi.stubEnv("CODEX_TRUST_TEST_LOG", log);
  vi.stubEnv("CODEX_TRUST_TEST_MODE", mode); vi.stubEnv("CODEX_TRUST_TEST_PID", join(root, "pid"));
  const acp = runtimeStub(); acpxMocks.createAcpRuntime.mockReturnValue(acp);
  const runtime = new AcpxAgentRuntime(config, undefined, manager);
  const input = sessionInput(root, { rtk: { requested: true, enabled: true, version: "1.1.0", mode: "hook", reason: null, binaryPath: "/managed/rtk" } });
  mkdirSync(input.workspacePath);
  return { root, host, db, runtime, acp, input, requests: () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [] };
};

beforeEach(() => {
  acpxMocks.createAcpRuntime.mockReset();
  acpxMocks.createRuntimeStore.mockClear();
  const providerHomes = makeRoot();
  for (const [name, directory] of [
    ["CODEX_HOME", "codex"],
    ["CLAUDE_CONFIG_DIR", "claude"],
    ["HERMES_HOME", "hermes"],
    ["DSH_HOME", "deepseek-harness"]
  ] as const) {
    const path = join(providerHomes, directory);
    mkdirSync(path, { recursive: true });
    vi.stubEnv(name, path);
  }
});

afterEach(() => {
  vi.unstubAllEnvs();
  tempDirs.splice(0).forEach((directory) => rmSync(directory, { force: true, recursive: true }));
});

describe("Fake AgentRuntime", () => {
  it("按给定事件序列和终态运行", async () => {
    const runtime = createFakeRuntime({
      events: [{ type: "message", stream: "output", text: "hello" }],
      result: { status: "failed", code: "provider_failed", message: "failed" }
    });

    const turn = runtime.startTurn({ sessionId: SESSION_ID, requestId: REQUEST_ID, text: "go" });

    const events = [];
    for await (const event of turn.events) events.push(event);
    expect(events).toEqual([{ type: "message", stream: "output", text: "hello" }]);
    await expect(turn.result).resolves.toEqual({ status: "failed", code: "provider_failed", message: "failed" });
  });

  it("有界 best-effort 超时后清理 timer 且不等待未结束操作", async () => {
    vi.useFakeTimers();
    try {
      const outcome = settleBestEffort(() => new Promise<void>(() => undefined));

      await vi.advanceTimersByTimeAsync(BEST_EFFORT_TIMEOUT_MS);

      await expect(outcome).resolves.toMatchObject({ status: "timed_out" });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("SkillProjector", () => {
  it.each([
    ["claude_code", [".claude", "skills"]],
    ["codex", [".agents", "skills"]],
    ["deepseek_harness", [".agents", "skills"]],
    ["hermes", ["data", "agents", AGENT_PATH_ID, "provider-home", "hermes", "sessions", "1", "skills"]]
  ] as const)("为 %s 投影托管 Skills 并保留已有 Skill", (provider, destinationParts) => {
    const root = makeRoot();
    const config = makeConfig(root);
    const source = join(config.dataDir, "agents", AGENT_PATH_ID, "skills", "ticket-workflow");
    const destination = join(root, ...destinationParts);
    mkdirSync(source, { recursive: true });
    mkdirSync(join(destination, "template-skill"), { recursive: true });
    writeFileSync(join(source, "SKILL.md"), "new skill");
    writeFileSync(join(destination, "template-skill", "SKILL.md"), "keep me");
    const memoryPath = join(config.dataDir, "agents", AGENT_PATH_ID, "MEMORY.md");
    writeFileSync(memoryPath, "remember this");

    const projection = new SkillProjector(config.dataDir).prepare(
      { id: AGENT_ID, provider },
      { id: 1, workspacePath: root }
    );

    expect(projection).toMatchObject({ memory: "remember this", revision: expect.any(String) });
    expect(readFileSync(join(destination, "_remote-agent-managed-ticket-workflow", "SKILL.md"), "utf8")).toBe("new skill");
    expect(readFileSync(join(destination, "template-skill", "SKILL.md"), "utf8")).toBe("keep me");
  });

  it("MEMORY.md 不存在时返回空文本", () => {
    const root = makeRoot();
    const config = makeConfig(root);

    const projection = new SkillProjector(config.dataDir).prepare(
      { id: AGENT_ID, provider: "codex" },
      { id: 1, workspacePath: root }
    );

    expect(projection).toMatchObject({ memory: "", revision: expect.any(String) });
  });

  it("启用 Skill 集合变化时生成不同配置版本", () => {
    const root = makeRoot();
    const config = makeConfig(root);
    const source = join(config.dataDir, "agents", AGENT_PATH_ID, "skills");
    const projector = new SkillProjector(config.dataDir);

    const first = projector.prepare(
      { id: AGENT_ID, provider: "codex" },
      { id: 1, workspacePath: root }
    );
    mkdirSync(join(source, "ticket-workflow"), { recursive: true });
    writeFileSync(join(source, "ticket-workflow", "SKILL.md"), "skill");
    const second = projector.prepare(
      { id: AGENT_ID, provider: "codex" },
      { id: 1, workspacePath: root }
    );

    expect(first).toMatchObject({ memory: "", revision: expect.any(String) });
    expect(second).toMatchObject({ memory: "", revision: expect.any(String) });
    expect((second as unknown as { revision: string }).revision)
      .not.toBe((first as unknown as { revision: string }).revision);
  });

  it("Memory 读取失败时保留旧托管 Skills", () => {
    const root = makeRoot();
    const config = makeConfig(root);
    const managed = join(root, ".agents", "skills", "_remote-agent-managed-old-skill");
    mkdirSync(managed, { recursive: true });
    writeFileSync(join(managed, "SKILL.md"), "old skill");
    mkdirSync(join(config.dataDir, "agents", AGENT_PATH_ID, "MEMORY.md"), { recursive: true });

    expect(() => new SkillProjector(config.dataDir).prepare(
      { id: AGENT_ID, provider: "codex" },
      { id: 1, workspacePath: root }
    )).toThrow();

    expect(readFileSync(join(managed, "SKILL.md"), "utf8")).toBe("old skill");
  });

  it("Skills 复制失败时保留旧目录并清理临时目录", () => {
    const root = makeRoot();
    const config = makeConfig(root);
    const skillsRoot = join(root, ".agents", "skills");
    const managed = join(skillsRoot, "_remote-agent-managed-old-skill");
    mkdirSync(join(config.dataDir, "agents", AGENT_PATH_ID, "skills", "new-skill"), { recursive: true });
    mkdirSync(managed, { recursive: true });
    writeFileSync(join(managed, "SKILL.md"), "old skill");
    const projector = new SkillProjector(config.dataDir, {
      copy: () => { throw new Error("copy failed"); }
    });

    expect(() => projector.prepare(
      { id: AGENT_ID, provider: "codex" },
      { id: 1, workspacePath: root }
    )).toThrow("copy failed");

    expect(readFileSync(join(managed, "SKILL.md"), "utf8")).toBe("old skill");
    expect(readdirSync(skillsRoot)).toEqual(["_remote-agent-managed-old-skill"]);
  });
});

describe("AcpxAgentRuntime", () => {
  it("trusts only the managed Codex RTK hook before creating the Core session", async () => {
    const { root, host, db, runtime, acp, input, requests } = codexTrustRuntimeFixture();
    acp.ensureSession.mockImplementation(async () => {
      const edits = requests().find(request => request.method === "config/batchWrite")?.params.edits ?? [];
      expect(edits).toHaveLength(1);
      expect(edits[0].keyPath).toContain("pre_tool_use:1:0");
      return { sessionKey: "test", backend: "acpx", runtimeSessionName: "test", agentSessionId: "provider-session-1" };
    });
    try {
      await runtime.ensureSession(input);
      expect(readFileSync(join(host, "hooks.json"), "utf8")).toContain("unrelated-check");
      const pid = Number(readFileSync(join(root, "pid"), "utf8"));
      expect(() => process.kill(pid, 0)).toThrow();
    } finally { await runtime.shutdown(); db.close(); }
  });

  it("blocks Core creation when native trust verification fails", async () => {
    const f = codexTrustRuntimeFixture("ignore_write");
    try {
      await expect(f.runtime.ensureSession(f.input)).rejects.toThrow("codex_managed_hook_trust_failed");
      expect(f.acp.ensureSession).not.toHaveBeenCalled();
    } finally { await f.runtime.shutdown(); f.db.close(); }
  });

  it.each(["cancel", "shutdown"] as const)("aborts managed hook preparation on %s before Core creation", async operation => {
    const f = codexTrustRuntimeFixture("hang");
    const pending = f.runtime.ensureSession(f.input);
    const rejected = expect(pending).rejects.toThrow(operation === "shutdown" ? "Runtime is shutting down" : "codex_managed_hook_trust_failed");
    try {
      await vi.waitFor(() => expect(f.requests().some(r => r.method === "hooks/list")).toBe(true));
      if (operation === "shutdown") await f.runtime.shutdown(); else await f.runtime.cancel(SESSION_ID);
      await rejected;
      expect(f.acp.ensureSession).not.toHaveBeenCalled();
      expect(() => process.kill(Number(readFileSync(join(f.root, "pid"), "utf8")), 0)).toThrow();
    } finally { await f.runtime.shutdown(); f.db.close(); }
  });
  it("原样转发原生图片内容给 acpx", async () => {
    const root = makeRoot();
    const acp = runtimeStub();
    acpxMocks.createAcpRuntime.mockReturnValue(acp);
    const runtime = new AcpxAgentRuntime(makeConfig(root));
    await runtime.ensureSession(sessionInput(root));
    const attachments = [{ mediaType: "image/png", data: "aW1hZ2U=" }];
    const turn = runtime.startTurn({ sessionId: SESSION_ID, requestId: REQUEST_ID, text: "look", attachments });
    expect(acp.startTurn).toHaveBeenCalledWith(expect.objectContaining({ text: "look", attachments }));
    await turn.closeEvents();
    await runtime.shutdown();
  });

  it.each([
    ["claude_code", "npx -y @agentclientprotocol/claude-agent-acp@^0.60.0"],
    ["codex", "codex-acp/dist/index.js"],
    ["hermes", "remote-agent-acp.py"],
    ["deepseek_harness", "dsh --profile acp"]
  ] as const)("固定 %s Provider 命令并安全转义路径", async (provider, providerCommand) => {
    const root = makeRoot();
    const config = makeConfig(root);
    const acp = runtimeStub();
    acpxMocks.createAcpRuntime.mockReturnValue(acp);
    const runtime = new AcpxAgentRuntime(config);
    const input = sessionInput(root, { provider });

    await runtime.ensureSession(input);

    const options = acpxMocks.createAcpRuntime.mock.calls[0]?.[0] as AcpRuntimeOptions;
    const target = `remote:${provider}:${AGENT_ID}:${SESSION_ID}`;
    const command = options.agentRegistry.resolve(target);
    expect(command).toContain("REMOTE_AGENT_BROWSER_PROFILE='" + input.browserProfilePath.replaceAll("'", "'\\''") + "'");
    expect(command).toContain(providerCommand);
    if (provider === "hermes") {
      expect(command).toContain(`HERMES_HOME='${join(
        config.dataDir, "agents", AGENT_PATH_ID, "provider-home", "hermes", "sessions", SESSION_PATH_ID
      )}'`);
      expect(command).not.toContain("CODEX_HOME=");
      expect(command).not.toContain("CLAUDE_CONFIG_DIR=");
    } else if (provider === "codex") {
      expect(command).not.toContain("npx -y @agentclientprotocol/codex-acp");
      expect(command).toContain(`CODEX_HOME='${join(
        config.dataDir, "agents", AGENT_PATH_ID, "provider-home", "codex", "sessions", SESSION_PATH_ID
      )}'`);
      expect(command).not.toContain("HERMES_HOME=");
      expect(command).not.toContain("CLAUDE_CONFIG_DIR=");
    } else if (provider === "deepseek_harness") {
      const home = join(config.dataDir, "agents", AGENT_PATH_ID, "provider-home", "deepseek-harness", "sessions", SESSION_PATH_ID);
      expect(command).toContain(`DSH_HOME='${home}'`);
      expect(command).toContain(`--patch '${join(home, "remote-agent.patch.json")}'`);
      expect(command).not.toContain("CODEX_HOME=");
      expect(command).not.toContain("CLAUDE_CONFIG_DIR=");
      expect(command).not.toContain("HERMES_HOME=");
    } else {
      expect(command).toContain(`CLAUDE_CONFIG_DIR='${join(config.dataDir, "agents", AGENT_PATH_ID, "provider-home", "claude")}'`);
      expect(command).not.toContain("HERMES_HOME=");
      expect(command).not.toContain("CODEX_HOME=");
    }
    expect(options.agentRegistry.list()).toContain(target);
  });

  it("DeepSeek Harness 隔离历史、原样注入指令并恢复同一 Provider Session", async () => {
    const root = makeRoot();
    const config = makeConfig(root);
    const hostHome = process.env.DSH_HOME!;
    mkdirSync(join(hostHome, "profiles", "acp"), { recursive: true });
    mkdirSync(join(hostHome, "profiles", "acp", "node_modules", "lru-cache"), { recursive: true });
    mkdirSync(join(hostHome, "sessions"), { recursive: true });
    mkdirSync(join(hostHome, "storages"), { recursive: true });
    mkdirSync(join(hostHome, "profiles", "web"), { recursive: true });
    writeFileSync(join(hostHome, ".credentials.yaml"), "fixture credentials", { mode: 0o600 });
    writeFileSync(join(hostHome, "cordis.patch.yml"), "[]");
    writeFileSync(join(hostHome, "profiles", "acp", "package.json"), '{"dsh":{"profile":{"bundles":[]}}}');
    writeFileSync(join(hostHome, "profiles", "acp", "cordis.patch.yml"), "[]");
    writeFileSync(join(hostHome, "profiles", "acp", "node_modules", "lru-cache", "index.js"), "module.exports = {};");
    writeFileSync(join(hostHome, "sessions", "other.jsonl"), "other conversation");
    writeFileSync(join(hostHome, "storages", "other.json"), "other storage");
    const acp = runtimeStub();
    acpxMocks.createAcpRuntime.mockReturnValue(acp);
    const runtime = new AcpxAgentRuntime(config);
    const input = sessionInput(root, {
      provider: "deepseek_harness", instructions: "Keep {{template}} literal.", model: "deepseek-v4-flash"
    });
    await runtime.ensureSession(input);
    const home = join(config.dataDir, "agents", AGENT_PATH_ID, "provider-home", "deepseek-harness", "sessions", SESSION_PATH_ID);
    expect(readFileSync(join(home, ".credentials.yaml"), "utf8")).toBe("fixture credentials");
    expect(existsSync(join(home, "profiles", "acp", "package.json"))).toBe(true);
    expect(existsSync(join(home, "profiles", "acp", "node_modules", "lru-cache", "index.js"))).toBe(true);
    expect(existsSync(join(home, "profiles", "web"))).toBe(false);
    expect(existsSync(join(home, "sessions"))).toBe(false);
    expect(existsSync(join(home, "storages"))).toBe(false);
    const patch = JSON.parse(readFileSync(join(home, "remote-agent.patch.json"), "utf8"));
    const plugin = createRequire(import.meta.url)(patch[0].insert[0].name);
    const section = vi.fn();
    plugin.apply({ systemPrompt: { section } }, patch[0].insert[0].config);
    expect(section).toHaveBeenCalledWith(expect.objectContaining({
      interpolate: false,
      text: expect.stringContaining("Keep {{template}} literal.")
    }));
    expect(section.mock.calls[0]![0].text).toContain(input.memory);
    expect(patch[1].config).toEqual({
      includeDefaultRoots: false,
      customSkillDirs: [join(input.workspacePath, ".dsh", "skills"), join(input.workspacePath, ".agents", "skills")],
      watch: false
    });
    expect(acp.ensureSession).toHaveBeenCalledWith(expect.objectContaining({ sessionOptions: { model: "deepseek-v4-flash" } }));

    mkdirSync(join(home, "sessions"), { recursive: true });
    writeFileSync(join(home, "sessions", "provider-session-1.jsonl"), "own conversation");
    await runtime.releaseSession(input.sessionId);
    await runtime.ensureSession({ ...input, providerSessionId: "provider-session-1", instructions: "Updated instructions" });
    expect(acp.ensureSession).toHaveBeenLastCalledWith(expect.objectContaining({ resumeSessionId: "provider-session-1" }));
    expect(readFileSync(join(home, "sessions", "provider-session-1.jsonl"), "utf8")).toBe("own conversation");
    expect(readFileSync(join(home, "remote-agent.patch.json"), "utf8")).toContain("Updated instructions");

    const sibling = join(home, "..", "2", "sessions");
    mkdirSync(sibling, { recursive: true });
    writeFileSync(join(sibling, "keep.jsonl"), "sibling conversation");
    await runtime.reset(input);
    await new SystemProviderSessionCleaner(config.dataDir).purge(input);
    expect(existsSync(home)).toBe(false);
    expect(existsSync(join(sibling, "keep.jsonl"))).toBe(true);
    await runtime.ensureSession(input);
    expect(readFileSync(join(home, ".credentials.yaml"), "utf8")).toBe("fixture credentials");
    await runtime.shutdown();
  });

  it.each([false, true])("DSH 冷启动在 ACP 模型校验前转换旧配置（已有 Profile: %s）", async (withProfile) => {
    const root = makeRoot();
    const config = makeConfig(root);
    const hostHome = process.env.DSH_HOME!;
    const legacy = "llm-pi-ai:\n  providers:\n    example:\n      baseUrl: https://example.invalid/v1\nagent-default-model:\n  provider: example\n  model: configured-model\nshell:\n  timeout: 30\n";
    writeFileSync(join(hostHome, "settings.yaml"), legacy);
    if (withProfile) {
      mkdirSync(join(hostHome, "profiles", "acp"), { recursive: true });
      writeFileSync(join(hostHome, "profiles", "acp", "package.json"), '{"dsh":{"profile":{"bundles":[]}}}');
      writeFileSync(join(hostHome, "profiles", "acp", "cordis.patch.yml"), "- id: agent-default-model\n  config:\n    model: previous-model\n- id: llm-pi-ai\n  config:\n    providers:\n      other:\n        baseURL: https://other.example.invalid/v1\n      example:\n        headers:\n          x-review: preserved\n- id: example-plugin\n  config:\n    value: !!js ctx.example\n");
    }
    const handle: AcpRuntimeHandle = {
      sessionKey: "remote-agent:1", backend: "acpx", runtimeSessionName: "test", agentSessionId: "native-session"
    };
    const acp = runtimeStub();
    acp.ensureSession.mockImplementation(async () => {
      const home = join(config.dataDir, "agents", "1", "provider-home", "deepseek-harness", "sessions", "1");
      const patchPath = join(home, "profiles", "acp", "cordis.patch.yml");
      const entries = existsSync(patchPath) ? parse(readFileSync(patchPath, "utf8"), { logLevel: "silent" }) : [];
      const selected = entries.findLast((entry: { id: string }) => entry.id === "agent-default-model");
      if (selected?.config.model !== "configured-model") throw new Error("ACP agent did not advertise the requested model");
      const llm = entries.findLast((entry: { id: string }) => entry.id === "llm-pi-ai");
      expect(llm.config).toMatchObject({ providers: { example: { baseUrl: "https://example.invalid/v1" } } });
      if (withProfile) expect(llm.config).toMatchObject({ providers: {
        other: { baseURL: "https://other.example.invalid/v1" }, example: { headers: { "x-review": "preserved" } }
      } });
      expect(entries).toContainEqual({ id: process.platform === "win32" ? "pwsh-sandbox" : "bash-sandbox", config: { timeout: 30 } });
      expect(existsSync(join(home, "settings.yaml"))).toBe(false);
      if (withProfile) expect(readFileSync(patchPath, "utf8")).toContain("!!js ctx.example");
      return handle;
    });
    acpxMocks.createAcpRuntime.mockReturnValue(acp);
    const runtime = new AcpxAgentRuntime(config);
    try {
      await expect(runtime.ensureSession(sessionInput(root, {
        provider: "deepseek_harness", model: '["example","configured-model"]'
      }))).resolves.toMatchObject({ providerSessionId: "native-session" });
      expect(readFileSync(join(hostHome, "settings.yaml"), "utf8")).toBe(legacy);
    } finally { await runtime.shutdown(); }
  });

  it("拒绝可注入 Registry target 的非法 ID", async () => {
    const root = makeRoot();
    acpxMocks.createAcpRuntime.mockReturnValue(runtimeStub());
    const runtime = new AcpxAgentRuntime(makeConfig(root));

    await expect(runtime.ensureSession(sessionInput(root, { agentId: 0 })))
      .rejects.toMatchObject({ code: "invalid_runtime_target" });
    await expect(runtime.ensureSession(sessionInput(root, { sessionId: -1 })))
      .rejects.toMatchObject({ code: "invalid_runtime_target" });
  });

  it.each([
    ["codex", "CODEX_HOME"],
    ["claude_code", "CLAUDE_CONFIG_DIR"],
    ["hermes", "HERMES_HOME"]
  ] as const)("%s Provider Home 复制主机静态内容并排除运行态数据", async (provider, environmentName) => {
    const root = makeRoot();
    const config = makeConfig(root);
    const hostHome = join(root, `host-${provider}`);
    mkdirSync(join(hostHome, "plugins", "example"), { recursive: true });
    mkdirSync(join(hostHome, "skills", "global-skill"), { recursive: true });
    mkdirSync(join(hostHome, "sessions", "old-session"), { recursive: true });
    mkdirSync(join(hostHome, "cache"), { recursive: true });
    mkdirSync(join(hostHome, "logs"), { recursive: true });
    writeFileSync(join(hostHome, "auth.json"), "secret auth");
    writeFileSync(join(hostHome, "provider-settings.json"), "provider settings");
    writeFileSync(join(hostHome, "plugins", "example", "plugin.json"), "plugin");
    writeFileSync(join(hostHome, "skills", "global-skill", "SKILL.md"), "global skill");
    writeFileSync(join(hostHome, "sessions", "old-session", "session.json"), "history");
    writeFileSync(join(hostHome, "cache", "models.json"), "cache");
    writeFileSync(join(hostHome, "logs", "provider.log"), "log");
    writeFileSync(join(hostHome, "history.jsonl"), "history");
    writeFileSync(join(hostHome, "state.db"), "state");
    vi.stubEnv(environmentName, hostHome);
    acpxMocks.createAcpRuntime.mockReturnValue(runtimeStub());
    const runtime = new AcpxAgentRuntime(config);

    await runtime.ensureSession(sessionInput(root, { provider }));

    const options = acpxMocks.createAcpRuntime.mock.calls[0]?.[0] as AcpRuntimeOptions;
    options.agentRegistry.resolve(`remote:${provider}:${AGENT_ID}:${SESSION_ID}`);
    const providerName = provider === "claude_code" ? "claude" : provider;
    const providerHome = join(config.dataDir, "agents", AGENT_PATH_ID, "provider-home", providerName);
    const home = provider === "codex" || provider === "hermes"
      ? join(providerHome, "sessions", SESSION_PATH_ID)
      : providerHome;

    expect(readFileSync(join(home, "auth.json"), "utf8")).toBe("secret auth");
    expect(readFileSync(join(home, "provider-settings.json"), "utf8")).toBe("provider settings");
    expect(readFileSync(join(home, "plugins", "example", "plugin.json"), "utf8")).toBe("plugin");
    expect(readFileSync(join(home, "skills", "global-skill", "SKILL.md"), "utf8")).toBe("global skill");
    expect(existsSync(join(home, "sessions", "old-session"))).toBe(false);
    expect(existsSync(join(home, "cache"))).toBe(false);
    expect(existsSync(join(home, "logs"))).toBe(false);
    expect(existsSync(join(home, "history.jsonl"))).toBe(false);
    expect(existsSync(join(home, "state.db"))).toBe(false);
  });

  it.each([
    ["app-server-daemon", "daemon-updater.sock"],
    ["app-server-control", "app-server-control.sock"]
  ])("Codex Provider Home 排除 %s 的 Unix socket 和 daemon 元数据", async (directory, socketName) => {
    // macOS tmpdir paths can exceed the Unix socket path length limit.
    const root = mkdtempSync("/tmp/remote-agent-socket-");
    tempDirs.push(root);
    const config = makeConfig(root);
    const hostHome = join(root, "host");
    const daemonHome = join(hostHome, directory);
    mkdirSync(daemonHome, { recursive: true });
    writeFileSync(join(hostHome, "auth.json"), "fixture auth");
    writeFileSync(join(hostHome, "config.toml"), 'model = "test-model"\n');
    writeFileSync(join(daemonHome, "settings.json"), '{"enabled":true}');
    vi.stubEnv("CODEX_HOME", hostHome);
    const acp = runtimeStub();
    acpxMocks.createAcpRuntime.mockReturnValue(acp);
    const runtime = new AcpxAgentRuntime(config);
    const socketPath = join(daemonHome, socketName);
    const server = createServer();

    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(socketPath, () => {
          server.off("error", reject);
          resolve();
        });
      });

      await expect(runtime.ensureSession(sessionInput(root)))
        .resolves.toEqual({ providerSessionId: "provider-session-1" });

      const home = join(config.dataDir, "agents", AGENT_PATH_ID, "provider-home", "codex", "sessions", SESSION_PATH_ID);
      expect(acp.ensureSession).toHaveBeenCalledTimes(1);
      expect(readFileSync(join(home, "auth.json"), "utf8")).toBe("fixture auth");
      expect(readFileSync(join(home, "config.toml"), "utf8")).toContain('model = "test-model"');
      expect(existsSync(join(home, directory))).toBe(false);
      expect(lstatSync(socketPath).isSocket()).toBe(true);
      expect(readFileSync(join(daemonHome, "settings.json"), "utf8")).toBe('{"enabled":true}');
    } finally {
      await runtime.shutdown();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("Hermes 为每个 Session 隔离 Home，并在首次恢复时迁移对应旧会话", async () => {
    const root = makeRoot();
    const config = makeConfig(root);
    const legacyHome = join(config.dataDir, "agents", AGENT_PATH_ID, "provider-home", "hermes");
    const hostHome = join(root, "host-hermes");
    mkdirSync(join(legacyHome, "sessions", "provider-resume"), { recursive: true });
    mkdirSync(join(legacyHome, "sessions", "99"), { recursive: true });
    mkdirSync(join(legacyHome, "sessions", "other-provider"), { recursive: true });
    mkdirSync(hostHome, { recursive: true });
    writeFileSync(join(legacyHome, "auth.json"), "legacy credentials");
    const state = new Database(join(legacyHome, "state.db"));
    state.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY, parent_session_id TEXT); CREATE TABLE messages (session_id TEXT); CREATE TABLE compression_locks (session_id TEXT)");
    state.prepare("INSERT INTO sessions (id) VALUES (?)").run("provider-resume");
    state.close();
    writeFileSync(join(legacyHome, "sessions", "provider-resume", "history.jsonl"), "legacy history");
    writeFileSync(join(legacyHome, "sessions", "other-provider", "history.jsonl"), "other history");
    writeFileSync(join(legacyHome, "sessions", "99", "private.txt"), "other isolated Session");
    writeFileSync(join(hostHome, "auth.json"), "host credentials");
    vi.stubEnv("HERMES_HOME", hostHome);
    const acp = runtimeStub({ handle: { agentSessionId: "provider-resume" } });
    acpxMocks.createAcpRuntime.mockReturnValue(acp);
    const runtime = new AcpxAgentRuntime(config);

    await runtime.ensureSession(sessionInput(root, { provider: "hermes", providerSessionId: "provider-resume" }));
    await runtime.ensureSession(sessionInput(root, { provider: "hermes", sessionId: 2, providerSessionId: null }));

    const firstHome = join(legacyHome, "sessions", "1");
    const secondHome = join(legacyHome, "sessions", "2");
    expect(readFileSync(join(firstHome, "auth.json"), "utf8")).toBe("legacy credentials");
    expect(readFileSync(join(firstHome, "sessions", "provider-resume", "history.jsonl"), "utf8")).toBe("legacy history");
    expect(existsSync(join(firstHome, "sessions", "other-provider"))).toBe(false);
    expect(existsSync(secondHome)).toBe(true);
    expect(existsSync(join(secondHome, "sessions", "provider-resume"))).toBe(false);
    expect(readFileSync(join(legacyHome, "sessions", "99", "private.txt"), "utf8")).toBe("other isolated Session");
    expect(readFileSync(join(legacyHome, "sessions", "provider-resume", "history.jsonl"), "utf8")).toBe("legacy history");
    expect(acp.ensureSession.mock.calls[0]?.[0]).toMatchObject({ resumeSessionId: "provider-resume" });
  });

  it("Codex 保留主机 Provider 和模型配置并覆盖智能体指令", async () => {
    const root = makeRoot();
    const config = makeConfig(root);
    const hostCodexHome = join(root, "host-codex");
    mkdirSync(hostCodexHome, { recursive: true });
    writeFileSync(join(hostCodexHome, "config.toml"), [
      'developer_instructions = "host instructions"',
      'model = "deepseek-v4-flash"',
      'model_provider = "deepseek"',
      "# remote-agent-mcp-exposure-start",
      "[features.code_mode]",
      "enabled = true",
      'direct_only_tool_namespaces = ["mcp__project-tools"]',
      "# remote-agent-mcp-exposure-end",
      "[model_providers.deepseek]",
      'base_url = "https://api.deepseek.com"',
      ""
    ].join("\n"));
    writeFileSync(join(hostCodexHome, "models.json"), '{"models":["deepseek-v4-flash"]}');
    vi.stubEnv("CODEX_HOME", hostCodexHome);
    acpxMocks.createAcpRuntime.mockReturnValue(runtimeStub());
    const runtime = new AcpxAgentRuntime(config);

    await runtime.ensureSession(sessionInput(root, { provider: "codex", instructions: "agent instructions" }));

    const options = acpxMocks.createAcpRuntime.mock.calls[0]?.[0] as AcpRuntimeOptions;
    options.agentRegistry.resolve(`remote:codex:${AGENT_ID}:${SESSION_ID}`);
    const home = join(
      config.dataDir, "agents", AGENT_PATH_ID, "provider-home", "codex", "sessions", SESSION_PATH_ID
    );
    const configToml = readFileSync(join(home, "config.toml"), "utf8");
    expect(configToml).toContain('developer_instructions = "agent instructions"');
    expect(configToml).not.toContain('developer_instructions = "host instructions"');
    expect(configToml).toContain('model = "deepseek-v4-flash"');
    expect(configToml).toContain('model_provider = "deepseek"');
    expect(configToml).toContain("[model_providers.deepseek]");
    expect(configToml).not.toContain("remote-agent-mcp-exposure");
    expect(configToml).not.toContain("[features.code_mode]");
    expect(configToml).not.toContain("direct_only_tool_namespaces");
    expect(readFileSync(join(home, "models.json"), "utf8")).toBe('{"models":["deepseek-v4-flash"]}');
  });

  it("恢复同一 Session 时不重复复制 Provider Home", async () => {
    const root = makeRoot();
    const config = makeConfig(root);
    const hostCodexHome = join(root, "host-codex-once");
    mkdirSync(hostCodexHome, { recursive: true });
    writeFileSync(join(hostCodexHome, "auth.json"), "first auth");
    vi.stubEnv("CODEX_HOME", hostCodexHome);
    const acp = runtimeStub({ handle: { agentSessionId: "provider-session-1" } });
    acpxMocks.createAcpRuntime.mockReturnValue(acp);
    const runtime = new AcpxAgentRuntime(config);
    const input = sessionInput(root, { provider: "codex", providerSessionId: "provider-session-1" });

    await runtime.ensureSession(input);
    writeFileSync(join(hostCodexHome, "auth.json"), "changed auth");
    await runtime.ensureSession(input);

    const sessionHome = join(
      config.dataDir, "agents", AGENT_PATH_ID, "provider-home", "codex", "sessions", SESSION_PATH_ID
    );
    expect(readFileSync(join(sessionHome, "auth.json"), "utf8")).toBe("first auth");
  });

  it("使用固定 Runtime 配置、稳定 sessionKey 和首次 system prompt", async () => {
    const root = makeRoot();
    const config = makeConfig(root);
    const acp = runtimeStub({ handle: { agentSessionId: undefined, backendSessionId: "backend-session-1" } });
    acpxMocks.createAcpRuntime.mockReturnValue(acp);
    const runtime = new AcpxAgentRuntime(config);
    const input = sessionInput(root, { provider: "claude_code" });

    await expect(runtime.ensureSession(input)).resolves.toEqual({ providerSessionId: "backend-session-1" });

    expect(acpxMocks.createRuntimeStore).toHaveBeenCalledWith({ stateDir: join(config.dataDir, "acpx") });
    const options = acpxMocks.createAcpRuntime.mock.calls[0]?.[0] as AcpRuntimeOptions;
    expect(options).toMatchObject({
      cwd: config.projectEnvironmentsRoot,
      permissionMode: "approve-all",
      nonInteractivePermissions: "fail"
    });
    expect(acp.ensureSession).toHaveBeenCalledWith({
      sessionKey: `remote-agent:${SESSION_ID}`,
      agent: `remote:claude_code:${AGENT_ID}:${SESSION_ID}`,
      mode: "persistent",
      cwd: input.workspacePath,
      sessionOptions: {
        systemPrompt: {
          append: expect.stringContaining(input.memory)
        }
      }
    });
    const append = (acp.ensureSession.mock.calls[0]?.[0] as { sessionOptions: { systemPrompt: { append: string } } })
      .sessionOptions.systemPrompt.append;
    expect(append).toContain(input.workspacePath);
    expect(append).toContain(input.browserProfilePath);
    expect(append).toContain(input.instructions);
  });

  it("创建 Session 时传入已解析模型并在复用 Handle 时切换模型", async () => {
    const root = makeRoot();
    const acp = runtimeStub({
      models: {
        currentModelId: "deepseek-v4-flash",
        availableModelIds: ["deepseek-v4-flash", "glm-4.5"]
      }
    });
    acpxMocks.createAcpRuntime.mockReturnValue(acp);
    const runtime = new AcpxAgentRuntime(makeConfig(root));

    await runtime.ensureSession(sessionInput(root, { model: "deepseek-v4-flash" }));
    await runtime.ensureSession(sessionInput(root, {
      providerSessionId: "provider-session-1",
      model: "glm-4.5"
    }));

    expect(acp.ensureSession).toHaveBeenCalledTimes(1);
    expect(acp.ensureSession).toHaveBeenCalledWith(expect.objectContaining({
      sessionOptions: { model: "deepseek-v4-flash" }
    }));
    expect(acp.setConfigOption).toHaveBeenCalledWith({
      handle: expect.objectContaining({ agentSessionId: "provider-session-1" }),
      key: "model",
      value: "glm-4.5"
    });
  });

  it.each(["codex", "deepseek_harness"] as const)("通过临时 %s ACP Session 自动读取 Agent Core 暴露的模型", async (provider) => {
    const root = makeRoot();
    const acp = runtimeStub({
      models: {
        currentModelId: "deepseek-v4-flash",
        availableModelIds: ["deepseek-v4-flash", "glm-4.5", "glm-4.5"]
      }
    });
    acpxMocks.createAcpRuntime.mockReturnValue(acp);
    const runtime = new AcpxAgentRuntime(makeConfig(root));

    await expect(runtime.listModels?.({
      agentId: AGENT_ID,
      provider,
      workspacePath: join(root, "workspace"),
      instructions: ""
    })).resolves.toEqual({
      supported: true,
      currentModel: "deepseek-v4-flash",
      availableModels: ["deepseek-v4-flash", "glm-4.5"]
    });
    expect(acp.ensureSession).toHaveBeenCalledWith(expect.objectContaining({
      mode: "oneshot",
      cwd: join(root, "workspace")
    }));
    expect(acp.close).toHaveBeenCalledWith({ handle: expect.anything(), reason: "model_catalog_loaded" });
  });

  it.each(["success", "status-error", "close-error"])("Hermes 模型探测仅释放连接并清理临时状态（%s）", async (outcome) => {
    const root = makeRoot();
    const config = makeConfig(root);
    const businessHome = join(config.dataDir, "agents", "1", "provider-home", "hermes", "sessions", "1");
    mkdirSync(businessHome, { recursive: true });
    writeFileSync(join(businessHome, "keep.txt"), "business history");
    const acp = runtimeStub({ models: { currentModelId: "configured-model", availableModelIds: ["configured-model"] } });
    acp.close.mockImplementation(async (options) => {
      if (options.discardPersistentState) throw new Error("ACP_BACKEND_UNSUPPORTED_CONTROL: session/close");
      if (outcome === "close-error") throw new Error("release unavailable");
    });
    if (outcome === "status-error") acp.getStatus.mockRejectedValue(new Error("catalog unavailable"));
    acpxMocks.createAcpRuntime.mockReturnValue(acp);
    const runtime = new AcpxAgentRuntime(config);
    try {
      const catalog = runtime.listModels({ agentId: 1, provider: "hermes", instructions: "", workspacePath: root });
      if (outcome !== "success") await expect(catalog).rejects.toThrow(outcome === "status-error" ? "catalog unavailable" : "release unavailable");
      else await expect(catalog).resolves.toMatchObject({ supported: true, availableModels: ["configured-model"] });
      expect(acp.close).toHaveBeenCalledWith({ handle: expect.anything(), reason: "model_catalog_loaded" });
      expect(readdirSync(config.dataDir).filter(name => name.startsWith("model-catalog-"))).toEqual([]);
      expect(readFileSync(join(businessHome, "keep.txt"), "utf8")).toBe("business history");
    } finally { await runtime.shutdown(); }
  });

  it("Codex 为每个 Session 使用独立 Home 并写入 developer instructions", async () => {
    const root = makeRoot();
    const config = makeConfig(root);
    const acp = runtimeStub();
    acpxMocks.createAcpRuntime.mockReturnValue(acp);
    const runtime = new AcpxAgentRuntime(config);
    const input = sessionInput(root, { provider: "codex", instructions: "保持输出简洁。" });

    await runtime.ensureSession(input);

    const options = acpxMocks.createAcpRuntime.mock.calls[0]?.[0] as AcpRuntimeOptions;
    const command = options.agentRegistry.resolve(`remote:codex:${AGENT_ID}:${SESSION_ID}`);
    const sessionHome = join(
      config.dataDir, "agents", AGENT_PATH_ID, "provider-home", "codex", "sessions", SESSION_PATH_ID
    );
    expect(command).toContain(`CODEX_HOME='${sessionHome}'`);
    expect(readFileSync(join(sessionHome, "config.toml"), "utf8")).toContain(
      'developer_instructions = "保持输出简洁。"'
    );
  });

  it("Hermes 不把智能体指令伪装成 ACP system prompt", async () => {
    const root = makeRoot();
    const acp = runtimeStub();
    acpxMocks.createAcpRuntime.mockReturnValue(acp);
    const runtime = new AcpxAgentRuntime(makeConfig(root));

    await runtime.ensureSession(sessionInput(root, { provider: "hermes", instructions: "不应发送" }));

    const ensureInput = acp.ensureSession.mock.calls[0]?.[0] as { sessionOptions?: unknown };
    expect(ensureInput).not.toHaveProperty("sessionOptions");
  });

  it("恢复时传入 Provider Session ID 且不重新注入 prompt", async () => {
    const root = makeRoot();
    const acp = runtimeStub({ handle: { agentSessionId: "provider-session-1" } });
    acpxMocks.createAcpRuntime.mockReturnValue(acp);
    const runtime = new AcpxAgentRuntime(makeConfig(root));

    await runtime.ensureSession(sessionInput(root, {
      providerSessionId: "provider-session-1",
      mcpServers: [{
        type: "http", name: "project-tools", url: "https://example.test/mcp", headers: []
      }]
    }));

    expect(acp.ensureSession).toHaveBeenCalledWith(expect.objectContaining({
      resumeSessionId: "provider-session-1"
    }));
    expect(acp.ensureSession.mock.calls[0]?.[0]).not.toHaveProperty("sessionOptions");
  });

  it.each(["codex", "deepseek_harness"] as const)("为 %s Session 创建独立 Runtime 并通过 ACP 注入 HTTP/stdio MCP", async (provider) => {
    const root = makeRoot();
    const acp = runtimeStub();
    acpxMocks.createAcpRuntime.mockReturnValue(acp);
    const runtime = new AcpxAgentRuntime(makeConfig(root));
    const mcpServers: RuntimeMcpServer[] = [
      {
        type: "http",
        name: "remote_http",
        url: "https://example.test/mcp",
        headers: [{ name: "Authorization", value: "Bearer secret" }]
      },
      {
        type: "stdio",
        name: "local_stdio",
        command: "/usr/bin/true",
        args: ["--mode", "safe"],
        env: [{ name: "TOKEN", value: "secret" }]
      }
    ];

    await runtime.ensureSession(sessionInput(root, { provider, mcpServers }));

    expect(acpxMocks.createAcpRuntime).toHaveBeenCalledTimes(1);
    expect(acpxMocks.createAcpRuntime.mock.calls[0]?.[0]).toMatchObject({ mcpServers });
    expect(acp.ensureSession).toHaveBeenCalledWith(expect.objectContaining({
      sessionKey: `remote-agent:${SESSION_ID}`
    }));
  });

  it("Codex 统一通过 ACP 注入全部 MCP，但不强制启用 Code Mode", async () => {
    const root = makeRoot();
    const acp = runtimeStub();
    acpxMocks.createAcpRuntime.mockReturnValue(acp);
    const runtime = new AcpxAgentRuntime(makeConfig(root));
    const mcpServers = [
      {
        type: "http",
        name: "project-tools",
        url: "https://example.test/mcp",
        headers: [{ name: "X-Api-Key", value: "secret" }],
        startupTimeoutSeconds: 30
      },
      {
        type: "stdio",
        name: "optional-local",
        command: "npx",
        args: ["-y", "example-mcp"],
        env: []
      }
    ] as unknown as RuntimeMcpServer[];

    await runtime.ensureSession(sessionInput(root, { mcpServers }));

    const options = acpxMocks.createAcpRuntime.mock.calls[0]?.[0] as AcpRuntimeOptions;
    const command = options.agentRegistry.resolve(`remote:codex:${AGENT_ID}:${SESSION_ID}`);
    expect(command).not.toContain("CODEX_CONFIG=");
    const home = join(
      makeConfig(root).dataDir, "agents", AGENT_PATH_ID, "provider-home", "codex", "sessions", SESSION_PATH_ID
    );
    const configToml = readFileSync(join(home, "config.toml"), "utf8");
    expect(configToml).not.toContain('[mcp_servers."project-tools"]');
    expect(configToml).not.toContain("# remote-agent-mcp-exposure-start");
    expect(configToml).not.toContain("[features.code_mode]");
    expect(configToml).not.toContain("direct_only_tool_namespaces");
    expect(options.mcpServers).toEqual([
      {
        type: "http", name: "project-tools", url: "https://example.test/mcp",
        headers: [{ name: "X-Api-Key", value: "secret" }]
      },
      { type: "stdio", name: "optional-local", command: "npx", args: ["-y", "example-mcp"], env: [] }
    ]);
  });

  it("恢复得到不同 Provider ID 时关闭新 Handle 并报 session_resume_failed", async () => {
    const root = makeRoot();
    const acp = runtimeStub({ handle: { agentSessionId: "wrong-provider-session" } });
    acpxMocks.createAcpRuntime.mockReturnValue(acp);
    const runtime = new AcpxAgentRuntime(makeConfig(root));

    await expect(runtime.ensureSession(sessionInput(root, { providerSessionId: "expected-provider-session" })))
      .rejects.toEqual(new AgentRuntimeError("session_resume_failed", "Provider session resume returned a different session ID"));
    expect(acp.close).toHaveBeenCalledWith({
      handle: expect.any(Object),
      reason: "provider_session_id_mismatch"
    });
    expect(() => runtime.startTurn({ sessionId: SESSION_ID, requestId: REQUEST_ID, text: "go" }))
      .toThrowError(expect.objectContaining({ code: "session_not_ready" }));
    const options = acpxMocks.createAcpRuntime.mock.calls[0]?.[0] as AcpRuntimeOptions;
    expect(options.agentRegistry.list()).toEqual([]);
  });

  it("mismatch Handle 关闭失败时仍清理 cache 和 Registry 并保留 close 原错误", async () => {
    const root = makeRoot();
    const closeError = new Error("close failed");
    const acp = runtimeStub({ handle: { agentSessionId: "wrong-provider-session" } });
    acp.close.mockRejectedValueOnce(closeError);
    acpxMocks.createAcpRuntime.mockReturnValue(acp);
    const runtime = new AcpxAgentRuntime(makeConfig(root));

    await expect(runtime.ensureSession(sessionInput(root, { providerSessionId: "expected-provider-session" })))
      .rejects.toBe(closeError);

    expect(acp.close).toHaveBeenCalledWith({
      handle: expect.any(Object),
      reason: "provider_session_id_mismatch"
    });
    expect(() => runtime.startTurn({ sessionId: SESSION_ID, requestId: REQUEST_ID, text: "go" }))
      .toThrowError(expect.objectContaining({ code: "session_not_ready" }));
    const options = acpxMocks.createAcpRuntime.mock.calls[0]?.[0] as AcpRuntimeOptions;
    expect(options.agentRegistry.list()).toEqual([]);
  });

  it.each([false, true])("Provider ID 不匹配后撤销采集路由（Handle 关闭失败：%s）", async (closeFails) => {
    const { createTestDatabase } = await import("./helpers.js");
    const { HostUsageCollector } = await import("../src/agent-usage/host-collector.js");
    const { HostUsageCapture } = await import("../src/agent-usage/capture/host-capture.js");
    const root = makeRoot();
    const { db, seed } = createTestDatabase();
    const session = seed.session();
    const capture = new HostUsageCapture(new HostUsageCollector(db), {
      codex: { baseUrl: "http://127.0.0.1:1/v1", protocol: "responses", apiKeyEnv: "TEST_CAPTURE_KEY" }
    }, new Map([["codex", "synthetic-key"]]));
    const prepare = vi.spyOn(capture, "prepare");
    const acp = runtimeStub({ handle: { agentSessionId: "wrong-provider-session" } });
    if (closeFails) acp.close.mockRejectedValueOnce(new Error("close failed"));
    acpxMocks.createAcpRuntime.mockReturnValue(acp);
    const runtime = new AcpxAgentRuntime(makeConfig(root), undefined, undefined, capture);
    try {
      await expect(runtime.ensureSession(sessionInput(root, {
        sessionId: session.id, providerSessionId: "expected-provider-session"
      }))).rejects.toThrow(closeFails ? "close failed" : "Provider session resume returned a different session ID");
      const route = await prepare.mock.results[0]!.value;
      expect(route).toBeDefined();
      const response = await fetch(route!.baseUrl + "/responses", { method: "POST", body: "{}" });
      await response.text();
      expect(response.status).toBe(404);
    } finally {
      await runtime.shutdown();
      await capture.close();
      db.close();
    }
  });

  it("重复 ensure 幂等且首次 prompt 只注入一次", async () => {
    const root = makeRoot();
    const acp = runtimeStub();
    acpxMocks.createAcpRuntime.mockReturnValue(acp);
    const runtime = new AcpxAgentRuntime(makeConfig(root));
    const input = sessionInput(root, { provider: "claude_code" });

    const first = await runtime.ensureSession(input);
    const second = await runtime.ensureSession(input);

    expect(first).toEqual(second);
    expect(acp.ensureSession).toHaveBeenCalledTimes(1);
    expect(acp.ensureSession.mock.calls[0]?.[0]).toHaveProperty("sessionOptions");
  });

  it("已有 Provider Session 且配置未变化时复用 Handle", async () => {
    const root = makeRoot();
    const acp = runtimeStub();
    const handle = await acp.ensureSession();
    acp.ensureSession.mockReset();
    acp.ensureSession.mockResolvedValue(handle);
    acpxMocks.createAcpRuntime.mockReturnValue(acp);
    const runtime = new AcpxAgentRuntime(makeConfig(root));

    const mcpServers = [{
      type: "http", name: "project-tools", url: "https://example.test/mcp", headers: []
    }] as RuntimeMcpServer[];
    await runtime.ensureSession({ ...sessionInput(root, { mcpServers }), skillsRevision: "skills-v1" } as RuntimeSessionInput);
    await runtime.ensureSession({
      ...sessionInput(root, { providerSessionId: "provider-session-1", mcpServers }),
      skillsRevision: "skills-v1"
    } as RuntimeSessionInput);

    expect(acp.close).not.toHaveBeenCalled();
    expect(acp.ensureSession).toHaveBeenCalledTimes(1);
  });

  it("已有 Provider Session 的 MCP 配置变化时刷新 Handle并继续原 Session", async () => {
    const root = makeRoot();
    const acp = runtimeStub();
    const handle = await acp.ensureSession();
    acp.ensureSession.mockReset();
    acp.ensureSession.mockResolvedValue(handle);
    acpxMocks.createAcpRuntime.mockReturnValue(acp);
    const runtime = new AcpxAgentRuntime(makeConfig(root));

    await runtime.ensureSession({ ...sessionInput(root), skillsRevision: "skills-v1" } as RuntimeSessionInput);
    await runtime.ensureSession({
      ...sessionInput(root, {
        providerSessionId: "provider-session-1",
        mcpServers: [{
          type: "http", name: "project-tools", url: "https://example.test/mcp", headers: []
        }]
      }),
      skillsRevision: "skills-v1"
    } as RuntimeSessionInput);

    expect(acp.close).toHaveBeenCalledWith({ handle, reason: "session_handle_refreshed" });
    expect(acp.ensureSession).toHaveBeenCalledTimes(2);
    expect(acp.ensureSession.mock.calls[1]?.[0]).toMatchObject({
      resumeSessionId: "provider-session-1"
    });
    const refreshedOptions = acpxMocks.createAcpRuntime.mock.calls[1]?.[0] as AcpRuntimeOptions;
    expect(refreshedOptions.mcpServers).toEqual([{
      type: "http", name: "project-tools", url: "https://example.test/mcp", headers: []
    }]);
  });

  it("refreshes the handle for an RTK version or enable change while resuming the same Provider Session", async () => {
    const root = makeRoot();
    const acp = runtimeStub();
    const handle = await acp.ensureSession(); acp.ensureSession.mockReset(); acp.ensureSession.mockResolvedValue(handle);
    acpxMocks.createAcpRuntime.mockReturnValue(acp);
    const runtime = new AcpxAgentRuntime(makeConfig(root));
    const rtk = { requested: true, enabled: true, version: "1.1.0", mode: "hook" as const, reason: null, binaryPath: "/managed/1.1.0/rtk" };
    try {
      await runtime.ensureSession(sessionInput(root, { rtk }));
      await runtime.ensureSession(sessionInput(root, { providerSessionId: "provider-session-1", rtk: { ...rtk, version: "1.2.0", binaryPath: "/managed/1.2.0/rtk" } }));
      await runtime.ensureSession(sessionInput(root, { providerSessionId: "provider-session-1", rtk: { ...rtk, enabled: false, mode: "off", reason: "disabled" } }));
      expect(acp.ensureSession).toHaveBeenCalledTimes(3);
      expect(acp.ensureSession.mock.calls[2]?.[0]).toMatchObject({ resumeSessionId: "provider-session-1" });
      const options = acpxMocks.createAcpRuntime.mock.calls[2]?.[0] as AcpRuntimeOptions;
      expect(options.agentRegistry.resolve(`remote:codex:${AGENT_ID}:${SESSION_ID}`)).toContain("REMOTE_AGENT_RTK_ENABLED='0'");
    } finally { await runtime.shutdown(); }
  });

  it("已有 Provider Session 的插件或 Hook 选择变化时刷新 Handle", async () => {
    const root = makeRoot();
    const acp = runtimeStub();
    const handle = await acp.ensureSession();
    acp.ensureSession.mockReset();
    acp.ensureSession.mockResolvedValue(handle);
    acpxMocks.createAcpRuntime.mockReturnValue(acp);
    const runtime = new AcpxAgentRuntime(makeConfig(root));

    await runtime.ensureSession(sessionInput(root, { extensionsRevision: "extensions-v1" }));
    await runtime.ensureSession(sessionInput(root, {
      providerSessionId: "provider-session-1",
      extensionsRevision: "extensions-v2"
    }));

    expect(acp.close).toHaveBeenCalledWith({ handle, reason: "session_handle_refreshed" });
    expect(acp.ensureSession).toHaveBeenCalledTimes(2);
    expect(acp.ensureSession.mock.calls[1]?.[0]).toMatchObject({ resumeSessionId: "provider-session-1" });
  });

  it("keeps the shared Claude RTK hook stable when doctor prepares a target without a Run plan", async () => {
    const root = makeRoot();
    const { db } = createTestDatabase();
    db.prepare("UPDATE agents SET provider='claude_code' WHERE id=?").run(AGENT_ID);
    const manager = new ProviderExtensionManager({ db, claudeHome: join(root, "empty-claude"), codexHome: join(root, "empty-codex") });
    const acp = runtimeStub(); acpxMocks.createAcpRuntime.mockReturnValue(acp);
    const runtime = new AcpxAgentRuntime(makeConfig(root), undefined, manager);
    const rtk = { requested: true, enabled: true, version: "1.1.0", mode: "hook" as const, reason: null, binaryPath: "/managed/1.1.0/rtk" };
    try {
      await runtime.ensureSession(sessionInput(root, { provider: "claude_code", rtk }));
      const path = join(makeConfig(root).dataDir, "agents", AGENT_PATH_ID, "provider-home/claude/settings.json");
      const before = JSON.parse(readFileSync(path, "utf8")).hooks;
      let doctorCommand = "";
      acp.doctor.mockImplementation(async () => {
        const options = acpxMocks.createAcpRuntime.mock.calls.at(-1)?.[0] as AcpRuntimeOptions;
        doctorCommand = options.agentRegistry.resolve(`remote:claude_code:${AGENT_ID}:0`);
        return { ok: true, message: "ready", details: [] };
      });
      await runtime.doctor("claude_code", AGENT_ID);
      expect(JSON.stringify(before)).toContain("rtk-hook-process.ts");
      expect(JSON.parse(readFileSync(path, "utf8")).hooks).toEqual(before);
      expect(doctorCommand).toContain("REMOTE_AGENT_RTK_ENABLED='0'");
    } finally { await runtime.shutdown(); db.close(); }
  });

  it("refreshes a resumed Claude Session when plugin contents change without a version bump", async () => {
    const root = makeRoot();
    const claudeHome = join(root, "host-claude");
    const source = join(claudeHome, "plugins", "cache", "market", "review", "1.0.0");
    const directory = join(source, "skills", "inspect");
    mkdirSync(join(source, ".claude-plugin"), { recursive: true });
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(claudeHome, "settings.json"), JSON.stringify({ enabledPlugins: { "review@market": true } }));
    writeFileSync(join(source, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "review", version: "1.0.0" }));
    writeFileSync(join(directory, "SKILL.md"), "---\nname: inspect\ndescription: Before\n---\nBefore plugin update");
    vi.stubEnv("CLAUDE_CONFIG_DIR", claudeHome);
    const { db } = createTestDatabase();
    db.prepare("UPDATE agents SET provider='claude_code' WHERE id=?").run(AGENT_ID);
    const manager = new ProviderExtensionManager({ db, claudeHome, codexHome: join(root, "codex"), cacheTtlMs: 0 });
    manager.setEnabled(AGENT_ID, "plugin:review@market", true);
    const acp = runtimeStub();
    const handle = await acp.ensureSession();
    acp.ensureSession.mockReset(); acp.ensureSession.mockResolvedValue(handle);
    acpxMocks.createAcpRuntime.mockReturnValue(acp);
    const runtime = new AcpxAgentRuntime(makeConfig(root), undefined, manager);
    try {
      const input = sessionInput(root, { provider: "claude_code", extensionsRevision: await manager.revision(AGENT_ID) });
      const first = await runtime.ensureSession(input);
      expect(readFileSync(first.projectedSkills![0]!.skillMdPath, "utf8")).toContain("Before plugin update");
      writeFileSync(join(directory, "SKILL.md"), "---\nname: inspect\ndescription: After\n---\nAfter plugin update with new instructions");
      const extensionsRevision = await manager.revision(AGENT_ID);
      expect(extensionsRevision).not.toBe(input.extensionsRevision);
      const next = await runtime.ensureSession({ ...input, providerSessionId: first.providerSessionId, extensionsRevision });
      expect(readFileSync(next.projectedSkills![0]!.skillMdPath, "utf8")).toContain("After plugin update");
      expect(acp.close).toHaveBeenCalledWith({ handle, reason: "session_handle_refreshed" });
      expect(acp.ensureSession).toHaveBeenCalledTimes(2);
      expect(acp.ensureSession.mock.calls[1]?.[0]).toMatchObject({ resumeSessionId: first.providerSessionId });
    } finally { await runtime.shutdown(); db.close(); }
  });

  it("projects Hermes Skills into the active context home while retaining legacy numeric homes", () => {
    const root = makeRoot();
    const dataDir = join(root, "data");
    const source = join(dataDir, "agents", AGENT_PATH_ID, "skills", "review");
    mkdirSync(source, { recursive: true });
    writeFileSync(join(source, "SKILL.md"), "# Review");
    const projector = new SkillProjector(dataDir);
    for (const storageKey of ["context-41", "7"]) {
      const result = projector.prepare({ id: AGENT_ID, provider: "hermes" },
        { id: SESSION_ID, workspacePath: root, storageKey });
      expect(result.projectedSkills![0]!.skillMdPath).toContain(`/hermes/sessions/${storageKey}/skills/`);
      expect(readFileSync(result.projectedSkills![0]!.skillMdPath, "utf8")).toBe("# Review");
    }
  });

  it("resetting the new context preserves the cached retired context's persistent state", async () => {
    const root = makeRoot();
    const acp = runtimeStub();
    acpxMocks.createAcpRuntime.mockReturnValue(acp);
    const runtime = new AcpxAgentRuntime(makeConfig(root));
    try {
      await runtime.ensureSession(sessionInput(root, { executionContextId: 101 }));
      const currentHome = join(root, "data", "agents", AGENT_PATH_ID, "provider-home", "deepseek-harness", "sessions", "context-102");
      mkdirSync(currentHome, { recursive: true });
      writeFileSync(join(currentHome, "current"), "current");
      await runtime.reset(sessionInput(root, { provider: "deepseek_harness", executionContextId: 102, storageKey: "context-102" }));
      expect(acp.close).toHaveBeenCalledWith(expect.objectContaining({ discardPersistentState: false }));
      expect(existsSync(currentHome)).toBe(false);
      expect(existsSync(join(root, "data", "agents", AGENT_PATH_ID, "provider-home", "codex", "sessions", "context-101"))).toBe(true);
    } finally { await runtime.shutdown(); }
  });

  it("isolates A→B→A native keys and ignores a retired context release", async () => {
    const root = makeRoot();
    const acp = runtimeStub();
    acpxMocks.createAcpRuntime.mockReturnValue(acp);
    const runtime = new AcpxAgentRuntime(makeConfig(root));
    try {
      for (const [executionContextId, provider] of [[101, "codex"], [102, "deepseek_harness"], [103, "codex"]] as const) {
        await runtime.ensureSession(sessionInput(root, { provider, executionContextId }));
      }
      expect(acp.ensureSession.mock.calls.map(([input]) => input.sessionKey))
        .toEqual(["remote-agent:context:101", "remote-agent:context:102", "remote-agent:context:103"]);
      expect(acp.ensureSession.mock.calls.every(([input]) => input.resumeSessionId === undefined)).toBe(true);
      expect(acp.close).toHaveBeenCalledTimes(2);
      await runtime.releaseSession(SESSION_ID, 101);
      expect(acp.close).toHaveBeenCalledTimes(2);
      await runtime.releaseSession(SESSION_ID, 103);
      expect(acp.close).toHaveBeenCalledTimes(3);
      expect(existsSync(join(root, "data", "agents", AGENT_PATH_ID, "provider-home", "codex", "sessions", "context-101"))).toBe(true);
      expect(existsSync(join(root, "data", "agents", AGENT_PATH_ID, "provider-home", "deepseek-harness", "sessions", "context-102"))).toBe(true);
    } finally { await runtime.shutdown(); }
  });

  it("preserves native plugin Skill identities when reusing a Runtime handle", async () => {
    const root = makeRoot();
    const acp = runtimeStub();
    acpxMocks.createAcpRuntime.mockReturnValue(acp);
    const skills = [{ id: "native", name: "Native", revision: "1", source: "plugin", pluginId: "review@official",
      pluginName: "Review", skillMdPath: "/plugins/review/SKILL.md", directoryAliases: ["/plugins/review"] }];
    const prepare = vi.spyOn(ProviderExtensionProjector.prototype, "prepare").mockResolvedValue(skills);
    const db = new Database(":memory:");
    const runtime = new AcpxAgentRuntime(makeConfig(root), undefined, new ProviderExtensionManager({ db }));
    try {
      const input = sessionInput(root);
      expect((await runtime.ensureSession(input)).projectedSkills).toEqual(skills);
      expect((await runtime.ensureSession({ ...input, providerSessionId: "provider-session-1" })).projectedSkills).toEqual(skills);
      expect(prepare).toHaveBeenCalledTimes(1);
      prepare.mockResolvedValue([]);
      expect((await runtime.ensureSession({ ...input, providerSessionId: "provider-session-1", extensionsRevision: "removed" })).projectedSkills)
        .toBeUndefined();
      expect(prepare).toHaveBeenCalledTimes(2);
    } finally { await runtime.shutdown(); prepare.mockRestore(); db.close(); }
  });

  it("并发 ensure 按 Session 串行并复用同一 Handle", async () => {
    const root = makeRoot();
    const acp = runtimeStub();
    let release!: (handle: AcpRuntimeHandle) => void;
    acp.ensureSession.mockImplementationOnce(() => new Promise<AcpRuntimeHandle>((resolve) => {
      release = resolve;
    }));
    acpxMocks.createAcpRuntime.mockReturnValue(acp);
    const runtime = new AcpxAgentRuntime(makeConfig(root));
    const input = sessionInput(root);

    const first = runtime.ensureSession(input);
    const second = runtime.ensureSession(input);
    await vi.waitFor(() => expect(acp.ensureSession).toHaveBeenCalledTimes(1));
    release({
      sessionKey: `remote-agent:${SESSION_ID}`,
      backend: "acpx",
      runtimeSessionName: "encoded",
      agentSessionId: "provider-session-1"
    });

    await expect(Promise.all([first, second])).resolves.toEqual([
      { providerSessionId: "provider-session-1" },
      { providerSessionId: "provider-session-1" }
    ]);
    expect(acp.ensureSession).toHaveBeenCalledTimes(1);
  });

  it("替换 Session Handle 前先关闭旧 Handle", async () => {
    const root = makeRoot();
    const acp = runtimeStub();
    const oldHandle = await acp.ensureSession();
    const newHandle = { ...oldHandle, agentSessionId: "provider-session-2", runtimeSessionName: "encoded-2" };
    acp.ensureSession.mockReset();
    acp.ensureSession.mockResolvedValueOnce(oldHandle).mockImplementationOnce(async () => {
      expect(acp.close).toHaveBeenCalledWith({ handle: oldHandle, reason: "session_handle_replaced" });
      return newHandle;
    });
    acpxMocks.createAcpRuntime.mockReturnValue(acp);
    const runtime = new AcpxAgentRuntime(makeConfig(root));

    await runtime.ensureSession(sessionInput(root));
    await runtime.ensureSession(sessionInput(root, { providerSessionId: "provider-session-2" }));

    expect(acp.close.mock.invocationCallOrder[0]).toBeLessThan(acp.ensureSession.mock.invocationCallOrder[1]!);
    expect(acp.ensureSession).toHaveBeenCalledTimes(2);
  });

  it("成功替换不同 target 后注销旧 Registry target", async () => {
    const root = makeRoot();
    const acp = runtimeStub();
    const oldHandle = await acp.ensureSession();
    const newHandle = { ...oldHandle, agentSessionId: "provider-session-2", runtimeSessionName: "encoded-2" };
    acp.ensureSession.mockReset();
    acp.ensureSession.mockResolvedValueOnce(oldHandle).mockResolvedValueOnce(newHandle);
    acpxMocks.createAcpRuntime.mockReturnValue(acp);
    const runtime = new AcpxAgentRuntime(makeConfig(root));
    await runtime.ensureSession(sessionInput(root));

    await runtime.ensureSession(sessionInput(root, {
      agentId: SECOND_AGENT_ID,
      provider: "claude_code",
      providerSessionId: "provider-session-2"
    }));

    expect(acpxMocks.createAcpRuntime).toHaveBeenCalledTimes(2);
    const options = acpxMocks.createAcpRuntime.mock.calls[1]?.[0] as AcpRuntimeOptions;
    expect(options.agentRegistry.list()).toEqual([
      `remote:claude_code:${SECOND_AGENT_ID}:${SESSION_ID}`
    ]);
  });

  it("替换旧 Handle 关闭失败时保留旧 cache/target 且不创建新 Handle", async () => {
    const root = makeRoot();
    const closeError = new Error("old handle close failed");
    const acp = runtimeStub();
    acpxMocks.createAcpRuntime.mockReturnValue(acp);
    const runtime = new AcpxAgentRuntime(makeConfig(root));
    await runtime.ensureSession(sessionInput(root));
    acp.close.mockRejectedValueOnce(closeError);

    await expect(runtime.ensureSession(sessionInput(root, {
      agentId: SECOND_AGENT_ID,
      provider: "claude_code"
    }))).rejects.toBe(closeError);

    expect(acp.ensureSession).toHaveBeenCalledTimes(1);
    const options = acpxMocks.createAcpRuntime.mock.calls[0]?.[0] as AcpRuntimeOptions;
    expect(options.agentRegistry.list()).toEqual([
      `remote:codex:${AGENT_ID}:${SESSION_ID}`
    ]);
    expect(() => runtime.startTurn({ sessionId: SESSION_ID, requestId: REQUEST_ID, text: "go" })).not.toThrow();
  });

  it("Handle 正在替换时拒绝 startTurn 使用旧 Handle", async () => {
    const root = makeRoot();
    const acp = runtimeStub();
    const oldHandle = await acp.ensureSession();
    const newHandle = { ...oldHandle, agentSessionId: "provider-session-2", runtimeSessionName: "encoded-2" };
    let releaseClose!: () => void;
    acp.ensureSession.mockReset();
    acp.ensureSession.mockResolvedValueOnce(oldHandle).mockResolvedValueOnce(newHandle);
    acp.close.mockImplementationOnce(() => new Promise<void>((resolve) => {
      releaseClose = resolve;
    }));
    acpxMocks.createAcpRuntime.mockReturnValue(acp);
    const runtime = new AcpxAgentRuntime(makeConfig(root));
    await runtime.ensureSession(sessionInput(root));

    const replacing = runtime.ensureSession(sessionInput(root, { providerSessionId: "provider-session-2" }));
    await vi.waitFor(() => expect(acp.close).toHaveBeenCalledTimes(1));

    expect(() => runtime.startTurn({ sessionId: SESSION_ID, requestId: REQUEST_ID, text: "go" }))
      .toThrowError(expect.objectContaining({ code: "session_not_ready" }));
    releaseClose();
    await expect(replacing).resolves.toEqual({ providerSessionId: "provider-session-2" });
    expect(acp.startTurn).not.toHaveBeenCalled();
  });

  it("映射实时事件并只从 result 读取 canonical 终态", async () => {
    const root = makeRoot();
    const acp = runtimeStub({
      events: [
        { type: "text_delta", stream: "thought", text: "thinking" },
        { type: "tool_call", text: "Read", toolCallId: "tool-1", rawInput: { path: "README.md" } },
        { type: "status", text: "working" }
      ],
      result: { status: "failed", error: { code: "provider_failed", message: "boom" } }
    });
    acpxMocks.createAcpRuntime.mockReturnValue(acp);
    const runtime = new AcpxAgentRuntime(makeConfig(root));
    await runtime.ensureSession(sessionInput(root));

    const turn = runtime.startTurn({ sessionId: SESSION_ID, requestId: REQUEST_ID, text: "go" });
    const events = [];
    for await (const event of turn.events) events.push(event);

    expect(events).toEqual([
      { type: "message", stream: "thought", text: "thinking" },
      { type: "tool", content: { text: "Read", toolCallId: "tool-1", rawInput: { path: "README.md" } } },
      { type: "status", text: "working" }
    ]);
    await expect(turn.result).resolves.toEqual({ status: "failed", code: "provider_failed", message: "boom" });
    await turn.closeEvents();
    const acpTurn = acp.startTurn.mock.results[0]?.value as AcpRuntimeTurn;
    expect(acpTurn.closeStream).toHaveBeenCalledTimes(1);
  });

  it("preserves structured MCP identity through runtime tool projection", async () => {
    const root = makeRoot();
    acpxMocks.createAcpRuntime.mockReturnValue(runtimeStub({ events: [{
      type: "tool_call", text: "Search", toolCallId: "mcp-call", kind: "execute",
      rawInput: { server: "tools", tool: "search", arguments: { query: "test" } }
    }] }));
    const runtime = new AcpxAgentRuntime(makeConfig(root));
    await runtime.ensureSession(sessionInput(root));
    const turn = runtime.startTurn({ sessionId: SESSION_ID, requestId: REQUEST_ID, text: "go" });
    const events = [];
    for await (const event of turn.events) events.push(event);
    expect(events[0]).toMatchObject({ type: "tool", content: { mcp: { server: "tools", tool: "search" } } });
    await turn.result;
    await runtime.shutdown();
  });

  it.each(["completed", "cancelled"] as const)("uses Codex prompt quota on %s, including cache in input only once", async (status) => {
    const root = makeRoot();
    const token_count = { inputTokens: 500, cachedInputTokens: 1400, cacheWriteInputTokens: 100,
      outputTokens: 100, reasoningOutputTokens: 30, totalTokens: 2100 };
    const acp = runtimeStub({ result: { status, _meta: { quota: { token_count, model_usage: [{ token_count }] }, private: "ignored" } },
      cumulativeUsage: { totalTokens: 3150 } });
    acpxMocks.createAcpRuntime.mockReturnValue(acp);
    const runtime = new AcpxAgentRuntime(makeConfig(root));
    await runtime.ensureSession(sessionInput(root));
    const turn = runtime.startTurn({ sessionId: SESSION_ID, requestId: REQUEST_ID, text: "go" });
    expect(await turn.result).toEqual({ status, finalUsage: {
      normalizationProfile: "codex-acp-prompt-v1",
      tokens: { inputTokens: 2000, cachedReadTokens: 1400, cachedWriteTokens: 100,
        outputTokens: 100, thoughtTokens: 30, totalTokens: 2100 }
    } });
    expect(acp.getStatus).not.toHaveBeenCalled();
    await runtime.shutdown();
  });

  it.each([
    ["codex", null], ["codex", { cacheWriteInputTokens: undefined }], ["codex", { inputTokens: -1, totalTokens: 0 }],
    ["codex", { totalTokens: 8 }], ["codex", { cachedInputTokens: 0.5 }], ["claude_code", {}]
  ] as const)("does not count invalid or foreign prompt quota for %s (%j)", async (provider, overrides) => {
    const root = makeRoot();
    const token_count = overrides === null ? null : {
      inputTokens: 2, outputTokens: 1, cachedInputTokens: 0, cacheWriteInputTokens: 0, totalTokens: 3, ...overrides
    };
    acpxMocks.createAcpRuntime.mockReturnValue(runtimeStub({
      result: { status: "completed", _meta: { quota: { token_count } } }
    }));
    const runtime = new AcpxAgentRuntime(makeConfig(root));
    await runtime.ensureSession(sessionInput(root, { provider }));
    const turn = runtime.startTurn({ sessionId: SESSION_ID, requestId: REQUEST_ID, text: "go" });
    expect(await turn.result).toEqual({ status: "completed" });
    await runtime.shutdown();
  });

  it.each(["codex", "claude_code"] as const)("marks only verified Codex Guardian events for %s", async provider => {
    const root = makeRoot();
    const id = "guardian_assessment:r";
    acpxMocks.createAcpRuntime.mockReturnValue(runtimeStub({ events: [
      { type: "tool_call", tag: "tool_call", kind: "think", text: "Review", toolCallId: id, rawInput: { reviewId: "r" } },
      { type: "tool_call", tag: "tool_call_update", text: "Approved", toolCallId: id, rawOutput: { reviewId: "r" } },
      { type: "tool_call", kind: "think", text: "Guardian Review", toolCallId: "guardian_assessment:other", rawInput: { reviewId: "r" } },
      { type: "tool_call", kind: "execute", text: "MCP", toolCallId: "guardian_assessment:x", rawInput: { server: "s", tool: "t", reviewId: "x" } }
    ] }));
    const runtime = new AcpxAgentRuntime(makeConfig(root));
    await runtime.ensureSession(sessionInput(root, { provider }));
    const turn = runtime.startTurn({ sessionId: SESSION_ID, requestId: REQUEST_ID, text: "go" });
    const approvals = [];
    for await (const event of turn.events) if (event.type === "tool") approvals.push(event.isApproval === true);
    expect(approvals).toEqual([provider === "codex", provider === "codex", false, false]);
    await turn.result;
    await runtime.shutdown();
  });

  it("将 acpx usage_update 保留为结构化用量并独立忽略无效字段", async () => {
    const root = makeRoot();
    const acp = runtimeStub({
      events: [
        {
          type: "status",
          tag: "usage_update",
          text: "usage updated",
          used: 24_373,
          size: 258_400,
          breakdown: {
            inputTokens: 12_000,
            outputTokens: 2_000,
            cachedReadTokens: 8_000,
            cachedWriteTokens: -1,
            thoughtTokens: Number.NaN,
            totalTokens: 14_000
          }
        },
        { type: "status", text: "working" }
      ]
    });
    acpxMocks.createAcpRuntime.mockReturnValue(acp);
    const runtime = new AcpxAgentRuntime(makeConfig(root));
    await runtime.ensureSession(sessionInput(root));

    const turn = runtime.startTurn({ sessionId: SESSION_ID, requestId: REQUEST_ID, text: "go" });
    const events = [];
    for await (const event of turn.events) events.push(event);

    expect(events).toEqual([
      {
        type: "usage",
        usage: {
          inputTokens: 12_000,
          outputTokens: 2_000,
          cachedReadTokens: 8_000,
          totalTokens: 14_000,
          contextUsedTokens: 24_373,
          contextWindowTokens: 258_400
        }
      },
      { type: "status", text: "working" }
    ]);
  });

  it("DeepSeek Harness 的上下文占用不冒充累计 token 用量", async () => {
    const root = makeRoot();
    acpxMocks.createAcpRuntime.mockReturnValue(runtimeStub({
      events: [{ type: "status", tag: "usage_update", used: 200, size: 128_000, text: "context usage" }]
    }));
    const runtime = new AcpxAgentRuntime(makeConfig(root));
    await runtime.ensureSession(sessionInput(root, { provider: "deepseek_harness" }));
    const turn = runtime.startTurn({ sessionId: SESSION_ID, requestId: REQUEST_ID, text: "go" });
    const events = [];
    for await (const event of turn.events) events.push(event);
    expect(events).toEqual([{ type: "usage", usage: { contextUsedTokens: 200, contextWindowTokens: 128_000 } }]);
    expect(await turn.result).not.toHaveProperty("usage.totalTokens");
    await runtime.shutdown();
  });

  it("Turn 完成后不把 acpx 的有界 perRequest 当作累计用量", async () => {
    const root = makeRoot();
    const acp = runtimeStub({
      cumulativeUsage: {
        inputTokens: 897,
        outputTokens: 17,
        cachedReadTokens: 15_104,
        thoughtTokens: 0,
        totalTokens: 16_018
      },
      perRequestUsage: {
        first: {
          inputTokens: 4_759,
          outputTokens: 14,
          cachedReadTokens: 11_008,
          thoughtTokens: 0,
          totalTokens: 15_781
        },
        second: {
          inputTokens: 897,
          outputTokens: 17,
          cachedReadTokens: 15_104,
          thoughtTokens: 0,
          totalTokens: 16_018
        }
      }
    });
    acpxMocks.createAcpRuntime.mockReturnValue(acp);
    const runtime = new AcpxAgentRuntime(makeConfig(root));
    await runtime.ensureSession(sessionInput(root));

    const turn = runtime.startTurn({ sessionId: SESSION_ID, requestId: REQUEST_ID, text: "go" });

    await expect(turn.result).resolves.toEqual({ status: "completed" });
    expect(acp.getStatus).not.toHaveBeenCalled();
  });

  it("支持 turn cancel、session cancel 和 reset discard", async () => {
    const root = makeRoot();
    const acp = runtimeStub();
    acpxMocks.createAcpRuntime.mockReturnValue(acp);
    const runtime = new AcpxAgentRuntime(makeConfig(root));
    const input = sessionInput(root);
    await runtime.ensureSession(input);

    const turn = runtime.startTurn({ sessionId: SESSION_ID, requestId: REQUEST_ID, text: "go" });
    await turn.cancel();
    await turn.closeEvents();
    await runtime.cancel(SESSION_ID);
    await runtime.reset(input);

    const acpTurn = acp.startTurn.mock.results[0]?.value as AcpRuntimeTurn;
    expect(acpTurn.cancel).toHaveBeenCalled();
    expect(acpTurn.closeStream).toHaveBeenCalled();
    expect(acp.cancel).toHaveBeenCalledWith(expect.objectContaining({ reason: "cancelled_by_request" }));
    expect(acp.close).toHaveBeenCalledWith(expect.objectContaining({
      reason: "provider_session_reset",
      discardPersistentState: true
    }));
  });

  it("重置已释放的 Session 不会为了丢弃状态再次启动 Provider", async () => {
    const root = makeRoot();
    const runtime = new AcpxAgentRuntime(makeConfig(root));
    await runtime.reset(sessionInput(root));
    expect(acpxMocks.createAcpRuntime).not.toHaveBeenCalled();
  });

  it("遗忘未缓存的 Session 不会启动 Provider", async () => {
    const root = makeRoot();
    const runtime = new AcpxAgentRuntime(makeConfig(root));

    await runtime.forgetSession(SESSION_ID);

    expect(acpxMocks.createAcpRuntime).not.toHaveBeenCalled();
  });

  it("遗忘已缓存的 Session 会关闭 Handle 并移除 Runtime 引用", async () => {
    const root = makeRoot();
    const acp = runtimeStub();
    acpxMocks.createAcpRuntime.mockReturnValue(acp);
    const runtime = new AcpxAgentRuntime(makeConfig(root));
    await runtime.ensureSession(sessionInput(root));

    await runtime.forgetSession(SESSION_ID);

    expect(acp.close).toHaveBeenCalledWith(expect.objectContaining({
      reason: "session_deleted",
      discardPersistentState: true
    }));
    expect(() => runtime.startTurn({ sessionId: SESSION_ID, requestId: REQUEST_ID, text: "go" }))
      .toThrow(expect.objectContaining({ code: "session_not_ready" }));
  });

  it("释放已缓存的 Session 时保留 Provider 持久状态", async () => {
    const root = makeRoot();
    const acp = runtimeStub();
    acpxMocks.createAcpRuntime.mockReturnValue(acp);
    const runtime = new AcpxAgentRuntime(makeConfig(root));
    await runtime.ensureSession(sessionInput(root));
    runtime.startTurn({ sessionId: SESSION_ID, requestId: REQUEST_ID, text: "go" });

    await runtime.releaseSession(SESSION_ID);

    expect(acp.close).toHaveBeenCalledWith({
      handle: expect.any(Object),
      reason: "runtime_released",
      discardPersistentState: false
    });
    expect(() => runtime.startTurn({ sessionId: SESSION_ID, requestId: REQUEST_ID, text: "go" }))
      .toThrow(expect.objectContaining({ code: "session_not_ready" }));
  });

  it("Runtime 释放失败时保留 Handle 并自动重试", async () => {
    vi.useFakeTimers();
    try {
      const root = makeRoot();
      const acp = runtimeStub();
      acp.close.mockRejectedValueOnce(new Error("close failed"));
      acpxMocks.createAcpRuntime.mockReturnValue(acp);
      const runtime = new AcpxAgentRuntime(makeConfig(root));
      await runtime.ensureSession(sessionInput(root));

      await expect(runtime.releaseSession(SESSION_ID)).rejects.toThrow("close failed");
      expect(acp.close).toHaveBeenCalledTimes(1);
      expect(() => runtime.startTurn({ sessionId: SESSION_ID, requestId: REQUEST_ID, text: "go" }))
        .toThrow(expect.objectContaining({ code: "session_not_ready" }));

      await vi.advanceTimersByTimeAsync(RUNTIME_RELEASE_RETRY_MS);

      expect(acp.close).toHaveBeenCalledTimes(2);
      expect(() => runtime.startTurn({ sessionId: SESSION_ID, requestId: REQUEST_ID, text: "go" }))
        .toThrow(expect.objectContaining({ code: "session_not_ready" }));
      await runtime.shutdown();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("Turn 完成并空闲到期后自动释放 Runtime Handle", async () => {
    vi.useFakeTimers();
    try {
      const root = makeRoot();
      const acp = runtimeStub();
      acpxMocks.createAcpRuntime.mockReturnValue(acp);
      const runtime = new AcpxAgentRuntime({ ...makeConfig(root), runtimeIdleMs: 60_000 });
      await runtime.ensureSession(sessionInput(root));
      const turn = runtime.startTurn({ sessionId: SESSION_ID, requestId: REQUEST_ID, text: "go" });
      for await (const _event of turn.events) {
        // Consume the stream so the Runtime can observe the completed Turn.
      }
      await turn.result;

      await vi.advanceTimersByTimeAsync(60_000);

      expect(acp.close).toHaveBeenCalledWith(expect.objectContaining({
        reason: "runtime_released",
        discardPersistentState: false
      }));
      expect(() => runtime.startTurn({ sessionId: SESSION_ID, requestId: REQUEST_ID, text: "again" }))
        .toThrow(expect.objectContaining({ code: "session_not_ready" }));
      await runtime.shutdown();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("session cancel 绑定 active turn 而不是可变 Handle cache", async () => {
    const root = makeRoot();
    const acp = runtimeStub();
    acpxMocks.createAcpRuntime.mockReturnValue(acp);
    const runtime = new AcpxAgentRuntime(makeConfig(root));
    await runtime.ensureSession(sessionInput(root));

    const turn = runtime.startTurn({ sessionId: SESSION_ID, requestId: REQUEST_ID, text: "go" });
    await runtime.cancel(SESSION_ID);

    const acpTurn = acp.startTurn.mock.results[0]?.value as AcpRuntimeTurn;
    expect(acpTurn.cancel).toHaveBeenCalledWith({ reason: "cancelled_by_request" });
    expect(acp.cancel).not.toHaveBeenCalled();
    await expect(turn.result).resolves.toEqual({ status: "completed" });
  });

  it("shutdown 关闭 idle cached handle 且不 discard 持久状态，并拒绝新工作", async () => {
    const root = makeRoot();
    const acp = runtimeStub();
    acpxMocks.createAcpRuntime.mockReturnValue(acp);
    const runtime = new AcpxAgentRuntime(makeConfig(root));
    await runtime.ensureSession(sessionInput(root));
    const handle = (acp.ensureSession.mock.results[0]?.value) as Promise<AcpRuntimeHandle>;

    await runtime.shutdown();

    expect(acp.close).toHaveBeenCalledWith({
      handle: await handle,
      reason: "service_shutdown"
    });
    expect(acp.close.mock.calls[0]?.[0]).not.toHaveProperty("discardPersistentState");
    const options = acpxMocks.createAcpRuntime.mock.calls[0]?.[0] as AcpRuntimeOptions;
    expect(options.agentRegistry.list()).toEqual([]);
    await expect(runtime.ensureSession(sessionInput(root))).rejects.toMatchObject({ code: "runtime_shutdown" });
    expect(() => runtime.startTurn({ sessionId: SESSION_ID, requestId: REQUEST_ID, text: "go" }))
      .toThrowError(expect.objectContaining({ code: "runtime_shutdown" }));
  });

  it("shutdown cancel 永不结束时仍有界关闭 cached handle", async () => {
    vi.useFakeTimers();
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const root = makeRoot();
      const acp = runtimeStub();
      acpxMocks.createAcpRuntime.mockReturnValue(acp);
      const runtime = new AcpxAgentRuntime(makeConfig(root));
      await runtime.ensureSession(sessionInput(root));
      runtime.startTurn({ sessionId: SESSION_ID, requestId: REQUEST_ID, text: "go" });
      const acpTurn = acp.startTurn.mock.results[0]?.value as AcpRuntimeTurn;
      acpTurn.cancel = vi.fn(() => new Promise<void>(() => undefined));

      const shutdown = expect(runtime.shutdown()).rejects.toBeInstanceOf(AggregateError);
      await vi.advanceTimersByTimeAsync(BEST_EFFORT_TIMEOUT_MS);
      await shutdown;

      expect(acpTurn.cancel).toHaveBeenCalledWith({ reason: "service_shutdown" });
      expect(acp.close).toHaveBeenCalledWith(expect.objectContaining({ reason: "service_shutdown" }));
      expect(consoleError).toHaveBeenCalledWith(expect.any(AggregateError));
    } finally {
      consoleError.mockRestore();
      vi.useRealTimers();
    }
  });

  it("shutdown handle close 永不结束时保留 Handle 并 reject AggregateError", async () => {
    vi.useFakeTimers();
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const root = makeRoot();
      const acp = runtimeStub();
      acp.close.mockImplementation(() => new Promise<void>(() => undefined));
      acpxMocks.createAcpRuntime.mockReturnValue(acp);
      const runtime = new AcpxAgentRuntime(makeConfig(root));
      await runtime.ensureSession(sessionInput(root));

      const shutdown = expect(runtime.shutdown()).rejects.toBeInstanceOf(AggregateError);
      await vi.advanceTimersByTimeAsync(BEST_EFFORT_TIMEOUT_MS);
      await shutdown;

      expect(acp.close).toHaveBeenCalledWith(expect.objectContaining({ reason: "service_shutdown" }));
      expect(consoleError).toHaveBeenCalledWith(expect.any(AggregateError));
      const options = acpxMocks.createAcpRuntime.mock.calls[0]?.[0] as AcpRuntimeOptions;
      expect(options.agentRegistry.list()).toEqual([`remote:codex:${AGENT_ID}:${SESSION_ID}`]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      consoleError.mockRestore();
      vi.useRealTimers();
    }
  });

  it("shutdown idle handle close reject 时完成其他清理后 reject AggregateError", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const root = makeRoot();
    const acp = runtimeStub();
    acp.close.mockRejectedValueOnce(new Error("close rejected"));
    acpxMocks.createAcpRuntime.mockReturnValue(acp);
    const runtime = new AcpxAgentRuntime(makeConfig(root));
    await runtime.ensureSession(sessionInput(root));

    await expect(runtime.shutdown()).rejects.toEqual(expect.objectContaining({
      name: "AggregateError",
      errors: [expect.objectContaining({
        stage: "handle_close",
        sessionId: SESSION_ID,
        cause: expect.objectContaining({ message: "close rejected" })
      })]
    }));

    const options = acpxMocks.createAcpRuntime.mock.calls[0]?.[0] as AcpRuntimeOptions;
    expect(options.agentRegistry.list()).toEqual([`remote:codex:${AGENT_ID}:${SESSION_ID}`]);
    consoleError.mockRestore();
  });

  it("shutdown failure 快照不能被调用方修改并污染内部错误", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const root = makeRoot();
      const closeError = new Error("close rejected");
      const acp = runtimeStub();
      acp.close.mockRejectedValueOnce(closeError);
      acpxMocks.createAcpRuntime.mockReturnValue(acp);
      const runtime = new AcpxAgentRuntime(makeConfig(root));
      await runtime.ensureSession(sessionInput(root));

      await expect(runtime.shutdown()).rejects.toBeInstanceOf(AggregateError);
      const snapshot = runtime.shutdownFailureState as unknown as Array<Record<string, unknown>>;
      const exposedCause = snapshot[0]?.cause;

      const entryMutationAccepted = Reflect.set(snapshot[0]!, "message", "tampered failure");
      const causeMutationAccepted = exposedCause instanceof Object
        ? Reflect.set(exposedCause, "message", "tampered cause")
        : false;
      let arrayMutationError: unknown;
      try {
        snapshot.push({ stage: "tampered", sessionId: -999, message: "tampered failure" });
      } catch (error) {
        arrayMutationError = error;
      }

      const nextSnapshot = runtime.shutdownFailureState;
      const repeatedError = await runtime.shutdown().catch((error: unknown) => error as AggregateError);
      const repeatedFailure = repeatedError.errors[0] as Error & { cause?: unknown };
      const expectedMessage = `Runtime shutdown handle_close failed for Session ${SESSION_ID}`;

      expect(nextSnapshot).toEqual([{ stage: "handle_close", sessionId: SESSION_ID, message: expectedMessage }]);
      expect(nextSnapshot[0]).not.toBe(snapshot[0]);
      expect(Object.isFrozen(snapshot)).toBe(true);
      expect(Object.isFrozen(snapshot[0])).toBe(true);
      expect(snapshot[0]).not.toHaveProperty("cause");
      expect(entryMutationAccepted).toBe(false);
      expect(causeMutationAccepted).toBe(false);
      expect(arrayMutationError).toBeInstanceOf(TypeError);
      expect(repeatedError.message).toBe(
        "Runtime shutdown timed out or failed; process exit is required to release any remaining provider resources"
      );
      expect(repeatedFailure.message).toBe(expectedMessage);
      expect(repeatedFailure.cause).toBe(closeError);
      expect(closeError.message).toBe("close rejected");
    } finally {
      consoleError.mockRestore();
    }
  });

  it("operation timeout 后保留 target，晚返回 Handle close reject 对重复 shutdown 可见", async () => {
    vi.useFakeTimers();
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const root = makeRoot();
      const acp = runtimeStub();
      let releaseHandle!: (handle: AcpRuntimeHandle) => void;
      acp.ensureSession.mockImplementationOnce(() => new Promise<AcpRuntimeHandle>((resolve) => {
        releaseHandle = resolve;
      }));
      acp.close.mockRejectedValue(new Error("late close rejected"));
      acpxMocks.createAcpRuntime.mockReturnValue(acp);
      const runtime = new AcpxAgentRuntime(makeConfig(root));
      const ensuring = runtime.ensureSession(sessionInput(root));
      await vi.waitFor(() => expect(acp.ensureSession).toHaveBeenCalledTimes(1));
      const options = acpxMocks.createAcpRuntime.mock.calls[0]?.[0] as AcpRuntimeOptions;

      const firstShutdown = expect(runtime.shutdown()).rejects.toBeInstanceOf(AggregateError);
      await vi.advanceTimersByTimeAsync(BEST_EFFORT_TIMEOUT_MS);
      await firstShutdown;

      expect(options.agentRegistry.list()).toEqual([`remote:codex:${AGENT_ID}:${SESSION_ID}`]);
      expect(runtime.shutdownFailureState).toEqual(expect.arrayContaining([
        expect.objectContaining({ stage: "session_operation", sessionId: SESSION_ID })
      ]));
      const lateHandle: AcpRuntimeHandle = {
        sessionKey: `remote-agent:${SESSION_ID}`,
        backend: "acpx",
        runtimeSessionName: "late",
        agentSessionId: "provider-session-1"
      };
      releaseHandle(lateHandle);
      await expect(ensuring).rejects.toMatchObject({ code: "runtime_shutdown" });

      expect(options.agentRegistry.list()).toEqual([`remote:codex:${AGENT_ID}:${SESSION_ID}`]);
      expect(runtime.shutdownFailureState).toEqual(expect.arrayContaining([
        expect.objectContaining({ stage: "late_handle_close", sessionId: SESSION_ID })
      ]));
      await expect(runtime.shutdown()).rejects.toEqual(expect.objectContaining({
        errors: expect.arrayContaining([
          expect.objectContaining({ stage: "session_operation", sessionId: SESSION_ID }),
          expect.objectContaining({ stage: "late_handle_close", sessionId: SESSION_ID })
        ])
      }));
      await expect(runtime.ensureSession(sessionInput(root))).rejects.toMatchObject({ code: "runtime_shutdown" });
      expect(() => runtime.startTurn({ sessionId: SESSION_ID, requestId: REQUEST_ID, text: "new work" }))
        .toThrowError(expect.objectContaining({ code: "runtime_shutdown" }));
      await runtime.cancel(SESSION_ID);
      expect(acp.cancel).toHaveBeenCalledWith({ handle: lateHandle, reason: "cancelled_by_request" });
      expect(acp.close).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      consoleError.mockRestore();
      vi.useRealTimers();
    }
  });

  it("operation timeout 后晚返回 Handle close 成功才 unregister target", async () => {
    vi.useFakeTimers();
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const root = makeRoot();
      const acp = runtimeStub();
      let releaseHandle!: (handle: AcpRuntimeHandle) => void;
      acp.ensureSession.mockImplementationOnce(() => new Promise<AcpRuntimeHandle>((resolve) => {
        releaseHandle = resolve;
      }));
      acpxMocks.createAcpRuntime.mockReturnValue(acp);
      const runtime = new AcpxAgentRuntime(makeConfig(root));
      const ensuring = runtime.ensureSession(sessionInput(root));
      await vi.waitFor(() => expect(acp.ensureSession).toHaveBeenCalledTimes(1));
      const options = acpxMocks.createAcpRuntime.mock.calls[0]?.[0] as AcpRuntimeOptions;

      const firstShutdown = expect(runtime.shutdown()).rejects.toBeInstanceOf(AggregateError);
      await vi.advanceTimersByTimeAsync(BEST_EFFORT_TIMEOUT_MS);
      await firstShutdown;
      expect(options.agentRegistry.list()).toEqual([`remote:codex:${AGENT_ID}:${SESSION_ID}`]);

      releaseHandle({
        sessionKey: `remote-agent:${SESSION_ID}`,
        backend: "acpx",
        runtimeSessionName: "late",
        agentSessionId: "provider-session-1"
      });
      await expect(ensuring).rejects.toMatchObject({ code: "runtime_shutdown" });

      expect(acp.close).toHaveBeenCalledTimes(1);
      expect(options.agentRegistry.list()).toEqual([]);
      expect(runtime.shutdownFailureState).not.toEqual(expect.arrayContaining([
        expect.objectContaining({ stage: "late_handle_close" })
      ]));
      await expect(runtime.shutdown()).rejects.toEqual(expect.objectContaining({
        errors: expect.arrayContaining([
          expect.objectContaining({ stage: "session_operation", sessionId: SESSION_ID })
        ])
      }));
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      consoleError.mockRestore();
      vi.useRealTimers();
    }
  });

  it.each(["claude_code", "codex", "hermes"] as const)("doctor probe 指向指定的 %s Provider", async (provider) => {
    const root = makeRoot();
    const probe = runtimeStub({ doctor: { ok: false, message: `${provider} unavailable`, details: ["missing"] } });
    acpxMocks.createAcpRuntime.mockReturnValue(probe);
    const runtime = new AcpxAgentRuntime(makeConfig(root));

    await expect(runtime.doctor(provider, AGENT_ID)).resolves.toEqual({
      ok: false,
      message: `${provider} unavailable`,
      details: ["missing"]
    });

    const options = acpxMocks.createAcpRuntime.mock.calls[0]?.[0] as AcpRuntimeOptions;
    expect(options.probeAgent).toMatch(new RegExp(`^remote:${provider}:${AGENT_ID}:`));
    expect(options.agentRegistry.list()).toEqual([]);
  });

  it.each(["success", "undefined", "error"] as const)("doctor 在 %s 路径清理临时 Registry", async (outcome) => {
    const root = makeRoot();
    const probe = runtimeStub();
    if (outcome === "undefined") probe.doctor = undefined as never;
    if (outcome === "error") probe.doctor.mockRejectedValueOnce(new Error("probe crashed"));
    acpxMocks.createAcpRuntime.mockReturnValue(probe);
    const runtime = new AcpxAgentRuntime(makeConfig(root));

    if (outcome === "error") {
      await expect(runtime.doctor("codex", AGENT_ID)).rejects.toThrow("probe crashed");
    } else {
      await runtime.doctor("codex", AGENT_ID);
    }

    const options = acpxMocks.createAcpRuntime.mock.calls[0]?.[0] as AcpRuntimeOptions;
    expect(options.agentRegistry.list()).toEqual([]);
  });
});

it.each(["codex", "claude_code"] as const)("%s 自动采集使用实际启动配置隔离上游密钥，并把复用第二 Run 绑定到新请求", async (provider) => {
  const { createServer } = await import("node:http");
  const { exec } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const { createRequire } = await import("node:module");
  const { createTestDatabase } = await import("./helpers.js");
  const { HostUsageCollector } = await import("../src/agent-usage/host-collector.js");
  const { HostUsageCapture } = await import("../src/agent-usage/capture/host-capture.js");
  const { takeCaptureSecrets } = await import("../src/agent-usage/capture/config.js");
  const root = makeRoot(); const config = makeConfig(root); const { db, seed } = createTestDatabase(); const session = seed.session();
  seed.run(session.id, "running"); let response = 0;
  const upstream = createServer((req, res) => { expect(provider === "codex" ? req.headers.authorization : req.headers["x-api-key"]).toBe(provider === "codex" ? "Bearer UPSTREAM_KEY_SENTINEL" : "UPSTREAM_KEY_SENTINEL"); req.resume(); req.on("end", () => res.end(JSON.stringify({ id: `resp${++response}`, usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }))); });
  await new Promise<void>((resolve, reject) => { upstream.once("error", reject); upstream.listen(0, "127.0.0.1", resolve); });
  config.usageCaptureUpstreams = { [provider]: { baseUrl: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/v1`, protocol: provider === "codex" ? "responses" : "anthropic_messages", apiKeyEnv: "TEST_CAPTURE_SECRET" } };
  vi.stubEnv("TEST_CAPTURE_SECRET", "UPSTREAM_KEY_SENTINEL"); vi.stubEnv("OPENAI_API_KEY", "INHERITED_KEY_SENTINEL");
  const capture = new HostUsageCapture(new HostUsageCollector(db), config.usageCaptureUpstreams, takeCaptureSecrets(config.usageCaptureUpstreams, process.env));
  const script = join(root, "fake-provider.cjs");
  writeFileSync(script, `const provider=${JSON.stringify(provider)};
    const config = provider==='codex' ? JSON.parse(process.env.CODEX_CONFIG) : null;
    const p=config ? config.model_providers[config.model_provider] : {base_url:process.env.ANTHROPIC_BASE_URL,env_key:'ANTHROPIC_API_KEY',wire_api:'responses',supports_websockets:false};
    if (process.env.TEST_CAPTURE_SECRET || (provider==='codex' && process.env.OPENAI_API_KEY === 'INHERITED_KEY_SENTINEL')) throw Error('credential leak');
    if(p.wire_api !== 'responses' || p.supports_websockets !== false) throw Error('unsupported route');
    fetch(p.base_url + (provider==='codex'?'/responses':'/v1/messages'), {method:'POST',headers:{authorization:'Bearer '+process.env[p.env_key]},body:JSON.stringify({input:'fake request'})}).then(async r=>{if(!r.ok)throw Error('http');await r.text()});`);
  let command = ""; const acp = runtimeStub();
  acpxMocks.createAcpRuntime.mockImplementation((options: AcpRuntimeOptions) => {
    acp.ensureSession.mockImplementation(async (input) => { const actual = options.agentRegistry!.resolve(input.agent); command = provider === 'codex' ? actual.replace(`'${createRequire(import.meta.url).resolve("@agentclientprotocol/codex-acp")}'`, `'${script}'`) : actual.replace(/npx -y @agentclientprotocol\/claude-agent-acp@\^0\.60\.0$/, `'${process.execPath}' '${script}'`); return { sessionKey: "test", backend: "acpx", runtimeSessionName: "test", agentSessionId: "provider-session-1" }; });
    acp.startTurn.mockImplementation(() => ({ events: { async *[Symbol.asyncIterator]() {} }, result: (command.includes(script) ? promisify(exec)(command, { timeout: 2000 }) : Promise.reject(new Error("fake provider replacement missing"))).then(() => ({ status: "completed" })), closeStream: async () => {}, cancel: async () => {} })); return acp;
  });
  const runtime = new AcpxAgentRuntime(config, undefined, undefined, capture);
  try {
    const input = sessionInput(root, { provider }); await runtime.ensureSession(input);
    for (const runId of [1, 2]) {
      if (runId === 2) { db.prepare("UPDATE runs SET status='succeeded' WHERE id=1").run(); seed.run(session.id, "running"); await runtime.ensureSession(input); }
      const turn = runtime.startTurn({ sessionId: session.id, requestId: runId, text: "hello" });
      await turn.result; await turn.closeEvents(); await capture.drain();
    }
    const records = capture["host"].store.records(); expect(records.map((row) => row.executionId)).toEqual(["1", "2"]);
    expect(capture["host"].store.summary().usage.totalTokens).toBe(24); expect(acp.ensureSession).toHaveBeenCalledTimes(1);
    expect(command).not.toContain("UPSTREAM_KEY_SENTINEL"); expect(db.serialize().includes(Buffer.from("UPSTREAM_KEY_SENTINEL"))).toBe(false);
  } finally { await runtime.shutdown(); await capture.close(); upstream.closeAllConnections(); await new Promise<void>((resolve) => upstream.close(() => resolve())); db.close(); }
});
