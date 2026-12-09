export type UpstreamGatewayNoticeCode =
  | "upstream_payment_required"
  | "upstream_rate_limited"
  | "upstream_gateway_error";

export type UpstreamGatewayClassification = {
  code: UpstreamGatewayNoticeCode;
  message: string;
};

const MAX_COMPLETED_OUTPUT_CHARS = 1200;

const PAYMENT_REQUIRED_PATTERN =
  /(?:api\s+error:\s*402\b|http(?:\s+status)?[\s:=]+402\b|unexpected\s+status\s+402\b|status[=:\s]+402\b|402\s+payment\s+required|insufficient[\s_-]*balance|billing[\s_-]*hard[\s_-]*limit|payment[\s_-]*required|out\s+of\s+credits|quota[\s_-]*exceeded)/i;

const RATE_LIMITED_PATTERN =
  /(?:api\s+error:\s*429\b|http(?:\s+status)?[\s:=]+429\b|unexpected\s+status\s+429\b|status[=:\s]+429\b|rate[\s_-]*limit[\s_-]*exceeded|too\s+many\s+requests)/i;

const GATEWAY_5XX_PATTERN =
  /(?:api\s+error:\s*(?:502|503|504)\b|http(?:\s+status)?[\s:=]+(?:502|503|504)\b|unexpected\s+status\s+(?:502|503|504)\b|status[=:\s]+(?:502|503|504)\b|bad\s+gateway|service\s+unavailable|gateway\s+time[- ]?out|upstream\b[^\n]{0,80}\b(?:502|503|504)\b)/i;

/**
 * Only raw provider/SDK terminal error frames emitted as the entire assistant output
 * (e.g. `API Error: 402 ...`, `unexpected status 402 ...`, `Error: 503 ...`) may
 * override a `completed` status. Free-form prose mentioning a target site's 503/429
 * must never be classified as an upstream LLM gateway failure.
 */
const COMPLETED_OUTPUT_RAW_ERROR_PREFIX =
  /^(?:api\s+error:\s*(?:402|429|502|503|504)\b|unexpected\s+status\s+(?:402|429|502|503|504)\b|error:\s*(?:402|429|502|503|504)\b)/i;

const sanitizeSummary = (text: string): string => text.trim().replace(/\s+/g, " ").slice(0, 240);

/**
 * Classifies an already-failed error or exception message emitted when an upstream
 * LLM gateway rejects the request (HTTP 402/429/502/503/504, insufficient balance, quota).
 */
export const classifyUpstreamGatewayError = (text: string): UpstreamGatewayClassification | undefined => {
  const trimmed = text.trim();
  if (trimmed === "") return undefined;

  if (PAYMENT_REQUIRED_PATTERN.test(trimmed)) {
    return { code: "upstream_payment_required", message: sanitizeSummary(trimmed) };
  }
  if (RATE_LIMITED_PATTERN.test(trimmed)) {
    return { code: "upstream_rate_limited", message: sanitizeSummary(trimmed) };
  }
  if (GATEWAY_5XX_PATTERN.test(trimmed)) {
    return { code: "upstream_gateway_error", message: sanitizeSummary(trimmed) };
  }
  return undefined;
};

/**
 * Detects when a provider exited with status="completed" even though its entire
 * output was a raw terminal upstream gateway error frame (e.g. `API Error: 402 ...`).
 *
 * Strictly anchored at the start of output so normal agent replies discussing a
 * target website's 503 Service Unavailable or 429 rate limit are never misclassified.
 */
export const classifyCompletedOutputAsGatewayError = (
  output: string
): UpstreamGatewayClassification | undefined => {
  const trimmed = output.trim();
  if (trimmed === "" || trimmed.length > MAX_COMPLETED_OUTPUT_CHARS) return undefined;
  if (trimmed.includes("```")) return undefined;
  if (!COMPLETED_OUTPUT_RAW_ERROR_PREFIX.test(trimmed)) return undefined;

  return classifyUpstreamGatewayError(trimmed);
};
