import { Database } from 'bun:sqlite';
import { backupOpenDatabase, prepareDatabase } from '../src/server/backup';
import { loadConfig } from '../src/server/config';
import { SCHEMA_VERSION } from '../src/server/linking';
import { Ledger } from '../src/server/storage';

// Before an approved deployment, stop the collector and run this command with
// --backup <new-path>. The backup is taken before the Ledger opens for writing.
// --rebuild explicitly recomputes membership; conversation/turn ids
// may change. Original request ids, exact evidence, charges and CAS stay intact.
const args = process.argv.slice(2);
if (args.includes('--help')) {
  console.log(
    `bun run scripts/backfill-conversations.ts [--backup <new-path>] [--rebuild] [--thinking] [--background]\nStop the collector and back up before deployment. Requires an existing schema ${SCHEMA_VERSION} database. Older databases can be copied with the standalone backup command for use with their matching service version. --background identifies retained memory requests without changing conversation ids. --thinking rebuilds only request thinking metadata from retained evidence. --rebuild recomputes membership and may change derived conversation/turn ids.`,
  );
} else {
  if (
    args.some(
      (arg, index) =>
        arg !== '--background' &&
        arg !== '--thinking' &&
        arg !== '--rebuild' &&
        arg !== '--backup' &&
        args[index - 1] !== '--backup',
    )
  )
    throw new Error('Unknown argument');
  const config = loadConfig();
  if (prepareDatabase(config.database, SCHEMA_VERSION) !== SCHEMA_VERSION)
    throw new Error('An existing current database is required');
  const backupAt = args.indexOf('--backup');
  if (backupAt !== -1) {
    const destination = args[backupAt + 1];
    if (!destination || destination.startsWith('--'))
      throw new Error('Supply --backup destination');
    const source = new Database(config.database, { readonly: true, strict: true });
    try {
      backupOpenDatabase(source, destination, config.database);
    } finally {
      source.close();
    }
  }
  const ledger = new Ledger(config);
  try {
    if (args.includes('--thinking')) ledger.rebuildThinking();
    if (args.includes('--rebuild')) ledger.rebuildConversations();
    const background =
      args.includes('--background') && !args.includes('--rebuild')
        ? ledger.backfillBackground()
        : undefined;
    console.log(
      JSON.stringify({
        background,
        schema: SCHEMA_VERSION,
        records: ledger.metrics().records,
        conversations: ledger.db.query('SELECT count(*) AS count FROM conversations').get(),
      }),
    );
  } finally {
    ledger.close();
  }
}
