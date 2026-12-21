import { expect, spyOn, test } from 'bun:test';
import { ingestDiagnostic, reportFailureContentType } from '../src/server/diagnostics';
import { LedgerError } from '../src/server/errors';
import { adminHttp, ingestHttp } from '../src/server/http';
import type { Ledger } from '../src/server/storage';
import type { Transport } from '../src/server/transport';
import { fixtureUrl, TestDatabase } from './support/postgres';

test('diagnostic boundary admits only fixed codes/status and bounded numeric fields', () => {
  const log = spyOn(console, 'info').mockImplementation(() => {});
  try {
    ingestDiagnostic(418, 'token=password prompt=<img>', Number.POSITIVE_INFINITY, -5);
    ingestDiagnostic(200, 'stored', 123.9, 4.9);
    expect(log.mock.calls.map((call) => call[0])).toEqual([
      '{"event":"ingest_outcome","status":500,"code":"internal_error","received_bytes":0,"duration_ms":0}',
      '{"event":"ingest_outcome","status":200,"code":"stored","received_bytes":123,"duration_ms":4}',
    ]);
  } finally {
    log.mockRestore();
  }
});
test('length validation and cross-upload conflicts retain their actual diagnostic statuses', () => {
  const log = spyOn(console, 'info').mockImplementation(() => {});
  try {
    for (const status of [400, 409]) ingestDiagnostic(status, 'inconsistent_length', 100, 1);
    expect(log.mock.calls.map((call) => JSON.parse(String(call[0])))).toEqual(
      [400, 409].map((status) => ({
        event: 'ingest_outcome',
        status,
        code: 'inconsistent_length',
        received_bytes: 100,
        duration_ms: 1,
      })),
    );
  } finally {
    log.mockRestore();
  }
});

test('admin failures identify the endpoint, phase, and PostgreSQL category without SQL or URL', async () => {
  const log = spyOn(console, 'error').mockImplementation(() => {});
  const secret = 'synthetic_sql_and_url_secret';
  const store = { config: { adminUser: 'admin', adminPassword: secret } } as Ledger;
  const db = new TestDatabase(fixtureUrl());
  Object.assign(store, { db });
  try {
    const request = new Request(`http://local/api/requests?search=${secret}`, {
      headers: { Authorization: `Basic ${Buffer.from(`admin:${secret}`).toString('base64')}` },
    });
    const response = await adminHttp(request, store, 'requests', () =>
      db.exec(`SELECT * FROM ${secret}`),
    );
    expect(response.status).toBe(500);
    const event = String(log.mock.calls[0]?.[0]);
    expect(event).not.toContain(secret);
    expect(JSON.parse(event)).toMatchObject({
      event: 'ledger_error',
      code: 'internal_error',
      endpoint: 'requests',
      phase: 'read',
      category: 'postgres_error',
    });
  } finally {
    await db.close();
    log.mockRestore();
  }
});

test('staging reasons appear in diagnostics without changing the wire error', async () => {
  const log = spyOn(console, 'info').mockImplementation(() => {});
  const store = { config: { ingestToken: 'synthetic-token', maxBodyBytes: 1024 } } as Ledger;
  const receiver = {
    receive: async () => {
      throw new LedgerError(507, 'staging_limit', 'active_upload_count');
    },
  } as unknown as Transport;
  try {
    const response = await ingestHttp(
      new Request('http://local/api/ingest', {
        method: 'POST',
        headers: { Authorization: 'Bearer synthetic-token', 'Content-Type': 'application/json' },
        body: '{}',
      }),
      store,
      receiver,
    );
    expect(response.status).toBe(507);
    expect(await response.json()).toEqual({ error: 'staging_limit' });
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({
      event: 'ingest_outcome',
      status: 507,
      code: 'staging_limit',
      reason: 'active_upload_count',
    });
  } finally {
    log.mockRestore();
  }
});

test('report diagnostics require the ingest token and log only validated metadata', async () => {
  const log = spyOn(console, 'warn').mockImplementation(() => {});
  const outcome = spyOn(console, 'info').mockImplementation(() => {});
  const store = { config: { ingestToken: 'synthetic-token', maxBodyBytes: 1024 } } as Ledger;
  const receive = () => {
    throw new Error('diagnostics must never reach the transport');
  };
  const post = (body: string, token = 'synthetic-token') =>
    ingestHttp(
      new Request('http://local/api/ingest', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': reportFailureContentType },
        body,
      }),
      store,
      { receive } as unknown as Transport,
    );
  try {
    const accepted = JSON.stringify({ phase: 'upload', code: 'http_status', status: 507 });
    expect((await post(accepted, 'wrong')).status).toBe(401);
    expect((await post('{"phase":"ack","code":"synthetic-private-data"}')).status).toBe(400);
    expect((await post('{"phase":"ack","code":"invalid_ack","prompt":"private"}')).status).toBe(
      400,
    );
    expect((await post('{"phase":"ack","code":"http_status","status":507}')).status).toBe(400);
    expect((await post('{"phase":"upload","code":"http_status","status":202}')).status).toBe(400);
    expect((await post('{broken')).status).toBe(400);
    expect((await post(' '.repeat(257))).status).toBe(413);
    expect(log).not.toHaveBeenCalled();

    expect((await post(accepted)).status).toBe(204);
    expect((await post('{"phase":"prepare","code":"profile_budget"}')).status).toBe(204);
    expect(log.mock.calls.map((call) => JSON.parse(String(call[0])))).toEqual([
      { event: 'report_failed', phase: 'upload', code: 'http_status', status: 507 },
      { event: 'report_failed', phase: 'prepare', code: 'profile_budget' },
    ]);
    expect(JSON.stringify(outcome.mock.calls)).not.toContain('synthetic-private-data');
  } finally {
    log.mockRestore();
    outcome.mockRestore();
  }
});
test('ingest success/rejection logs never serialize request content, credentials, headers or exception text', async () => {
  const logs: string[] = [];
  const info = spyOn(console, 'info').mockImplementation((value) => {
    logs.push(String(value));
  });
  const errors = spyOn(console, 'error').mockImplementation((value) => {
    logs.push(String(value));
  });
  const secret = 'SENSITIVE-prompt-image-ciphertext-password-token';
  const store = {
    config: { ingestToken: secret, maxBodyBytes: 1024 },
    ingest: async () => ({ id: 1, hash: 'synthetic', duplicate: false }),
  } as unknown as Ledger;
  const request = (auth = secret) =>
    new Request('http://local/api/ingest', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + auth,
        'content-type': 'application/json',
        'x-secret': secret,
      },
      body: JSON.stringify({ prompt: secret, encrypted_content: secret }),
    });
  const receiver = { receive: async () => ({ state: 'complete' }) } as unknown as Transport;
  const call = (req: Request) => ingestHttp(req, store, receiver);
  try {
    expect((await call(request())).status).toBe(200);
    expect((await call(request('wrong-' + secret))).status).toBe(401);
    receiver.receive = async () => {
      throw new Error(secret);
    };
    expect((await call(request())).status).toBe(500);
    receiver.receive = async () => {
      throw new LedgerError(400, secret);
    };
    expect((await call(request())).status).toBe(400);
    expect(logs.length).toBe(5);
    expect(logs.join('')).not.toContain(secret);
    expect(logs.join('')).not.toContain('encrypted_content');
    expect(logs.join('')).not.toContain('authorization');
    const outcomes = logs
      .map((line) => JSON.parse(line))
      .filter((line) => line.event === 'ingest_outcome');
    expect(outcomes.map((line) => line.code)).toEqual([
      'stored',
      'ingest_auth_required',
      'internal_error',
      'internal_error',
    ]);
  } finally {
    info.mockRestore();
    errors.mockRestore();
  }
});

test('dashboard query timeouts are retryable and user cancellation is silent', async () => {
  const db = new TestDatabase(fixtureUrl());
  const store = { db, config: { adminUser: 'admin', adminPassword: 'test' } } as unknown as Ledger;
  const controller = new AbortController();
  const request = new Request('http://local/api/activity', {
    headers: { authorization: 'Basic ' + btoa('admin:test') },
    signal: controller.signal,
  });
  const log = spyOn(console, 'error').mockImplementation(() => {});
  try {
    const timeout = await adminHttp(request, store, 'activity_overview', async () => {
      await db.exec("SET LOCAL statement_timeout='20ms'");
      return db.query('SELECT pg_sleep(1)').get();
    });
    expect(timeout.status).toBe(503);
    expect(await timeout.json()).toEqual({ error: 'query_timeout' });
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({
      code: 'query_timeout',
      category: 'postgres_timeout',
    });
    controller.abort();
    const cancel = await adminHttp(request, store, 'activity_overview', () =>
      db.query('SELECT 1').get(),
    );
    expect(cancel.status).toBe(499);
    expect(log).toHaveBeenCalledTimes(1);
  } finally {
    log.mockRestore();
  }
});
