import { createHash } from "node:crypto";
import { z } from "zod";
import type { TaskExecutionOverrides, TaskOutputSchema, TaskRuntimeOverrides } from "./integration-types.js";

export type { TaskExecutionOverrides, TaskOutputSchema, TaskRuntimeOverrides };

const FORBIDDEN_MCP_HEADERS = new Set([
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "proxy-authorization",
  "proxy-authenticate",
  "upgrade",
  "trailer",
  "te",
  "expect",
  "forwarded",
  "via"
]);

const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

export const isForbiddenMcpHeader = (name: string): boolean => {
  const normalized = name.toLowerCase();
  return FORBIDDEN_MCP_HEADERS.has(normalized)
    || normalized.startsWith("proxy-")
    || normalized.startsWith("x-forwarded-");
};

const nonEmptyTrimmedString = z.string().refine((value) => value.trim().length > 0);

const mcpHeaderMapSchema = z.record(z.string(), z.string()).superRefine((headers, ctx) => {
  for (const [name, value] of Object.entries(headers)) {
    if (!HEADER_NAME_PATTERN.test(name) || isForbiddenMcpHeader(name)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Forbidden or invalid MCP header name: ${name}` });
    }
    if (/[\r\n\0]/.test(value)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Invalid control character in MCP header value: ${name}` });
    }
  }
});

export const runtimeOverridesSchema: z.ZodType<TaskRuntimeOverrides> = z.object({
  toolAllowlist: z.object({
    mcp: z.record(nonEmptyTrimmedString, z.array(nonEmptyTrimmedString).max(256)).optional()
  }).strict().optional(),
  mcpHeaders: z.record(nonEmptyTrimmedString, mcpHeaderMapSchema).optional(),
  execution: z.object({
    timeoutSeconds: z.number().int().min(10).max(86_400).optional(),
    maxSteps: z.number().int().min(1).max(500).optional()
  }).strict().optional(),
  outputSchema: z.object({
    name: nonEmptyTrimmedString,
    strict: z.boolean().optional(),
    schema: z.record(z.string(), z.unknown())
  }).strict().optional()
}).strict();

const sortRecord = <T>(record: Record<string, T>): Record<string, T> =>
  Object.fromEntries(Object.entries(record).sort(([a], [b]) => a.localeCompare(b)));

/** Produces a canonical, secret-safe fingerprint payload for request idempotency checks. */
export const fingerprintRuntimeOverrides = (overrides: TaskRuntimeOverrides): Record<string, unknown> => {
  const result: Record<string, unknown> = {};
  if (overrides.toolAllowlist?.mcp !== undefined) {
    result.toolAllowlist = {
      mcp: Object.fromEntries(
        Object.entries(overrides.toolAllowlist.mcp)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([server, tools]) => [server, [...tools].sort()])
      )
    };
  }
  if (overrides.mcpHeaders !== undefined) {
    result.mcpHeaders = Object.fromEntries(
      Object.entries(overrides.mcpHeaders)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([server, headers]) => [
          server,
          Object.fromEntries(
            Object.entries(headers)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([name, value]) => [name, createHash("sha256").update(value, "utf8").digest("hex")])
          )
        ])
    );
  }
  if (overrides.execution !== undefined) {
    result.execution = sortRecord(overrides.execution);
  }
  if (overrides.outputSchema !== undefined) {
    result.outputSchema = {
      name: overrides.outputSchema.name,
      ...(overrides.outputSchema.strict !== undefined ? { strict: overrides.outputSchema.strict } : {}),
      schemaSha256: createHash("sha256").update(JSON.stringify(overrides.outputSchema.schema), "utf8").digest("hex")
    };
  }
  return result;
};

/** Appends a concise structured output formatting directive when outputSchema is configured. */
export const appendOutputSchemaInstruction = (prompt: string, outputSchema: TaskOutputSchema | undefined): string => {
  if (outputSchema === undefined) return prompt;
  return [
    prompt,
    `[Structured Output Contract: ${outputSchema.name}]`,
    "Include a final ```json code block containing a single JSON object strictly matching this JSON Schema:",
    JSON.stringify(outputSchema.schema)
  ].join("\n\n");
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const matchesJsonSchemaType = (value: unknown, expected: unknown): boolean => {
  if (Array.isArray(expected)) return expected.some((item) => matchesJsonSchemaType(value, item));
  if (typeof expected !== "string") return true;
  switch (expected) {
    case "object": return isPlainObject(value);
    case "array": return Array.isArray(value);
    case "string": return typeof value === "string";
    case "number": return typeof value === "number" && Number.isFinite(value);
    case "integer": return typeof value === "number" && Number.isInteger(value);
    case "boolean": return typeof value === "boolean";
    case "null": return value === null;
    default: return true;
  }
};

/**
 * Validates the supported JSON Schema subset: type, enum, required, properties, items,
 * minimum/maximum and additionalProperties. With strict=true, object schemas that declare
 * properties but omit additionalProperties are treated as closed (additionalProperties: false).
 */
const validateAgainstSchema = (value: unknown, schema: Record<string, unknown>, strict: boolean): boolean => {
  if (schema.type !== undefined && !matchesJsonSchemaType(value, schema.type)) return false;
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) return false;
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) return false;
    if (typeof schema.maximum === "number" && value > schema.maximum) return false;
  }
  if (isPlainObject(value)) {
    if (Array.isArray(schema.required)) {
      for (const req of schema.required) {
        if (typeof req === "string" && !(req in value)) return false;
      }
    }
    const properties = isPlainObject(schema.properties) ? schema.properties : undefined;
    for (const [key, propValue] of Object.entries(value)) {
      const propSchema = properties?.[key];
      if (propSchema !== undefined) {
        if (isPlainObject(propSchema) && !validateAgainstSchema(propValue, propSchema, strict)) return false;
        continue;
      }
      const additional = schema.additionalProperties;
      if (additional === false) return false;
      if (isPlainObject(additional)) {
        if (!validateAgainstSchema(propValue, additional, strict)) return false;
      } else if (additional === undefined && strict && properties !== undefined) {
        return false;
      }
    }
  }
  if (Array.isArray(value) && isPlainObject(schema.items)) {
    for (const element of value) {
      if (!validateAgainstSchema(element, schema.items, strict)) return false;
    }
  }
  return true;
};

/** Extracts and validates a JSON object matching outputSchema from the agent's final output text. */
export const extractStructuredOutput = (
  text: string,
  outputSchema: TaskOutputSchema
): Record<string, unknown> | undefined => {
  const candidates: string[] = [];
  const fencedRegex = /```(?:json)?\s*\n?([\s\S]*?)```/gi;
  let match: RegExpExecArray | null;
  while ((match = fencedRegex.exec(text)) !== null) {
    const body = match[1]?.trim();
    if (body) candidates.push(body);
  }
  // Prefer the last fenced JSON block, then fall back to raw trimmed output.
  candidates.reverse();
  const trimmed = text.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) candidates.push(trimmed);

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (isPlainObject(parsed) && validateAgainstSchema(parsed, outputSchema.schema, outputSchema.strict === true)) {
        return parsed;
      }
    } catch {
      // Try next candidate block.
    }
  }
  return undefined;
};

export const resolveStopReason = (
  status: "succeeded" | "failed" | "cancelled",
  noticeCode?: string | null
): string => {
  if (status === "succeeded") return "completed";
  if (status === "cancelled") return "cancelled";
  switch (noticeCode) {
    case "run_timed_out": return "timeout";
    case "run_max_steps_exceeded": return "max_steps";
    case "mcp_preflight_failed": return "mcp_error";
    case "agent_disabled": return "agent_disabled";
    case "server_restarted": return "server_restarted";
    default:
      if (typeof noticeCode === "string" && noticeCode.startsWith("upstream_")) return noticeCode;
      return "runtime_error";
  }
};
