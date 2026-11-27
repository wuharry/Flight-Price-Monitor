import assert from 'node:assert/strict';
import test from 'node:test';
import { blocksManualCheck, checkUnavailableReason, cloudErrorMessage, isActiveJob, isRuleScheduled, jobPresentation, normalizeScheduleStatus, pausedRuleNotice, savedRuleMessage, schedulePresentation, trustedGoogleBookingUrl } from '../web/cloud-check-ui.js';
import { baggageCaption, sparkline, trendCaption } from '../web/quote-view.js';

const now = Date.parse('2026-10-18T12:00:00Z');
const rule = { provider: 'google-flights', enabled: true, departure_date: '2027-02-10' };
const activeJob = { status: 'running', expires_at: '2026-10-18T12:10:00Z' };
const schedule = { enabled: true, eligible: true, timeZone: 'Asia/Taipei',
  roundStarts: ['08:00', '11:00', '14:00', '17:00', '20:00', '23:00'], roundMinutes: 20,
  checksPerRulePerDay: 6, scheduledDailyLimit: 30, manualDailyLimit: 2 };
// What the database reports until its six-round migration is applied.
const twoRoundSchedule = { enabled: true, eligible: true, timeZone: 'Asia/Taipei', windowStart: '09:00', windowEnd: '09:20',
  eveningWindowStart: '21:00', eveningWindowEnd: '21:20', checksPerRulePerDay: 2, scheduledDailyLimit: 10, manualDailyLimit: 2 };

test('daily scheduling requires an explicit valid server status and invited account', () => {
  const { eveningWindowStart, eveningWindowEnd, checksPerRulePerDay, ...legacySchedule } = twoRoundSchedule;
  assert.equal(normalizeScheduleStatus(legacySchedule), null);
  assert.deepEqual(normalizeScheduleStatus(schedule), schedule);
  assert.equal(schedulePresentation(schedule).mode, 'enabled');
  assert.equal(schedulePresentation({ ...schedule, enabled: false }).mode, 'disabled');
  assert.equal(schedulePresentation({ ...schedule, eligible: false }).mode, 'not-eligible');
  for (const invalid of [null, undefined, {}, [], { ...schedule, enabled: 'true' },
    { ...schedule, eligible: 1 }, { ...schedule, timeZone: 'UTC' }, { ...schedule, manualDailyLimit: 200 },
    { ...schedule, roundStarts: schedule.roundStarts.slice(1) }, { ...schedule, roundStarts: [...schedule.roundStarts, '02:00'] },
    { ...schedule, roundStarts: ['08:00,11:00', '14:00', '17:00', '20:00', '23:00'] }, { ...schedule, roundMinutes: 45 },
    { ...schedule, scheduledDailyLimit: 10 }, { ...schedule, checksPerRulePerDay: '2' },
    { ...schedule, checksPerRulePerDay: 0 }, { ...schedule, checksPerRulePerDay: 7 }, { ...schedule, checksPerRulePerDay: 1.5 },
    { ...twoRoundSchedule, windowEnd: '10:00' }, { ...twoRoundSchedule, eveningWindowEnd: '21:45' },
    { ...twoRoundSchedule, checksPerRulePerDay: 3 }, { ...twoRoundSchedule, scheduledDailyLimit: 30 },
    { enabled: true, eligible: true }]) {
    assert.equal(normalizeScheduleStatus(invalid), null);
    assert.equal(schedulePresentation(invalid).mode, 'unknown');
    assert.equal(isRuleScheduled(rule, invalid, '2026-10-18'), false);
  }
});

test('the UI retains the server-selected attempts per rule without inferring frequency from local rules', () => {
  for (const checksPerRulePerDay of [1, 2, 3, 4, 5, 6]) {
    const status = { ...schedule, checksPerRulePerDay };
    assert.equal(normalizeScheduleStatus(status).checksPerRulePerDay, checksPerRulePerDay);
    assert.equal(schedulePresentation(status).mode, 'enabled');
    assert.equal(schedulePresentation(status).checksPerRulePerDay, checksPerRulePerDay);
    assert.equal(isRuleScheduled(rule, status, '2026-10-18'), true);
  }
});

test('home, offline and paused routing each show the relevant schedule', () => {
  const online = { ...schedule, homeOnline:true };
  assert.match(schedulePresentation(online).title,/家用電腦/);
  assert.match(savedRuleMessage(rule,online,'2026-10-18'),/已開始追蹤/);
  assert.match(schedulePresentation({ ...online,homeOnline:false }).title,/雲端備援/);
  assert.equal(schedulePresentation({ ...online,sourcePaused:true }).mode,'paused');
  assert.match(jobPresentation({ ...activeJob,executor:'home' },now).title,/家用電腦/);
});

test('six rounds show every start time, the cutoff for same-day scheduling and the 31-day total', () => {
  const view = schedulePresentation(schedule);
  assert.match(view.title, /每天 6 輪/);
  assert.match(view.detail, /每天 08:00、11:00、14:00、17:00、20:00、23:00 各一輪/);
  assert.match(view.detail, /23:20 後新增從隔天 08:00 開始/);
  assert.match(view.detail, /自動每日最多 30 次、額外手動 2 次，近 31 天合計最多 992 次/);
  assert.match(savedRuleMessage({ ...rule, target_price: 6500 }, schedule, '2026-10-18', 'family@example.com'), /通知 f•••@example.com。可以關閉網頁/);
  assert.match(jobPresentation(null, now, { rule, schedule }).detail, /每天 08:00、11:00、14:00、17:00、20:00、23:00（台灣時間）/);
});

test('the two-round status stays usable until the database migration, and normalizing twice is stable', () => {
  const normalized = normalizeScheduleStatus(twoRoundSchedule);
  assert.deepEqual(normalized.roundStarts, ['09:00', '21:00']);
  const view = schedulePresentation(twoRoundSchedule);
  assert.equal(view.mode, 'enabled');
  assert.match(view.detail, /每天 09:00、21:00 各一輪/);
  assert.match(view.detail, /21:20 後新增從隔天 09:00 開始/);
  assert.match(view.detail, /近 31 天合計最多 372 次/);
  // The page stores the normalized status and presents it again.
  for (const status of [schedule, twoRoundSchedule]) {
    const once = normalizeScheduleStatus(status);
    assert.deepEqual(normalizeScheduleStatus(once), once);
  }
});

test('waiting for daily work requires an enabled future Google rule and confirmed schedule', () => {
  assert.equal(isRuleScheduled(rule, schedule, '2026-10-18'), true);
  for (const ineligible of [{ ...rule, enabled: false }, { ...rule, provider: 'tigerair' },
    { ...rule, departure_date: '2026-10-17' }]) {
    assert.equal(isRuleScheduled(ineligible, schedule, '2026-10-18'), false);
    assert.notEqual(jobPresentation(null, now, { rule: ineligible, schedule }).title, '等待每日查價');
  }
  assert.equal(jobPresentation(null, now, { rule, schedule }).title, '等待每日查價');
  assert.equal(jobPresentation(null, now, { rule, schedule: null }).title, '尚未查價');
  assert.equal(jobPresentation(null, now, { rule, schedule: { ...schedule, eligible: false } }).title, '尚未查價');
  assert.equal(jobPresentation(activeJob, now, { rule, schedule }).tone, 'pending');
  assert.equal(jobPresentation({ status: 'succeeded', total_price: 123 }, now, { rule, schedule }).tone, 'success');
});

test('only an enabled future Google Flights rule can request a cloud check', () => {
  assert.equal(checkUnavailableReason(rule, '2026-10-18'), '');
  assert.match(checkUnavailableReason({ ...rule, provider: 'tigerair' }, '2026-10-18'), /舊版/);
  assert.match(checkUnavailableReason({ ...rule, enabled: false }, '2026-10-18'), /暫停/);
  assert.match(checkUnavailableReason({ ...rule, departure_date: '2026-10-17' }, '2026-10-18'), /日期已過/);
});

test('active status requires an unexpired lease and expired jobs do not promise ongoing work', () => {
  assert.equal(isActiveJob(activeJob, now), true);
  assert.equal(isActiveJob({ ...activeJob, status: 'succeeded' }, now), false);
  assert.equal(isActiveJob({ ...activeJob, expires_at: 'bad-date' }, now), false);
  const expired = { ...activeJob, expires_at: '2026-10-18T12:00:00Z' };
  assert.equal(isActiveJob(expired, now), false);
  assert.equal(jobPresentation(expired, now).tone, 'error');
  assert.match(jobPresentation(activeJob, now).detail, /關閉網頁/);
});

test('while the home worker checks one rule a manual request on a different rule can use cloud fallback', () => {
  const job = { ...activeJob, executor: 'home', trigger_source: 'scheduled', watch_rule_id: 'a' };
  assert.equal(blocksManualCheck([job], 'a', now), true);
  assert.equal(blocksManualCheck([job], 'b', now), false);
  assert.equal(blocksManualCheck([{ ...job, trigger_source: 'manual' }], 'b', now), true);
});

test('preview never claims a message was sent and accepted never claims inbox delivery', () => {
  const done = { status: 'succeeded', total_price: 16088, currency: 'TWD' };
  assert.match(jobPresentation({ ...done, email_status: 'preview' }).detail, /沒有寄出/);
  assert.match(jobPresentation({ ...done, email_status: 'not-triggered' }).detail, /沒有寄出/);
  assert.match(jobPresentation({ ...done, email_status: 'accepted' }).detail, /不代表已送達/);
  assert.match(jobPresentation(done).title, /16,088/);
  const previous = { ...done, started_at: '2027-01-01T12:00:00Z' };
  assert.match(jobPresentation(previous, now, { rule: { updated_at: '2027-01-02T00:00:00Z' } }).title, /先前查價/);
});

test('server error codes get useful messages while arbitrary text is never reflected', () => {
  assert.match(cloudErrorMessage('cloud_check_daily_limit'), /今天/);
  assert.match(cloudErrorMessage('cloud_check_busy'), /正在進行/);
  assert.match(cloudErrorMessage('unauthorized'), /重新登入/);
  assert.equal(cloudErrorMessage('secret password example'), cloudErrorMessage('unknown'));
  assert.equal(cloudErrorMessage('secret password example').includes('password'), false);
});

test('a missing Google reference quote explains the unchanged itinerary and makes no claim about flight existence or old outbox mail', () => {
  const job = { status: 'failed', error_code: 'no-matching-itinerary', email_status: 'not-triggered' };
  const view = jobPresentation(job, now);
  assert.equal(view.tone, 'error');
  assert.match(view.detail, /Google Flights 目前找不到指定航空公司、日期與航線的直飛報價/);
  assert.match(view.detail, /未取得或記錄票價/);
  assert.match(view.detail, /未依此次報價產生新的通知/);
  assert.doesNotMatch(view.detail, /確定沒有航班|完全不會寄信|沒有寄信/);
});

test('only a Google Flights quote can link to the exact public Google host and flights path', () => {
  const quote = { provider: 'google-flights', bookingUrl: 'https://www.google.com/travel/flights/search?tfs=public' };
  assert.equal(trustedGoogleBookingUrl(quote), quote.bookingUrl);
  for (const bookingUrl of ['javascript:alert(1)', 'http://www.google.com/travel/flights/search',
    'https://www.google.com.evil.test/travel/flights/search', 'https://www.google.com@evil.test/travel/flights/search',
    'https://user:pass@www.google.com/travel/flights/search', 'https://www.google.com:444/travel/flights/search',
    'https://www.google.com/travel/flights-evil', 'https://www.google.com/url?q=https://evil.test']) {
    assert.equal(trustedGoogleBookingUrl({ ...quote, bookingUrl }), null, bookingUrl);
  }
  assert.equal(trustedGoogleBookingUrl({ ...quote, provider: 'tigerair' }), null);
});

test('mail feedback distinguishes suppression from an unmatched or historical result', () => {
  const report = reason => jobPresentation({status:'succeeded', email_status:'not-triggered', notification_reason:reason}).detail;
  assert.match(report('duplicate-sent'), /7 天內已通知過相同或更低的價格/);
  assert.match(report('duplicate-pending'), /等待寄出/);
  assert.match(report('no-alert'), /未達設定/);
  assert.doesNotMatch(report(null), /未達|未觸發/);
  assert.doesNotMatch(savedRuleMessage(rule, {...schedule,sourcePaused:true}, '2026-10-18'), /已開始追蹤/);
});

test('an automatic pause is explained only while the rule stays paused for that reason', () => {
  const paused = { ...rule, enabled: false, disabled_reason: 'no-matching-itinerary' };
  assert.match(pausedRuleNotice(paused), /連續 3 次查不到/);
  assert.match(pausedRuleNotice(paused), /按「啟用」/);
  assert.equal(pausedRuleNotice({ ...paused, enabled: true }), '');
  assert.equal(pausedRuleNotice({ ...rule, enabled: false }), '');
  assert.equal(pausedRuleNotice(null), '');
});

test('fare cards say baggage is extra unless the owner gave an estimate', () => {
  assert.match(baggageCaption({}, 14291), /托運行李通常另計/);
  assert.match(baggageCaption({ baggage_estimate: null }, 14291), /托運行李通常另計/);
  assert.equal(baggageCaption({ baggage_estimate: '2400.00' }, 14291), '含托運行李預估約 NT$16,691（行李 NT$2,400）');
  assert.match(baggageCaption({ baggage_estimate: 0 }, 5000), /NT\$5,000（行李 NT\$0）/);
});

test('trend lines compare with the previous and lowest comparable quotes', () => {
  const trend = { samples: 4, latest_price: '5050', previous_price: '5100', lowest_price: '3000',
    lowest_checked_at: '2026-09-23T04:00:00Z', daily: [] };
  assert.deepEqual(trendCaption(trend), ['比上次便宜 NT$50', '追蹤以來最低 NT$3,000（9/23）']);
  assert.deepEqual(trendCaption({ ...trend, previous_price: '5000', lowest_price: '5050' }), ['比上次貴 NT$50', '目前是追蹤以來最低價']);
  assert.deepEqual(trendCaption({ ...trend, previous_price: '5050' }).slice(0, 1), ['與上次查價相同']);
  assert.deepEqual(trendCaption({ samples: 1, latest_price: '5050', previous_price: null, lowest_price: '5050' }), []);
  assert.deepEqual(trendCaption(undefined), []);
});

test('the sparkline spaces days by date and needs at least two days', () => {
  assert.equal(sparkline([{ day: '2026-11-01', low: 5000 }]), null);
  assert.equal(sparkline(null), null);
  const line = sparkline([{ day: '2026-10-30', low: '5000' }, { day: '2026-11-02', low: '5050' }, { day: '2026-11-01', low: '5100' }], 160, 36);
  assert.equal(line.days, 3);
  assert.equal(line.min, 5000);
  assert.equal(line.max, 5100);
  const points = line.points.split(' ').map(point => point.split(',').map(Number));
  assert.deepEqual(points.map(([x]) => x), [2, 106, 158]);
  assert.deepEqual(points.map(([, y]) => y), [33, 3, 18]);
  assert.deepEqual(line.last, [158, 18]);
  const flat = sparkline([{ day: '2026-11-01', low: 5000 }, { day: '2026-11-02', low: 5000 }], 160, 36);
  assert.equal(flat.points, '2,18 158,18');
});
