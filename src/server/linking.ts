import { object } from '../contracts';
import type { Database, Parameter } from './database';
import type { AnnouncedOutputItem, NormalizedRequest } from './normalize/types';
import type { SearchProjection, SearchToolEvidence } from './search-evidence';
import { publishCharges, SearchIndex } from './search-index';
import { type Statistics, statisticColumns, statistics } from './statistics';
export const SCHEMA_VERSION = 3;
interface Parent {
  id: number;
  source: string;
  user_id: string | null;
  token_id: string | null;
  protocol: string;
  completeness: string;
  evidence_chain: string | null;
  evidence_count: number;
  input_count: number;
  input_chain: string | null;
  announced_output: string;
  announcements_valid: number;
  response_id: string | null;
  conversation_id: number;
  turn_index: number;
  thread_key: string | null;
}
interface Retry {
  id: number;
  conversation_id: number;
  turn_index: number;
  parent_id: number | null;
  retry_input_chain: string;
  previous_response_id: string | null;
  thread_key: string | null;
  turn_key: string | null;
  request_kind: NormalizedRequest['requestKind'];
}
interface Thread {
  thread_key: string;
  session_key: string | null;
  primary_conversation_id: number;
  primary_next_turn: number;
  parent_thread_key: string | null;
  subagent_of: number | null;
  conflict: number;
}
interface Conversation {
  id: number;
  next_turn: number;
  inherited_turns: number;
  forked_from_conversation: number | null;
  thread_key: string | null;
}
export interface IndexMeta {
  source: string;
  received_at: number;
  model: string;
  rawUsage: unknown;
  rawCost: unknown;
  searchProjection?: SearchProjection | null;
  searchEvidence?: SearchToolEvidence;
}
export interface PreparedIndex {
  normalized: NormalizedRequest;
  parent: Parent | null;
  retry: Retry | null;
  continuationEligible: boolean;
  parentCoverage: number;
  announcedJson: string;
  announcementsValid: boolean;
  title: string;
  inputTokens: number | null;
  outputTokens: number | null;
  charge: number | null;
  statistics: Statistics;
}
const parentColumns =
  'id,source,user_id,token_id,protocol,completeness,evidence_chain,evidence_count,input_count,input_chain,announced_output,announcements_valid,response_id,conversation_id,turn_index,thread_key';
const numeric = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? v : null;
const announcementLimit = 65_536;
/** Shared by live insertion and verified historical normalization. */
export function projectContinuationEvidence(n: NormalizedRequest) {
  const announcedJson = n.announcementsValid ? JSON.stringify(n.announcedOutput) : '[]';
  const announcementsValid =
    n.announcementsValid &&
    n.inputEligible &&
    n.inputCount > 0 &&
    n.announcedOutput.length > 0 &&
    n.announcedOutput.length <= 256 &&
    Buffer.byteLength(announcedJson) <= announcementLimit;
  return {
    announcedJson: announcementsValid ? announcedJson : '[]',
    announcementsValid,
    continuationEligible: n.previousResponseId
      ? n.requestKind !== 'compaction' &&
        n.completeness !== 'error' &&
        n.output.some(
          (m) =>
            m.completed &&
            m.evidence &&
            m.prefixKnown !== false &&
            (m.kind === 'assistant' || m.kind === 'tool_call') &&
            m.parts.some((p) => p.text.length > 0),
        )
      : n.evidenceChain !== null,
  };
}
function announcementsMatch(parent: Parent, child: NormalizedRequest): number | null {
  if (
    parent.completeness !== 'partial' ||
    parent.announcements_valid !== 1 ||
    !parent.input_chain ||
    child.inputPrefixes[parent.input_count - 1] !== parent.input_chain ||
    Buffer.byteLength(parent.announced_output) > announcementLimit
  )
    return null;
  let announced: AnnouncedOutputItem[];
  try {
    const parsed: unknown = JSON.parse(parent.announced_output);
    if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > 256) return null;
    announced = parsed as AnnouncedOutputItem[];
    const ids = new Set<string>();
    for (let i = 0; i < announced.length; i++) {
      const a = announced[i];
      if (
        !a ||
        a.index !== i ||
        typeof a.type !== 'string' ||
        !a.type ||
        typeof a.idHash !== 'string' ||
        !/^[a-f0-9]{64}$/.test(a.idHash) ||
        ids.has(a.idHash) ||
        (a.completedHash !== undefined &&
          (typeof a.completedHash !== 'string' || !/^[a-f0-9]{64}$/.test(a.completedHash)))
      )
        return null;
      ids.add(a.idHash);
    }
  } catch {
    return null;
  }
  if (child.input.length < parent.input_count + announced.length) return null;
  for (const a of announced) {
    const item = child.input[parent.input_count + a.index];
    if (
      !item ||
      item.itemIdHash !== a.idHash ||
      item.wireItemType !== a.type ||
      (a.completedHash !== undefined && item.itemHash !== a.completedHash)
    )
      return null;
  }
  return parent.input_count + announced.length;
}
/** Only hashes and bounded summaries are stored; normalized text remains ephemeral. */
export class ConversationIndex {
  constructor(readonly db: Database) {}
  async prepare(normalized: NormalizedRequest, meta: IndexMeta): Promise<PreparedIndex> {
    const n = normalized;
    let parent: Parent | null = null;
    let parentCoverage = 0;
    const projected = projectContinuationEvidence(n);
    if (n.chat && n.domain && n.requestKind !== 'prewarm') {
      const domain = [meta.source, n.userId, n.tokenId, n.protocol];
      const scope = n.identity ? ' AND thread_key=?' : '';
      const args = n.identity ? [...domain, n.identity.threadKey] : domain;
      if (n.previousResponseId) {
        const rows = await this.db
          .query<Parent, Parameter[]>(
            `SELECT ${parentColumns} FROM requests WHERE source=? AND user_id=? AND token_id=? AND protocol=?${scope} AND response_id=? AND request_kind!='prewarm' AND completeness!='error' LIMIT 2`,
          )
          .all(...args, n.previousResponseId);
        if (rows.length === 1) parent = rows[0]!;
      } else {
        const hashes = n.inputPrefixes.slice(-4096);
        let best = 0;
        const bestIds = new Set<number>();
        const consider = (row: Parent, coverage: number, displayCoverage: number) => {
          if (coverage > best) {
            best = coverage;
            parent = row;
            parentCoverage = displayCoverage;
            bestIds.clear();
            bestIds.add(row.id);
          } else if (coverage === best && bestIds.size < 2) bestIds.add(row.id);
        };
        for (let i = 0; i < hashes.length; i += 500) {
          const batch = hashes.slice(i, i + 500);
          for (const row of await this.db
            .query<Parent, Parameter[]>(
              `SELECT ${parentColumns} FROM requests WHERE source=? AND user_id=? AND token_id=? AND protocol=?${scope} AND request_kind!='prewarm' AND completeness!='error' AND evidence_chain IN (${batch.map(() => '?').join(',')})`,
            )
            .all(...args, ...batch))
            consider(row, row.evidence_count, row.evidence_count);
          if (n.identity) {
            for (const row of await this.db
              .query<Parent, Parameter[]>(
                `SELECT ${parentColumns} FROM requests WHERE source=? AND user_id=? AND token_id=? AND protocol=? AND thread_key=? AND request_kind!='prewarm' AND completeness='partial' AND announcements_valid=1 AND input_chain IN (${batch.map(() => '?').join(',')})`,
              )
              .all(...args, ...batch)) {
              const coverage = announcementsMatch(row, n);
              if (coverage !== null) consider(row, coverage, row.input_count);
            }
          }
        }
        if (bestIds.size !== 1) {
          parent = null;
          parentCoverage = 0;
        }
      }
    }
    let retry: Retry | null = null;
    // Unanchored undeclared roots must never merge solely on a common prompt.
    if (
      n.chat &&
      n.domain &&
      n.requestKind !== 'prewarm' &&
      (parent || n.identity || n.previousResponseId)
    ) {
      const args: Parameter[] = [
        meta.source,
        n.userId,
        n.tokenId,
        n.protocol,
        n.retryInputChain,
        n.requestKind,
      ];
      const match = (column: string, value: string | number | null) => {
        if (value === null) return column + ' IS NULL';
        args.push(value);
        return column + '=?';
      };
      retry = await this.db
        .query<Retry>(`SELECT id,conversation_id,turn_index,parent_id,retry_input_chain,previous_response_id,thread_key,turn_key,request_kind FROM requests
        WHERE source=? AND user_id=? AND token_id=? AND protocol=? AND retry_input_chain=? AND request_kind=?
        AND ${match('parent_id', parent?.id ?? null)} AND ${match('thread_key', n.identity?.threadKey ?? null)}
        AND ${match('previous_response_id', n.previousResponseId)} AND ${match('turn_key', n.identity?.turnKey ?? null)}
        AND conversation_id IS NOT NULL ORDER BY received_at DESC,id DESC LIMIT 1`)
        .get(...args);
    }
    const start = n.previousResponseId ? 0 : parent ? parentCoverage : n.leadingHistoryCount;
    const title = n.input.slice(start).find((m) => m.userText)?.userText || n.lastUserText;
    const usage = object(meta.rawUsage),
      cost = object(meta.rawCost);
    return {
      normalized: n,
      parent,
      retry,
      parentCoverage,
      ...projected,
      title: n.requestKind === 'compaction' ? '' : title.slice(0, 120),
      inputTokens: numeric(usage.promptTokens),
      outputTokens: numeric(usage.completionTokens),
      charge: numeric(cost.quota),
      statistics: statistics(n.gatewayFormat, usage, cost),
    };
  }
  /** Call synchronously in the root transaction immediately after prepare, with no await. */
  async insert(id: number, meta: IndexMeta, prepared: PreparedIndex) {
    const { normalized: n } = prepared;
    let parent = prepared.parent;
    if (parent) {
      const live = await this.db
        .query<Parent, [number]>(`SELECT ${parentColumns} FROM requests WHERE id=?`)
        .get(parent.id);
      if (
        !live ||
        live.source !== meta.source ||
        live.user_id !== n.userId ||
        live.token_id !== n.tokenId ||
        live.protocol !== n.protocol ||
        live.completeness !== parent.completeness ||
        live.completeness === 'error' ||
        live.evidence_chain !== parent.evidence_chain ||
        live.evidence_count !== parent.evidence_count ||
        live.input_count !== parent.input_count ||
        live.input_chain !== parent.input_chain ||
        live.announced_output !== parent.announced_output ||
        live.announcements_valid !== parent.announcements_valid ||
        live.response_id !== parent.response_id ||
        (n.identity && live.thread_key !== n.identity.threadKey)
      )
        parent = null;
      else parent = live;
    }
    let retry = prepared.retry;
    if (retry) {
      const live = await this.db
        .query<
          Retry & {
            source: string;
            user_id: string | null;
            token_id: string | null;
            protocol: string;
          },
          [number]
        >(
          'SELECT id,source,user_id,token_id,protocol,conversation_id,turn_index,parent_id,retry_input_chain,previous_response_id,thread_key,turn_key,request_kind FROM requests WHERE id=?',
        )
        .get(retry.id);
      if (
        !live ||
        live.source !== meta.source ||
        live.user_id !== n.userId ||
        live.token_id !== n.tokenId ||
        live.protocol !== n.protocol ||
        live.parent_id !== (parent?.id ?? null) ||
        live.thread_key !== (n.identity?.threadKey ?? null) ||
        live.retry_input_chain !== n.retryInputChain ||
        live.previous_response_id !== n.previousResponseId ||
        live.turn_key !== (n.identity?.turnKey ?? null) ||
        live.request_kind !== n.requestKind ||
        (!parent && !n.identity && !n.previousResponseId)
      )
        retry = null;
      else retry = live;
    }
    let conversation: Conversation | null = null;
    let reset: string | null = null;
    let thread = n.identity
      ? await this.db
          .query<Thread, [string]>('SELECT * FROM threads WHERE thread_key=?')
          .get(n.identity.threadKey)
      : null;
    if (n.chat && n.requestKind !== 'prewarm') {
      const explicitTurn = Boolean(n.identity?.turnKey);
      if (explicitTurn && thread) {
        conversation = await this.db
          .query<Conversation, [number]>('SELECT * FROM conversations WHERE id=?')
          .get(thread.primary_conversation_id);
        if (retry?.conversation_id !== conversation?.id) retry = null;
      } else if (retry && !explicitTurn) {
        conversation = await this.db
          .query<Conversation, [number]>('SELECT * FROM conversations WHERE id=?')
          .get(retry.conversation_id);
        if (!conversation) retry = null;
      }
      if (!conversation && parent && !explicitTurn) {
        const branching = !!(await this.db
          .query('SELECT 1 FROM requests WHERE parent_id=? AND continuation_eligible=1 LIMIT 1')
          .get(parent.id));
        if (!branching)
          conversation = await this.db
            .query<Conversation, [number]>('SELECT * FROM conversations WHERE id=?')
            .get(parent.conversation_id);
        if (!conversation) conversation = await this.createConversation(meta, prepared, parent);
      } else if (!conversation && thread) {
        conversation = await this.db
          .query<Conversation, [number]>('SELECT * FROM conversations WHERE id=?')
          .get(thread.primary_conversation_id);
      }
      if (thread && !parent && !retry) {
        const previous = conversation
          ? await this.db
              .query<{ window_key: string | null }, [number]>(
                'SELECT window_key FROM requests WHERE conversation_id=? ORDER BY turn_index DESC LIMIT 1',
              )
              .get(conversation.id)
          : null;
        reset =
          previous && previous.window_key !== n.identity?.windowKey
            ? 'window_changed'
            : 'no_prefix';
      }
      if (!conversation) {
        conversation = await this.createConversation(meta, prepared, null, thread ?? undefined);
      }
      if (n.identity && n.domain) {
        const identity = n.identity;
        if (!thread) {
          await this.db
            .query(
              'INSERT INTO threads(thread_key,source,user_id,token_id,protocol,session_key,primary_conversation_id,parent_thread_key,agent_name,subagent_kind) VALUES(?,?,?,?,?,?,?,?,?,?)',
            )
            .run(
              identity.threadKey,
              meta.source,
              n.userId!,
              n.tokenId!,
              n.protocol,
              identity.sessionKey,
              conversation.id,
              identity.parentThreadKey,
              identity.agentName,
              identity.subagentKind,
            );
        } else if (
          (thread.session_key &&
            identity.sessionKey &&
            thread.session_key !== identity.sessionKey) ||
          (thread.parent_thread_key &&
            identity.parentThreadKey &&
            thread.parent_thread_key !== identity.parentThreadKey)
        ) {
          await this.detachThread(thread);
          await this.db
            .query('UPDATE threads SET conflict=1 WHERE thread_key=?')
            .run(identity.threadKey);
          for (const child of await this.db
            .query<Thread, [string]>(
              'SELECT * FROM threads WHERE parent_thread_key=? AND subagent_of IS NOT NULL',
            )
            .all(identity.threadKey))
            await this.detachThread(child);
        } else if (!thread.conflict) {
          await this.db
            .query(
              `UPDATE threads SET session_key=coalesce(session_key,?),parent_thread_key=coalesce(parent_thread_key,?),
                agent_name=coalesce(agent_name,?),subagent_kind=coalesce(subagent_kind,?) WHERE thread_key=?`,
            )
            .run(
              identity.sessionKey,
              identity.parentThreadKey,
              identity.agentName,
              identity.subagentKind,
              identity.threadKey,
            );
        }
        if (identity.forkedThreadKey)
          await this.observeFork(identity.threadKey, identity.forkedThreadKey);
        await this.resolveThread(identity.threadKey);
        // One indexed lookup for previously unknown declared parents; no content re-linking.
        for (const child of await this.db
          .query<{ thread_key: string }, [string]>(
            'SELECT thread_key FROM threads WHERE parent_thread_key=? AND subagent_of IS NULL AND conflict=0',
          )
          .all(identity.threadKey))
          await this.resolveThread(child.thread_key);
        thread = await this.db
          .query<Thread, [string]>('SELECT * FROM threads WHERE thread_key=?')
          .get(identity.threadKey);
      }
    }
    const turn = conversation?.next_turn ?? null;
    const rule = parent
      ? n.previousResponseId
        ? 'prev_id'
        : parent.completeness === 'partial'
          ? 'prefix_partial'
          : 'prefix'
      : null;
    const values: Record<string, Parameter> = {
      user_id: n.userId,
      token_id: n.tokenId,
      protocol: n.protocol,
      completeness: n.completeness,
      search_session_key: meta.searchProjection?.sessionKey ?? null,
      search_output_hash: meta.searchProjection?.outputHash ?? null,
      search_summary: meta.searchProjection
        ? JSON.stringify({
            operations: meta.searchProjection.operations,
            resultCount: meta.searchProjection.resultCount,
          })
        : null,
      input_count: n.inputCount,
      evidence_count: n.evidenceCount,
      input_chain: n.inputChain,
      announced_output: prepared.announcedJson,
      announcements_valid: prepared.announcementsValid ? 1 : 0,
      retry_input_chain: n.retryInputChain,
      previous_response_id: n.previousResponseId,
      retry_of: retry?.id ?? null,
      retry_of_turn: retry?.turn_index ?? null,
      superseded: 0,
      continuation_eligible: n.requestKind !== 'prewarm' && prepared.continuationEligible ? 1 : 0,
      last_user_text: n.lastUserText,
      evidence_chain: n.evidenceChain,
      response_id: n.responseId,
      parent_id: parent?.id ?? null,
      link_rule: rule,
      conversation_id: conversation?.id ?? null,
      turn_index: turn,
      parent_coverage: parent && !n.previousResponseId ? prepared.parentCoverage : 0,
      client_kind: n.identity?.clientKind ?? null,
      thread_key: n.identity?.threadKey ?? null,
      turn_key: n.identity?.turnKey ?? null,
      request_kind: n.requestKind,
      report_started_at: n.startedAt,
      session_key: n.identity?.sessionKey ?? null,
      parent_thread_key: n.identity?.parentThreadKey ?? null,
      window_key: n.identity?.windowKey ?? null,
      context_reset: reset,
      input_tokens: prepared.inputTokens,
      output_tokens: prepared.outputTokens,
      charge_quota: prepared.charge,
      ...prepared.statistics,
      stop_reason: n.stopReason?.slice(0, 128) ?? null,
    };
    await this.db
      .query(
        `UPDATE requests SET ${Object.keys(values)
          .map((k) => `${k}=?`)
          .join(',')} WHERE id=?`,
      )
      .run(...Object.values(values), id);
    if (conversation) {
      if (retry)
        await this.db
          .query('UPDATE requests SET superseded=1 WHERE id=? AND conversation_id=?')
          .run(retry.id, conversation.id);
      await this.db
        .query("UPDATE conversations SET title=? WHERE id=? AND title=''")
        .run(prepared.title, conversation.id);
      await this.db
        .query(`UPDATE conversations SET own_turns=own_turns+1,next_turn=next_turn+1,first_at=least(first_at,?),last_at=greatest(last_at,?),
        input_tokens=input_tokens+?,output_tokens=output_tokens+?,known_charge=known_charge+?,unknown_charge=unknown_charge+?,
        error_turns=error_turns+? WHERE id=?`)
        .run(
          n.startedAt ?? meta.received_at,
          n.startedAt ?? meta.received_at,
          prepared.inputTokens ?? 0,
          prepared.outputTokens ?? 0,
          prepared.charge ?? 0,
          prepared.charge === null ? 1 : 0,
          n.completeness === 'error' ? 1 : 0,
          conversation.id,
        );
      await this.updateStatistics(conversation.id, prepared.statistics, 1);
      await this.db
        .query(
          'INSERT INTO conversation_models VALUES(?,?,1) ON CONFLICT(conversation_id,model) DO UPDATE SET turns=conversation_models.turns+1',
        )
        .run(conversation.id, meta.model);
      await this.refreshFlags(conversation.id);
      await this.db
        .query('UPDATE threads SET primary_next_turn=? WHERE primary_conversation_id=?')
        .run(conversation.next_turn + 1, conversation.id);
    }
    if (n.requestKind !== 'prewarm' && n.requestKind !== 'compaction')
      await new SearchIndex(this.db).insert(
        id,
        n,
        meta.searchProjection ?? null,
        meta.searchEvidence ?? { origins: [], parts: [] },
        parent ? (n.previousResponseId ? 0 : prepared.parentCoverage) : null,
      );
    return (
      conversation && {
        id,
        conversation_id: conversation.id,
        turn_index: conversation.next_turn,
        parent_id: parent?.id ?? null,
        parent_coverage: parent && !n.previousResponseId ? prepared.parentCoverage : 0,
        retry_of: retry?.id ?? null,
      }
    );
  }
  /** A declared fork identifies a thread even when its source turn is unknown. */
  async observeFork(threadKey: string, originKey: string) {
    const changed = await this.db
      .query(`UPDATE threads SET
        fork_conflict=(thread_key=?2 OR forked_thread_key IS NOT NULL)::int,
        forked_thread_key=coalesce(forked_thread_key,?2)
        WHERE thread_key=?1 AND fork_conflict=0 AND forked_thread_key IS DISTINCT FROM ?2`)
      .run(threadKey, originKey);
    if (!changed.changes) return;
    await this.db
      .query(`WITH RECURSIVE ancestors(key) AS (
        VALUES(?2) UNION
        SELECT t.forked_thread_key FROM threads t JOIN ancestors a ON a.key=t.thread_key
        WHERE t.fork_conflict=0 AND t.forked_thread_key IS NOT NULL
      ) UPDATE threads SET fork_conflict=1 WHERE thread_key IN (SELECT key FROM ancestors)
      AND EXISTS (SELECT 1 FROM ancestors WHERE key=?1)`)
      .run(threadKey, originKey);
  }
  private async createConversation(
    meta: IndexMeta,
    p: PreparedIndex,
    parent: Parent | null,
    tombstone?: Thread,
  ): Promise<Conversation> {
    const inherited = parent
      ? ((
          await this.db
            .query<Conversation, [number]>('SELECT * FROM conversations WHERE id=?')
            .get(parent.conversation_id)
        )?.inherited_turns ?? 0) +
        (await this.db
          .query<{ n: number }, [number, number]>(
            'SELECT count(*) AS n FROM requests WHERE conversation_id=? AND turn_index<=?',
          )
          .get(parent.conversation_id, parent.turn_index))!.n
      : 0;
    const result = await this.db
      .query<{ id: number }>(
        "INSERT INTO conversations(id,source,user_id,token_id,protocol,title,first_at,last_at,inherited_turns,forked_from_conversation,forked_from_turn,thread_key,next_turn,branch_count) VALUES(coalesce(?,nextval('conversations_id_seq')),?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id",
      )
      .get(
        tombstone?.primary_conversation_id ?? null,
        meta.source,
        p.normalized.userId,
        p.normalized.tokenId,
        p.normalized.protocol,
        parent || p.normalized.previousResponseId || p.normalized.requestKind === 'compaction'
          ? p.title
          : p.normalized.title,
        p.normalized.startedAt ?? meta.received_at,
        p.normalized.startedAt ?? meta.received_at,
        inherited,
        parent?.conversation_id ?? null,
        parent?.turn_index ?? null,
        p.normalized.identity?.threadKey ?? null,
        tombstone?.primary_next_turn ?? 1,
        tombstone
          ? (await this.db
              .query<{ n: number }, [number]>(
                'SELECT count(*) AS n FROM conversations WHERE forked_from_conversation=?',
              )
              .get(tombstone.primary_conversation_id))!.n
          : 0,
      );
    if (parent)
      await this.db
        .query('UPDATE conversations SET branch_count=branch_count+1 WHERE id=?')
        .run(parent.conversation_id);
    return (await this.db
      .query<Conversation, [number]>('SELECT * FROM conversations WHERE id=?')
      .get(result!.id))!;
  }
  private async detachThread(thread: Thread) {
    if (thread.subagent_of !== null) {
      await this.db
        .query(
          'UPDATE threads SET subagent_count=greatest(0,subagent_count-1) WHERE primary_conversation_id=?',
        )
        .run(thread.subagent_of);
      await this.db
        .query('UPDATE threads SET subagent_of=NULL WHERE thread_key=?')
        .run(thread.thread_key);
    }
  }
  private async resolveThread(key: string) {
    const child = await this.db
      .query<Thread, [string]>('SELECT * FROM threads WHERE thread_key=?')
      .get(key);
    if (
      !child ||
      child.conflict ||
      child.subagent_of !== null ||
      !child.parent_thread_key ||
      !child.session_key
    )
      return;
    const parent = await this.db
      .query<Thread, [string]>('SELECT * FROM threads WHERE thread_key=?')
      .get(child.parent_thread_key);
    if (!parent || parent.conflict || parent.session_key !== child.session_key) return;
    const visited = new Set([key]);
    let cursor: Thread | null = parent;
    while (cursor) {
      if (visited.has(cursor.thread_key)) return;
      visited.add(cursor.thread_key);
      cursor = cursor.parent_thread_key
        ? await this.db
            .query<Thread, [string]>('SELECT * FROM threads WHERE thread_key=?')
            .get(cursor.parent_thread_key)
        : null;
    }
    await this.db
      .query('UPDATE threads SET subagent_of=? WHERE thread_key=?')
      .run(parent.primary_conversation_id, key);
    await this.db
      .query('UPDATE threads SET subagent_count=subagent_count+1 WHERE thread_key=?')
      .run(parent.thread_key);
  }
  private async refreshFlags(id: number, excludedId = -1) {
    const models = await this.db
      .query<{ model: string }, [number]>(
        'SELECT model FROM conversation_models WHERE conversation_id=? ORDER BY model LIMIT 5',
      )
      .all(id);
    const count = (await this.db
      .query<{ n: number }, [number]>(
        'SELECT count(*) AS n FROM conversation_models WHERE conversation_id=?',
      )
      .get(id))!.n;
    await this.db
      .query(`UPDATE conversations SET models=?,more_models=?,charge_quota=CASE WHEN unknown_charge=0 THEN known_charge ELSE NULL END,
      ${statisticColumns.map((c) => `${c}=CASE WHEN unknown_${c}=0 THEN known_${c} ELSE NULL END`).join(',')},
      charge_partial=(unknown_charge>0 OR unknown_charge_usd>0)::int,
      has_error=coalesce((SELECT (completeness='error')::int FROM requests WHERE conversation_id=? AND id!=? ORDER BY turn_index DESC LIMIT 1),0) WHERE id=?`)
      .run(
        JSON.stringify(models.slice(0, 4).map((m) => m.model)),
        Math.max(0, count - 4),
        id,
        excludedId,
        id,
      );
    await publishCharges(this.db, id);
  }
  private async updateStatistics(id: number, values: Statistics, direction: 1 | -1) {
    // own_turns already includes the change. Discard any rounding residue
    // when a field's last known contribution disappears.
    await this.db
      .query(
        `UPDATE conversations SET ${statisticColumns
          .flatMap((c) => [
            `known_${c}=CASE WHEN own_turns=unknown_${c}+? THEN 0 ELSE known_${c}+? END`,
            `unknown_${c}=unknown_${c}+?`,
          ])
          .join(',')} WHERE id=?`,
      )
      .run(
        ...statisticColumns.flatMap((c) => {
          const unknown = values[c] === null ? direction : 0;
          return [unknown, direction * (values[c] ?? 0), unknown];
        }),
        id,
      );
  }
  private async pruneThread(key: string | null) {
    const visited = new Set<string>();
    while (key && !visited.has(key) && visited.size < 64) {
      visited.add(key);
      const thread = await this.db
        .query<Thread, [string]>('SELECT * FROM threads WHERE thread_key=?')
        .get(key);
      if (
        !thread ||
        (await this.db.query('SELECT 1 FROM conversations WHERE thread_key=? LIMIT 1').get(key)) ||
        (await this.db
          .query(
            'SELECT 1 FROM threads WHERE parent_thread_key=? AND thread_key!=? AND subagent_of IS NOT NULL LIMIT 1',
          )
          .get(key, key)) ||
        (await this.db
          .query('SELECT 1 FROM threads WHERE forked_thread_key=? AND fork_conflict=0 LIMIT 1')
          .get(key)) ||
        (await this.db
          .query('SELECT 1 FROM conversations WHERE forked_from_conversation=? LIMIT 1')
          .get(thread.primary_conversation_id))
      )
        return;
      await this.detachThread(thread);
      await this.db.query('DELETE FROM threads WHERE thread_key=?').run(key);
      key = thread.parent_thread_key;
    }
  }
  /** Bound orphan reclamation independently of the number of removed roots. */
  async cleanupThreads() {
    const rows = await this.db
      .query<{ thread_key: string }, []>(`SELECT t.thread_key FROM threads t
      WHERE NOT EXISTS(SELECT 1 FROM conversations c WHERE c.thread_key=t.thread_key)
      AND NOT EXISTS(SELECT 1 FROM threads child WHERE child.parent_thread_key=t.thread_key AND child.thread_key!=t.thread_key AND child.subagent_of IS NOT NULL)
      AND NOT EXISTS(SELECT 1 FROM threads child WHERE child.forked_thread_key=t.thread_key AND child.fork_conflict=0)
      AND NOT EXISTS(SELECT 1 FROM conversations c WHERE c.forked_from_conversation=t.primary_conversation_id) LIMIT 8`)
      .all();
    for (const row of rows) await this.pruneThread(row.thread_key);
  }
  /** Call in root deletion transaction; stable indices and origin ids are never rewritten. */
  async remove(id: number) {
    await new SearchIndex(this.db).remove(id);
    const row = await this.db
      .query<
        Statistics & {
          conversation_id: number | null;
          thread_key: string | null;
          model: string;
          input_tokens: number | null;
          output_tokens: number | null;
          charge_quota: number | null;
          completeness: string;
          parent_id: number | null;
          retry_input_chain: string | null;
          previous_response_id: string | null;
          turn_key: string | null;
          request_kind: NormalizedRequest['requestKind'];
        },
        [number]
      >('SELECT * FROM requests WHERE id=?')
      .get(id);
    if (!row?.conversation_id) return;
    const cid = row.conversation_id;
    // The root is still present here. Explicitly exclude it from end-state/supersession queries.
    await this.db
      .query(`UPDATE requests SET superseded=0 WHERE id=(SELECT id FROM requests
      WHERE conversation_id=? AND parent_id IS NOT DISTINCT FROM ? AND retry_input_chain IS NOT DISTINCT FROM ? AND previous_response_id IS NOT DISTINCT FROM ? AND thread_key IS NOT DISTINCT FROM ? AND turn_key IS NOT DISTINCT FROM ? AND request_kind=? AND id!=?
      ORDER BY turn_index DESC LIMIT 1)`)
      .run(
        cid,
        row.parent_id,
        row.retry_input_chain,
        row.previous_response_id,
        row.thread_key,
        row.turn_key,
        row.request_kind,
        id,
      );
    await this.db
      .query(
        `UPDATE conversations SET own_turns=own_turns-1,input_tokens=input_tokens-?,output_tokens=output_tokens-?,known_charge=known_charge-?,unknown_charge=unknown_charge-?,error_turns=error_turns-? WHERE id=?`,
      )
      .run(
        row.input_tokens ?? 0,
        row.output_tokens ?? 0,
        row.charge_quota ?? 0,
        row.charge_quota === null ? 1 : 0,
        row.completeness === 'error' ? 1 : 0,
        cid,
      );
    await this.updateStatistics(cid, row, -1);
    await this.db
      .query('UPDATE conversation_models SET turns=turns-1 WHERE conversation_id=? AND model=?')
      .run(cid, row.model);
    await this.db
      .query('DELETE FROM conversation_models WHERE conversation_id=? AND turns=0')
      .run(cid);
    const c = (await this.db
      .query<Conversation & { own_turns: number }, [number]>(
        'SELECT * FROM conversations WHERE id=?',
      )
      .get(cid))!;
    if (!c.own_turns) {
      await this.db.query('DELETE FROM conversations WHERE id=?').run(cid);
      if (c.forked_from_conversation !== null)
        await this.db
          .query('UPDATE conversations SET branch_count=greatest(0,branch_count-1) WHERE id=?')
          .run(c.forked_from_conversation);
      await this.pruneThread(c.thread_key);
    } else {
      await this.db
        .query(
          'UPDATE conversations SET first_at=(SELECT min(audit_at) FROM requests WHERE conversation_id=? AND id!=?),last_at=(SELECT max(audit_at) FROM requests WHERE conversation_id=? AND id!=?) WHERE id=?',
        )
        .run(cid, id, cid, id, cid);
      await this.refreshFlags(cid, id);
    }
  }
}
