import { createHmac, timingSafeEqual } from 'node:crypto';
import { API_RESPONSE_MAX_BYTES } from '../conversation-contracts';
import { LedgerError } from './errors';
import type { Ledger } from './storage';

export const CONTENT_BUDGET = API_RESPONSE_MAX_BYTES - 2048;
export const MAX_DOCUMENT_BYTES = 32 * 1024 * 1024;
export type TextPosition = [
  recordId: number,
  side: 'input' | 'output',
  messageIndex: number,
  partIndex: number,
  offset: number,
  view?: 'interaction' | 'input-context',
  viewEvidence?: string | number,
];

export function inputContextId(recordId: number, messageIndex: number, partIndex: number) {
  return `${recordId}:input:${messageIndex}:context:${partIndex}`;
}

export function bad(code = 'invalid_filter'): never {
  throw new LedgerError(400, code);
}
export function integer(
  value: string | null,
  fallback: number,
  min = 0,
  max = Number.MAX_SAFE_INTEGER,
) {
  if (value === null) return fallback;
  if (!/^(0|[1-9]\d*)$/.test(value) || value.length > 16) bad();
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result < min || result > max) bad();
  return result;
}
export function bytes(value: unknown) {
  return Buffer.byteLength(JSON.stringify(value));
}
export function boundedJson(value: unknown) {
  if (bytes(value) > API_RESPONSE_MAX_BYTES) throw new LedgerError(413, 'response_too_large');
  return value;
}

// Authenticated opaque tokens contain only positions and scope, never evidence. Their signature
// survives process restarts and makes changing a record, conversation or UTF-16 offset invalid.
function signature(store: Ledger, body: string) {
  return createHmac('sha256', store.config.adminPassword)
    .update(`cl-page-v1:${body}`)
    .digest('base64url');
}
export function encode(store: Ledger, scope: string, position: unknown): string {
  const body = Buffer.from(JSON.stringify([scope, position])).toString('base64url');
  return `${body}.${signature(store, body)}`;
}
export function decode<T>(store: Ledger, token: string, scope: string): T {
  if (token.length > 2048 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)) bad('invalid_cursor');
  const [body, mac] = token.split('.') as [string, string];
  const expected = Buffer.from(signature(store, body));
  const actual = Buffer.from(mac);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
    bad('invalid_cursor');
  let result: unknown;
  try {
    result = JSON.parse(Buffer.from(body, 'base64url').toString());
  } catch {
    bad('invalid_cursor');
  }
  if (!Array.isArray(result) || result.length !== 2 || result[0] !== scope) bad('invalid_cursor');
  return result[1] as T;
}
export function numbers(value: unknown, count: number): asserts value is number[] {
  if (
    !Array.isArray(value) ||
    value.length !== count ||
    value.some((n) => !Number.isSafeInteger(n) || n < 0)
  )
    bad('invalid_cursor');
}

export async function page<T, R>(
  store: Ledger,
  rows: T[],
  limit: number,
  scope: string,
  project: (item: T) => R | Promise<R>,
  position: (item: T) => unknown,
) {
  const accepted: R[] = [];
  let cursor: string | null = null;
  for (const row of rows.slice(0, limit)) {
    const next = await project(row);
    accepted.push(next);
    if (bytes(accepted) > CONTENT_BUDGET) {
      accepted.pop();
      break;
    }
    cursor = encode(store, scope, position(row));
  }
  if (!accepted.length && rows.length) throw new LedgerError(413, 'response_too_large');
  if (accepted.length === rows.length) cursor = null;
  return { rows: accepted, cursor };
}
