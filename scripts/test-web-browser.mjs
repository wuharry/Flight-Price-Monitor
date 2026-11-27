// UI integration test with explicit mocked Supabase responses. RLS is tested separately in PostgreSQL.
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
const built = spawnSync(process.execPath, ['scripts/build-web.mjs'], { env: { ...process.env, SUPABASE_URL: 'https://testproject.supabase.co', SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_test_only' }, encoding: 'utf8' });
assert.equal(built.status, 0, built.stderr);
const files = { '/': ['index.html','text/html'], '/app.js': ['app.js','text/javascript'], '/style.css': ['style.css','text/css'] };
const server = createServer(async (req,res) => { const file = files[req.url] || (/^\/app\.[a-f0-9]{16}\.js$/.test(req.url) ? [req.url.slice(1), 'text/javascript'] : null); if (!file) {res.writeHead(404);res.end();return;} res.setHeader('Content-Type',file[1]);res.end(await readFile('web-dist/'+file[0])); });
await new Promise(r => server.listen(0,'127.0.0.1',r));
const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || (process.platform === 'darwin' ? 'chrome' : 'msedge'), headless: true });
try {
 const page = await browser.newPage({viewport:{width:1280,height:900}}); const errors=[]; page.on('pageerror',e=>errors.push(e.message));
 const user={id:'10000000-0000-4000-8000-000000000001',email:'first-user@example.com',aud:'authenticated',role:'authenticated',email_confirmed_at:new Date().toISOString(),app_metadata:{},user_metadata:{},created_at:new Date().toISOString()};
 const access=['e30',Buffer.from(JSON.stringify({sub:user.id,exp:Math.floor(Date.now()/1000)+3600,role:'authenticated'})).toString('base64url'),'test'].join('.');
 let rules=[], historyRows=[], trendRows=[], jobs=[], fareDispatches = 0;
 await page.route('https://testproject.supabase.co/**',async route=>{
  const req=route.request(),url=new URL(req.url());let data={};
  if(url.pathname==='/auth/v1/token') data={access_token:access,refresh_token:'test-refresh',token_type:'bearer',expires_in:3600,user};
  else if(url.pathname==='/auth/v1/user') data=user;
  else if(url.pathname==='/auth/v1/logout') data={};
  else if(url.pathname==='/rest/v1/rpc/get_cloud_schedule_status') data={
   enabled:true,eligible:true,homeOnline:true,timeZone:'Asia/Taipei',roundMinutes:20,
   roundStarts:['08:00','11:00','14:00','17:00','20:00','23:00'],checksPerRulePerDay:6,scheduledDailyLimit:30,manualDailyLimit:2
  };
  else if(url.pathname==='/rest/v1/rpc/dashboard_price_history') {
   const filter = req.postDataJSON().p_rule_id;
   data = historyRows.map(row => ({...row,in_history:!filter || row.watch_rule_id===filter}));
  }
  else if(url.pathname==='/rest/v1/rpc/dashboard_price_trends') data = trendRows;
  else if(url.pathname==='/functions/v1/cloud-check') { fareDispatches++; }
  else if(url.pathname==='/rest/v1/watch_rules') {
   if(req.method()==='POST'){const b=req.postDataJSON();rules.push({...b,id:'20000000-0000-4000-8000-000000000002',created_at:new Date().toISOString()});data={id:rules[0].id};}
   else if(req.method()==='PATCH'){Object.assign(rules[0],req.postDataJSON());data={id:rules[0].id};}
   else data=rules;
  } else if(url.pathname==='/rest/v1/price_history') data=historyRows;
  else if(url.pathname==='/rest/v1/cloud_check_jobs') data=jobs.filter(job=>'eq.'+job.watch_rule_id===url.searchParams.get('watch_rule_id'));
  await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(data)});
 });
 await page.goto('http://127.0.0.1:'+server.address().port+'/');
 await mkdir('artifacts/website',{recursive:true});await page.screenshot({path:'artifacts/website/login.png',fullPage:true});
 await page.locator('#login-email').fill(user.email);await page.locator('#login-password').fill('test-password-only');await page.locator('#login').click();
 await page.locator('#dashboard').waitFor({state:'visible'});
 await page.locator('#schedule-title').filter({hasText:'自動追蹤已開啟'}).waitFor();
 assert.match(await page.locator('#enabled-help').innerText(), /每小時一次/);
 await page.locator('[name=departure_date]').fill('2027-02-10');await page.locator('[name=target_price]').fill('6500');
 await page.getByRole('button',{name:'儲存行程',exact:true}).click();
 assert.equal(rules.length,0,'Round trips require a return date');
 await page.locator('.duration-chip-btn[data-days="4"]').click();
 assert.equal(await page.locator('[name=return_date]').inputValue(),'2027-02-14');
 await page.locator('#btn-trip-oneway').click();
 assert.equal(await page.locator('[name=return_date]').inputValue(),'');
 assert.equal(await page.locator('[name=return_date]').evaluate(el=>el.required),false);
 await page.locator('#btn-trip-round').click();
 await page.locator('.duration-chip-btn[data-days="4"]').click();
 await page.locator('[name=adults]').fill('2');
 assert.match(await page.locator('.notify-policy').innerText(),/7 天內要再便宜 2%（最多 NT\$200；若你在進階設定填了更小的降價門檻/);
 await page.locator('[name=baggage_estimate]').fill('2400');
 await page.getByRole('button',{name:'儲存行程',exact:true}).click();await page.locator('.watch').waitFor();
 assert.equal(rules[0].user_id,user.id);
 assert.equal(rules[0].baggage_estimate,2400);
 assert.equal(rules[0].provider,'google-flights');
 const booking=new URL(await page.locator('.watch .airline-link-btn').getAttribute('href'));
 assert.equal(booking.searchParams.get('returnDate'),'2027-02-14');
 assert.equal(booking.searchParams.get('adult'),'2');
 assert.equal(booking.searchParams.get('outbound'),'TPE-NRT');
 await page.locator('[name=departure_date]').fill('2027-12-01');
 await page.locator('[name=departure_date]').blur();
 await page.getByRole('button',{name:'編輯',exact:true}).click();
 assert.equal(await page.locator('[name=return_date]').getAttribute('min'),'2027-02-10','Editing must replace stale date limits');
 await page.getByRole('button',{name:'停用',exact:true}).click();await page.getByRole('button',{name:'啟用',exact:true}).waitFor();
 assert.equal(rules[0].enabled,false);
 assert.equal(await page.locator('[name=enabled]').isChecked(),false,'Card toggle must update the edited form');
 await Promise.all([
  page.waitForResponse(res=>res.request().method()==='POST' && res.url().includes('/rpc/dashboard_price_history')),
  page.getByRole('button',{name:'儲存行程',exact:true}).click(),
 ]);
 assert.equal(rules[0].enabled,false,'Saving must preserve paused state');
 // The first persisted quote predates the airline field. Editing to Peach must preserve its attribution.
 historyRows=[{watch_rule_id:rules[0].id,currency:'TWD',price:5000,checked_at:new Date().toISOString(),result:{
   provider:'google-flights',origin:'TPE',destination:'NRT',departureDate:'2027-02-10',returnDate:'2027-02-14',
   adults:2,bookingUrl:'https://www.google.com/travel/flights/booking?tfs=oldTigerair'
 }}];
 await page.locator('select[name=airline]').selectOption('MM');
 await page.getByRole('button',{name:'儲存行程',exact:true}).click();
 await page.locator('.watch-source').filter({hasText:'樂桃航空'}).waitFor();
 assert.equal(rules[0].airline,'MM');
 assert.match(await page.locator('.history-source').textContent(),/虎航參考價/);
 assert.equal(new URL(await page.locator('.watch .airline-link-btn').getAttribute('href')).hostname,'www.flypeach.com');
 await page.getByRole('button',{name:'編輯',exact:true}).click();
 assert.equal(await page.locator('select[name=airline]').inputValue(),'MM');
 assert.equal(await page.locator('.fare-summary').count(),0,'previous airline price must not reappear on the edited rule');
 const peach=rules[0], tiger={...peach,id:'20000000-0000-4000-8000-000000000003',airline:'IT'};
 const different={...tiger,id:'20000000-0000-4000-8000-000000000004',adults:1};
 const unmatched={...tiger,id:'20000000-0000-4000-8000-000000000005',departure_date:'2027-03-01',return_date:'2027-03-05',
   enabled:false,disabled_reason:'no-matching-itinerary'};
 rules.push(tiger,different,unmatched);
 const sample=(rule, price, minutes)=>({
   watch_rule_id:rule.id,price,currency:'TWD',checked_at:new Date(Date.now()-minutes*60000).toISOString(),
   result:{...historyRows[0].result,airline:rule.airline,adults:rule.adults,currency:'TWD',
    bookingUrl:'https://www.google.com/travel/flights/booking?tfs=sample&tracking=omit',
    legs:[{origin:'TPE',destination:'NRT',departureTimeLabel:'上午 10:00',arrivalTimeLabel:'下午 2:30'}]}
 });
 historyRows=[sample(peach,5200,15), sample(tiger,5800,30),sample(different,3100,45),sample(peach,5500,60)];
 jobs=[{id:'job',watch_rule_id:peach.id,status:'failed',error_code:'source-rate-limited',finished_at:new Date().toISOString()}];
 trendRows=[{watch_rule_id:peach.id,samples:3,latest_price:'5200',previous_price:'5500',lowest_price:'4800',
   lowest_checked_at:'2026-11-20T04:00:00Z',daily:[{day:'2026-11-20',low:4800},{day:'2026-11-24',low:5500},{day:'2026-11-27',low:5200}]}];
 await page.locator('#refresh').click();
 const card=page.locator('.watch').filter({has:page.locator('.watch-source',{hasText:'樂桃'})});
 await card.locator('.fare-summary').filter({hasText:'5,200'}).waitFor();
 assert.match(await card.locator('.fare-summary').innerText(),/平均每人約 NT\$2,600.*低於預算 NT\$1,300/);
 const summaryText=await card.locator('.fare-summary').innerText();
 assert.match(summaryText,/比上次便宜 NT\$300/);
 assert.match(summaryText,/追蹤以來最低 NT\$4,800（11\/20）/);
 assert.match(summaryText,/含托運行李預估約 NT\$7,600（行李 NT\$2,400）/);
 assert.match(summaryText,/近 30 天每日最低 NT\$4,800～NT\$5,500/);
 assert.equal(await card.locator('.fare-sparkline polyline').getAttribute('points'),'2,33 91.1,3 158,15.9');
 assert.match(await card.locator('.fare-sparkline svg').getAttribute('aria-label'),/最低 NT\$4,800，最高 NT\$5,500/);
 const pausedCard=page.locator('.watch').filter({has:page.locator('.rule-paused-notice')});
 assert.equal(await pausedCard.count(),1,'only the automatically paused rule explains its pause');
 assert.match(await pausedCard.locator('.rule-paused-notice').innerText(),/連續 3 次查不到/);
 assert.match(await pausedCard.locator('.badge').innerText(),/已自動暫停/);
 assert.match(await card.locator('.cloud-job-status').innerText(),/未完成/);
 assert.equal(await page.locator('.compare-fare').count(),2,'different passenger count must not enter comparison');
 assert.match(await page.locator('.compare-fare').first().innerText(),/樂桃航空/);
 await card.getByRole('button',{name:'票價紀錄'}).click();
 await page.locator('#history-insight').filter({hasText:'比上次便宜 NT$300'}).waitFor();
 assert.match(await page.locator('#history-insight').innerText(),/這 2 筆/);
 await page.evaluate(()=>{
   Object.defineProperty(navigator,'share',{configurable:true,value:async ()=>{throw Error('Desktop should offer a copy');}});
   Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async text=>{window.copiedFare=text;}}});
 });
 await card.getByRole('button',{name:'分享給家人'}).click();
 const copied=await page.evaluate(()=>window.copiedFare);
 assert.match(copied,/樂桃航空/); assert.match(copied,/2 人含稅參考總價 NT\$5,200/);
 assert.match(copied,/含托運行李預估約 NT\$7,600/);
 assert.match(copied,/2027-02-10.*2027-02-14/); assert.match(copied,/tfs=sample/);
 assert.doesNotMatch(copied,/tracking=|example.com|20000000/);
 await page.screenshot({path:'artifacts/website/dashboard.png',fullPage:true});
 await page.setViewportSize({width:390,height:844});assert.ok(await page.evaluate('document.documentElement.scrollWidth <= innerWidth'));
 await page.evaluate(()=>Object.defineProperty(navigator,'share',{configurable:true,value:async payload=>{window.sharedFare=payload;}}));
 await card.getByRole('button',{name:'分享給家人'}).click();
 const shared=await page.evaluate(()=>window.sharedFare);
 assert.match(shared.text,/台灣時間/);
 assert.equal(shared.url,'https://www.google.com/travel/flights/booking?tfs=sample');
 assert.equal(fareDispatches,0,'reading, comparing and sharing existing fares must not trigger a fare lookup');
 await page.screenshot({path:'artifacts/website/mobile.png',fullPage:true});
 await card.screenshot({path:'artifacts/website/mobile-fare.png'});
 await page.locator('#comparison').screenshot({path:'artifacts/website/mobile-comparison.png'});
 await page.locator('#logout').click();await page.locator('#auth').waitFor({state:'visible'});
 assert.equal(await page.locator('.watch').count(),0);assert.deepEqual(errors,[]);
 console.log('PASS: login, required return date, trip toggles, duration shortcuts, booking parameters, owned rule, edit date limits, pause/save consistency, airline edit, historical quote attribution, fare summaries, comparison, baggage estimate, price trend and sparkline, automatic pause notice, clipboard and native sharing, logout, mobile layout. Supabase HTTP mocked; no live email sent.');
} finally {await browser.close();await new Promise(r=>server.close(r));}
