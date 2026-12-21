import { activityOverviewHttp } from '../src/server/activity-overview';
import { withArchive } from './postgres';

// Metadata-only workload. Reserve most requests for a single busy user.
await withArchive(async (store) => {
  const { db } = store;
  await db.exec(`
 INSERT INTO conversations(source,protocol,title,first_at,last_at)
 SELECT 'synthetic','openai','session '||i,0,0 FROM generate_series(1,2000) i;
 INSERT INTO requests(received_at,source,upload_id,host_request_id,model,channel,user_label,token_label,outcome,
 truncated,media,body_hash,body_length,storage_mode,user_id,token_id,conversation_id,turn_index,
 input_total_tokens,output_tokens,charge_quota,charge_usd)
 SELECT 1797800000000-i::bigint*216000,'synthetic',i::text,i::text,'model','1','user','key','ok',
 0,0,'synthetic',250000,'whole_zstd',CASE WHEN i%10=0 THEN 'other-'||(i%1000) ELSE 'busy' END,
 (i%7)::text,1+i%2000,1+i/2000,1234,456,200,0.0004 FROM generate_series(1,40000) i`);
  await db.exec('VACUUM ANALYZE requests');
  const headers = { authorization: 'Basic ' + btoa('admin:' + store.config.adminPassword) };
  for (const span of ['30d', 'all']) {
    for (const view of ['users', 'keys', 'heatmap', 'conversations']) {
      const query = new URLSearchParams({ view, zone: 'Asia/Shanghai' });
      if (span === 'all') query.set('span', 'all');
      else {
        query.set('from', String(1797800000000 - 30 * 86400000));
        query.set('to', '1797800000000');
      }
      if (view !== 'users') {
        query.set('userId', 'busy');
        query.set('source', 'synthetic');
      }
      let pages = 0;
      const start = performance.now();
      let before: number | undefined;
      do {
        if (before) query.set('before', String(before));
        const response = await activityOverviewHttp(
          new Request('http://local/api/activity?' + query, { headers }),
          store,
        );
        if (!response.ok) throw new Error(view + ' failed: ' + response.status);
        const data = (await response.json()) as {
          before?: number;
          items?: unknown[];
          days?: unknown[];
        };
        if (!(data.items ?? data.days)?.length) throw new Error('Missing ' + view);
        before = data.before;
        pages++;
      } while (before);
      console.log(JSON.stringify({ span, view, pages, ms: Math.round(performance.now() - start) }));
    }
  }
});
