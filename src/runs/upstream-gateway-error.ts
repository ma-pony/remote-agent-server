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

const sanitizeSummary = (text: string): string => text.trim().replace(/\s+/g, " ").slice(0, 240);

/**
 * Classifies an error or failure message emitted when an upstream LLM gateway
 * rejects the request (HTTP 402/429/502/503/504, insufficient balance, quota).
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
 * Detects when a provider exited with status="completed" even though its only
 * output was a terminal upstream gateway error (e.g. `API Error: 402 ...`).
 *
 * Conservative by design: ignores long multi-paragraph replies or replies
 * containing markdown code fences so normal coding discussions quoting HTTP
 * errors are never misclassified as run failures.
 */
export const classifyCompletedOutputAsGatewayError = (
  output: string
): UpstreamGatewayClassification | undefined => {
  const trimmed = output.trim();
  if (trimmed === "" || trimmed.length > MAX_COMPLETED_OUTPUT_CHARS) return undefined;
  if (trimmed.includes("```")) return undefined;

  return classifyUpstreamGatewayError(trimmed);
};
