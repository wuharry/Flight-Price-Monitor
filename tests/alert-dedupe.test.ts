import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { decideAlert, renotifyStep, type AlertDecision } from '../src/services/alert.service.js';
import type { AlertRecord, AlertType, PriceHistory } from '../src/types/index.js';

// One table drives both implementations of the repeat-notification rule: decideAlert(), used by the
// local and Apify repositories, and store_price_check() in Supabase. They must never disagree.
const now = Date.parse('2026-11-02T04:00:00Z');
const at = (hoursAgo: number, minutes = 0) => new Date(now - hoursAgo * 3600000 + minutes * 60000).toISOString();
interface Case {
  name: string; price: number; type?: AlertType; target?: number; dropAmount?: number; dropPercent?: number;
  previous?: { price: number; status: 'pending' | 'sent' | 'expired'; hoursAgo: number; searchKey?: string };
  between?: number[]; expected: AlertDecision;
}
const cases: Case[] = [
  { name: 'first notification', price: 6400, expected: 'queued' },
  { name: 'same fare a day later', price: 6400, previous: { price: 6400, status: 'sent', hoursAgo: 30 }, expected: 'duplicate-sent' },
  { name: 'a drop under 2% is not news', price: 6273, previous: { price: 6400, status: 'sent', hoursAgo: 2 }, expected: 'duplicate-sent' },
  { name: 'a 2% drop notifies again', price: 6272, previous: { price: 6400, status: 'sent', hoursAgo: 2 }, expected: 'queued' },
  { name: 'NT$200 is enough on a large fare', price: 29800, previous: { price: 30000, status: 'sent', hoursAgo: 2 }, expected: 'queued' },
  { name: 'NT$199 is not', price: 29801, previous: { price: 30000, status: 'sent', hoursAgo: 2 }, expected: 'duplicate-sent' },
  { name: 'a higher fare still under budget stays quiet', price: 6500, target: 7000,
    previous: { price: 6400, status: 'sent', hoursAgo: 2 }, between: [6450], expected: 'duplicate-sent' },
  { name: 'a waiting notification is not duplicated', price: 6400, previous: { price: 6400, status: 'pending', hoursAgo: 1 }, expected: 'duplicate-pending' },
  { name: 'an expired notification never suppresses', price: 6400, previous: { price: 6400, status: 'expired', hoursAgo: 1 }, expected: 'queued' },
  { name: 'after 7 days the same fare is reminded once', price: 6450, previous: { price: 6400, status: 'sent', hoursAgo: 7 * 24 + 1 }, expected: 'queued' },
  { name: 'back above budget and under again notifies', price: 6450, type: 'below_target', target: 6500,
    previous: { price: 6400, status: 'sent', hoursAgo: 30 }, between: [6800], expected: 'queued' },
  { name: 'staying under budget does not re-arm', price: 6460, type: 'below_target', target: 6500,
    previous: { price: 6400, status: 'sent', hoursAgo: 30 }, between: [6450, 6480], expected: 'duplicate-sent' },
  { name: 'only a budget alert re-arms', price: 6450, type: 'drop_amount', target: 6500,
    previous: { price: 6400, status: 'sent', hoursAgo: 30 }, between: [6800], expected: 'duplicate-sent' },
  { name: "an owner's NT$100 drop threshold still reports a NT$100 fall", price: 6300, type: 'drop_amount', dropAmount: 100,
    previous: { price: 6400, status: 'sent', hoursAgo: 20 }, expected: 'queued' },
  { name: "an owner's 1% threshold still reports a 1% fall", price: 6336, type: 'drop_percent', dropPercent: 1,
    previous: { price: 6400, status: 'sent', hoursAgo: 20 }, expected: 'queued' },
  { name: "a fall below the owner's threshold stays quiet", price: 6337, type: 'drop_percent', dropPercent: 1,
    previous: { price: 6400, status: 'sent', hoursAgo: 20 }, expected: 'duplicate-sent' },
  { name: 'another search never suppresses', price: 6400,
    previous: { price: 6400, status: 'sent', hoursAgo: 2, searchKey: 'other-dates' }, expected: 'queued' },
];

function scenario(item: Case, ruleId: string) {
  const previous: AlertRecord | undefined = item.previous && {
    id: randomUUID(), watchRuleId: ruleId, searchKey: item.previous.searchKey ?? 'key', price: item.previous.price,
    type: 'below_target', createdAt: at(item.previous.hoursAgo), status: item.previous.status,
    ...(item.previous.status === 'sent' ? { sentAt: at(item.previous.hoursAgo, 1) } : {}),
    payload: { trigger: { reason: 'earlier' } } as unknown as AlertRecord['payload'] };
  const history: PriceHistory[] = (item.between ?? []).map((price, index) => ({ id: randomUUID(), watchRuleId: ruleId,
    searchKey: 'key', price, currency: 'TWD', checkedAt: at(item.previous!.hoursAgo, index + 5),
    result: {} as PriceHistory['result'] }));
  const alert: AlertRecord = { id: randomUUID(), watchRuleId: ruleId, searchKey: 'key', price: item.price,
    type: item.type ?? 'below_target', createdAt: at(0), status: 'pending',
    payload: { rule: { targetPrice: item.target, dropAmount: item.dropAmount, dropPercent: item.dropPercent },
      trigger: { reason: 'now' } } as unknown as AlertRecord['payload'] };
  return { previous, history, alert };
}

test("the re-notify step is 2% of the notified fare, at most NT$200, or the owner's smaller drop threshold", () => {
  assert.equal(renotifyStep(6400), 128);
  assert.equal(renotifyStep(6450.5), 130);
  assert.equal(renotifyStep(10000), 200);
  assert.equal(renotifyStep(30000), 200);
  assert.equal(renotifyStep(6400, { dropAmount: 100 }), 100, "an owner's smaller amount wins");
  assert.equal(renotifyStep(6400, { dropAmount: 500 }), 128);
  assert.equal(renotifyStep(6400, { dropPercent: 1 }), 64);
  assert.equal(renotifyStep(1000, { dropPercent: 1.1 }), 11, 'integer arithmetic avoids 11.000000000000002');
});

test('decideAlert follows the shared repeat-notification table', () => {
  for (const item of cases) {
    const { previous, history, alert } = scenario(item, randomUUID());
    assert.equal(decideAlert(alert, previous ? [previous] : [], history), item.expected, item.name);
  }
});

test('store_price_check follows the same table and stores only queued notifications', async () => {
  const db = new PGlite();
  try {
    await db.exec('create role anon; create role authenticated; create role service_role bypassrls;');
    await db.exec(await readFile('src/db/schema.sql', 'utf8'));
    for (const item of cases) {
      const ruleId = randomUUID();
      await db.query("insert into watch_rules(id,origin,destination,departure_date) values ($1,'TPE','NRT','2027-02-10')", [ruleId]);
      const { previous, history, alert } = scenario(item, ruleId);
      if (previous) await db.query(`insert into alerts(id,watch_rule_id,search_key,price,type,status,created_at,sent_at,payload)
        values ($1,$2,$3,$4,'below_target',$5,$6,$7,'{}')`, [previous.id, ruleId, previous.searchKey, previous.price,
        previous.status, previous.createdAt, previous.sentAt ?? null]);
      for (const row of history) await db.query('insert into price_history(id,watch_rule_id,search_key,price,checked_at) values ($1,$2,$3,$4,$5)',
        [row.id, ruleId, row.searchKey, row.price, row.checkedAt]);
      await db.exec('set role service_role');
      const check = { id: randomUUID(), watchRuleId: ruleId, searchKey: 'key', price: item.price, currency: 'TWD',
        checkedAt: alert.createdAt, result: {} };
      const reason = (await db.query<{ reason: string }>('select store_price_check($1,$2) reason', [check, alert])).rows[0].reason;
      await db.exec('reset role');
      assert.equal(reason, item.expected, item.name);
      const stored = (await db.query('select id from alerts where id=$1', [alert.id])).rows.length;
      assert.equal(stored, item.expected === 'queued' ? 1 : 0, item.name);
    }
  } finally { await db.close(); }
});
