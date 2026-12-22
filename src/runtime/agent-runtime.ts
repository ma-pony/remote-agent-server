import type { Provider, TokenUsage } from "../domain.js";
import type { RuntimeMcpServer } from "../mcp/mcp-types.js";
import type { UsageObservation } from "../agent-usage/core/types.js";
import type { ProjectedSkill } from "./skill-projector.js";

export type RuntimeSessionInput = {
  signal?: AbortSignal;
  rtk?: import("../rtk/rtk-types.js").RtkRunPlan;
  sessionId: number;
  /** Native-context identity. Business sessionId stays stable across Provider switches. */
  executionContextId?: number;
  /** Explicit Provider-home namespace; legacy contexts retain their original Session home. */
  storageKey?: string;
  agentId: number;
  provider: Provider;
  workspacePath: string;
  browserProfilePath: string;
  providerSessionId: string | null;
  instructions: string;
  memory: string;
  skillsRevision?: string;
  extensionsRevision?: string;
  mcpServers: RuntimeMcpServer[];
  model?: string;
};

export type RuntimeSession = { providerSessionId: string | null; projectedSkills?: ProjectedSkill[] };
export type RuntimeTurnInput = { sessionId: number; executionContextId?: number; requestId: number; text: string; attachments?: Array<{ mediaType: string; data: string }> };
export type RuntimeEvent =
  | { type: "message"; stream: "output" | "thought"; text: string }
  | { type: "tool"; content: Record<string, unknown>; isApproval?: boolean }
  | { type: "status"; text: string }
  | { type: "usage"; usage: Partial<TokenUsage>; observation?: UsageObservation }
  | { type: "error"; code?: string; message: string };
export type RuntimeTurnResult = (
  | { status: "completed"; httpStatus?: number }
  | { status: "cancelled" }
  | { status: "failed"; code?: string; message: string; httpStatus?: number }
) & {
  /** Normalized totals for this prompt only. Context occupancy stays on the event stream. */
  finalUsage?: { normalizationProfile: string; tokens: Partial<TokenUsage> };
};
export type RuntimeDoctor = { ok: boolean; message: string; details: string[] };
export type RuntimeModelCatalogInput = {
  agentId: number;
  provider: Provider;
  workspacePath: string;
  instructions: string;
};
export type RuntimeModelCatalog = {
  supported: boolean;
  currentModel: string | null;
  availableModels: string[];
};

export type RuntimeTurn = {
  events: AsyncIterable<RuntimeEvent>;
  result: Promise<RuntimeTurnResult>;
  cancel(): Promise<void>;
  closeEvents(): Promise<void>;
};

export interface AgentRuntime {
  ensureSession(input: RuntimeSessionInput): Promise<RuntimeSession>;
  startTurn(input: RuntimeTurnInput): RuntimeTurn;
  cancel(sessionId: number, executionContextId?: number): Promise<void>;
  /** Closes the live Runtime handle while preserving Provider persistent state. */
  releaseSession?(sessionId: number, executionContextId?: number): Promise<void>;
  reset(input: RuntimeSessionInput): Promise<void>;
  forgetSession(sessionId: number): Promise<void>;
  doctor(provider: Provider, agentId: number): Promise<RuntimeDoctor>;
  listModels?(input: RuntimeModelCatalogInput): Promise<RuntimeModelCatalog>;
  shutdown(): Promise<void>;
}
