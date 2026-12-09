export type UpstreamGatewayNoticeCode =
  | "upstream_payment_required"
  | "upstream_rate_limited"
  | "upstream_gateway_error";

export type UpstreamGatewayClassification = {
  code: UpstreamGatewayNoticeCode;
  httpStatus: number;
  message: string;
};

/**
 * Classifies an upstream LLM gateway failure strictly by numeric HTTP status code.
 * Never parses or regex-matches free-form assistant output or error prose.
 */
export const classifyUpstreamHttpStatus = (
  status: number | undefined
): UpstreamGatewayClassification | undefined => {
  if (typeof status !== "number" || !Number.isInteger(status)) return undefined;

  if (status === 402) {
    return {
      code: "upstream_payment_required",
      httpStatus: status,
      message: "Upstream model provider rejected the request (HTTP 402 / insufficient balance)"
    };
  }
  if (status === 429) {
    return {
      code: "upstream_rate_limited",
      httpStatus: status,
      message: "Upstream model provider rate limited the request (HTTP 429)"
    };
  }
  if (status === 502 || status === 503 || status === 504) {
    return {
      code: "upstream_gateway_error",
      httpStatus: status,
      message: `Upstream model provider gateway error (HTTP ${status})`
    };
  }
  return undefined;
};

const readNumericStatus = (record: Record<string, unknown>): number | undefined => {
  for (const key of ["httpStatus", "statusCode", "status"] as const) {
    const value = record[key];
    if (typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599) {
      return value;
    }
  }
  return undefined;
};

/**
 * Extracts a structured numeric HTTP status code from an error object or nested
 * ACP/cause payload without scanning error text.
 */
export const extractHttpStatusFromError = (error: unknown, depth = 0): number | undefined => {
  if (depth > 4 || typeof error !== "object" || error === null) return undefined;
  const record = error as Record<string, unknown>;
  const direct = readNumericStatus(record);
  if (direct !== undefined) return direct;

  for (const nestedKey of ["data", "acp", "error", "cause"] as const) {
    if (nestedKey in record) {
      const nested = extractHttpStatusFromError(record[nestedKey], depth + 1);
      if (nested !== undefined) return nested;
    }
  }
  return undefined;
};
