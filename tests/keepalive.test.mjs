import test from 'node:test';
import assert from 'node:assert/strict';
import { checkHeartbeat } from '../scripts/supabase-heartbeat.mjs';

const time = '2026-10-27T04:00:00Z';
const settings = { url: 'https://test.supabase.co', key: 'sb_publishable_test', now: () => Date.parse(time) };

test('heartbeat requires a real timestamp and uses only the public API key header', async () => {
  const result = await checkHeartbeat({ ...settings, request: async (url, options) => {
    assert.equal(String(url), settings.url + '/rest/v1/rpc/heartbeat');
    assert.deepEqual(options.headers, { apikey: settings.key, 'Content-Type': 'application/json' });
    assert.equal(options.method, 'POST');
    assert.equal(options.body, '{}');
    return Response.json(time);
  } });
  assert.deepEqual(result, { databaseTime: time, attempts: 1 });
});

test('HTTP 200 with HTML, null or an old timestamp never passes', async () => {
  for (const body of ['<html>unavailable</html>', 'null', '"2026-10-01T00:00:00Z"']) {
    await assert.rejects(checkHeartbeat({ ...settings, request: async () => new Response(body) }), /not return a current database timestamp/);
  }
});

test('missing RPC and authorization failures are actionable and are not retried', async () => {
  for (const [status, code, expected] of [[404, 'PGRST202', /keepalive.sql/], [401, '', /publishable key/], [403, '', /permissions/]]) {
    let calls = 0;
    await assert.rejects(checkHeartbeat({ ...settings, request: async () => {
      calls++; return Response.json({ code, message: 'private response' }, { status });
    }, pause: () => assert.fail('Must not retry configuration errors') }), expected);
    assert.equal(calls, 1);
  }
});

test('temporary failures recover with bounded backoff, persistent ones stop', async () => {
  let calls = 0;
  const pauses = [];
  const result = await checkHeartbeat({ ...settings, pause: async ms => { pauses.push(ms); }, request: async () => {
    calls++;
    if (calls === 1) throw new Error('private network error');
    return calls === 2 ? new Response('', { status: 503 }) : Response.json(time);
  } });
  assert.equal(result.attempts, 3);
  assert.deepEqual(pauses, [2000, 4000]);
  calls = 0;
  await assert.rejects(checkHeartbeat({ ...settings, pause: async () => {}, request: async () => {
    calls++; return new Response('', { status: 503 });
  } }), /HTTP 503/);
  assert.equal(calls, 3);
});

test('invalid settings fail before any request and never surface keys', async () => {
  for (const changes of [{ key: 'sb_secret_private' }, { url: 'http://test.supabase.co' }]) {
    await assert.rejects(checkHeartbeat({ ...settings, ...changes, request: () => assert.fail('Must not send') }), error => {
      assert.doesNotMatch(error.message, /sb_secret_private/); return true;
    });
  }
});
