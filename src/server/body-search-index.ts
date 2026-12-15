import type { Database } from 'bun:sqlite';
import type { NormalizedMessage } from './normalize/types';

const maxSignatureBytes = 512;
const maxSignatureText = 32 * 1024;

export function installBodySearchSchema(db: Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS body_search_candidates (
      request_id INTEGER NOT NULL,
      side TEXT NOT NULL,
      message_index INTEGER NOT NULL,
      audit_at INTEGER NOT NULL,
      signature BLOB,
      PRIMARY KEY(request_id,side,message_index),
      FOREIGN KEY(request_id,side,message_index)
        REFERENCES interaction_messages(request_id,side,message_index) ON DELETE CASCADE
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS body_search_order
      ON body_search_candidates(audit_at DESC,request_id DESC,side DESC,message_index DESC);
  `);
}

function bodySearchLength(message: NormalizedMessage): number {
  if (message.kind === 'media') return 0;
  return (
    message.readerText.reduce((sum, text) => sum + text.length, 0) +
    Math.max(0, message.readerText.length - 1)
  );
}

export function bodySearchProjectionCost(message: NormalizedMessage): number {
  const length = bodySearchLength(message);
  return length ? 192 + signatureSize(length) : 0;
}

function signatureSize(length: number): number {
  if (length > maxSignatureText) return 0;
  if (length <= 48) return 32;
  if (length <= 256) return 128;
  return maxSignatureBytes;
}

function foldAscii(code: number): number {
  return code >= 65 && code <= 90 ? code + 32 : code;
}

export function foldSearchText(text: string): string {
  return text.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

function gramHash(a: number, b: number, c: number) {
  const folded = Math.imul(a + 1, 0x27d4eb2d) ^ Math.imul(b + 1, 0x7feb352d) ^ (c + 1);
  return Math.imul(folded ^ (folded >>> 16), 0x846ca68b) >>> 0;
}

export function searchGrams(query: string): number[] {
  const width = Math.min(query.length, 3);
  return Array.from({ length: query.length - width + 1 }, (_, index) =>
    gramHash(
      query.charCodeAt(index),
      width >= 2 ? query.charCodeAt(index + 1) : 65536,
      width === 3 ? query.charCodeAt(index + 2) : 65536,
    ),
  );
}

function gramBit(length: number, hash: number) {
  return hash & (length * 8 - 1);
}

function signature(text: string, size: number): Uint8Array {
  const result = new Uint8Array(size);
  const mark = (hash: number) => {
    const bit = gramBit(size, hash);
    const byte = bit >>> 3;
    result[byte] = result[byte]! | (1 << (bit & 7));
  };
  let a = 65536;
  let b = 65536;
  for (let index = 0; index < text.length; index++) {
    const c = foldAscii(text.charCodeAt(index));
    mark(gramHash(c, 65536, 65536));
    if (index > 0) mark(gramHash(b, c, 65536));
    if (index > 1) mark(gramHash(a, b, c));
    a = b;
    b = c;
  }
  return result;
}

export function mayContainSearchGrams(
  signature: Uint8Array | null,
  grams: readonly number[],
): boolean {
  if (!signature) return true;
  return grams.every((hash) => {
    const bit = gramBit(signature.length, hash);
    return (signature[bit >>> 3]! & (1 << (bit & 7))) !== 0;
  });
}

/** Full messages can be verified from CAS. A partial answer can later gain a replay witness. */
export function indexBodySearchCandidate(
  db: Database,
  id: number,
  message: NormalizedMessage,
  partial = false,
) {
  const length = bodySearchLength(message);
  if (!length) return;
  const size = partial ? 0 : signatureSize(length);
  db.query(`INSERT INTO body_search_candidates
    SELECT id,?,?,audit_at,? FROM requests WHERE id=?`).run(
    message.side,
    message.index,
    size ? signature(message.readerText.join('\n'), size) : null,
    id,
  );
}
