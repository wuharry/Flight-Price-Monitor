import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { createCloudCheckHandler, type CloudCheckDependencies } from '../supabase/functions/cloud-check/handler.js';

async function database() {
  const db = new PGlite();
  await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth; create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz);
    create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
    grant usage on schema auth to authenticated; grant execute on function auth.uid() to authenticated;`);
  // Freeze the database clock, not the implementation, so Taipei midnight/month boundaries cannot skip assertions.
  await db.exec(`create or replace function pg_catalog.now() returns timestamptz language sql stable
    as $$ select '2026-11-02T04:00:00Z'::timestamptz $$;`);
  for (const path of ['src/db/schema.sql', 'src/db/multi-user.sql', 'src/db/cloud-check.sql', 'src/db/cloud-check.sql']) await db.exec(await readFile(path, 'utf8'));
  const alice = randomUUID(), bob = randomUUID(), unverified = randomUUID();
  await db.query('insert into auth.users values ($1,$2,now()),($3,$4,now()),($5,$6,null)',
    [alice, 'uncle@example.com', bob, 'owner@example.com', unverified, 'other@example.com']);
  const rules = [randomUUID(), randomUUID(), randomUUID()];
  for (const [i, owner] of [alice, bob, unverified].entries()) await db.query(
    "insert into watch_rules(id,user_id,provider,origin,destination,departure_date) values ($1,$2,'google-flights','TPE','NRT',now()::date+30)", [rules[i],owner]);
  const service = () => db.exec('reset role; set role service_role');
  const asUser = async (id: string) => { await db.exec('reset role'); await db.query("select set_config('request.jwt.claim.sub',$1,false)", [id]); await db.exec('set role authenticated'); };
  const reserve = async (rule: string, owner: string) => (await db.query<{job: {jobId: string; remainingToday: number; remainingMonth: number}}>(
    'select reserve_cloud_check_job($1,$2,$3::text[]) job', [rule,owner,['uncle@example.com','owner@example.com']])).rows[0].job;
  return { db, alice, bob, unverified, rules, service, asUser, reserve };
}

test('claimed quotes persist the actual mail decision and leave previously sent alerts intact', async () => {
  const { db, alice, rules, service, reserve } = await database();
  try {
    await service();
    const rule = rules[0], job = await reserve(rule, alice);
    await db.query("select claim_cloud_check_job($1,'runA')", [job.jobId]);
    const record = async (hasAlert: boolean) => {
      const history = {id: randomUUID(), watchRuleId: rule, price: 5200, searchKey: 'sample', currency:'TWD',
        checkedAt: '2026-11-02T04:00:00Z', result: {}};
      const alert = hasAlert ? {id: randomUUID(), watchRuleId:rule, price:5200, searchKey:'sample',
        type:'below_target', createdAt:history.checkedAt, payload:{trigger:{reason:'within budget'}}} : null;
      await db.query("select record_claimed_price_check($1,'runA',$2,$3,$4)", [job.jobId, alice, history, alert]);
      return (await db.query<{reason:string}>('select notification_reason reason from cloud_check_jobs where id=$1',[job.jobId])).rows[0].reason;
    };
    assert.equal(await record(false), 'no-alert');
    assert.equal(await record(true), 'queued');
    assert.equal(await record(true), 'duplicate-pending');
    await db.query("update alerts set status='sent',sent_at=now()");
    assert.equal(await record(true), 'duplicate-sent');
    assert.equal((await db.query('select id from alerts')).rows.length, 1);
    // The same fare a day later stays quiet; after 7 days it is reminded once.
    await db.query("update alerts set created_at=now()-interval '25 hours',sent_at=now()-interval '25 hours'");
    assert.equal(await record(true), 'duplicate-sent');
    await db.query("update alerts set created_at=now()-interval '8 days',sent_at=now()-interval '8 days'");
    assert.equal(await record(true), 'queued');
  } finally { await db.close(); }
});

test('dashboard keeps sparse matching fares outside the latest 100 and respects ownership', async () => {
  const { db, alice, bob, rules, asUser } = await database();
  try {
    const [sparse, other] = rules, busy = randomUUID();
    await db.query("insert into watch_rules(id,user_id,provider,origin,destination,departure_date) values ($1,$2,'google-flights','TPE','NRT',now()::date+30)", [busy,alice]);
    const quote = {provider:'google-flights', origin:'TPE', destination:'NRT', departureDate:'2026-12-02', adults:1};
    await db.query("insert into price_history(watch_rule_id,price,result,checked_at) values ($1,4000,$2,now()-interval '1 day'),($3,3000,$2,now())", [sparse,quote,other]);
    await db.query("insert into price_history(watch_rule_id,price,result) select $1,5000,$2 from generate_series(1,105)",[busy,quote]);
    await asUser(alice);
    const rows = (await db.query<{watch_rule_id:string;in_history:boolean}>('select * from dashboard_price_history()')).rows;
    assert.equal(rows.filter(r=>r.in_history).length, 100);
    assert.ok(rows.some(r=>r.watch_rule_id===sparse && !r.in_history));
    assert.ok(rows.every(r=>r.watch_rule_id!==other));
    const filtered = (await db.query<{watch_rule_id:string;in_history:boolean}>('select * from dashboard_price_history($1)',[sparse])).rows;
    assert.equal(filtered.filter(r=>r.in_history).length,1);
    assert.ok(filtered.some(r=>r.watch_rule_id===busy && !r.in_history));
    await db.query("update watch_rules set airline='MM' where id=$1",[sparse]);
    assert.ok(!(await db.query('select id from dashboard_price_history() where watch_rule_id=$1',[sparse])).rows.length);
    await asUser(bob);
    assert.ok(!(await db.query('select id from dashboard_price_history($1) where watch_rule_id=$1',[sparse])).rows.length);
  } finally { await db.close(); }
});

test('cloud-check jobs keep ownership, run claims, expiry and quota data private from browser writes', async () => {
  const { db,alice,bob,unverified,rules,service,asUser,reserve } = await database();
  try {
    await asUser(alice);
    await assert.rejects(reserve(rules[0],alice), /permission denied/);
    await db.exec('reset role; set role anon');
    await assert.rejects(db.query('select * from cloud_check_jobs'), /permission denied/);
    await service();
    await assert.rejects(db.query('select reserve_cloud_check_job($1,$2)',[rules[0],alice]), /cloud_check_not_allowed/);
    await assert.rejects(db.query('select reserve_cloud_check_job($1,$2,null)',[rules[0],alice]), /cloud_check_not_allowed/);
    await assert.rejects(db.query('select reserve_cloud_check_job($1,$2,$3::text[])',[rules[0],alice,[]]), /cloud_check_not_allowed/);
    await assert.rejects(reserve(rules[1],alice), /cloud_check_not_allowed/);
    await assert.rejects(reserve(rules[2],unverified), /cloud_check_not_allowed/);
    const job = await reserve(rules[0],alice);
    assert.equal(job.remainingToday,1); assert.equal(job.remainingMonth,61);
    await assert.rejects(reserve(rules[1],bob), /cloud_check_busy/);
    await asUser(bob);
    assert.equal((await db.query('select * from cloud_check_jobs')).rows.length,0);
    await asUser(alice);
    assert.equal((await db.query('select * from cloud_check_jobs')).rows.length,1);
    await assert.rejects(db.query("update cloud_check_jobs set status='succeeded' where id=$1",[job.jobId]),/permission denied/);
    await assert.rejects(db.query('select claim_cloud_check_job($1,$2)',[job.jobId,'runA']),/permission denied/);
    await service();
    await db.query("update watch_rules set airline='MM' where id=$1", [rules[0]]);
    const claim = (await db.query<{job: {watch_rule: {id: string; userId: string; airline: string}; expires_at: string}}>(
      'select claim_cloud_check_job($1,$2) job',[job.jobId,'runA'])).rows[0].job;
    assert.equal(claim.watch_rule.airline, 'MM');
    assert.equal(claim.watch_rule.id,rules[0]); assert.equal(claim.watch_rule.userId,alice);
    await assert.rejects(db.query('select claim_cloud_check_job($1,$2)',[job.jobId,'runA']),/not_claimable/);
    await assert.rejects(db.query("select finish_cloud_check_job($1,$2,'succeeded',16088,'TWD',null,'accepted')",[job.jobId,'runB']),/not_running/);
    await db.query("select finish_cloud_check_job($1,$2,'succeeded',16088,'TWD',null,'accepted')",[job.jobId,'runA']);
    await assert.rejects(reserve(rules[1],bob), /cloud_check_cooldown/);
    await db.query("update cloud_check_jobs set created_at=now()-interval '3 minutes' where id=$1",[job.jobId]);
    const next = await reserve(rules[1],bob);
    await db.query("update cloud_check_jobs set expires_at=now()-interval '1 second',created_at=now()-interval '3 minutes' where id=$1",[next.jobId]);
    await assert.rejects(db.query('select claim_cloud_check_job($1,$2)',[next.jobId,'lateRun']),/not_claimable/);
    await assert.rejects(reserve(rules[0],alice),/daily_limit/);
    await db.query("update cloud_check_jobs set created_at=now()-interval '1 day' where id=$1",[job.jobId]);
    const third = await reserve(rules[0],alice);
    assert.notEqual(third.jobId,next.jobId);
    assert.equal((await db.query<{status: string}>('select status from cloud_check_jobs where id=$1',[next.jobId])).rows[0].status,'expired');
    // Deleting the rule does not erase its consumed quota or let a stale actor claim it.
    await db.query('delete from watch_rules where id=$1',[rules[0]]);
    assert.equal((await db.query('select * from cloud_check_jobs')).rows.length,3);
    await assert.rejects(db.query('select claim_cloud_check_job($1,$2)',[third.jobId,'deletedRule']),/not_allowed/);
  } finally { await db.close(); }
});

test('cloud-check manual reservations count failures against two Taipei daily and 62 rolling-31-day attempts', async () => {
  const { db,alice,rules,service,reserve } = await database();
  try {
    await service();
    await db.query(`insert into cloud_check_jobs(watch_rule_id,user_id,status,created_at,expires_at)
      select $1,$2,'failed',now()-interval '3 minutes',now()-interval '1 hour'
      from generate_series(1,2)`,[rules[0],alice]);
    await assert.rejects(reserve(rules[0],alice),/daily_limit/);
    await db.exec('delete from cloud_check_jobs');
    await db.query(`insert into cloud_check_jobs(watch_rule_id,user_id,status,created_at,expires_at)
      select $1,$2,'failed',now()-interval '30 days',now()-interval '1 hour'
      from generate_series(1,62)`,[rules[0],alice]);
    // These are in October while the clock is in November: a calendar-month reset must not bypass the cap.
    await assert.rejects(reserve(rules[0],alice),/monthly_limit/);
    await db.exec("update cloud_check_jobs set created_at=now()-interval '31 days 1 second'");
    assert.equal((await reserve(rules[0],alice)).remainingMonth,61);
  } finally { await db.close(); }
});

function fixture(overrides: Partial<CloudCheckDependencies> = {}) {
  const calls: Array<{name:string;args:Record<string,unknown>}> = [];
  const posts: Array<{url:string;init?:RequestInit}> = [];
  const jobId = randomUUID(), ruleId = randomUUID(), userId = randomUUID();
  const deps: CloudCheckDependencies = {
    getUser: async () => ({ data:{user:{id:userId,email:'uncle@example.com',email_confirmed_at:new Date().toISOString()}},error:null }),
    rpc: async (name,args) => { calls.push({name,args}); return {data:name==='reserve_cloud_check_job'?{jobId,status:'reserved',remainingToday:7,remainingMonth:239}:null,error:null}; },
    fetch: async (url,init) => { posts.push({url:String(url),init}); return Response.json({data:{id:'run123'}}); },
    actorId:'privateActor',actorToken:'private-token',actorBuild:'0.0.12',
    allowedEmails:['uncle@example.com'],allowedOrigins:['https://wuharry.github.io'],...overrides,
  };
  const request = (body: unknown = {ruleId}, headers: Record<string,string> = {}) => new Request('https://example.supabase.co/functions/v1/cloud-check',{
    method:'POST',headers:{Origin:'https://wuharry.github.io',Authorization:'Bearer valid-user-jwt','Content-Type':'application/json',...headers},body:JSON.stringify(body),
  });
  return {handler:createCloudCheckHandler(deps),calls,posts,jobId,ruleId,userId,request};
}

test('cloud-check Edge rejects unauthenticated, unverified, unapproved and arbitrary Actor input without dispatch', async () => {
  const unconfigured = fixture({allowedEmails:[]});
  assert.equal((await unconfigured.handler(unconfigured.request())).status,503);
  assert.equal(unconfigured.calls.length,0); assert.equal(unconfigured.posts.length,0);
  const missing = fixture();
  assert.equal((await missing.handler(missing.request(undefined,{Authorization:''}))).status,401);
  assert.equal(missing.calls.length,0); assert.equal(missing.posts.length,0);
  for (const user of [{id:randomUUID(),email:'uncle@example.com'}, {id:randomUUID(),email:'stranger@example.com',email_confirmed_at:'2026-01-01'}]) {
    const f = fixture({getUser:async()=>({data:{user},error:null})});
    assert.equal((await f.handler(f.request())).status,403);
    assert.equal(f.calls.length,0); assert.equal(f.posts.length,0);
  }
  const f = fixture();
  assert.equal((await f.handler(f.request({ruleId:f.ruleId,action:'test-email'}))).status,400);
  assert.equal((await f.handler(f.request(undefined,{Origin:'https://evil.example'}))).status,403);
  assert.equal(f.calls.length,0); assert.equal(f.posts.length,0);
});

test('cloud-check Edge starts exactly a bounded jobId action after reservation and keeps token server side', async () => {
  const f = fixture();
  const response = await f.handler(f.request());
  assert.equal(response.status,202);
  assert.equal(f.posts.length,1);
  const sent = JSON.parse(String(f.posts[0].init!.body));
  assert.deepEqual(sent,{action:'website-check',provider:'google-flights',jobId:f.jobId});
  const schema = JSON.parse(await readFile('.actor/input_schema.json','utf8'));
  for (const name of schema.required) assert.ok(name in sent, `API input includes Actor-required ${name}`);
  assert.equal(new URL(f.posts[0].url).searchParams.get('timeout'),'180');
  assert.equal(new URL(f.posts[0].url).searchParams.get('memory'),'1024');
  assert.deepEqual(f.calls.map(call=>call.name),['reserve_cloud_check_job','set_cloud_check_run']);
  assert.equal(f.calls[0].args.p_user_id,f.userId);
  assert.equal(response.headers.get('Access-Control-Allow-Origin'),'https://wuharry.github.io');
  assert.doesNotMatch(await response.text(),/private-token|valid-user-jwt|run123/);
});

test('cloud-check Edge never dispatches rejected reservations or retries uncertain starts', async () => {
  for (const code of ['cloud_check_not_allowed','cloud_check_busy','cloud_check_cooldown','cloud_check_daily_limit','cloud_check_monthly_limit']) {
    const f=fixture({rpc:async()=>({data:null,error:{message:code}})});
    const response=await f.handler(f.request());
    assert.ok([403,409,429].includes(response.status)); assert.equal(f.posts.length,0);
  }
  let dispatches=0;
  const f=fixture({fetch:async()=>{dispatches++;throw new Error('sensitive request details');}});
  const response=await f.handler(f.request());
  assert.equal(response.status,202); assert.equal(dispatches,1);
  assert.deepEqual(f.calls.map(call=>call.name),['reserve_cloud_check_job']);
  assert.equal((await response.json() as {dispatch:string}).dispatch,'unconfirmed');
});

test('Edge dispatches once only when an unclaimed home job is atomically routed to cloud', async () => {
  for (const cloud of [true,false,null]) {
    const jobId=randomUUID();
    let waits=0;
    const f=fixture({ waitForHomePickup:async()=>{waits++;}, rpc:async name => {
      if (name==='reserve_cloud_check_job') return {data:{jobId,executor:'home'},error:null};
      if (name==='route_unclaimed_home_job') return {data:cloud,error:cloud===null?{message:'lost reply'}:null};
      return {data:null,error:null};
    }});
    const response=await f.handler(f.request());
    assert.equal(((await response.json()) as {dispatch:string}).dispatch,cloud===null?'unconfirmed':cloud?'started':'home');
    assert.equal(waits,1); assert.equal(f.posts.length,cloud?1:0);
  }
});

test('three unmatched attempts in a row pause the rule, and only the pausing worker learns the owner address', async () => {
  const { db, alice, rules, service, asUser } = await database();
  try {
    const rule = rules[0];
    let minute = 0;
    // Each attempt is a claimed job finished by its worker; null means a quote was found.
    const attempt = async (code: string | null) => {
      const id = randomUUID(), run = 'run' + (++minute);
      await db.query(`insert into cloud_check_jobs(id,watch_rule_id,user_id,trigger_source,status,run_id,created_at,started_at,expires_at)
        values ($1,$2,$3,'scheduled','running',$4,now()+make_interval(mins=>$5),now(),now()+interval '1 day')`, [id, rule, alice, run, minute]);
      await db.query('select finish_cloud_check_job($1,$2,$3,$4,$5,$6,$7)', code ? [id, run, 'failed', null, null, code, 'not-triggered']
        : [id, run, 'succeeded', 5000, 'TWD', null, 'not-triggered']);
      return { id, run };
    };
    const state = async () => (await db.query<{enabled:boolean;disabled_reason:string|null;disabled_by_job:string|null}>(
      'select enabled,disabled_reason,disabled_by_job from watch_rules where id=$1', [rule])).rows[0];
    const recipient = async (job: {id:string;run:string}) => (await db.query<{email:string|null}>(
      'select auto_disabled_rule_recipient($1,$2) email', [job.id, job.run])).rows[0].email;
    await service();
    await attempt('no-matching-itinerary'); await attempt('no-matching-itinerary');
    assert.equal((await state()).enabled, true, 'two misses are not enough');
    await attempt(null);
    await attempt('no-matching-itinerary'); await attempt('no-matching-itinerary');
    assert.equal((await state()).enabled, true, 'a found quote breaks the run');
    await attempt('worker-failed');
    const before = await attempt('no-matching-itinerary');
    assert.equal((await state()).enabled, true, 'another failure also breaks the run');
    await attempt('no-matching-itinerary');
    const pausing = await attempt('no-matching-itinerary');
    assert.deepEqual(await state(), { enabled: false, disabled_reason: 'no-matching-itinerary', disabled_by_job: pausing.id });
    assert.equal(await recipient(pausing), 'uncle@example.com');
    assert.equal(await recipient({ ...pausing, run: 'other' }), null);
    assert.equal(await recipient(before), null);
    assert.equal((await db.query<{error_code:string}>('select error_code from cloud_check_jobs where id=$1', [pausing.id])).rows[0].error_code, 'no-matching-itinerary');
    await asUser(alice);
    await assert.rejects(db.query('select auto_disabled_rule_recipient($1,$2)', [pausing.id, pausing.run]), /permission denied/);
    await assert.rejects(db.query("update watch_rules set disabled_reason=null where id=$1", [rule]), /permission denied/);
    // Turning the rule back on clears the reason, and misses from before that no longer count.
    await db.query('update watch_rules set enabled=true where id=$1', [rule]);
    assert.deepEqual(await state(), { enabled: true, disabled_reason: null, disabled_by_job: null });
    // The database clock is frozen, so date the earlier attempts before the re-enable explicitly.
    await db.exec('reset role');
    await db.query("update cloud_check_jobs set created_at=created_at-interval '1 day' where watch_rule_id=$1", [rule]);
    await service();
    await attempt('no-matching-itinerary'); await attempt('no-matching-itinerary');
    assert.equal((await state()).enabled, true);
    await attempt('no-matching-itinerary');
    assert.equal((await state()).disabled_reason, 'no-matching-itinerary');
  } finally { await db.close(); }
});

test('price trends cover only comparable owned quotes: newest, previous, lowest and each Taipei day', async () => {
  const { db, alice, bob, rules, asUser } = await database();
  try {
    const [mine, theirs] = rules;
    const quote = { provider: 'google-flights', origin: 'TPE', destination: 'NRT', departureDate: '2026-12-02', adults: 1 };
    const add = (rule: string, price: number, hoursAgo: number, result: object = quote) => db.query(
      "insert into price_history(watch_rule_id,price,result,checked_at) values ($1,$2,$3,now()-make_interval(hours=>$4))", [rule, price, result, hoursAgo]);
    await add(mine, 3000, 24 * 40); // Outside the 30-day chart, still the lowest since tracking began.
    await add(mine, 5200, 72); await add(mine, 5000, 64); // Same Taipei day (10/30): the chart keeps 5000.
    await add(mine, 5100, 24); await add(mine, 5050, 0);
    await add(mine, 1000, 1, { ...quote, departureDate: '2026-12-03' }); // Earlier dates: not comparable.
    await add(theirs, 900, 1);
    await asUser(alice);
    const rows = (await db.query<Record<string, unknown>>('select * from dashboard_price_trends()')).rows;
    assert.equal(rows.length, 1);
    const trend = rows[0];
    assert.equal(trend.watch_rule_id, mine);
    assert.equal(trend.samples, 5);
    assert.equal(Number(trend.latest_price), 5050);
    assert.equal(Number(trend.previous_price), 5100);
    assert.equal(Number(trend.lowest_price), 3000);
    assert.deepEqual((trend.daily as {day:string;low:number}[]).map(day => [day.day, Number(day.low)]),
      [['2026-10-30', 5000], ['2026-11-01', 5100], ['2026-11-02', 5050]]);
    await asUser(bob);
    const others = (await db.query<{watch_rule_id:string;samples:number}>('select * from dashboard_price_trends()')).rows;
    assert.deepEqual(others.map(row => [row.watch_rule_id, row.samples]), [[theirs, 1]]);
    await db.exec('reset role; set role anon');
    await assert.rejects(db.query('select * from dashboard_price_trends()'), /permission denied/);
  } finally { await db.close(); }
});

test('a claimed rule carries its baggage estimate to the worker', async () => {
  const { db, alice, rules, service, reserve } = await database();
  try {
    await db.query('update watch_rules set baggage_estimate=2400 where id=$1', [rules[0]]);
    await service();
    const job = await reserve(rules[0], alice);
    const claimed = (await db.query<{job:{watch_rule:{baggageEstimate:number}}}>("select claim_cloud_check_job($1,'runA') job", [job.jobId])).rows[0].job;
    assert.equal(Number(claimed.watch_rule.baggageEstimate), 2400);
  } finally { await db.close(); }
});
