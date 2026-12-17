import type { ModelUsagePage } from '../conversation-contracts';
import { safeTokenSql } from './activity-time';
import {
  archivedCostSql,
  archivedCostView,
  type CostTotalsRow,
  safeAmountSql,
} from './archived-cost';
import { LedgerError } from './errors';
import { bad, decode, integer, page } from './read-api';
import type { Ledger } from './storage';

interface ModelUsageDb extends CostTotalsRow {
  model: string;
  inputTotalTokens: number | null;
  outputTokens: number | null;
}

function tokenTotal(column: string) {
  const known = safeTokenSql(column);
  // TOTAL avoids integer overflow; the projection checks the sum's safe range.
  return `CASE WHEN COUNT(${known})=COUNT(*) THEN TOTAL(${column}) END`;
}

function safeTokenTotal(total: number | null) {
  return Number.isSafeInteger(total) ? total : null;
}

export function modelUsage(
  store: Ledger,
  conversationId: number,
  params: URLSearchParams,
): ModelUsagePage {
  const seen = new Set<string>();
  for (const key of params.keys()) {
    if ((key !== 'limit' && key !== 'cursor') || seen.has(key)) bad();
    seen.add(key);
  }
  const limit = integer(params.get('limit'), 30, 1, 50);
  if (!store.db.query('SELECT 1 FROM conversations WHERE id=?').get(conversationId))
    throw new LedgerError(404, 'conversation_not_found');

  const scope = `model-usage:${conversationId}`;
  const cursor = params.get('cursor');
  // A count or a representative request ID can change while the dialog is open.
  // Seek by the model name itself, even if the previous row has since been evicted.
  let after: string | null = null;
  if (cursor !== null) {
    const position = decode<unknown>(store, cursor, scope);
    if (typeof position !== 'string') bad('invalid_cursor');
    after = Buffer.from(position, 'base64url').toString('utf8');
  }

  const rows = store.db
    .query<ModelUsageDb, [number, string | null, number]>(
      `SELECT model,
          ${tokenTotal('input_total_tokens')} AS inputTotalTokens,
          ${tokenTotal('output_tokens')} AS outputTokens,
          ${archivedCostSql(safeAmountSql('charge_quota'), safeAmountSql('charge_usd'))}
        FROM requests INDEXED BY requests_conversation
        WHERE conversation_id=?1 AND (?2 IS NULL OR model>?2)
        GROUP BY model ORDER BY model LIMIT ?3`,
    )
    .all(conversationId, after, limit + 1);
  const result = page(
    store,
    rows,
    limit,
    scope,
    (row) => ({
      model: row.model,
      inputTotalTokens: safeTokenTotal(row.inputTotalTokens),
      outputTokens: safeTokenTotal(row.outputTokens),
      archivedCost: archivedCostView(row),
    }),
    // Keep opaque positions bounded even when a model name requires extensive JSON escaping.
    (row) => Buffer.from(row.model).toString('base64url'),
  );

  const searches = store.db
    .query<CostTotalsRow, [number]>(
      `SELECT ${archivedCostSql(safeAmountSql('search.charge_quota'), safeAmountSql('search.charge_usd'))}
      FROM requests consumer INDEXED BY requests_conversation
      JOIN search_links link INDEXED BY search_links_consumer ON link.consumer_record_id=consumer.id
      JOIN requests search ON search.id=link.search_record_id
      WHERE consumer.conversation_id=?`,
    )
    .get(conversationId)!;
  return { ...result, searches: searches.costCount ? archivedCostView(searches) : null };
}
