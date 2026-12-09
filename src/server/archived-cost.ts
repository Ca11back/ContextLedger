import type { Database } from 'bun:sqlite';
import { type ArchivedCost, safeArchivedAmount } from '../archived-cost-contracts';

export interface CostTotalsRow {
  costCount: number;
  quotaTotal: number | null;
  quotaCount: number;
  usdTotal: number | null;
  usdCount: number;
}

export function archivedCostUnit(requestCount: number, knownCount: number, total: number | null) {
  return {
    total: knownCount > 0 ? safeArchivedAmount(total) : null,
    knownCount,
    missingCount: requestCount - knownCount,
  };
}

export function archivedCostView(row: CostTotalsRow): ArchivedCost {
  return {
    requestCount: row.costCount,
    usd: archivedCostUnit(row.costCount, row.usdCount, row.usdTotal),
    quota: archivedCostUnit(row.costCount, row.quotaCount, row.quotaTotal),
  };
}

export function safeAmountSql(column: string) {
  const limit = Number.MAX_SAFE_INTEGER;
  return `CASE WHEN ${column} BETWEEN -${limit} AND ${limit} THEN ${column} END`;
}

/** Restrict aggregation to the already filtered roots or a narrower Key subtotal window. */
export function archivedCostSql(quota: string, usd: string, match = '1', window = '') {
  const sum = (column: string) => `SUM(CAST(${column} AS REAL)) FILTER (WHERE ${match})${window}`;
  const count = (column: string) => `COUNT(${column}) FILTER (WHERE ${match})${window}`;
  return `${count('*')} AS costCount,
    ${sum(quota)} AS quotaTotal, ${count(quota)} AS quotaCount,
    ${sum(usd)} AS usdTotal, ${count(usd)} AS usdCount`;
}

const conversationCostReadLimit = 2048;

/** Legacy counters include every finite charge. Recheck suspicious counters using indexed roots. */
export function readArchivedConversationCost(
  db: Database,
  conversationId: number,
  requestCount: number,
) {
  if (requestCount > conversationCostReadLimit) return null;
  const row = db
    .query<CostTotalsRow, [number, number]>(
      `WITH roots AS (
        SELECT charge_quota, charge_usd FROM requests INDEXED BY requests_conversation
        WHERE conversation_id=?1
        UNION ALL
        SELECT s.charge_quota, s.charge_usd FROM requests c INDEXED BY requests_conversation
        JOIN search_links l INDEXED BY search_links_consumer ON l.consumer_record_id=c.id
        JOIN requests s ON s.id=l.search_record_id WHERE c.conversation_id=?1
        LIMIT ?2
      )
      SELECT ${archivedCostSql(safeAmountSql('charge_quota'), safeAmountSql('charge_usd'))} FROM roots`,
    )
    .get(conversationId, conversationCostReadLimit + 1)!;
  return row.costCount === requestCount ? archivedCostView(row) : null;
}
