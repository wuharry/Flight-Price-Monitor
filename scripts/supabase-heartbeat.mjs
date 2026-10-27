import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

class HeartbeatError extends Error {
  constructor(message, retryable = false) { super(message); this.retryable = retryable; }
}

function httpFailure(status, code) {
  if (status === 404 && code === 'PGRST202') return new HeartbeatError('heartbeat() is missing from the API schema. Apply src/db/keepalive.sql and reload the PostgREST schema.');
  if (status === 401) return new HeartbeatError('HTTP 401: check the project URL and publishable key.');
  if (status === 403) return new HeartbeatError('HTTP 403: check API access and heartbeat() execute permissions.');
  return new HeartbeatError(`HTTP ${status}: database heartbeat failed; check project status and API availability.`, status === 408 || status === 429 || status >= 500);
}

export async function checkHeartbeat({ url, key, request = fetch, pause = delay, now = Date.now }) {
  let endpoint;
  try {
    endpoint = new URL(url);
    if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password) throw new Error();
    endpoint = new URL('/rest/v1/rpc/heartbeat', endpoint.origin);
  } catch { throw new HeartbeatError('Set SUPABASE_URL to the HTTPS project API URL.'); }
  if (!/^sb_publishable_[A-Za-z0-9_-]+$/.test(key ?? '')) throw new HeartbeatError('Set SUPABASE_PUBLISHABLE_KEY to a publishable key; do not use an elevated key.');

  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      let response, body;
      try {
        response = await request(endpoint, {
          method: 'POST', headers: { apikey: key, 'Content-Type': 'application/json' },
          body: '{}', redirect: 'error', signal: AbortSignal.timeout(20000),
        });
        body = await response.text();
      } catch { throw new HeartbeatError('Network error or timeout while checking the database.', true); }
      let value;
      try { value = JSON.parse(body); } catch { /* Report status first; never log raw response bodies. */ }
      if (response.status !== 200) throw httpFailure(response.status, value?.code);
      if (typeof value !== 'string' || !Number.isFinite(Date.parse(value)) || Math.abs(now() - Date.parse(value)) > 300000) {
        throw new HeartbeatError('HTTP 200 did not return a current database timestamp; heartbeat is not confirmed.');
      }
      return { databaseTime: value, attempts: attempt };
    } catch (error) {
      if (!(error instanceof HeartbeatError) || !error.retryable || attempt === 3) throw error;
      await pause(attempt * 2000);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await checkHeartbeat({ url: process.env.SUPABASE_URL, key: process.env.SUPABASE_PUBLISHABLE_KEY });
    console.log(`[Heartbeat] Database query confirmed at ${result.databaseTime} (attempt ${result.attempts}). This does not confirm flight checks or email delivery.`);
  } catch (error) {
    console.error('[Heartbeat] ' + error.message);
    process.exitCode = 1;
  }
}
