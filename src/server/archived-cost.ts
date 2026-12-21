import { type ArchivedCost, safeArchivedAmount } from '../archived-cost-contracts';
import type { Database } from './database';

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
export function archivedCostSql(quota: string, usd: string, match = 'TRUE', window = '') {
  const sum = (column: string) =>
    `CAST(SUM(${column}) FILTER (WHERE ${match})${window} AS DOUBLE PRECISION)`;
  const count = (column: string) => `COUNT(${column}) FILTER (WHERE ${match})${window}`;
  return `${count('*')} AS "costCount",
    ${sum(quota)} AS "quotaTotal", ${count(quota)} AS "quotaCount",
    ${sum(usd)} AS "usdTotal", ${count(usd)} AS "usdCount"`;
}

const conversationCostReadLimit = 2048;

/** Legacy counters include every finite charge. Recheck suspicious counters using indexed roots. */
export async function readArchivedConversationCosts(db: Database, counts: Map<number, number>) {
  const verified = new Map<number, ArchivedCost>();
  const ids = Array.from(counts)
    .filter(([, count]) => count <= conversationCostReadLimit)
    .map(([id]) => id);
  if (!ids.length) return verified;
  const rows = await db
    .query<CostTotalsRow & { id: number }>(`
      SELECT c.id,${archivedCostSql(safeAmountSql('r.charge_quota'), safeAmountSql('r.charge_usd'))}
      FROM conversations c CROSS JOIN LATERAL (
        SELECT charge_quota,charge_usd FROM requests WHERE conversation_id=c.id
        UNION ALL
        SELECT s.charge_quota,s.charge_usd FROM requests consumer
        JOIN search_links l ON l.consumer_record_id=consumer.id
        JOIN requests s ON s.id=l.search_record_id WHERE consumer.conversation_id=c.id
        LIMIT ?
      ) r WHERE c.id IN (${ids.map(() => '?').join(',')}) GROUP BY c.id`)
    .all(conversationCostReadLimit + 1, ...ids);
  for (const row of rows) {
    if (row.costCount === counts.get(row.id)) verified.set(row.id, archivedCostView(row));
  }
  return verified;
}
