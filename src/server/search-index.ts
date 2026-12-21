import type { Database, Parameter } from './database';
import type { NormalizedRequest } from './normalize/types';
import type { SearchProjection, SearchToolEvidence } from './search-evidence';

export async function publishCharges(db: Database, id: number) {
  await db
    .query(`UPDATE conversations SET
    known_charge=CASE WHEN own_turns=unknown_charge THEN 0 ELSE known_charge END,
    charge_quota=CASE WHEN unknown_charge+search_unknown_charge=0 THEN
      (CASE WHEN own_turns=unknown_charge THEN 0 ELSE known_charge END)+search_known_charge ELSE NULL END,
    charge_usd=CASE WHEN unknown_charge_usd+search_unknown_charge_usd=0 THEN
      known_charge_usd+search_known_charge_usd ELSE NULL END,
    charge_partial=(unknown_charge+search_unknown_charge>0 OR unknown_charge_usd+search_unknown_charge_usd>0)::int
    WHERE id=?`)
    .run(id);
}

interface Key {
  session_key: string;
  output_hash: string;
}
interface Part extends Key {
  record_id: number;
  item_index: number;
  part_index: number;
  call_id: string;
}
interface Candidate extends Part {
  thread_key: string;
  kind: 'web' | 'exec';
  received_at: number;
}
interface Link {
  search_record_id: number;
  consumer_record_id: number;
  item_index: number;
  part_index: number;
  call_id: string;
}
interface Origin {
  record_id: number;
  received_at: number;
  kind: string;
}

/** All methods run synchronously inside the root write transaction. */
export class SearchIndex {
  constructor(readonly db: Database) {}

  async insert(
    id: number,
    n: NormalizedRequest,
    projection: SearchProjection | null,
    evidence: SearchToolEvidence,
    boundary: number | null,
  ) {
    const keys = new Map<string, Key>();
    const affect = (key: Key) => keys.set(`${key.session_key}:${key.output_hash}`, key);
    if (projection?.sessionKey && projection.outputHash)
      affect({ session_key: projection.sessionKey, output_hash: projection.outputHash });
    const session = n.identity?.sessionKey;
    const thread = n.identity?.threadKey;
    if (n.protocol === 'openai_responses' && session && thread) {
      const current = (await this.db
        .query<{ received_at: number }, [number]>('SELECT received_at FROM requests WHERE id=?')
        .get(id))!;
      const calls = new Set<string>();
      const novel = new Set<string>();
      const seen = new Set<string>();
      for (const origin of evidence.origins) {
        const key = JSON.stringify([origin.callId, origin.kind]);
        if (seen.has(key)) continue;
        seen.add(key);
        const earliest = await this.firstOrigin(session, thread, origin.callId, origin.kind);
        await this.db
          .query('INSERT INTO tool_call_origins VALUES(?,?,?,?,?,?) ON CONFLICT DO NOTHING')
          .run(id, session, thread, origin.callId, origin.kind, current.received_at);
        if (
          !earliest ||
          current.received_at < earliest.received_at ||
          (current.received_at === earliest.received_at && id < earliest.record_id)
        ) {
          calls.add(origin.callId);
          novel.add(origin.callId);
        }
      }
      if (boundary !== null) {
        for (const part of evidence.parts) {
          if (part.itemIndex < boundary) continue;
          await this.db
            .query('INSERT INTO tool_output_candidates VALUES(?,?,?,?,?,?,?,?)')
            .run(
              id,
              part.itemIndex,
              part.partIndex,
              part.callId,
              session,
              thread,
              part.kind,
              part.outputHash,
            );
          calls.add(part.callId);
        }
      }
      for (const call of calls) {
        const origins = (
          await Promise.all(
            ['web', 'exec', 'other'].map(async (kind) => {
              const origin = await this.firstOrigin(session, thread, call, kind);
              return origin ? [origin] : [];
            }),
          )
        ).flat();
        for (const candidate of await this.db
          .query<Candidate, Parameter[]>(
            `SELECT c.*,r.received_at FROM tool_output_candidates c JOIN requests r ON r.id=c.record_id
           WHERE c.session_key=? AND c.thread_key=? AND c.call_id=?${novel.has(call) ? '' : ' AND c.record_id=?'}`,
          )
          .all(session, thread, call, ...(novel.has(call) ? [] : [id]))) {
          const grounded = origins.filter(
            (origin) =>
              origin.received_at < candidate.received_at ||
              (origin.received_at === candidate.received_at &&
                origin.record_id <= candidate.record_id),
          );
          affect(candidate);
          if (grounded.length === 1 && grounded[0]!.kind === candidate.kind)
            await this.db
              .query('INSERT INTO tool_output_parts VALUES(?,?,?,?,?,?) ON CONFLICT DO NOTHING')
              .run(
                candidate.record_id,
                candidate.item_index,
                candidate.part_index,
                candidate.call_id,
                session,
                candidate.output_hash,
              );
          else
            await this.db
              .query(
                'DELETE FROM tool_output_parts WHERE record_id=? AND item_index=? AND part_index=?',
              )
              .run(candidate.record_id, candidate.item_index, candidate.part_index);
        }
      }
    }
    for (const key of keys.values()) await this.reconcile(key);
  }

  private async firstOrigin(session: string, thread: string, call: string, kind: string) {
    return await this.db
      .query<Origin, [string, string, string, string]>(
        `SELECT record_id,received_at,kind FROM tool_call_origins
       WHERE session_key=? AND thread_key=? AND call_id=? AND kind=?
       ORDER BY received_at,record_id LIMIT 1`,
      )
      .get(session, thread, call, kind);
  }

  private async reconcile(key: Key) {
    const searches = await this.db
      .query<{ id: number }, [string, string]>(
        `SELECT id FROM requests WHERE search_session_key=? AND search_output_hash=?
       AND search_session_key IS NOT NULL AND search_output_hash IS NOT NULL LIMIT 2`,
      )
      .all(key.session_key, key.output_hash);
    const parts = await this.db
      .query<Part, [string, string]>(
        'SELECT * FROM tool_output_parts WHERE session_key=? AND output_hash=? LIMIT 2',
      )
      .all(key.session_key, key.output_hash);
    // Include existing links even after a conflicting origin removed its proven part.
    const links = await this.db
      .query<Link, [string, string]>(
        `SELECT l.* FROM search_links l JOIN requests s ON s.id=l.search_record_id
       WHERE s.search_session_key=? AND s.search_output_hash=?
       AND s.search_session_key IS NOT NULL AND s.search_output_hash IS NOT NULL`,
      )
      .all(key.session_key, key.output_hash);
    const search = searches.length === 1 ? searches[0] : null;
    const part = parts.length === 1 ? parts[0] : null;
    for (const link of links) {
      if (
        search &&
        part &&
        link.search_record_id === search.id &&
        link.consumer_record_id === part.record_id &&
        link.item_index === part.item_index &&
        link.part_index === part.part_index
      )
        return;
      await this.unlink(link);
    }
    if (!search || !part) return;
    await this.db
      .query('INSERT INTO search_links VALUES(?,?,?,?,?)')
      .run(search.id, part.record_id, part.item_index, part.part_index, part.call_id);
    await this.charge(search.id, part.record_id, 1);
  }

  private async charge(searchId: number, consumerId: number, direction: 1 | -1) {
    const row = await this.db
      .query<
        { conversation_id: number | null; charge_quota: number | null; charge_usd: number | null },
        [number, number]
      >(
        'SELECT c.conversation_id,s.charge_quota,s.charge_usd FROM requests c JOIN requests s ON s.id=? WHERE c.id=?',
      )
      .get(searchId, consumerId);
    if (row?.conversation_id === null || !row) return;
    const quotaUnknown = row.charge_quota === null ? direction : 0;
    const usdUnknown = row.charge_usd === null ? direction : 0;
    await this.db
      .query(`UPDATE conversations SET search_count=search_count+?,
      search_known_charge=CASE WHEN search_count+?=search_unknown_charge+? THEN 0 ELSE search_known_charge+? END,
      search_unknown_charge=search_unknown_charge+?,
      search_known_charge_usd=CASE WHEN search_count+?=search_unknown_charge_usd+? THEN 0 ELSE search_known_charge_usd+? END,
      search_unknown_charge_usd=search_unknown_charge_usd+? WHERE id=?`)
      .run(
        direction,
        direction,
        quotaUnknown,
        direction * (row.charge_quota ?? 0),
        quotaUnknown,
        direction,
        usdUnknown,
        direction * (row.charge_usd ?? 0),
        usdUnknown,
        row.conversation_id,
      );
    await publishCharges(this.db, row.conversation_id);
  }

  private async unlink(link: Link) {
    await this.charge(link.search_record_id, link.consumer_record_id, -1);
    await this.db
      .query('DELETE FROM search_links WHERE search_record_id=?')
      .run(link.search_record_id);
  }

  /** Deletion only removes edges; reduced ambiguity must never resurrect one. */
  async remove(id: number) {
    for (const link of await this.db
      .query<Link, [number]>('SELECT * FROM search_links WHERE search_record_id=?')
      .all(id))
      await this.unlink(link);
    for (const link of await this.db
      .query<Link, [number]>('SELECT * FROM search_links WHERE consumer_record_id=?')
      .all(id))
      await this.unlink(link);
    for (const table of ['tool_output_parts', 'tool_output_candidates', 'tool_call_origins'])
      await this.db.query(`DELETE FROM ${table} WHERE record_id=?`).run(id);
  }
}
