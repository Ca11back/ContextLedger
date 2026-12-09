export interface ArchivedCostUnit {
  /** Sum of the known amounts, or null when absent or unsafe to represent. */
  total: number | null;
  /** Null when verifying historical amounts would exceed the bounded read. */
  knownCount: number | null;
  missingCount: number | null;
}

export interface ArchivedCost {
  requestCount: number;
  usd: ArchivedCostUnit;
  quota: ArchivedCostUnit;
}

export function safeArchivedAmount(value: number | null | undefined): number | null {
  return value != null && Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER
    ? value
    : null;
}
