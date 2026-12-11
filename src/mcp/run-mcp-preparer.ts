import type { McpChecker } from "./mcp-checker.js";
import { McpManager } from "./mcp-manager.js";
import { wrapMcpServerWithToolFilter } from "./mcp-tool-filter.js";
import type { ResolveMcpContext, RuntimeMcpServer } from "./mcp-types.js";
import type { McpUsageObserver } from "../agent-usage/mcp-observer.js";

export class RunMcpPreparationError extends Error {
  readonly code = "mcp_check_failed";

  constructor(message: string) {
    super(message);
    this.name = "RunMcpPreparationError";
  }
}

/** Resolves and probes all enabled MCP servers before a provider Turn starts. */
export class RunMcpPreparer {
  constructor(private readonly dependencies: { manager: McpManager; checker: McpChecker; observer?: McpUsageObserver }) {}

  prepare(context: ResolveMcpContext): RuntimeMcpServer[] | Promise<RuntimeMcpServer[]> {
    let resolved;
    try {
      resolved = this.dependencies.manager.resolveEnabledForRun(context);
    } catch (_error) {
      throw new RunMcpPreparationError("MCP configuration check failed");
    }
    // Disabled usage analysis revokes every ticket and starts MCP servers without the observer channel.
    const observer = this.dependencies.observer?.enabledForRun(context.runId) ? this.dependencies.observer : undefined;
    this.dependencies.observer?.revokeSession(context.sessionId, observer ? new Set(resolved.map((item) => item.id)) : new Set());
    if (resolved.length === 0) return [];
    return Promise.all(resolved.map(async (item) => {
      const { allowedTools: configuredAllowedTools, ...baseUpstream } = item.server;
      const headerPatch = context.mcpHeaderOverrides?.[baseUpstream.name];
      const upstream: RuntimeMcpServer = baseUpstream.type === "http" && headerPatch !== undefined
        ? {
            ...baseUpstream,
            headers: mergeHttpHeaders(baseUpstream.name, baseUpstream.headers, headerPatch)
          }
        : baseUpstream;
      const overrideAllowedTools = context.toolAllowlistOverrides?.[baseUpstream.name];
      // Runtime overrides may only narrow the configured allowlist, never widen it.
      const allowedTools = overrideAllowedTools === undefined
        ? configuredAllowedTools
        : configuredAllowedTools === undefined
          ? [...new Set(overrideAllowedTools)]
          : configuredAllowedTools.filter((name) => overrideAllowedTools.includes(name));
      const result = await this.dependencies.checker.check(upstream, item.checkTimeoutMs);
      this.dependencies.manager.recordCheckResult(item.id, result);
      const startupTimeoutSeconds = Math.max(1, Math.ceil(item.checkTimeoutMs / 1000));
      let observerConfig;
      try { observerConfig = await observer?.configuration(context.sessionId, item.id); }
      catch { console.error("usage_observer_unavailable"); }
      const tools = result.status === "passed" ? (result.tools ?? []).filter(tool => allowedTools === undefined || allowedTools.includes(tool.name)) : [];
      return {
        server: allowedTools === undefined && observerConfig === undefined
          ? { ...upstream, startupTimeoutSeconds }
          : wrapMcpServerWithToolFilter(upstream, allowedTools ?? null, startupTimeoutSeconds, observerConfig),
        result,
        usageIdentity: { serverId: String(item.id), tools: tools.map(tool => tool.name), definitions: tools }
      };
    })).then((results) => {
      const failed = results.find(({ result }) => result.status === "failed");
      if (failed !== undefined) {
        throw new RunMcpPreparationError(`MCP ${failed.server.name} check failed`);
      }
      return results.filter(({ result }) => result.status === "passed").map(({ server, usageIdentity }) => ({ ...server, usageIdentity }));
    });
  }
}

/**
 * Adds per-task MCP headers without replacing any header configured on the MCP server.
 * Runtime overrides may only attenuate capabilities, so a caller must never swap configured credentials.
 */
const mergeHttpHeaders = (
  serverName: string,
  existing: Array<{ name: string; value: string }>,
  overrides: Record<string, string>
): Array<{ name: string; value: string }> => {
  const merged = existing.map((entry) => ({ ...entry }));
  const configured = new Set(existing.map((entry) => entry.name.toLowerCase()));
  for (const [name, value] of Object.entries(overrides)) {
    if (configured.has(name.toLowerCase())) {
      throw new RunMcpPreparationError(`MCP ${serverName} header override conflicts with configured header ${name}`);
    }
    merged.push({ name, value });
  }
  return merged;
};
