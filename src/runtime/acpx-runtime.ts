import { createHash, randomUUID } from "node:crypto";
import type { HostUsageCapture } from "../agent-usage/capture/host-capture.js";
import type { RelayRoute } from "../agent-usage/capture/http-relay.js";
import { captureRuntimeEnvironment } from "../agent-usage/capture/runtime-config.js";
import { constants } from "node:fs";
import { access, cp, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join, relative, sep } from "node:path";

import {
  createAcpRuntime,
  createRuntimeStore,
  type AcpAgentRegistry,
  type AcpRuntime,
  type AcpRuntimeEvent,
  type AcpRuntimeHandle,
  type AcpRuntimeOptions,
  type AcpRuntimeTurn,
  type AcpRuntimeTurnResult
} from "acpx/runtime";

import type { AppConfig } from "../config.js";
import Database from "better-sqlite3";
import { z } from "zod";
import type { Provider, TokenUsage } from "../domain.js";
import { SystemProviderSessionCleaner } from "./provider-session-cleaner.js";
import { executionContextAcpSessionKey, executionContextStorageKey } from "./execution-context-storage.js";
import type { ProviderExtensionManager } from "../provider-extensions/provider-extension-manager.js";
import { SkillManager } from "../skills/skill-manager.js";
import type { ProjectedSkill } from "./skill-projector.js";
import type {
  AgentRuntime,
  RuntimeDoctor,
  RuntimeEvent,
  RuntimeModelCatalog,
  RuntimeModelCatalogInput,
  RuntimeSession,
  RuntimeSessionInput,
  RuntimeTurn,
  RuntimeTurnInput,
  RuntimeTurnResult
} from "./agent-runtime.js";
import { settleBestEffort } from "./bounded-operation.js";
import { ProviderExtensionProjector } from "./provider-extension-projector.js";
import { prepareDeepSeekSettings, writeDeepSeekPatch } from "./deepseek-harness-config.js";
import { prepareHermesAcp } from "./hermes-acp.js";
import { projectHermesRtk, rtkEnvironment, rtkManagedHooks } from "./rtk-projector.js";
import type { RtkRunPlan } from "../rtk/rtk-types.js";
import { CodexHookTrustError, trustCodexManagedRtkHook } from "./codex-hook-trust.js";

export const RUNTIME_RELEASE_RETRY_MS = 5_000;

export const ACP_AGENT = {
  claude_code: "claude",
  codex: "codex",
  hermes: "hermes",
  deepseek_harness: "deepseek-harness"
} as const;

const ACP_COMMAND: Record<(typeof ACP_AGENT)[Provider], string> = {
  claude: "npx -y @agentclientprotocol/claude-agent-acp@^0.60.0",
  codex: "",
  hermes: "",
  "deepseek-harness": "dsh --profile acp"
};
const CODEX_ACP_ENTRYPOINT = createRequire(import.meta.url).resolve("@agentclientprotocol/codex-acp");

const providers = new Set<Provider>(["claude_code", "codex", "hermes", "deepseek_harness"]);
type RuntimeTarget = {
  rtk?: RtkRunPlan;
  captureRoute?: RelayRoute;
  provider: Provider;
  agentId: number;
  sessionId: number;
  storageKey: string;
  providerSessionId: string | null;
  browserProfilePath: string;
  instructions: string;
  workspacePath: string;
  memory: string;
};

export class AgentRuntimeError extends Error {
  constructor(
    readonly code:
      | "invalid_runtime_target"
      | "session_not_ready"
      | "session_resume_failed"
      | "runtime_shutdown"
      | "model_selection_unsupported"
      | "usage_capture_auth_conflict",
    message: string
  ) {
    super(message);
    this.name = "AgentRuntimeError";
  }
}

const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
const acpCommand = (provider: Provider): string => provider === "codex"
  ? `${shellQuote(process.execPath)} ${shellQuote(CODEX_ACP_ENTRYPOINT)}`
  : ACP_COMMAND[ACP_AGENT[provider]];

const runtimeProviderEntries = new Set([
  "app-server-control",
  "app-server-daemon",
  "archived_sessions",
  "attachments",
  "browser",
  "browser-profiles",
  "daemon",
  "debug",
  "downloads",
  "file-history",
  "generated_images",
  "ipc",
  "jobs",
  "node_repl",
  "paste-cache",
  "pastes",
  "process_manager",
  "projects",
  "sandboxes",
  "session-env",
  "sessions",
  "shell_snapshots",
  "tasks",
  "teams",
  "transcripts",
  "workspace",
  "worktrees"
]);

const isRuntimeProviderEntry = (name: string): boolean => {
  const normalized = name.toLowerCase();
  return runtimeProviderEntries.has(normalized)
    || /(^|[._-])(cache|history|log|logs|tmp|temp|lock|locks|state)([._-]|$)/i.test(normalized)
    || /\.(db|sqlite)(-.+)?$/i.test(normalized);
};

const copyProviderHome = async (
  source: string,
  destination: string,
  preserveExistingEntries: ReadonlySet<string> = new Set(),
  onlyEntries?: ReadonlySet<string>
): Promise<void> => {
  await mkdir(destination, { recursive: true });
  let entries: string[];
  try {
    entries = await readdir(source);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }

  await Promise.all(entries.map(async (entry) => {
    if (onlyEntries !== undefined && !onlyEntries.has(entry)) return;
    if (isRuntimeProviderEntry(entry)) return;
    const sourcePath = join(source, entry);
    const destinationPath = join(destination, entry);
    if (!preserveExistingEntries.has(entry)) {
      await rm(destinationPath, { force: true, recursive: true });
    }
    await cp(sourcePath, destinationPath, {
      recursive: true,
      force: true,
      mode: constants.COPYFILE_FICLONE,
      filter: (path) => {
        if (path === sourcePath) return true;
        const parts = relative(sourcePath, path).split(sep);
        return !parts.some(isRuntimeProviderEntry)
          && !(preserveExistingEntries.has(entry) && parts[0]?.startsWith("_remote-agent-managed-"));
      }
    });
  }));
};

const HERMES_HOME_PREPARED_MARKER = ".remote-agent-hermes-home-prepared-v1";
const HERMES_MANAGED_ENTRIES = new Set(["skills"]);

const providerSessionEntry = (name: string, providerSessionId: string): boolean =>
  name === providerSessionId || name.startsWith(`${providerSessionId}.`);

const sessionHomeEntry = (name: string): boolean => /^(?:0|[1-9]\d*)$/.test(name);

/**
 * Copies only one legacy Provider conversation into its Session-owned home.
 * The legacy `sessions` directory now also contains isolated service Sessions,
 * so it is deliberately inspected only one level deep.
 */
const copyLegacyProviderSession = async (
  source: string,
  destination: string,
  providerSessionId: string
): Promise<void> => {
  const copyMatches = async (directory: string, relativeDirectory = ""): Promise<void> => {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    for (const entry of entries) {
      const sourcePath = join(directory, entry.name);
      const destinationPath = join(destination, relativeDirectory, entry.name);
      if (relativeDirectory === "" && entry.name === "sessions" && entry.isDirectory()) {
        const legacySessions = await readdir(sourcePath, { withFileTypes: true }).catch((error: unknown) => {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
          throw error;
        });
        for (const legacySession of legacySessions) {
          if (!providerSessionEntry(legacySession.name, providerSessionId) || sessionHomeEntry(legacySession.name)) continue;
          const legacyPath = join(sourcePath, legacySession.name);
          const migratedPath = join(destinationPath, legacySession.name);
          await mkdir(destinationPath, { recursive: true });
          await rm(migratedPath, { force: true, recursive: true });
          await cp(legacyPath, migratedPath, { recursive: true, force: true, mode: constants.COPYFILE_FICLONE });
        }
        continue;
      }
      if (providerSessionEntry(entry.name, providerSessionId)) {
        await mkdir(join(destination, relativeDirectory), { recursive: true });
        await rm(destinationPath, { force: true, recursive: true });
        await cp(sourcePath, destinationPath, { recursive: true, force: true, mode: constants.COPYFILE_FICLONE });
      } else if (entry.isDirectory()) {
        await copyMatches(sourcePath, join(relativeDirectory, entry.name));
      }
    }
  };
  await copyMatches(source);
};

const fileExists = async (path: string): Promise<boolean> => {
  try {
    await access(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
};

const markHermesHomePrepared = async (home: string): Promise<void> => {
  const marker = join(home, HERMES_HOME_PREPARED_MARKER);
  const temporary = `${marker}.tmp-${randomUUID()}`;
  await writeFile(temporary, "ready\n", { mode: 0o600 });
  try {
    await rename(temporary, marker);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
};

const removeStateSnapshot = async (path: string): Promise<void> => {
  await Promise.all([path, `${path}-wal`, `${path}-shm`].map((candidate) => rm(candidate, { force: true })));
};

/** Copies a consistent SQLite snapshot, retaining only the resumed session and its lineage. */
const copyLegacyHermesState = async (source: string, destination: string, providerSessionId: string): Promise<boolean> => {
  const sourcePath = join(source, "state.db");
  if (!await fileExists(sourcePath)) return false;
  const destinationPath = join(destination, "state.db");
  const temporaryPath = `${destinationPath}.migration-${randomUUID()}`;
  const sourceDatabase = new Database(sourcePath, { readonly: true, fileMustExist: true });
  try {
    const exists = sourceDatabase.prepare("SELECT 1 FROM sessions WHERE id = ? LIMIT 1").get(providerSessionId);
    if (exists === undefined) return false;
    await sourceDatabase.backup(temporaryPath);
  } catch (error) {
    await removeStateSnapshot(temporaryPath);
    throw error;
  } finally {
    sourceDatabase.close();
  }
  try {
    const migratedDatabase = new Database(temporaryPath);
    try {
      const retained = `WITH RECURSIVE retained(id) AS (
        SELECT id FROM sessions WHERE id = ?
        UNION
        SELECT sessions.parent_session_id FROM sessions JOIN retained ON sessions.id = retained.id
          WHERE sessions.parent_session_id IS NOT NULL
      )`;
      migratedDatabase.prepare(`${retained} DELETE FROM messages WHERE session_id NOT IN (SELECT id FROM retained)`)
        .run(providerSessionId);
      migratedDatabase.prepare(`${retained} DELETE FROM compression_locks WHERE session_id NOT IN (SELECT id FROM retained)`)
        .run(providerSessionId);
      migratedDatabase.prepare(`${retained} DELETE FROM sessions WHERE id NOT IN (SELECT id FROM retained)`)
        .run(providerSessionId);
    } finally {
      migratedDatabase.close();
    }
    await rename(temporaryPath, destinationPath);
    return true;
  } catch (error) {
    await removeStateSnapshot(temporaryPath);
    throw error;
  }
};

const codexConfigWithManagedSettings = async (
  home: string,
  instructions: string,
  disabledSkills: string
): Promise<string> => {
  const managedMcpStart = "# remote-agent-mcp-exposure-start";
  const managedMcpEnd = "# remote-agent-mcp-exposure-end";
  const path = join(home, "config.toml");
  let hostConfig = "";
  try {
    hostConfig = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const withoutManagedMcp = hostConfig
    .replace(new RegExp(`${managedMcpStart}[\\s\\S]*?${managedMcpEnd}\\s*`, "g"), "");
  const preservedConfig = withoutManagedMcp
    .replace(/^\s*developer_instructions\s*=.*(?:\r?\n|$)/m, "")
    .trim();
  return [
    instructions.trim() === "" ? "" : `developer_instructions = ${JSON.stringify(instructions)}`,
    preservedConfig,
    disabledSkills
  ].filter((section) => section !== "").join("\n\n");
};

const assertTarget = (provider: Provider, agentId: number, sessionId: number): void => {
  if (!providers.has(provider) || !Number.isSafeInteger(agentId) || agentId <= 0
    || !Number.isSafeInteger(sessionId) || sessionId < 0) {
    throw new AgentRuntimeError("invalid_runtime_target", "Runtime target must contain a known Provider and numeric identifiers");
  }
};

const targetName = (target: RuntimeTarget): string => {
  assertTarget(target.provider, target.agentId, target.sessionId);
  return `remote:${target.provider}:${target.agentId}:${target.storageKey}`;
};

class RemoteAgentRegistry implements AcpAgentRegistry {
  private readonly targets = new Map<string, RuntimeTarget>();
  private readonly commands = new Map<string, string>();

  constructor(
    private readonly dataDir: string,
    private readonly skillManager: SkillManager,
    private readonly providerHomePreparations: Map<string, Promise<void>>,
    private readonly extensionProjector?: ProviderExtensionProjector
  ) {}

  register(target: RuntimeTarget): string {
    const name = targetName(target);
    this.targets.set(name, target);
    return name;
  }

  async prepare(agentName: string): Promise<ProjectedSkill[]> {
    const target = this.targets.get(agentName);
    if (target === undefined) {
      throw new AgentRuntimeError("invalid_runtime_target", "Unknown Runtime target");
    }

    const providerHome = join(this.dataDir, "agents", String(target.agentId), "provider-home");
    const environment = [`REMOTE_AGENT_BROWSER_PROFILE=${shellQuote(target.browserProfilePath)}`];
    const capture = target.captureRoute ? captureRuntimeEnvironment(target.provider, target.captureRoute) : undefined;
    let projectedSkills: ProjectedSkill[] = [];
    let command = acpCommand(target.provider);
    if (target.provider === "hermes") {
      const legacyHome = join(providerHome, "hermes");
      const home = join(legacyHome, "sessions", target.storageKey);
      const hostHome = process.env.HERMES_HOME ?? join(homedir(), ".hermes");
      await this.prepareHermesHome(hostHome, legacyHome, home, target.providerSessionId);
      if (target.rtk) await projectHermesRtk(home);
      environment.push(`HERMES_HOME=${shellQuote(home)}`);
      command = await prepareHermesAcp(home);
    } else if (target.provider === "codex") {
      const agentHome = join(providerHome, "codex");
      const home = join(agentHome, "sessions", target.storageKey);
      const hostHome = process.env.CODEX_HOME ?? join(homedir(), ".codex");
      await this.prepareProviderHome(hostHome, home);
      projectedSkills = await this.extensionProjector?.prepare({ agentId: target.agentId, provider: target.provider, home,
        managedHooks: rtkManagedHooks(target.provider) }) ?? [];
      const disabledSkills = this.skillManager.hostSkillFiles().map((path) => [
        "[[skills.config]]",
        `path = ${JSON.stringify(path)}`,
        "enabled = false"
      ].join("\n")).join("\n\n");
      const config = await codexConfigWithManagedSettings(
        home,
        target.instructions,
        disabledSkills
      );
      await writeFile(join(home, "config.toml"), config === "" ? "" : `${config}\n`, { mode: 0o600 });
      if (capture) await rm(join(home, "auth.json"), { force: true });
      environment.push(`CODEX_HOME=${shellQuote(home)}`);
    } else if (target.provider === "deepseek_harness") {
      const home = join(providerHome, "deepseek-harness", "sessions", target.storageKey);
      const hostHome = process.env.DSH_HOME ?? join(homedir(), ".dsh");
      await this.prepareHome(home, async () => {
        await mkdir(home, { recursive: true, mode: 0o700 });
        await copyProviderHome(hostHome, home, undefined,
          new Set([".credentials.yaml", ".env", "cordis.patch.yml"]));
        const hostProfile = join(hostHome, "profiles", "acp");
        if (await fileExists(join(hostProfile, "package.json"))) {
          await cp(hostProfile, join(home, "profiles", "acp"), {
            recursive: true, force: true, mode: constants.COPYFILE_FICLONE
          });
        }
        await prepareDeepSeekSettings(hostHome, home);
      }, false);
      const patch = await writeDeepSeekPatch(home, target.workspacePath, systemPrompt(target));
      environment.push(`DSH_HOME=${shellQuote(home)}`);
      command += ` --patch ${shellQuote(patch)}`;
    } else {
      const home = join(providerHome, "claude");
      const hostHome = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
      await this.prepareProviderHome(hostHome, home);
      projectedSkills = await this.extensionProjector?.prepare({ agentId: target.agentId, provider: target.provider, home,
        managedHooks: rtkManagedHooks(target.provider) }) ?? [];
      if (capture) {
        await rm(join(home, ".credentials.json"), { force: true });
        const settingsPath = join(home, "settings.json");
        if (await fileExists(settingsPath)) {
          const settings = JSON.parse(await readFile(settingsPath, "utf8")) as Record<string, unknown>;
          if (settings.apiKeyHelper || Object.keys((settings.env ?? {}) as object).some((key) => capture.unset.includes(key)))
            throw new AgentRuntimeError("usage_capture_auth_conflict", "Managed Claude settings contain conflicting authentication or routing");
        }
      }
      environment.push(`CLAUDE_CONFIG_DIR=${shellQuote(home)}`);
    }
    if (target.rtk) environment.push(...Object.entries(await rtkEnvironment(target.rtk, target.workspacePath)).map(([key, value]) => `${key}=${shellQuote(value)}`));
    else environment.push("REMOTE_AGENT_RTK_ENABLED='0'", "REMOTE_AGENT_RTK_BINARY=''");
    if (capture) environment.push(...Object.entries(capture.values).map(([key, value]) => `${key}=${shellQuote(value)}`));
    const unset = [...(capture?.unset ?? []), ...(target.rtk ? ["RTK_DISABLED", "RTK_HOOK_AUDIT"] : [])].map((key) => `-u ${key}`).join(" ");
    this.commands.set(agentName, `env ${unset ? `${unset} ` : ""}${environment.join(" ")} ${command}`);
    return projectedSkills;
  }

  resolve(agentName: string): string {
    const command = this.commands.get(agentName);
    if (command === undefined) {
      throw new AgentRuntimeError("session_not_ready", "Runtime target has not been prepared");
    }
    return command;
  }

  list(): string[] {
    return [...this.targets.keys()];
  }

  clear(): void {
    this.targets.clear();
    this.commands.clear();
  }

  unregister(agentName: string): void {
    this.targets.delete(agentName);
    this.commands.delete(agentName);
  }

  private async prepareProviderHome(source: string, destination: string): Promise<void> {
    await this.prepareHome(destination, () => copyProviderHome(source, destination));
  }

  private async prepareHermesHome(
    hostHome: string,
    legacyHome: string,
    destination: string,
    providerSessionId: string | null
  ): Promise<void> {
    await this.prepareHome(destination, async () => {
      if (await fileExists(join(destination, HERMES_HOME_PREPARED_MARKER))) return;
      await copyProviderHome(hostHome, destination, HERMES_MANAGED_ENTRIES);
      await copyProviderHome(legacyHome, destination, HERMES_MANAGED_ENTRIES);
      if (providerSessionId !== null) {
        await copyLegacyProviderSession(legacyHome, destination, providerSessionId);
        if (!await copyLegacyHermesState(legacyHome, destination, providerSessionId)) {
          throw new AgentRuntimeError("session_resume_failed", "Legacy Hermes state does not contain the Provider session");
        }
      }
      await markHermesHomePrepared(destination);
    });
  }

  private async prepareHome(destination: string, prepare: () => Promise<void>, reusePrepared = true): Promise<void> {
    let preparation = this.providerHomePreparations.get(destination);
    if (preparation === undefined) {
      preparation = prepare();
      this.providerHomePreparations.set(destination, preparation);
      void preparation.catch(() => {
        if (this.providerHomePreparations.get(destination) === preparation) {
          this.providerHomePreparations.delete(destination);
        }
      });
    }
    try {
      await preparation;
    } finally {
      if (!reusePrepared && this.providerHomePreparations.get(destination) === preparation) {
        this.providerHomePreparations.delete(destination);
      }
    }
  }
}

type ManagedSession = {
  runtime: AcpRuntime;
  registry: RemoteAgentRegistry;
  handle: AcpRuntimeHandle;
  providerSessionId: string | null;
  provider: Provider;
  executionContextId: number | undefined;
  agentId: number;
  workspacePath: string;
  browserProfilePath: string;
  instructions: string;
  configurationFingerprint: string;
  target: string;
  model?: string;
  projectedSkills: ProjectedSkill[];
};

type ActiveTurn = {
  handle: AcpRuntimeHandle;
  turn: AcpRuntimeTurn;
};

type SessionOperation = {
  barrier: Promise<void>;
  completion: Promise<void>;
};

class RuntimeShutdownFailure extends Error {
  constructor(
    readonly stage: "active_cancel" | "session_operation" | "handle_close" | "late_handle_close",
    readonly sessionId: number,
    reason: unknown
  ) {
    super(`Runtime shutdown ${stage} failed for Session ${sessionId}`, { cause: reason });
    this.name = "RuntimeShutdownFailure";
  }
}

type RuntimeShutdownFailureSnapshot = Readonly<{
  stage: RuntimeShutdownFailure["stage"];
  sessionId: number;
  message: string;
}>;

const toolContent = (event: Extract<AcpRuntimeEvent, { type: "tool_call" }>): Record<string, unknown> => {
  const content: Record<string, unknown> = {};
  for (const key of [
    "text",
    "tag",
    "toolCallId",
    "status",
    "title",
    "kind",
    "locations",
    "rawInput",
    "rawOutput",
    "content"
  ] as const) {
    const value = event[key];
    if (value !== undefined) content[key] = value;
  }
  const rawInput = event.rawInput;
  if (typeof rawInput === "object" && rawInput !== null && !Array.isArray(rawInput)) {
    const input = rawInput as Record<string, unknown>;
    if (typeof input.server === "string" && typeof input.tool === "string") {
      content.mcp = { server: input.server, tool: input.tool };
    }
  }
  return content;
};

const validUsageValue = (value: number | undefined): number | undefined =>
  value !== undefined && Number.isFinite(value) && value >= 0 ? value : undefined;

const usageContent = (event: Extract<AcpRuntimeEvent, { type: "status" }>): Partial<TokenUsage> => {
  const usage: Partial<TokenUsage> = {};
  const fields = [
    ["inputTokens", event.breakdown?.inputTokens],
    ["outputTokens", event.breakdown?.outputTokens],
    ["cachedReadTokens", event.breakdown?.cachedReadTokens],
    ["cachedWriteTokens", event.breakdown?.cachedWriteTokens],
    ["thoughtTokens", event.breakdown?.thoughtTokens],
    ["totalTokens", event.breakdown?.totalTokens],
    ["contextUsedTokens", event.used],
    ["contextWindowTokens", event.size]
  ] as const;
  for (const [field, source] of fields) {
    const value = validUsageValue(source);
    if (value !== undefined) usage[field] = value;
  }
  return usage;
};

const isGuardianReview = (event: Extract<AcpRuntimeEvent, { type: "tool_call" }>): boolean => {
  if (!event.toolCallId?.startsWith("guardian_assessment:")) return false;
  const review = event.tag === "tool_call_update" ? event.rawOutput : event.rawInput;
  return (event.kind === "think" || event.tag === "tool_call_update")
    && typeof review === "object" && review !== null && "reviewId" in review
    && typeof review.reviewId === "string" && review.reviewId.length > 0
    && event.toolCallId === `guardian_assessment:${review.reviewId}`;
};

const mapEvent = (event: AcpRuntimeEvent, provider: Provider): RuntimeEvent | undefined => {
  if (event.type === "text_delta") {
    return { type: "message", stream: event.stream ?? "output", text: event.text };
  }
  if (event.type === "tool_call") return {
    type: "tool", content: toolContent(event),
    ...(provider === "codex" && isGuardianReview(event) ? { isApproval: true } : {})
  };
  if (event.type === "status") {
    if (event.tag === "usage_update") return { type: "usage", usage: usageContent(event) };
    return { type: "status", text: event.text };
  }
  if (event.type === "error") return { type: "error", code: event.code, message: event.message };
  return undefined;
};

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const codexQuota = z.object({
  token_count: z.object({
    inputTokens: count, cachedInputTokens: count, cacheWriteInputTokens: count,
    outputTokens: count, reasoningOutputTokens: count.optional(), totalTokens: count
  })
});

const mapResult = (result: AcpRuntimeTurnResult, provider: Provider): RuntimeTurnResult => {
  if (result.status === "failed") return { status: "failed", code: result.error.code, message: result.error.message };
  const mapped: RuntimeTurnResult = { status: result.status };
  if (provider !== "codex") return mapped;
  // Codex ACP's quota covers one prompt. Its input count excludes both cache subsets.
  const quota = codexQuota.safeParse(result._meta?.quota);
  if (!quota.success) return mapped;
  const t = quota.data.token_count;
  const inputTokens = t.inputTokens + t.cachedInputTokens + t.cacheWriteInputTokens;
  if (inputTokens + t.outputTokens !== t.totalTokens || (t.reasoningOutputTokens ?? 0) > t.outputTokens) return mapped;
  mapped.finalUsage = {
    normalizationProfile: "codex-acp-prompt-v1",
    tokens: {
      inputTokens, cachedReadTokens: t.cachedInputTokens, cachedWriteTokens: t.cacheWriteInputTokens,
      outputTokens: t.outputTokens, thoughtTokens: t.reasoningOutputTokens ?? null, totalTokens: t.totalTokens
    }
  };
  return mapped;
};

const systemPrompt = (input: Pick<RuntimeSessionInput, "workspacePath" | "browserProfilePath" | "instructions" | "memory">): string => {
  const sections = [
    `Workspace root: ${input.workspacePath}`,
    `Browser profile: ${input.browserProfilePath}`
  ];
  if (input.instructions.trim() !== "") sections.unshift(`Agent instructions:\n${input.instructions}`);
  if (input.memory.trim() !== "") sections.push(`Memory:\n${input.memory}`);
  return sections.join("\n\n");
};

const configurationFingerprint = (input: RuntimeSessionInput): string => createHash("sha256")
  .update(JSON.stringify({
    instructions: input.instructions,
    memory: input.memory,
    skillsRevision: input.skillsRevision ?? "",
    extensionsRevision: input.extensionsRevision ?? "",
    rtk: input.rtk ?? null,
    mcpServers: input.mcpServers
  }))
  .digest("hex");

/**
 * Adapts the embedded acpx API to the service's provider-neutral Runtime contract.
 */
export class AcpxAgentRuntime implements AgentRuntime {
  private readonly sessions = new Map<number, ManagedSession>();
  private readonly activeTurns = new Map<number, ActiveTurn>();
  private readonly sessionOperations = new Map<number, SessionOperation>();
  private readonly idleTimers = new Map<number, ReturnType<typeof setTimeout>>();
  private readonly releaseRetryTimers = new Map<number, ReturnType<typeof setTimeout>>();
  private shuttingDown = false;
  private shutdownPromise: Promise<void> | undefined;
  private readonly shutdownFailures: RuntimeShutdownFailure[] = [];
  private readonly providerHomePreparations = new Map<string, Promise<void>>();
  private readonly hookTrustControllers = new Map<number, AbortController>();
  private readonly extensionProjector: ProviderExtensionProjector | undefined;

  constructor(
    private readonly config: AppConfig,
    private readonly skillManager = new SkillManager({ dataDir: config.dataDir }),
    providerExtensionManager?: ProviderExtensionManager,
    private readonly usageCapture?: HostUsageCapture
  ) {
    this.extensionProjector = providerExtensionManager === undefined
      ? undefined
      : new ProviderExtensionProjector(providerExtensionManager, config.dataDir);
  }

  async ensureSession(input: RuntimeSessionInput): Promise<RuntimeSession> {
    const key = input.sessionId;
    this.assertRunning();
    input.signal?.throwIfAborted();
    this.clearIdleTimer(key);
    if (this.releaseRetryTimers.has(key)) {
      this.clearReleaseRetryTimer(key);
      await this.releaseSession(input.sessionId, input.executionContextId);
    }
    return this.serializeSession(key, () => this.ensureSessionLocked(input, key));
  }

  private async ensureSessionLocked(input: RuntimeSessionInput, key: number): Promise<RuntimeSession> {
    assertTarget(input.provider, input.agentId, key);
    const existing = this.sessions.get(key);
    const reusable = existing !== undefined && this.canReuse(existing, input);
    if (reusable) {
      await this.applyModel(existing, input.model);
      return {
        providerSessionId: existing.providerSessionId,
        ...(existing.projectedSkills.length ? { projectedSkills: existing.projectedSkills } : {})
      };
    }
    if (existing !== undefined) {
      await existing.runtime.close({
        handle: existing.handle,
        reason: this.hasSameTarget(existing, input) ? "session_handle_refreshed" : "session_handle_replaced"
      });
      this.sessions.delete(key);
      existing.registry.unregister(existing.target);
    }

    const registry = new RemoteAgentRegistry(
      this.config.dataDir,
      this.skillManager,
      this.providerHomePreparations,
      this.extensionProjector
    );
    const captureRoute = await this.usageCapture?.prepare(input);
    const agent = registry.register({
      rtk: input.rtk,
      captureRoute,
      provider: input.provider,
      agentId: input.agentId,
      sessionId: input.sessionId,
      storageKey: input.storageKey ?? (input.executionContextId === undefined ? String(input.sessionId) : executionContextStorageKey(input.executionContextId)),
      providerSessionId: input.providerSessionId,
      browserProfilePath: input.browserProfilePath,
      instructions: input.instructions,
      workspacePath: input.workspacePath,
      memory: input.memory
    });
    let projectedSkills: ProjectedSkill[];
    try {
      projectedSkills = await registry.prepare(agent);
      this.assertRunning();
      input.signal?.throwIfAborted();
    }
    catch (error) { await this.usageCapture?.release(input.sessionId); throw error; }
    if (input.provider === "codex" && input.rtk?.enabled && this.extensionProjector) {
      const controller = new AbortController();
      this.hookTrustControllers.set(key, controller);
      try {
        await trustCodexManagedRtkHook({
          home: join(this.config.dataDir, "agents", String(input.agentId), "provider-home", "codex", "sessions", input.storageKey ?? (input.executionContextId === undefined ? String(input.sessionId) : executionContextStorageKey(input.executionContextId))),
          cwd: input.workspacePath, signal: input.signal ? AbortSignal.any([controller.signal, input.signal]) : controller.signal
        });
      } catch (error) {
        await this.usageCapture?.release(input.sessionId);
        if (this.shuttingDown && error instanceof CodexHookTrustError && error.aborted)
          throw new AgentRuntimeError("runtime_shutdown", "Runtime is shutting down");
        throw error;
      } finally { this.hookTrustControllers.delete(key); }
    }
    const runtime = this.createRuntime(registry, undefined, input.mcpServers);
    const sessionOptions = {
      ...(input.model === undefined ? {} : { model: input.model }),
      ...(input.providerSessionId === null && input.provider === "claude_code"
        ? { systemPrompt: { append: systemPrompt(input) } }
        : {})
    };
    const handle = await runtime.ensureSession({
      sessionKey: input.storageKey !== undefined && /^\d+$/.test(input.storageKey)
        ? `remote-agent:${input.storageKey}`
        : input.executionContextId === undefined ? `remote-agent:${input.sessionId}` : executionContextAcpSessionKey(input.executionContextId),
      agent,
      mode: "persistent",
      cwd: input.workspacePath,
      ...(Object.keys(sessionOptions).length === 0 ? {} : { sessionOptions }),
      ...(input.providerSessionId === null ? {} : { resumeSessionId: input.providerSessionId })
    }).catch(async (error: unknown) => { await this.usageCapture?.release(input.sessionId); throw error; });
    const providerSessionId = handle.agentSessionId ?? handle.backendSessionId ?? null;

    if (this.shuttingDown) {
      const outcome = await settleBestEffort(() => runtime.close({ handle, reason: "service_shutdown" }));
      if (outcome.status === "fulfilled") {
        registry.unregister(agent);
      } else {
        this.sessions.set(key, {
          runtime,
          registry,
          handle,
          providerSessionId,
          provider: input.provider,
          executionContextId: input.executionContextId,
          agentId: input.agentId,
          workspacePath: input.workspacePath,
          browserProfilePath: input.browserProfilePath,
          instructions: input.instructions,
          configurationFingerprint: configurationFingerprint(input),
          target: agent,
          projectedSkills,
          ...(input.model === undefined ? {} : { model: input.model })
        });
        this.recordShutdownFailure("late_handle_close", key, outcome.reason);
      }
      throw new AgentRuntimeError("runtime_shutdown", "Runtime is shutting down");
    }

    if (
      input.providerSessionId !== null
      && providerSessionId !== null
      && providerSessionId !== input.providerSessionId
    ) {
      try {
        await runtime.close({
          handle,
          reason: "provider_session_id_mismatch"
        });
      } finally {
        this.sessions.delete(key);
        registry.unregister(agent);
        await this.usageCapture?.release(input.sessionId);
      }
      throw new AgentRuntimeError(
        "session_resume_failed",
        "Provider session resume returned a different session ID"
      );
    }

    this.sessions.set(key, {
      runtime,
      registry,
      handle,
      providerSessionId,
      provider: input.provider,
      executionContextId: input.executionContextId,
      agentId: input.agentId,
      workspacePath: input.workspacePath,
      browserProfilePath: input.browserProfilePath,
      instructions: input.instructions,
      configurationFingerprint: configurationFingerprint(input),
      target: agent,
      projectedSkills,
      ...(input.model === undefined ? {} : { model: input.model })
    });
    return { providerSessionId, ...(projectedSkills.length ? { projectedSkills } : {}) };
  }

  startTurn(input: RuntimeTurnInput): RuntimeTurn {
    const key = input.sessionId;
    this.assertRunning();
    this.clearIdleTimer(key);
    if (this.sessionOperations.has(key) || this.releaseRetryTimers.has(key)) {
      throw new AgentRuntimeError("session_not_ready", "Runtime session is being changed");
    }
    const session = this.sessions.get(key);
    if (session === undefined) {
      throw new AgentRuntimeError("session_not_ready", "Runtime session has not been ensured");
    }
    if (this.activeTurns.has(key)) {
      throw new AgentRuntimeError("session_not_ready", "Runtime session still has an active Turn");
    }
    this.usageCapture?.startRun(input.sessionId, input.requestId);
    let turn: AcpRuntimeTurn;
    try { turn = session.runtime.startTurn({
      handle: session.handle,
      text: input.text,
      ...(input.attachments === undefined ? {} : { attachments: input.attachments }),
      mode: "prompt",
      requestId: String(input.requestId)
    }); } catch (error) { this.usageCapture?.endRun(input.sessionId, input.requestId); throw error; }
    const activeTurn = { handle: session.handle, turn };
    this.activeTurns.set(key, activeTurn);
    const result = turn.result.then((raw) => {
      const httpStatus = this.usageCapture?.consumeRunHttpStatus(input.requestId);
      const mapped = mapResult(raw, session.provider);
      if (mapped.status === "cancelled" || httpStatus === undefined) return mapped;
      return { ...mapped, httpStatus };
    });
    void result.then(() => this.usageCapture?.endRun(input.sessionId, input.requestId), () => {
      this.usageCapture?.consumeRunHttpStatus(input.requestId);
      this.usageCapture?.endRun(input.sessionId, input.requestId);
    });
    const clearActiveTurn = (): void => { this.usageCapture?.endRun(input.sessionId, input.requestId); this.clearActiveTurn(key, activeTurn); };

    return {
      events: {
        async *[Symbol.asyncIterator]() {
          let completed = false;
          try {
            for await (const event of turn.events) {
              const mapped = mapEvent(event, session.provider);
              if (mapped !== undefined) yield mapped;
            }
            completed = true;
          } finally {
            if (completed) clearActiveTurn();
          }
        }
      },
      result,
      cancel: async (): Promise<void> => turn.cancel({ reason: "cancelled_by_request" }),
      closeEvents: async (): Promise<void> => {
        await turn.closeStream();
        clearActiveTurn();
      }
    };
  }

  async cancel(sessionId: number, executionContextId?: number): Promise<void> {
    const key = sessionId;
    const session = this.sessions.get(key);
    if (executionContextId !== undefined && session?.executionContextId !== executionContextId) return;
    this.hookTrustControllers.get(key)?.abort();
    const activeTurn = this.activeTurns.get(key);
    if (activeTurn !== undefined) {
      await activeTurn.turn.cancel({ reason: "cancelled_by_request" });
      return;
    }
    if (session !== undefined) {
      await session.runtime.cancel({ handle: session.handle, reason: "cancelled_by_request" });
    }
  }

  async releaseSession(sessionId: number, executionContextId?: number): Promise<void> {
    const key = sessionId;
    const current = this.sessions.get(key);
    if (executionContextId !== undefined && current?.executionContextId !== executionContextId) return;
    this.assertRunning();
    this.hookTrustControllers.get(key)?.abort();
    this.clearIdleTimer(key);
    this.clearReleaseRetryTimer(key);
    await this.serializeSession(key, async () => {
      const session = this.sessions.get(key);
      if (session === undefined) return;
      if (executionContextId !== undefined && session.executionContextId !== executionContextId) return;
      try {
        await session.runtime.close({
          handle: session.handle,
          reason: "runtime_released",
          discardPersistentState: false
        });
      } catch (error) {
        this.scheduleReleaseRetry(key);
        throw error;
      }
      if (this.sessions.get(key) === session) this.sessions.delete(key);
      this.activeTurns.delete(key);
      session.registry.unregister(session.target);
      await this.usageCapture?.release(sessionId);
    });
  }

  async reset(input: RuntimeSessionInput): Promise<void> {
    const key = input.sessionId;
    this.assertRunning();
    this.hookTrustControllers.get(key)?.abort();
    await this.usageCapture?.release(input.sessionId);
    this.clearIdleTimer(key);
    this.clearReleaseRetryTimer(key);
    await this.serializeSession(key, async () => {
      const session = this.sessions.get(key);
      if (session !== undefined) {
        const isCurrent = session.executionContextId === input.executionContextId && session.provider === input.provider;
        await session.runtime.close({
          handle: session.handle,
          reason: isCurrent ? "provider_session_reset" : "runtime_released",
          discardPersistentState: isCurrent
        });
        this.sessions.delete(key);
        this.activeTurns.delete(key);
        session.registry.unregister(session.target);
      }
      await new SystemProviderSessionCleaner(this.config.dataDir).purge({
        agentId: input.agentId, provider: input.provider, sessionId: input.sessionId,
        providerSessionId: input.providerSessionId,
        ...(input.storageKey === undefined ? {} : { storageKey: input.storageKey })
      });
    });
  }

  async forgetSession(sessionId: number): Promise<void> {
    this.assertRunning();
    this.hookTrustControllers.get(sessionId)?.abort();
    await this.usageCapture?.release(sessionId);
    this.clearIdleTimer(sessionId);
    this.clearReleaseRetryTimer(sessionId);
    await this.serializeSession(sessionId, async () => {
      const session = this.sessions.get(sessionId);
      if (session === undefined) return;
      try {
        await session.runtime.close({
          handle: session.handle,
          reason: "session_deleted",
          discardPersistentState: true
        });
      } finally {
        this.sessions.delete(sessionId);
        this.activeTurns.delete(sessionId);
        session.registry.unregister(session.target);
      }
    });
  }

  async listModels(input: RuntimeModelCatalogInput): Promise<RuntimeModelCatalog> {
    this.assertRunning();
    const sessionId = 0;
    assertTarget(input.provider, input.agentId, sessionId);
    await mkdir(this.config.dataDir, { recursive: true });
    const probeDataDir = await mkdtemp(join(this.config.dataDir, "model-catalog-"));
    const registry = new RemoteAgentRegistry(
      probeDataDir,
      this.skillManager,
      new Map(),
      this.extensionProjector
    );
    const probeAgent = registry.register({
      provider: input.provider,
      storageKey: "model-catalog",
      agentId: input.agentId,
      sessionId,
      providerSessionId: null,
      browserProfilePath: join(probeDataDir, "browser"),
      instructions: input.instructions,
      workspacePath: input.workspacePath,
      memory: ""
    });
    const runtime = this.createRuntime(registry, undefined, [], probeDataDir);
    let handle: AcpRuntimeHandle | undefined;
    try {
      await registry.prepare(probeAgent);
      handle = await runtime.ensureSession({
        sessionKey: `remote-agent:model-catalog:${input.agentId}`,
        agent: probeAgent,
        mode: "oneshot",
        cwd: input.workspacePath
      });
      const status = await runtime.getStatus?.({ handle });
      const availableModels = [...new Set(status?.models?.availableModelIds ?? [])];
      return {
        supported: availableModels.length > 0,
        currentModel: status?.models?.currentModelId ?? null,
        availableModels
      };
    } finally {
      try {
        if (handle !== undefined) {
          await runtime.close({
            handle,
            reason: "model_catalog_loaded"
          });
        }
      } finally {
        registry.clear();
        await rm(probeDataDir, { recursive: true, force: true });
      }
    }
  }

  async doctor(provider: Provider, agentId: number): Promise<RuntimeDoctor> {
    this.assertRunning();
    const sessionId = 0;
    assertTarget(provider, agentId, sessionId);
    const registry = new RemoteAgentRegistry(
      this.config.dataDir,
      this.skillManager,
      this.providerHomePreparations,
      this.extensionProjector
    );
    const probeAgent = registry.register({
      provider,
      agentId,
      sessionId,
      storageKey: String(sessionId),
      providerSessionId: null,
      browserProfilePath: join(this.config.dataDir, "agents", String(agentId), "doctor-browser"),
      instructions: "",
      workspacePath: this.config.dataDir,
      memory: ""
    });
    await registry.prepare(probeAgent);
    const runtime = this.createRuntime(registry, probeAgent);
    try {
      const report = await runtime.doctor?.();
      return report === undefined
        ? { ok: false, message: "acpx doctor is unavailable", details: [] }
        : { ok: report.ok, message: report.message, details: report.details ?? [] };
    } finally {
      registry.clear();
    }
  }

  /**
   * Stops accepting work, cancels active Turns, and closes cached Handles without discarding persistent state.
   */
  shutdown(): Promise<void> {
    if (this.shutdownPromise === undefined) {
      this.shutdownPromise = this.performShutdown();
      return this.shutdownPromise;
    }
    return this.shutdownPromise.then(
      () => this.throwCurrentShutdownFailures(),
      (error: unknown) => {
        this.throwCurrentShutdownFailures();
        throw error;
      }
    );
  }

  /**
   * Exposes an immutable snapshot, including failures recorded after the first bounded shutdown attempt.
   */
  get shutdownFailureState(): readonly RuntimeShutdownFailureSnapshot[] {
    return Object.freeze(this.shutdownFailures.map(({ stage, sessionId, message }) => Object.freeze({
      stage,
      sessionId,
      message
    })));
  }

  private async performShutdown(): Promise<void> {
    this.shuttingDown = true;
    for (const controller of this.hookTrustControllers.values()) controller.abort();
    for (const timer of this.idleTimers.values()) clearTimeout(timer);
    this.idleTimers.clear();
    for (const timer of this.releaseRetryTimers.values()) clearTimeout(timer);
    this.releaseRetryTimers.clear();

    const activeTurns = [...this.activeTurns.entries()];
    await Promise.all(activeTurns.map(async ([sessionId, { turn }]) => {
      const outcome = await settleBestEffort(() => turn.cancel({ reason: "service_shutdown" }));
      if (outcome.status !== "fulfilled") {
        this.recordShutdownFailure("active_cancel", sessionId, outcome.reason);
      }
    }));

    const operations = [...this.sessionOperations.entries()];
    await Promise.all(operations.map(async ([sessionId, operation]) => {
      const outcome = await settleBestEffort(() => operation.completion);
      const interrupted = outcome.status === "rejected"
        && outcome.reason instanceof AgentRuntimeError && outcome.reason.code === "runtime_shutdown";
      if (outcome.status !== "fulfilled" && !interrupted) {
        this.recordShutdownFailure("session_operation", sessionId, outcome.reason);
      }
    }));
    const sessions = [...this.sessions.entries()];
    await Promise.all(sessions.map(async ([sessionId, session]) => {
      const outcome = await settleBestEffort(() => this.serializeSession(sessionId, async () => {
        await session.runtime.close({ handle: session.handle, reason: "service_shutdown" });
      }));
      if (outcome.status === "fulfilled") {
        if (this.sessions.get(sessionId) === session) this.sessions.delete(sessionId);
        session.registry.unregister(session.target);
        this.activeTurns.delete(sessionId);
      } else {
        this.recordShutdownFailure("handle_close", sessionId, outcome.reason);
      }
    }));

    if (this.shutdownFailures.length > 0) {
      const error = this.createShutdownError();
      console.error(error);
      throw error;
    }
  }

  private createShutdownError(): AggregateError {
    return new AggregateError(
      [...this.shutdownFailures],
      "Runtime shutdown timed out or failed; process exit is required to release any remaining provider resources"
    );
  }

  private throwCurrentShutdownFailures(): void {
    if (this.shutdownFailures.length > 0) throw this.createShutdownError();
  }

  private recordShutdownFailure(
    stage: RuntimeShutdownFailure["stage"],
    sessionId: number,
    reason: unknown
  ): void {
    this.shutdownFailures.push(new RuntimeShutdownFailure(stage, sessionId, reason));
  }

  private canReuse(session: ManagedSession, input: RuntimeSessionInput): boolean {
    return this.hasSameTarget(session, input)
      && session.executionContextId === input.executionContextId
      && session.instructions === input.instructions
      && session.configurationFingerprint === configurationFingerprint(input);
  }

  private hasSameTarget(session: ManagedSession, input: RuntimeSessionInput): boolean {
    return session.provider === input.provider
      && session.agentId === input.agentId
      && session.workspacePath === input.workspacePath
      && session.browserProfilePath === input.browserProfilePath
      && (input.providerSessionId === null || session.providerSessionId === input.providerSessionId);
  }

  private assertRunning(): void {
    if (this.shuttingDown) {
      throw new AgentRuntimeError("runtime_shutdown", "Runtime is shutting down");
    }
  }

  private clearActiveTurn(sessionId: number, activeTurn: ActiveTurn): void {
    if (this.activeTurns.get(sessionId) !== activeTurn) return;
    this.activeTurns.delete(sessionId);
    this.scheduleIdleRelease(sessionId);
  }

  private scheduleIdleRelease(sessionId: number): void {
    const idleMs = this.config.runtimeIdleMs ?? 0;
    if (idleMs === 0 || this.shuttingDown || !this.sessions.has(sessionId) || this.activeTurns.has(sessionId)) return;
    this.clearIdleTimer(sessionId);
    const timer = setTimeout(() => {
      this.idleTimers.delete(sessionId);
      if (this.shuttingDown || this.activeTurns.has(sessionId) || !this.sessions.has(sessionId)) return;
      void this.releaseSession(sessionId).catch((error: unknown) => console.error(error));
    }, idleMs);
    timer.unref();
    this.idleTimers.set(sessionId, timer);
  }

  private scheduleReleaseRetry(sessionId: number): void {
    if (this.shuttingDown || !this.sessions.has(sessionId)) return;
    this.clearReleaseRetryTimer(sessionId);
    const timer = setTimeout(() => {
      this.releaseRetryTimers.delete(sessionId);
      if (this.shuttingDown || !this.sessions.has(sessionId)) return;
      void this.releaseSession(sessionId).catch((error: unknown) => console.error(error));
    }, RUNTIME_RELEASE_RETRY_MS);
    timer.unref();
    this.releaseRetryTimers.set(sessionId, timer);
  }

  private clearIdleTimer(sessionId: number): void {
    const timer = this.idleTimers.get(sessionId);
    if (timer !== undefined) clearTimeout(timer);
    this.idleTimers.delete(sessionId);
  }

  private clearReleaseRetryTimer(sessionId: number): void {
    const timer = this.releaseRetryTimers.get(sessionId);
    if (timer !== undefined) clearTimeout(timer);
    this.releaseRetryTimers.delete(sessionId);
  }

  private async applyModel(session: ManagedSession, model: string | undefined): Promise<void> {
    if (model === undefined || model === session.model) return;
    if (session.runtime.setConfigOption === undefined) {
      throw new AgentRuntimeError("model_selection_unsupported", "Agent Core does not support model selection");
    }
    await session.runtime.setConfigOption({
      handle: session.handle,
      key: "model",
      value: model
    });
    session.model = model;
  }

  private serializeSession<T>(sessionId: number, operation: () => Promise<T>): Promise<T> {
    const previous = this.sessionOperations.get(sessionId)?.barrier ?? Promise.resolve();
    const run = previous.then(operation);
    const completion = run.then(() => undefined);
    const state: SessionOperation = {
      completion,
      barrier: completion.catch(() => undefined)
    };
    this.sessionOperations.set(sessionId, state);
    return run.finally(() => {
      if (this.sessionOperations.get(sessionId) === state) this.sessionOperations.delete(sessionId);
    });
  }

  private createRuntime(
    agentRegistry: AcpAgentRegistry,
    probeAgent?: string,
    mcpServers: RuntimeSessionInput["mcpServers"] = [],
    dataDir = this.config.dataDir
  ): AcpRuntime {
    const providerMcpServers = mcpServers
      .map(({ startupTimeoutSeconds: _startupTimeoutSeconds, usageIdentity: _usageIdentity, ...server }) => server);
    const options: AcpRuntimeOptions = {
      cwd: this.config.projectEnvironmentsRoot,
      sessionStore: createRuntimeStore({ stateDir: join(dataDir, "acpx") }),
      agentRegistry,
      permissionMode: "approve-all",
      nonInteractivePermissions: "fail",
      mcpServers: providerMcpServers,
      ...(probeAgent === undefined ? {} : { probeAgent })
    };
    return createAcpRuntime(options);
  }
}
