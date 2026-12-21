import type { ConversationList } from '../src/conversation-contracts';
import { conversationHttp } from '../src/server/conversation-api';
import { withArchive } from './postgres';

// Skew the first page towards long conversations with large replay histories.
// The second conversation is a selective match. The third has no input prompts.
await withArchive(async (store) => {
  const { db } = store;
  const quota = process.env.PROFILE === 'quota';
  const rows = quota ? 400000 : 42000;
  const sessions = quota ? 6400 : 640;
  await db.exec(`
    INSERT INTO conversations(source,protocol,title,first_at,last_at)
    SELECT 'synthetic','openai','session '||i,1,${sessions + 1}-i FROM generate_series(1,${sessions}) i;
  `);
  for (let offset = 0; offset < rows; offset += 1000) {
    await db
      .query(`
      WITH ids AS (
        SELECT i,CASE WHEN i<=18310 THEN 1 WHEN i<=21041 THEN 2 WHEN i<=23062 THEN 3
          ELSE 4+(i-23063)%${sessions - 3} END AS cid
        FROM generate_series(?1::int+1,?1::int+1000) i
      )
      INSERT INTO requests(received_at,source,upload_id,host_request_id,model,channel,user_label,token_label,outcome,
        truncated,media,body_hash,body_length,storage_mode,user_id,token_id,conversation_id,turn_index,
        report_started_at,charge_quota,charge_usd,completeness)
      SELECT i,'synthetic',i::text,i::text,'model','1','user','key','ok',0,0,'synthetic',0,'whole_zstd',
        cid::text,cid::text,cid,i,CASE WHEN i%211<>0 THEN i END,2,0.01,
        CASE WHEN i%99=0 THEN 'error' ELSE 'complete' END FROM ids
    `)
      .run(offset);
  }
  await db.exec(`
    UPDATE conversations c SET own_turns=n,known_charge=2*n,known_charge_usd=0.01*n
      FROM (SELECT conversation_id,count(*) n FROM requests GROUP BY conversation_id) t WHERE c.id=t.conversation_id;
    INSERT INTO interaction_groups
    SELECT min(id),conversation_id,(id/24)::text,min(turn_index) FROM requests GROUP BY conversation_id,id/24;
    INSERT INTO interaction_steps
    SELECT id,min(id) OVER (PARTITION BY conversation_id,id/24),conversation_id,turn_index FROM requests;
    INSERT INTO interaction_messages(request_id,side,message_index,kind,preview_json,input_key)
    SELECT id,'input',n,'prompt',json_build_object('text','prompt '||id||' '||repeat('a',256))::text,
      md5((id%400)::text||':'||n) FROM requests
    CROSS JOIN LATERAL generate_series(1,CASE WHEN conversation_id=2 THEN 2
      WHEN conversation_id=3 THEN 0 WHEN id%4=0 THEN 1 ELSE 0 END) n;
    ANALYZE requests; ANALYZE conversations; ANALYZE interaction_steps; ANALYZE interaction_groups; ANALYZE interaction_messages;
  `);
  if (quota) {
    // Measure projections using the retention view. Fill the rest with opaque
    // payloads, isolated from the tables the list is allowed to read.
    const target = 10_000_000_000;
    const projections = await db
      .query<{ bytes: number }>('SELECT sum(bytes)::bigint AS bytes FROM archive_request_sizes')
      .get();
    const size = Math.floor((target - projections!.bytes) / rows);
    for (let offset = 0; offset < rows; offset += 1000) {
      await db
        .query(
          'INSERT INTO request_payloads SELECT i,?::bytea FROM generate_series(?::int,?::int) i',
        )
        .run(crypto.getRandomValues(new Uint8Array(size)), offset + 1, offset + 1000);
    }
    const usage = await db
      .query<{ bytes: number }>('SELECT sum(bytes)::bigint AS bytes FROM archive_request_sizes')
      .get();
    console.log(
      JSON.stringify({ rows, sessions, logicalBytes: usage!.bytes, payloadBytesPerRequest: size }),
    );
    if (Math.abs(usage!.bytes - target) > rows) throw new Error('unexpected logical size');
  }
  const headers = { authorization: `Basic ${btoa(`admin:${store.config.adminPassword}`)}` };
  async function list(query: string) {
    const response = await conversationHttp(
      new Request(`http://local/api/conversations?${query}`, { headers }),
      store,
      'conversations',
    );
    if (!response.ok) throw new Error(`list failed: ${response.status}`);
    const result = (await response.json()) as ConversationList;
    if (!result.rows.length) throw new Error('unexpected empty list');
    return result;
  }
  const start = performance.now();
  const first = await list('');
  console.log(JSON.stringify({ name: 'first', ms: Math.round(performance.now() - start) }));
  if (!first.cursor || first.rows.length !== 50 || first.rows[2]?.match?.preview !== null)
    throw new Error('unexpected default page');
  const samples = Number(process.env.SAMPLES ?? 20);
  if (!Number.isSafeInteger(samples) || samples < 1)
    throw new Error('SAMPLES must be a positive integer');
  for (const mode of ['force_generic_plan', 'force_custom_plan']) {
    for (const [name, query] of Object.entries({
      recent: '',
      next: `cursor=${encodeURIComponent(first.cursor)}`,
      cost: 'sort=cost',
      filtered: 'source=synthetic&model=model&userId=2&tokenId=2',
      errors: 'status=error',
      broad: 'model=model',
      longest: 'source=synthetic&userId=1',
    })) {
      const times: number[] = [];
      for (let i = 0; i <= samples; i++) {
        const start = performance.now();
        await db.snapshot(async () => {
          await db.query("SELECT set_config('plan_cache_mode',?,true)").get(mode);
          await list(query);
        });
        if (i) times.push(performance.now() - start);
      }
      times.sort((a, b) => a - b);
      console.log(
        JSON.stringify({
          mode,
          name,
          samples,
          p50: Math.round(times[Math.ceil(samples * 0.5) - 1]!),
          p95: Math.round(times[Math.ceil(samples * 0.95) - 1]!),
        }),
      );
    }
  }
});
