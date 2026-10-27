import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

test('heartbeat migration is repeatable and exposes no application tables or worker functions', async () => {
  const db = new PGlite();
  try {
    await db.exec('create role anon; create role authenticated; create role service_role bypassrls; create role untrusted;');
    await db.exec(await readFile('src/db/schema.sql', 'utf8'));
    const heartbeat = await readFile('src/db/keepalive.sql', 'utf8');
    await db.exec(heartbeat);
    await db.exec(heartbeat);
    for (const role of ['anon', 'authenticated', 'service_role']) {
      await db.exec(`reset role; set role ${role}`);
      const result = await db.query<{ time: Date }>('select public.heartbeat() as time');
      assert.ok(Number.isFinite(new Date(result.rows[0].time).getTime()));
    }
    await db.exec('reset role; set role anon');
    await assert.rejects(db.query('select * from public.watch_rules'), /permission denied/);
    await assert.rejects(db.query('select * from public.price_history'), /permission denied/);
    await assert.rejects(db.query('select public.acquire_monitor_lock(gen_random_uuid())'), /permission denied/);
    await db.exec('reset role; set role untrusted');
    await assert.rejects(db.query('select public.heartbeat()'), /permission denied/);
    await db.exec('reset role');
    const functionInfo = await db.query<{ elevated: boolean }>("select prosecdef as elevated from pg_proc where oid='public.heartbeat()'::regprocedure");
    assert.equal(functionInfo.rows[0].elevated, false);
  } finally { await db.close(); }
});
