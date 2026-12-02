import type { Database } from 'bun:sqlite';
import { type Envelope, object } from '../contracts';
import { isCodexPrewarm } from './codex-prewarm';
import { LedgerError } from './errors';
import {
  assertInteractions,
  backfillInteractionInput,
  backfillInteractions,
  dropRetiredReadingColumns,
  installInteractionSchema,
  interactionTables,
} from './interaction-index';
import {
  ConversationIndex,
  type IndexMeta,
  installConversationSchema,
  projectContinuationEvidence,
  SCHEMA_VERSION,
} from './linking';
import { normalizeEnvelope } from './normalize';
import { array, sourceUserText } from './normalize/common';
import { purgeConfirmedPrewarms } from './root-deletion';
import { projectSearch, searchToolEvidence } from './search-evidence';
import { publishCharges, SearchIndex } from './search-index';
import { statisticColumns } from './statistics';

function classifyResponses(db: Database, restore: (id: number) => Uint8Array) {
  const index = new ConversationIndex(db);
  const search = new SearchIndex(db);
  const decode = new TextDecoder('utf-8', { fatal: true });
  db.exec(`
    CREATE TEMP TABLE new_reading_members(id INTEGER PRIMARY KEY);
    CREATE TEMP TABLE reclassified_conversations(id INTEGER PRIMARY KEY);
  `);
  const columns = [
    'codex_turn_key',
    'codex_prewarm',
    'codex_compaction',
    'report_started_at',
    'completeness',
    'input_count',
    'evidence_count',
    'input_chain',
    'evidence_chain',
    'announced_output',
    'announcements_valid',
    'retry_input_chain',
    'previous_response_id',
    'response_id',
    'continuation_eligible',
    'stop_reason',
  ].join(',');
  const placeholders = Array.from({ length: columns.split(',').length }, () => '?').join(',');
  const mark = db.query(`UPDATE requests SET (${columns})=(${placeholders})
    WHERE id=? AND (${columns}) IS NOT (${placeholders})`);
  for (const row of db
    .query<
      IndexMeta & {
        id: number;
        protocol: string;
        conversation_id: number | null;
        completeness: string;
      },
      []
    >(
      `SELECT id,source,received_at,model,usage_json,cost_json,protocol,conversation_id,completeness
       FROM requests WHERE protocol IN ('openai_responses','openai_responses_compaction')
       ORDER BY id`,
    )
    .iterate()) {
    const { id } = row;
    const envelope = JSON.parse(decode.decode(restore(id))) as Envelope;
    const normalized = normalizeEnvelope(envelope);
    const { identity } = normalized;
    const prewarm = isCodexPrewarm(envelope);
    if (prewarm) search.remove(id);
    const evidence = projectContinuationEvidence(normalized);
    const values = [
      identity?.turnKey ?? null,
      +prewarm,
      +Boolean(normalized.codexCompaction),
      identity?.turnKey ? normalized.startedAt : null,
      normalized.completeness,
      normalized.inputCount,
      normalized.evidenceCount,
      normalized.inputChain,
      normalized.evidenceChain,
      evidence.announcedJson,
      +evidence.announcementsValid,
      normalized.retryInputChain,
      normalized.previousResponseId,
      normalized.responseId,
      +(!prewarm && evidence.continuationEligible),
      normalized.stopReason?.slice(0, 128) ?? null,
    ];
    mark.run(...values, id, ...values);
    if (
      row.conversation_id &&
      (row.completeness === 'error') !== (normalized.completeness === 'error')
    )
      db.query('INSERT OR IGNORE INTO reclassified_conversations VALUES(?)').run(
        row.conversation_id,
      );
    if (
      row.protocol === 'openai_responses_compaction' &&
      !row.conversation_id &&
      identity?.turnKey
    ) {
      const meta = {
        ...row,
        rawUsage: envelope.report.usage,
        searchProjection: projectSearch(envelope, normalized),
        searchEvidence: searchToolEvidence(envelope, normalized),
      };
      const prepared = index.prepare(normalized, meta);
      // Old standalone rows have no retained source-chain proof. Reconstruct only declared ownership.
      prepared.parent = null;
      prepared.retry = null;
      if (index.insert(id, meta, prepared))
        db.query('INSERT INTO new_reading_members VALUES(?)').run(id);
    }
    if (!prewarm && identity?.forkedThreadKey)
      index.observeFork(identity.threadKey, identity.forkedThreadKey);
  }
}

function moveReadingLocations(db: Database) {
  db.exec(`
    CREATE TEMP TABLE rebucket AS
    SELECT r.id,r.conversation_id AS old_conversation_id,r.turn_index AS old_turn_index,
      CASE WHEN r.codex_prewarm=1 THEN NULL ELSE t.primary_conversation_id END AS conversation_id
    FROM requests r LEFT JOIN threads t ON t.thread_key=r.thread_key
    WHERE r.conversation_id IS NOT NULL AND (r.codex_prewarm=1 OR (
      r.codex_turn_key IS NOT NULL AND t.primary_conversation_id!=r.conversation_id
    ));
    CREATE UNIQUE INDEX rebucket_request ON rebucket(id);
    CREATE INDEX rebucket_destination ON rebucket(conversation_id,id);
    CREATE TEMP TABLE receiving AS
    SELECT conversation_id AS id FROM rebucket WHERE conversation_id IS NOT NULL
    UNION SELECT r.conversation_id FROM new_reading_members m JOIN requests r ON r.id=m.id;
    CREATE UNIQUE INDEX receiving_id ON receiving(id);

    -- A retained branch can outlive its primary conversation. Restore the primary's reserved ID.
    INSERT INTO conversations(id,source,user_id,token_id,protocol,title,first_at,last_at,thread_key,next_turn)
    SELECT t.primary_conversation_id,r.source,r.user_id,r.token_id,r.protocol,r.last_user_text,
      r.received_at,r.received_at,t.thread_key,t.primary_next_turn
    FROM receiving d JOIN threads t ON t.primary_conversation_id=d.id JOIN requests r ON r.id=(
      SELECT b.id FROM rebucket b WHERE b.conversation_id=d.id ORDER BY b.id LIMIT 1
    ) WHERE NOT EXISTS (SELECT 1 FROM conversations c WHERE c.id=d.id);

    -- Allocate above every old turn so cached c/t bookmarks and new positions are unambiguous.
    INSERT INTO rebucket(id,old_conversation_id,old_turn_index,conversation_id)
    SELECT r.id,r.conversation_id,r.turn_index,r.conversation_id FROM receiving d
    JOIN requests r ON r.conversation_id=d.id
    WHERE NOT EXISTS (SELECT 1 FROM rebucket b WHERE b.id=r.id);
    CREATE TEMP TABLE new_turns AS
    SELECT b.id,b.conversation_id,
      (c.next_turn-1)+row_number() OVER (PARTITION BY b.conversation_id ORDER BY b.id) AS turn_index
    FROM rebucket b JOIN conversations c ON c.id=b.conversation_id;
    CREATE UNIQUE INDEX new_turns_request ON new_turns(id);
    CREATE TEMP TABLE changed_conversations AS
    SELECT old_conversation_id AS id FROM rebucket UNION SELECT id FROM receiving
    UNION SELECT id FROM reclassified_conversations;
    CREATE UNIQUE INDEX changed_conversations_id ON changed_conversations(id);

    INSERT OR IGNORE INTO reading_locations(conversation_id,turn_index,request_id)
    SELECT old_conversation_id,old_turn_index,id FROM rebucket
    WHERE conversation_id IS NOT NULL AND id NOT IN (SELECT id FROM new_reading_members);
    UPDATE requests AS r SET conversation_id=b.conversation_id,turn_index=n.turn_index
    FROM rebucket b LEFT JOIN new_turns n ON n.id=b.id WHERE r.id=b.id;

    -- A surviving inferred branch keeps its evidence anchor when the source step moves.
    UPDATE conversations AS c SET forked_from_conversation=r.conversation_id,forked_from_turn=r.turn_index,
      inherited_turns=source.inherited_turns+(SELECT count(*) FROM requests p
        WHERE p.conversation_id=r.conversation_id AND p.turn_index<=r.turn_index)
    FROM reading_locations l JOIN requests r ON r.id=l.request_id
    JOIN conversations source ON source.id=r.conversation_id
    WHERE c.forked_from_conversation=l.conversation_id AND c.forked_from_turn=l.turn_index
      AND c.id!=r.conversation_id;
    UPDATE conversations SET forked_from_conversation=NULL,forked_from_turn=NULL,inherited_turns=0
    WHERE id=forked_from_conversation;

    CREATE TEMP TABLE invalid_retries AS SELECT current.id,previous.id AS previous_id
    FROM requests current JOIN requests previous ON previous.id=current.retry_of
    WHERE current.codex_prewarm=1 OR previous.codex_prewarm=1 OR (
      current.thread_key IS previous.thread_key AND (
        current.codex_turn_key IS NOT previous.codex_turn_key OR current.codex_compaction!=previous.codex_compaction
      )
    );
    UPDATE requests SET retry_of=NULL,retry_of_turn=NULL WHERE id IN (SELECT id FROM invalid_retries);
    UPDATE requests AS r SET retry_of_turn=CASE WHEN previous.conversation_id IS r.conversation_id
      THEN previous.turn_index ELSE NULL END
    FROM requests previous WHERE r.retry_of=previous.id AND (
      r.id IN (SELECT id FROM rebucket) OR previous.id IN (SELECT id FROM rebucket)
    );
    UPDATE requests AS r SET superseded=EXISTS (
      SELECT 1 FROM requests later WHERE later.retry_of=r.id AND later.conversation_id=r.conversation_id
    ) WHERE id IN (SELECT previous_id FROM invalid_retries);
    DROP TABLE invalid_retries;
  `);
}

function rebuildConversationCounters(db: Database) {
  const counters = {
    input_tokens: 'coalesce(sum(input_tokens),0)',
    output_tokens: 'coalesce(sum(output_tokens),0)',
    error_turns: "sum(completeness='error')",
    known_charge: 'coalesce(sum(charge_quota),0)',
    unknown_charge: 'count(*)-count(charge_quota)',
    ...Object.fromEntries(
      statisticColumns.flatMap((column) => [
        [`known_${column}`, `coalesce(sum(${column}),0)`],
        [`unknown_${column}`, `count(*)-count(${column})`],
        [column, `CASE WHEN count(${column})=count(*) THEN sum(${column}) END`],
      ]),
    ),
  };
  db.exec(`
    DELETE FROM conversation_models WHERE conversation_id IN changed_conversations;
    DELETE FROM conversations WHERE id IN changed_conversations AND NOT EXISTS (
      SELECT 1 FROM requests r WHERE r.conversation_id=conversations.id
    );
    INSERT INTO conversation_models(conversation_id,model,turns)
    SELECT conversation_id,model,count(*) FROM requests WHERE conversation_id IN changed_conversations
      GROUP BY conversation_id,model;
    WITH own AS (
      SELECT conversation_id,count(*) AS own_turns,min(received_at) AS first_at,max(received_at) AS last_at,
        max(turn_index) AS last_turn,${Object.entries(counters)
          .map(([name, expression]) => `${expression} AS ${name}`)
          .join(',')}
      FROM requests WHERE conversation_id IN changed_conversations GROUP BY conversation_id
    ), attached AS (
      SELECT consumer.conversation_id,count(*) AS search_count,
        coalesce(sum(search.charge_quota),0) AS search_known_charge,
        count(*)-count(search.charge_quota) AS search_unknown_charge,
        coalesce(sum(search.charge_usd),0) AS search_known_charge_usd,
        count(*)-count(search.charge_usd) AS search_unknown_charge_usd
      FROM requests consumer JOIN search_links l ON l.consumer_record_id=consumer.id
      JOIN requests search ON search.id=l.search_record_id
      WHERE consumer.conversation_id IN changed_conversations GROUP BY consumer.conversation_id
    ) UPDATE conversations AS c SET
      own_turns=own.own_turns,first_at=own.first_at,last_at=own.last_at,
      next_turn=max(c.next_turn,own.last_turn+1,coalesce((
        SELECT max(turn_index)+1 FROM reading_locations WHERE conversation_id=c.id
      ),1)),
      has_error=coalesce((SELECT completeness='error' FROM requests WHERE conversation_id=c.id
        ORDER BY turn_index DESC LIMIT 1),0),
      models=(SELECT json_group_array(model) FROM (
        SELECT model FROM conversation_models WHERE conversation_id=c.id ORDER BY model LIMIT 4)),
      more_models=max(0,(SELECT count(*) FROM conversation_models WHERE conversation_id=c.id)-4),
      ${Object.keys(counters)
        .map((column) => `${column}=own.${column}`)
        .join(',')},
      search_count=coalesce(attached.search_count,0),
      search_known_charge=coalesce(attached.search_known_charge,0),
      search_unknown_charge=coalesce(attached.search_unknown_charge,0),
      search_known_charge_usd=coalesce(attached.search_known_charge_usd,0),
      search_unknown_charge_usd=coalesce(attached.search_unknown_charge_usd,0)
    FROM own LEFT JOIN attached ON attached.conversation_id=own.conversation_id WHERE c.id=own.conversation_id;
    UPDATE threads SET primary_next_turn=c.next_turn FROM conversations c
    WHERE primary_conversation_id=c.id AND c.id IN changed_conversations;
    UPDATE conversations SET branch_count=(SELECT count(*) FROM conversations child
      WHERE child.forked_from_conversation=conversations.id);
  `);
  for (const { id } of db
    .query<{ id: number }, []>('SELECT id FROM changed_conversations')
    .iterate())
    publishCharges(db, id);
  db.exec(`
    DROP TABLE changed_conversations; DROP TABLE new_turns; DROP TABLE receiving;
    DROP TABLE rebucket; DROP TABLE new_reading_members; DROP TABLE reclassified_conversations;
  `);
}

export function assertCodexReading(db: Database) {
  if (
    db
      .query(`SELECT 1 FROM requests r LEFT JOIN threads t ON t.thread_key=r.thread_key
    LEFT JOIN interaction_steps s ON s.request_id=r.id
    LEFT JOIN interaction_groups g ON g.id=s.group_id
    WHERE (r.codex_prewarm=1 AND (r.conversation_id IS NOT NULL OR s.request_id IS NOT NULL))
      OR (r.codex_turn_key IS NOT NULL AND r.codex_prewarm=0 AND (
        t.primary_conversation_id IS NULL OR t.primary_conversation_id IS NOT r.conversation_id
        OR g.group_key IS NOT r.codex_turn_key
      )) LIMIT 1`)
      .get()
  )
    throw new LedgerError(500, 'codex_reading_integrity_error');
}

/** Refresh the Codex reading projection from exact retained evidence. */
function repairCodexContext(db: Database, restore: (id: number) => Uint8Array) {
  const decode = new TextDecoder('utf-8', { fatal: true });
  const candidates = db.query<
    {
      id: number;
      conversation_id: number | null;
      turn_index: number | null;
      group_id: number | null;
      parent_id: number | null;
      parent_coverage: number;
      retry_of: number | null;
      title: string | null;
    },
    []
  >(
    `SELECT r.id,r.conversation_id,r.turn_index,r.parent_id,r.parent_coverage,r.retry_of,
      s.group_id,c.title FROM requests r
      LEFT JOIN interaction_steps s ON s.request_id=r.id
      LEFT JOIN conversations c ON c.id=r.conversation_id
      WHERE r.thread_key IS NOT NULL ORDER BY r.conversation_id,r.turn_index,r.id`,
  );
  const userText = db.query(
    'UPDATE requests SET last_user_text=? WHERE id=? AND last_user_text<>?',
  );
  const update = db.query('UPDATE conversations SET title=? WHERE id=?');
  const titles = new Map<number, { supplied: boolean; human: boolean; replacement: string }>();
  for (const row of candidates.iterate()) {
    const { id, conversation_id, turn_index, group_id, title } = row;
    const envelope = JSON.parse(decode.decode(restore(id))) as Envelope;
    const input = normalizeEnvelope(envelope);
    if (input.input.some((message) => message.codexContext)) {
      userText.run(input.lastUserText, id, input.lastUserText);
      if (conversation_id !== null && turn_index !== null && group_id !== null)
        backfillInteractionInput(db, { ...row, conversation_id, turn_index }, input, group_id);
    }
    if (conversation_id === null || !title || input.codexCompaction) continue;
    const status = titles.get(conversation_id) ?? {
      supplied: false,
      human: false,
      replacement: '',
    };
    titles.set(conversation_id, status);
    const start = input.previousResponseId ? 0 : row.parent_coverage || input.leadingHistoryCount;
    status.replacement ||=
      input.input.slice(start).find((message) => message.userText)?.userText || input.lastUserText;
    status.human ||= input.input.some((message) => message.userText === title);
    if (status.supplied || status.human) continue;
    const wire = array(object(object(envelope.report.request).body).input);
    const offset = input.input.length - wire.length;
    status.supplied = input.input.some(
      (message) =>
        message.role === 'user' &&
        message.codexContext &&
        sourceUserText(object(wire[message.index - offset]).content) === title,
    );
  }
  for (const [id, { supplied, human, replacement }] of titles)
    if (supplied && !human) update.run(replacement, id);
}

export function migrateCodexContext(db: Database, restore: (id: number) => Uint8Array) {
  db.transaction(() => {
    installInteractionSchema(db);
    repairCodexContext(db, restore);
    assertInteractions(db);
    db.exec(`PRAGMA user_version=${SCHEMA_VERSION}`);
  }).immediate();
}

/** Startup owns the only writer. Publish the old or new reading model atomically. */
export function migrateConversationReading(db: Database, restore: (id: number) => Uint8Array) {
  db.transaction(() => {
    installConversationSchema(db);
    installInteractionSchema(db);
    classifyResponses(db, restore);
    moveReadingLocations(db);
    rebuildConversationCounters(db);
    for (const table of [...interactionTables].reverse()) db.exec(`DELETE FROM ${table}`);
    purgeConfirmedPrewarms(db);
    backfillInteractions(db, restore);
    repairCodexContext(db, restore);
    assertInteractions(db);
    assertCodexReading(db);
    dropRetiredReadingColumns(db);
    db.exec(`PRAGMA user_version=${SCHEMA_VERSION}`);
  }).immediate();
}
