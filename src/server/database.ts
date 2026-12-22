import { AsyncLocalStorage } from 'node:async_hooks';
import { readFile } from 'node:fs/promises';
import { SQL } from 'bun';
import type { DiagnosticEndpoint } from './diagnostics';
import { postgresText } from './pg-text';

export type Parameter = string | number | boolean | bigint | Uint8Array | null;
type QueryName =
  | DiagnosticEndpoint
  | 'recent_page'
  | 'filtered_page'
  | 'cost_page'
  | 'conversation_previews'
  | 'integrity'
  | 'rebuild_conversations'
  | 'rebuild_thinking'
  | 'backfill_background'
  | 'write_lock'
  | 'migration'
  | 'database';
type Context = {
  connection: SQL;
  name: QueryName;
  signal?: AbortSignal;
  transaction?: 'read' | 'write';
};
const migrations = [
  '001_archive.sql',
  '002_retention.sql',
  '003_prompt_keys.sql',
  '004_attachments.sql',
];

const decimalAmounts = new Set([
  'amount',
  'charge_usd',
  'known_charge_usd',
  'search_known_charge_usd',
]);

function decodeRow(row: Record<string, unknown>) {
  for (const [name, value] of Object.entries(row)) {
    if (typeof value === 'bigint') {
      const number = Number(value);
      if (!Number.isSafeInteger(number)) throw new RangeError('Unsafe database integer');
      row[name] = number;
    } else if (typeof value === 'string' && decimalAmounts.has(name)) row[name] = Number(value);
  }
}

// SQL fragments use ? for the next bind and ?N for a repeated bind. Never interpolate data.
function parameterize(text: string) {
  let index = 0;
  return text.replace(/\?(\d*)/g, (_, n: string) => {
    const position = n ? Number(n) : index + 1;
    index = Math.max(index, position);
    return '$' + position;
  });
}

// Only fixed labels and the statement class may reach logs, never SQL or bind values.
function logSlowQuery(start: number, text: string, name: QueryName) {
  const duration = Math.round(performance.now() - start);
  if (duration < 500) return;
  const operation =
    /^\s*(SELECT|INSERT|UPDATE|DELETE|TRUNCATE|WITH|CREATE|ALTER|DROP)\b/i
      .exec(text)?.[1]
      ?.toUpperCase() ?? 'OTHER';
  console.warn(JSON.stringify({ event: 'slow_query', duration_ms: duration, name, operation }));
}

export class Database {
  private readonly reader: SQL;
  private readonly writer: SQL;
  private readonly inbox: SQL;
  private readonly scope = new AsyncLocalStorage<Context>();
  private initialization?: Promise<void>;
  constructor(url: string) {
    if (!/^postgres(ql)?:\/\//.test(url)) throw new Error('A PostgreSQL URL is required');
    const pool = (max: number, timeout: number, connectionTimeout?: number) =>
      new SQL(url, {
        max,
        bigint: true,
        connectionTimeout,
        // Short dashboard queries should not pay LLVM compilation costs on cold connections.
        connection: {
          jit: 'off',
          statement_timeout: String(timeout),
          application_name: 'contextledger',
        },
      });
    this.reader = pool(4, 15000);
    this.writer = pool(2, 30000);
    this.inbox = pool(2, 1500, 2);
  }
  // The gateway is waiting. Never queue behind the main writer or maintenance.
  // Only serialize the inbox quota check with other uploads, on a separate pool.
  async stageAttachments<T>(fn: () => Promise<T>) {
    await this.ready();
    return this.inbox.begin(async (tx) => {
      await tx`SET LOCAL lock_timeout='250ms'`;
      await tx`SELECT pg_advisory_xact_lock(hashtext(current_schema()), 173903)`;
      return this.scope.run({ connection: tx, name: 'ingest' }, fn);
    }) as Promise<T>;
  }
  ready() {
    this.initialization ??= this.migrate();
    return this.initialization;
  }
  private async migrate() {
    await this.writer.begin(async (tx) => {
      await tx`SET LOCAL lock_timeout='15s'`;
      await tx`SET LOCAL statement_timeout=0`;
      await tx`SELECT pg_advisory_xact_lock(hashtext(current_schema()), 173901)`;
      await tx`CREATE TABLE IF NOT EXISTS ledger_migrations(version integer PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`;
      const [latest] = await tx`SELECT coalesce(max(version),0) AS version FROM ledger_migrations`;
      if (latest.version > migrations.length) throw new Error('Unsupported database version');
      for (const [i, file] of migrations.entries()) {
        if (i < latest.version) continue;
        const sql = await readFile('migrations/' + file, 'utf8');
        await this.runScript(tx, sql, 'migration');
        await tx`INSERT INTO ledger_migrations(version) VALUES (${i + 1})`;
      }
    });
  }
  read<T>(signal: AbortSignal, fn: () => T, name?: DiagnosticEndpoint) {
    return this.snapshot(async () => await fn(), signal, name);
  }
  async snapshot<T>(
    fn: () => Promise<T>,
    signal?: AbortSignal,
    name: QueryName = 'database',
  ): Promise<T> {
    if (this.scope.getStore()?.transaction) return fn();
    await this.ready();
    signal?.throwIfAborted();
    return this.reader.begin('ISOLATION LEVEL REPEATABLE READ READ ONLY', async (tx) =>
      this.scope.run({ connection: tx, signal, name, transaction: 'read' }, fn),
    ) as Promise<T>;
  }
  write<T>(fn: () => T) {
    return this.scope.run({ connection: this.writer, name: 'ingest' }, fn);
  }
  async transaction<T>(
    fn: () => Promise<T>,
    name: QueryName = this.scope.getStore()?.name ?? 'database',
  ): Promise<T> {
    await this.ready();
    if (this.inTransaction) return fn();
    if (this.scope.getStore()?.transaction === 'read')
      throw new Error('Write in read-only snapshot');
    return this.writer.begin(async (tx) => {
      // Thread assignment and CAS accounting must observe a single write order.
      const start = performance.now();
      try {
        await tx`SELECT pg_advisory_xact_lock(hashtext(current_schema()), 173902)`;
      } finally {
        logSlowQuery(start, 'SELECT', 'write_lock');
      }
      return this.scope.run({ connection: tx, name, transaction: 'write' }, fn);
    }) as Promise<T>;
  }
  async execute(text: string, args: Parameter[] = [], name?: QueryName) {
    await this.ready();
    const context = this.scope.getStore();
    const { connection, signal } = context ?? { connection: this.reader };
    signal?.throwIfAborted();
    const query = connection.unsafe(
      text,
      args.map((arg) => (typeof arg === 'string' ? postgresText(arg) : arg)),
    );
    const cancel = () => {
      query.cancel();
    };
    signal?.addEventListener('abort', cancel, { once: true });
    const start = performance.now();
    try {
      const rows = await query;
      for (const row of rows) decodeRow(row);
      return rows;
    } finally {
      signal?.removeEventListener('abort', cancel);
      logSlowQuery(start, text, name ?? context?.name ?? 'database');
    }
  }
  query<Row = Record<string, unknown>, Args extends Parameter[] = Parameter[]>(
    text: string,
    name?: QueryName,
  ) {
    const statement = parameterize(text);
    const execute = (args: Args) => this.execute(statement, args, name);
    const all = async (...args: Args): Promise<Row[]> => Array.from(await execute(args)) as Row[];
    return {
      all,
      values: async (...args: Args) =>
        (await all(...args)).map((row) => Object.values(row as object)),
      get: async (...args: Args): Promise<Row | null> => (await execute(args))[0] ?? null,
      run: async (...args: Args) => ({ changes: (await execute(args)).count }),
    };
  }
  async exec(text: string) {
    await this.ready();
    const context = this.scope.getStore();
    await this.runScript(context?.connection ?? this.writer, text, context?.name ?? 'database');
  }
  private async runScript(connection: SQL, text: string, name: QueryName) {
    const start = performance.now();
    try {
      await connection.unsafe(text).simple();
    } finally {
      logSlowQuery(start, text, name);
    }
  }
  get inTransaction() {
    return this.scope.getStore()?.transaction === 'write';
  }
  async close() {
    await Promise.all([this.reader.close(), this.writer.close(), this.inbox.close()]);
  }
}
