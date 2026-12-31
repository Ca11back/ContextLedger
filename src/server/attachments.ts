import type { Attachment, AttachmentList } from '../attachment-contracts';
import { type Envelope, object } from '../contracts';
import { packFile, unpackFile } from './attachment-codec';
import { downloadImage, fileLimit } from './attachment-download';
import {
  type Candidate,
  inputAttachments,
  outputAttachments,
  uuid,
  validBatch,
} from './attachment-sources';
import { hash } from './codec';
import type { Database } from './database';
import { LedgerError } from './errors';
import { projectionJson } from './pg-text';
import type { Ledger } from './storage';

export const attachmentContentType = 'application/vnd.contextledger.attachments+json';
export const attachmentMaxBody = 23 * 1024 * 1024;
const maxPixels = 12_000_000;
const lifetime = 3600_000;
type Prepared = { meta: Attachment; payload?: Uint8Array };
function decode(raw: string, input: boolean) {
  const comma = input ? raw.indexOf(',') : -1;
  if (input && (comma < 0 || comma > 255 || !raw.slice(0, comma).endsWith(';base64'))) return;
  const data = raw.slice(comma + 1);
  if (!data || data.length > Math.ceil(fileLimit / 3) * 4 || /[^a-zA-Z0-9+/=]/.test(data)) return;
  const bytes = Buffer.from(data, 'base64');
  if (
    !bytes.length ||
    bytes.length > fileLimit ||
    bytes.toString('base64').replace(/=+$/, '') !== data.replace(/=+$/, '')
  )
    return;
  return bytes;
}
async function prepare(
  item: Candidate,
  ordinal: number,
  quality: number,
  hosts: string[],
  signal: AbortSignal,
  budget: { remaining: number },
): Promise<Prepared> {
  const { data, url, ...fields } = item;
  const meta: Attachment = { ...fields, ordinal };
  if (meta.reason) return { meta };
  try {
    const bytes = url
      ? await downloadImage(url, hosts, signal, undefined, undefined, budget)
      : decode(data ?? '', meta.direction === 'input');
    if (!bytes) return { meta: { ...meta, reason: url ? 'untrusted' : 'invalid' } };
    if (url) meta.downloadedAt = Date.now();
    const originalHash = hash(bytes);
    let payload: Uint8Array = bytes;
    meta.size = bytes.length;
    if (meta.mime.startsWith('image/') || meta.direction === 'output') {
      try {
        const image = new Bun.Image(bytes, { maxPixels });
        const { format, width, height } = await image.metadata();
        if (['png', 'jpeg', 'webp', 'gif'].includes(format) && width * height <= maxPixels) {
          meta.preview = 'image/' + format;
          meta.mime = meta.preview;
          const animated =
            format === 'gif' ||
            (format === 'png' && bytes.includes('acTL')) ||
            (format === 'webp' && bytes.includes('ANIM'));
          if (quality && !animated) {
            const encoded = await image.webp({ quality }).bytes();
            if (encoded.length < bytes.length) {
              payload = encoded;
              meta.preview = 'image/webp';
            }
          }
        }
      } catch {
        /* unrecognized inputs remain download-only */
      }
      if (!meta.preview && meta.direction === 'output')
        return { meta: { ...meta, reason: 'invalid' } };
    }
    meta.originalHash = originalHash;
    meta.storedHash = payload === bytes ? originalHash : hash(payload);
    if (!meta.preview && !meta.mime.toLowerCase().startsWith('image/'))
      payload = await packFile(payload);
    meta.storedBytes = payload.length;
    return { meta, payload };
  } catch {
    return { meta: { ...meta, reason: 'failed' } };
  }
}
export class AttachmentArchive {
  private incoming = 0;
  private draining?: Promise<void>;
  private again = false;
  private closed = false;
  constructor(private store: Ledger) {}
  async receive(read: () => Promise<Uint8Array>) {
    if (this.incoming >= 2) throw new LedgerError(503, 'ingestion_busy');
    this.incoming++;
    try {
      const bytes = await read();
      if (bytes.length > attachmentMaxBody) throw new LedgerError(413, 'body_too_large');
      let batch: ReturnType<typeof validBatch>;
      try {
        batch = validBatch(bytes, this.store.config.source);
      } catch {
        throw new LedgerError(400, 'invalid_attachments');
      }
      const db = this.store.db;
      await db
        .stageAttachments(async () => {
          const { n, bytes: pendingBytes } = (await db
            .query<{ n: number; bytes: number }>(
              'SELECT count(*) n,coalesce(sum(octet_length(payload)),0) bytes FROM attachment_inbox',
            )
            .get())!;
          const maxBytes = Math.min(64 * 1024 * 1024, this.store.config.maxStorageBytes / 4);
          const full = n >= 128;
          if (full || pendingBytes + bytes.length > maxBytes)
            throw new LedgerError(507, 'storage_pressure', {
              reason: full ? 'attachment_inbox_batches' : 'attachment_inbox_bytes',
              pendingBatches: n,
              pendingBytes,
            });
          const result = await db
            .query('INSERT INTO attachment_inbox VALUES(?,?,?) ON CONFLICT DO NOTHING')
            .run(String(batch.id), Date.now() + lifetime, bytes);
          if (!result.changes) throw new LedgerError(409, 'upload_id_conflict');
        })
        .catch((error) => {
          if (error instanceof LedgerError) throw error;
          throw new LedgerError(503, 'ingestion_busy');
        });
    } finally {
      this.incoming--;
    }
  }

  shouldEnqueue(env: Envelope) {
    try {
      const plan = object(env.capture?.attachments);
      if (plan.images !== true && plan.files !== true) return false;
      if (
        !plan.batch &&
        !env.report.task &&
        !['openai_image', 'openai_responses', 'gemini'].includes(
          String(env.context.entry ?? env.context.format),
        )
      )
        return false;
      return !!plan.batch || outputAttachments(env).length > 0;
    } catch {
      console.warn(JSON.stringify({ event: 'attachment_scan_failed' }));
      return false;
    }
  }
  async enqueue(id: number) {
    await this.store.db.query('UPDATE requests SET media=1 WHERE id=? AND media=0').run(id);
    await this.store.db.query('INSERT INTO attachment_jobs VALUES(?)').run(id);
  }
  // Wake after commit. An interrupted worker restarts from the database on startup.
  wake() {
    if (this.closed) return;
    this.again = true;
    this.draining ??= this.drain()
      .catch(() => {
        console.warn(JSON.stringify({ event: 'attachment_processing_failed' }));
      })
      .finally(() => {
        this.draining = undefined;
        if (this.again) this.wake();
      });
  }
  async idle() {
    while (this.draining !== undefined) await this.draining;
  }
  async close() {
    this.closed = true;
    await this.idle();
  }
  private async drain() {
    const db = this.store.db;
    while (!this.closed) {
      this.again = false;
      const job = await db
        .query<{ request_id: number }>(
          'SELECT request_id FROM attachment_jobs ORDER BY request_id LIMIT 1',
        )
        .get();
      if (!job) return;
      const id = job.request_id;
      try {
        const env: Envelope = JSON.parse(Buffer.from(await this.store.restore(id)).toString());
        const plan = object(env.capture?.attachments);
        const key = typeof plan.batch === 'string' && uuid.test(plan.batch) ? plan.batch : null;
        const inbox = key
          ? await db
              .query<{ payload: Uint8Array }>(
                'SELECT payload FROM attachment_inbox WHERE batch=? AND expires_at>?',
              )
              .get(key, Date.now())
          : null;
        const input = inputAttachments(
          env,
          inbox ? validBatch(inbox.payload, env.source) : undefined,
        );
        const matched = !!inbox && input[0]?.reason !== 'unmatched';
        const output = outputAttachments(env);
        const quality =
          Number.isInteger(plan.quality) && Number(plan.quality) >= 0 && Number(plan.quality) <= 100
            ? Number(plan.quality)
            : 60;
        const prepared: Prepared[] = [];
        const signal = AbortSignal.timeout(12000);
        let downloads = 0;
        const budget = { remaining: 2 * fileLimit };
        for (const candidate of [...output, ...input]) {
          if (candidate.url && (++downloads > 8 || budget.remaining <= 0))
            candidate.reason = 'budget';
          const item = await prepare(
            candidate,
            prepared.length,
            quality,
            this.store.config.artifactHosts ?? [],
            signal,
            budget,
          );
          prepared.push(item);
        }
        await db.transaction(async () => {
          if (!(await db.query('DELETE FROM attachment_jobs WHERE request_id=?').run(id)).changes)
            return;
          if (
            matched &&
            !(await db.query('DELETE FROM attachment_inbox WHERE batch=?').run(key)).changes
          )
            throw new LedgerError(409, 'attachment_expired');
          await this.save(id, prepared);
        });
        if (prepared.length) await this.store.maintain();
      } catch {
        console.warn(JSON.stringify({ event: 'attachment_job_failed', record: id }));
        await db.transaction(async () => {
          if ((await db.query('DELETE FROM attachment_jobs WHERE request_id=?').run(id)).changes)
            await this.save(id, [
              {
                meta: {
                  ordinal: 0,
                  origin: 'reference',
                  direction: 'input',
                  name: '',
                  mime: '',
                  reason: 'failed',
                },
              },
            ]);
        });
      }
    }
  }
  private async save(id: number, items: Prepared[]) {
    const db = this.store.db;
    const limit = this.store.config.maxStorageBytes;
    let available = limit - (await this.store.storageSummary()).allocated;
    for (const { meta, payload } of items) {
      const known = payload
        ? await db
            .query<{ bytes: number }>(
              'SELECT octet_length(payload) AS bytes FROM attachment_blobs WHERE original_hash=? AND stored_hash=?',
            )
            .get(meta.originalHash!, meta.storedHash!)
        : null;
      if (known) meta.storedBytes = known.bytes;
      const overhead = 256 + Buffer.byteLength(projectionJson(meta));
      if (available < overhead) break;
      if (payload) {
        const { originalHash, storedHash } = meta;
        if (!known && available < overhead + 256 + payload.length) {
          delete meta.originalHash;
          delete meta.storedHash;
          delete meta.storedBytes;
          delete meta.preview;
          meta.reason = 'quota';
        } else if (!known) {
          await db
            .query('INSERT INTO attachment_blobs VALUES(?,?,?)')
            .run(originalHash!, storedHash!, payload);
          available -= 256 + payload.length;
        }
      }
      await db
        .query('INSERT INTO request_attachments VALUES(?,?,?,?,?)')
        .run(
          id,
          meta.ordinal,
          projectionJson(meta),
          meta.originalHash ?? null,
          meta.storedHash ?? null,
        );
      available -= overhead;
    }
  }
}

export async function listAttachments(db: Database, id: number): Promise<AttachmentList> {
  const pending = !!(await db.query('SELECT 1 FROM attachment_jobs WHERE request_id=?').get(id));
  const rows = await db
    .query<{ metadata: string }>(
      'SELECT metadata FROM request_attachments WHERE request_id=? ORDER BY ordinal',
    )
    .all(id);
  return { pending, items: rows.map((r) => JSON.parse(r.metadata)) };
}
export async function serveAttachment(
  db: Database,
  id: number,
  ordinal: number,
  preview: boolean | 'thumb',
) {
  const row = await db
    .query<{
      metadata: string;
      payload: Uint8Array;
      stored_hash: string;
    }>(`SELECT metadata,payload,stored_hash FROM request_attachments
    JOIN attachment_blobs USING(original_hash,stored_hash) WHERE request_id=? AND ordinal=?`)
    .get(id, ordinal);
  if (!row) throw new LedgerError(404, 'attachment_not_found');
  const meta: Attachment = JSON.parse(row.metadata);
  const payload = await unpackFile(row.payload, row.stored_hash);
  const mime = meta.preview;
  if (preview && (!mime || !/^image\/(jpeg|png|webp|gif)$/.test(mime)))
    throw new LedgerError(404, 'no_preview');
  if (preview === 'thumb') {
    try {
      const thumb = await new Bun.Image(payload, { maxPixels })
        .resize(320, 320, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 78 })
        .bytes();
      return new Response(Buffer.from(thumb), {
        headers: {
          'Content-Type': 'image/webp',
          'Cross-Origin-Resource-Policy': 'same-origin',
          'Content-Security-Policy': "default-src 'none'; sandbox",
        },
      });
    } catch {
      throw new LedgerError(422, 'no_preview');
    }
  }
  const name = (meta.name || 'attachment-' + id + '-' + ordinal)
    .replace(/[/\\\p{Cc}]/gu, '_')
    .toWellFormed();
  const filename = mime ? name.replace(/\.[^.]+$/, '') + '.' + mime.slice(6) : name;
  return new Response(Buffer.from(payload), {
    headers: {
      'Content-Type': preview ? mime! : 'application/octet-stream',
      'Content-Disposition': preview
        ? 'inline'
        : "attachment; filename*=UTF-8''" + encodeURIComponent(filename).replaceAll("'", '%27'),
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cross-Origin-Resource-Policy': 'same-origin',
    },
  });
}
