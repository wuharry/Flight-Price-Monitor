import { airlines, googleQuoteLabel } from '../src/airlines.ts';
import { baggageCaption, comparableTrips, historyInsight, matchesRule, money, priceCaption, quoteTime, sparkline, trendCaption } from './quote-view.js';
import { createClient } from '@supabase/supabase-js';
import { blocksManualCheck, checkUnavailableReason, cloudErrorMessage, isActiveJob, isRuleScheduled, jobPresentation, normalizeScheduleStatus, pausedRuleNotice, savedRuleMessage, schedulePresentation, trustedGoogleBookingUrl } from './cloud-check-ui.js';

const client = createClient(__SUPABASE_URL__, __SUPABASE_KEY__);
const $ = s => document.querySelector(s);
const form = $('#rule-form');
for (const [code, airline] of Object.entries(airlines)) {
  form.elements.airline.add(new Option(`${airline.name}（${code}）`, code));
}
let user = null, rules = [], recovery = false, generation = 0, currentFilterRuleId = null;
let noticeTimer = null;
let historyRequest = 0;
let cloudJobsRequest = 0, cloudJobs = new Map(), latestQuotes = new Map(), trends = new Map();
let cloudPollTimer = null, cloudPollStartedAt = 0, cloudJobsIssue = '';
let cloudSchedule = null, scheduleRequest = 0;
const dispatchingRules = new Set();
const redirect = new URL('./', location.href).href;

function todayTaipei() {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Taipei' }).format(new Date());
}

function syncDateLimits() {
  const departure = form.elements.departure_date;
  const returning = form.elements.return_date;
  departure.min = todayTaipei();
  returning.min = departure.value || departure.min;
}

const AIRPORTS = {
  'TPE': { city: '台北', name: '桃園國際機場', short: '台北/桃園' },
  'TSA': { city: '台北', name: '松山機場', short: '台北/松山' },
  'KHH': { city: '高雄', name: '小港國際機場', short: '高雄' },
  'RMQ': { city: '台中', name: '清泉崗機場', short: '台中' },
  'NRT': { city: '東京', name: '成田國際機場', short: '東京/成田' },
  'HND': { city: '東京', name: '羽田機場', short: '東京/羽田' },
  'KIX': { city: '大阪', name: '關西國際機場', short: '大阪/關西' },
  'OKA': { city: '沖繩', name: '那霸機場', short: '沖繩/那霸' },
  'FUK': { city: '福岡', name: '福岡機場', short: '福岡' },
  'NGO': { city: '名古屋', name: '中部國際機場', short: '名古屋' },
  'CTS': { city: '札幌', name: '新千歲機場', short: '札幌/新千歲' },
  'SDJ': { city: '仙台', name: '仙台機場', short: '仙台' },
  'HKD': { city: '函館', name: '函館機場', short: '函館' },
  'OKJ': { city: '岡山', name: '岡山機場', short: '岡山' },
  'IBR': { city: '茨城', name: '茨城機場', short: '茨城' },
  'AKJ': { city: '旭川', name: '旭川機場', short: '旭川' },
  'KCZ': { city: '高知', name: '高知龍馬機場', short: '高知' },
  'KIJ': { city: '新潟', name: '新潟機場', short: '新潟' },
  'AXT': { city: '秋田', name: '秋田機場', short: '秋田' },
  'KMQ': { city: '小松', name: '小松機場', short: '小松' },
  'HSG': { city: '佐賀', name: '佐賀機場', short: '佐賀' },
  'HNA': { city: '花卷', name: '花卷機場', short: '花卷' },
  'KMI': { city: '宮崎', name: '宮崎機場', short: '宮崎' },
  'FKS': { city: '福島', name: '福島機場', short: '福島' },
  'ICN': { city: '首爾', name: '仁川國際機場', short: '首爾/仁川' },
  'GMP': { city: '首爾', name: '金浦國際機場', short: '首爾/金浦' },
  'PUS': { city: '釜山', name: '金海國際機場', short: '釜山' },
  'TAE': { city: '大邱', name: '大邱國際機場', short: '大邱' },
  'CJU': { city: '濟州', name: '濟州國際機場', short: '濟州' },
  'DMK': { city: '曼谷', name: '廊曼國際機場', short: '曼谷/廊曼' },
  'BKK': { city: '曼谷', name: '蘇凡納布機場', short: '曼谷/素萬那普' },
  'HKT': { city: '普吉島', name: '普吉國際機場', short: '普吉島' },
  'DAD': { city: '峴港', name: '峴港國際機場', short: '峴港' },
  'PQC': { city: '富國島', name: '富國國際機場', short: '富國島' },
  'HKG': { city: '香港', name: '香港國際機場', short: '香港' },
  'SIN': { city: '新加坡', name: '樟宜機場', short: '新加坡/樟宜' },
  'MFM': { city: '澳門', name: '澳門國際機場', short: '澳門' }
};

function getAirportLabel(code) {
  const upper = (code || '').toUpperCase();
  const item = AIRPORTS[upper];
  return item ? `${item.short} (${upper})` : upper;
}

function notice(message, error = false) {
  const el = $('#status');
  el.textContent = message;
  el.className = error ? 'error' : '';
  if (noticeTimer) clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => {
    if (el.textContent === message) {
      el.textContent = '';
      el.className = '';
    }
  }, error ? 6000 : 4500);
}

function node(tag, text, className) {
  const el = document.createElement(tag);
  if (text !== undefined && text !== '') el.textContent = text;
  if (className) el.className = className;
  return el;
}

async function action(button, fn) {
  if (button) button.disabled = true;
  try {
    await fn();
  } catch (e) {
    notice(e.message || '操作失敗，請稍後再試', true);
  } finally {
    if (button) button.disabled = false;
  }
}

function check(result) {
  if (result.error) throw result.error;
  return result.data;
}

function initDatalists() {
  const origins = $('#origins-datalist');
  const dests = $('#destinations-datalist');
  if (origins && dests) {
    origins.replaceChildren();
    dests.replaceChildren();
    for (const [code, info] of Object.entries(AIRPORTS)) {
      const opt = document.createElement('option');
      opt.value = code;
      opt.label = `${info.short} (${info.name})`;
      if (['TPE', 'KHH', 'RMQ', 'TSA'].includes(code)) origins.append(opt);
      else dests.append(opt);
    }
  }
}

function updateAirportBadges() {
  const originVal = (form.elements.origin.value || '').toUpperCase();
  const destVal = (form.elements.destination.value || '').toUpperCase();
  const origEl = $('#origin-resolved');
  const destEl = $('#dest-resolved');
  if (origEl) origEl.textContent = getAirportLabel(originVal);
  if (destEl) destEl.textContent = getAirportLabel(destVal);
}

function updatePriceHint() {
  const price = Number(form.elements.target_price.value);
  const adults = Number(form.elements.adults.value) || 1;
  const calcEl = $('#target-price-calc');
  if (!calcEl) return;
  if (price > 0 && adults > 1) {
    calcEl.textContent = `💡 全部 ${adults} 位成人含稅總額（平均每位成人約 NT$ ${Math.round(price / adults).toLocaleString('zh-TW')}）`;
  } else if (price > 0) {
    calcEl.textContent = `💡 查得參考總價不超過 NT$ ${price.toLocaleString('zh-TW')} 時符合通知條件`;
  } else {
    calcEl.textContent = '選填；未設預算時，依下方勾選的新低或降價條件通知';
  }
}

function setTripType(type) {
  form.elements.return_date.required = type !== 'oneway';
  $('#btn-trip-round')?.setAttribute('aria-pressed', String(type !== 'oneway'));
  $('#btn-trip-oneway')?.setAttribute('aria-pressed', String(type === 'oneway'));
  const roundBtn = $('#btn-trip-round');
  const onewayBtn = $('#btn-trip-oneway');
  const returnWrap = $('#return-date-wrap');
  const durationWrap = $('#duration-chips-wrap');
  if (type === 'oneway') {
    if (onewayBtn) onewayBtn.classList.add('active');
    if (roundBtn) roundBtn.classList.remove('active');
    if (returnWrap) returnWrap.hidden = true;
    if (durationWrap) durationWrap.hidden = true;
    form.elements.return_date.value = '';
    form.elements.return_date.required = false;
  } else {
    if (roundBtn) roundBtn.classList.add('active');
    if (onewayBtn) onewayBtn.classList.remove('active');
    if (returnWrap) returnWrap.hidden = false;
    if (durationWrap) durationWrap.hidden = false;
  }
}

function getAirlineUrl(r) {
  if (r.airline && r.airline !== 'IT') return airlines[r.airline].website;
  const params = new URLSearchParams({
    adult: String(r.adults || 1),
    children: '0',
    infant: '0',
    currencyCode: r.currency || 'TWD',
    languageCode: 'zh-tw',
    type: r.return_date ? 'roundTrip' : 'oneWay',
    outbound: `${r.origin}-${r.destination}`,
    departureDate: r.departure_date,
  });
  if (r.return_date) {
    params.set('inbound', `${r.destination}-${r.origin}`);
    params.set('returnDate', r.return_date);
  }
  return `https://booking.tigerairtw.com/?${params}`;
}

function resetRule() {
  form.reset();
  form.elements.airline.disabled = false;
  form.elements.id.value = '';
  form.elements.origin.value = 'TPE';
  form.elements.destination.value = 'NRT';
  form.elements.adults.value = '1';
  form.elements.new_low_days.value = '30';
  form.elements.notify_new_low.checked = true;
  form.elements.enabled.checked = true;
  $('#editor-title').textContent = '新增行程';
  const cancelBtn = $('#cancel-edit-btn');
  if (cancelBtn) cancelBtn.hidden = true;
  $('#reset-rule').textContent = '新增另一條';
  setTripType('round');
  syncDateLimits();
  updateAirportBadges();
  updatePriceHint();
  document.querySelectorAll('.watch.editing-watch').forEach(el => el.classList.remove('editing-watch'));
}

async function history(ruleId) {
  const version = generation;
  const request = ++historyRequest;
  currentFilterRuleId = ruleId || null;
  let [result, trendResult] = await Promise.all([
    client.rpc('dashboard_price_history', { p_rule_id: ruleId || null }),
    client.rpc('dashboard_price_trends').then(value => value, () => ({ error: true })),
  ]);
  // An older database can still show its original bounded history during a rollout.
  const legacy = result.error?.code === 'PGRST202';
  if (legacy) {
    let query = client.from('price_history').select('id,watch_rule_id,price,currency,checked_at,result').order('checked_at', { ascending: false }).limit(100);
    if (ruleId) query = query.eq('watch_rule_id', ruleId);
    result = await query;
  }
  if (version !== generation || request !== historyRequest || !user) return;
  const rows = check(result);
  const data = rows.filter(row => row.in_history !== false);
  const updated = new Map();
  if (legacy && ruleId) {
    for (const rule of rules) {
      const cached = latestQuotes.get(rule.id);
      if (cached && rule.id !== ruleId && matchesRule(cached, rule)) updated.set(rule.id, cached);
    }
  }
  for (const row of rows) {
    const rule = rules.find(rule => rule.id === row.watch_rule_id);
    if (rule && !updated.has(rule.id) && matchesRule(row, rule)) updated.set(rule.id, row);
  }
  latestQuotes = updated;
  // Before the trend migration runs, cards simply show the latest quote without a trend.
  trends = trendResult.error || !Array.isArray(trendResult.data) ? new Map()
    : new Map(trendResult.data.map(row => [row.watch_rule_id, row]));
  renderRules();

  const targetRule = ruleId ? rules.find(r => r.id === ruleId) : null;
  const historyTitle = $('#history-title');
  const clearBtn = $('#clear-history-filter');
  if (targetRule) {
    historyTitle.textContent = `${getAirportLabel(targetRule.origin)} ➔ ${getAirportLabel(targetRule.destination)} 票價紀錄`;
    if (clearBtn) clearBtn.hidden = false;
  } else {
    historyTitle.textContent = '最近票價';
    if (clearBtn) clearBtn.hidden = true;
  }

  const insight = $('#history-insight');
  insight.hidden = !targetRule;
  insight.textContent = targetRule ? historyInsight(data.filter(row => matchesRule(row, targetRule))) : '';

  // Highlight selected card
  document.querySelectorAll('.watch').forEach(el => {
    if (ruleId && el.dataset.id === ruleId) el.classList.add('selected-watch');
    else el.classList.remove('selected-watch');
  });

  $('#history').replaceChildren();
  if (!data.length) {
    const tr = node('tr', '');
    const td = node('td', '還沒有票價紀錄。每日查價完成後會顯示在這裡；也可按「立即查價」先查一次。請確認上方排程狀態。', 'empty');
    td.colSpan = 3;
    tr.append(td);
    $('#history').append(tr);
    return;
  }

  for (const row of data) {
    const rule = row.result || rules.find(r => r.id === row.watch_rule_id);
    const tr = node('tr', '');
    const routeText = rule ? `${getAirportLabel(rule.origin)} ➔ ${getAirportLabel(rule.destination)}` : '航班';
    const dateText = quoteTime(row.checked_at);
    const priceText = `NT$ ${Number(row.price).toLocaleString('zh-TW')}`;

    const tdRoute = node('td', routeText);
    const provider = row.result?.provider;
    tdRoute.append(node('small', provider === 'google-flights' ? googleQuoteLabel(row.result?.airline) : provider === 'tigerair' ? '舊版虎航查價' : '舊版票價紀錄', 'history-source'));
    const tdTime = node('td', dateText);
    const tdPrice = node('td', priceText, 'price-cell');
    tr.append(tdRoute, tdTime, tdPrice);
    $('#history').append(tr);
  }
}

function stopCloudPolling() {
  if (cloudPollTimer) clearTimeout(cloudPollTimer);
  cloudPollTimer = null;
}

function scheduleCloudPolling() {
  stopCloudPolling();
  if (!user || recovery || document.hidden || ![...cloudJobs.values()].some(job => isActiveJob(job))) return;
  if (!cloudPollStartedAt) cloudPollStartedAt = Date.now();
  if (Date.now() - cloudPollStartedAt >= 10 * 60 * 1000) {
    cloudJobsIssue = '已停止等候更新。查價仍可能在雲端執行，請稍後按「重新整理」查看。';
    renderRules();
    return;
  }
  const version = generation;
  cloudPollTimer = setTimeout(async () => {
    cloudPollTimer = null;
    if (version !== generation || !user || document.hidden) return;
    await refreshCloudJobs();
    if (version !== generation || !user) return;
    renderRules();
    scheduleCloudPolling();
  }, 3000);
}

async function refreshCloudJobs({ latest = false, refreshHistory = true } = {}) {
  if (!user || !rules.length) return;
  const version = generation, request = ++cloudJobsRequest;
  const previous = new Map(cloudJobs);
  // Read each rule's newest result once on load, so a frequently checked route cannot
  // hide another route's older result. Poll only known active jobs afterwards.
  const activeIds = [...previous.values()].filter(job => isActiveJob(job)).map(job => job.id);
  if (!latest && !activeIds.length) return;
  const results = latest
    ? await Promise.all(rules.map(rule => client.from('cloud_check_jobs').select('*').eq('watch_rule_id', rule.id)
      .order('created_at', { ascending: false }).limit(1)))
    : [await client.from('cloud_check_jobs').select('*').in('id', activeIds)];
  if (version !== generation || request !== cloudJobsRequest || !user) return;
  if (results.some(result => result.error || !Array.isArray(result.data))) {
    cloudJobsIssue = '暫時讀不到雲端查價狀態，請稍後重新整理。已送出的查價請勿重複提交。';
    return;
  }
  cloudJobsIssue = '';
  const next = latest ? new Map() : new Map(previous);
  for (const result of results) for (const job of result.data) next.set(job.watch_rule_id, job);
  cloudJobs = next;
  const completed = [...next.values()].some(job => {
    const old = previous.get(job.watch_rule_id);
    return !isActiveJob(job) && (old?.id !== job.id || old?.status !== job.status);
  });
  if (completed && refreshHistory) {
    try { await history(currentFilterRuleId); } catch { /* Keep the dated previous quote until a refresh succeeds. */ }
  }
}

async function startCloudCheck(rule) {
  const reason = checkUnavailableReason(rule, todayTaipei());
  if (reason) { notice(reason, true); return; }
  if (!user || dispatchingRules.size || blocksManualCheck(cloudJobs.values(), rule.id)) return;
  const version = generation;
  dispatchingRules.add(rule.id);
  renderRules();
  try {
    const { data, error } = await client.functions.invoke('cloud-check', { body: { ruleId: rule.id } });
    if (version !== generation || !user) return;
    if (error) {
      let code = error.context?.status === 401 ? 'unauthorized' : '';
      try { code ||= (await error.context?.json())?.error || ''; } catch { /* Never display raw gateway/provider errors. */ }
      await refreshCloudJobs({ latest: true });
      if (version === generation && user) notice(cloudErrorMessage(code), true);
      return;
    }
    if (!data?.jobId) throw Error('invalid-response');
    cloudJobs.set(rule.id, { id: data.jobId, watch_rule_id: rule.id, status: data.status || 'reserved',
      expires_at: data.expiresAt || new Date(Date.now() + 10 * 60 * 1000).toISOString(),
      executor: data.dispatch === 'home' ? 'home' : 'cloud',
      created_at: new Date().toISOString(), error_code: data.dispatch === 'rejected' ? 'cloud-start-rejected' : null });
    cloudPollStartedAt = Date.now();
    const remaining = Number.isInteger(data.remainingToday) ? `今天還可手動查 ${data.remainingToday} 次。` : '';
    notice(data.dispatch === 'rejected' ? cloudErrorMessage('cloud-start-rejected') : data.dispatch === 'unconfirmed'
      ? cloudErrorMessage('dispatch-uncertain') : `已送出一次查價。${remaining}`, data.dispatch === 'rejected');
  } catch {
    if (version !== generation || !user) return;
    await refreshCloudJobs({ latest: true });
    if (version === generation && user) notice('暫時無法確認查價要求。請稍後重新整理查看，避免重複提交。', true);
  } finally {
    dispatchingRules.delete(rule.id);
    if (version === generation && user) {
      renderRules();
      scheduleCloudPolling();
    }
  }
}

function renderScheduleState() {
  const view = schedulePresentation(cloudSchedule);
  $('#schedule-title').textContent = view.mode === 'enabled' ? '自動追蹤已開啟' : view.title;
  $('#schedule-message').textContent = view.mode === 'enabled' ? '儲存並啟用行程後，可以關閉網頁。' : view.detail;
  const details = $('#schedule-detail');
  details.textContent = view.title + '。' + view.detail;
  details.closest('details').hidden = view.mode !== 'enabled';
  $('#active-label').textContent = view.mode === 'enabled' ? '每日查價行程' : '可查價行程';
  $('#dashboard-intro').textContent = view.mode === 'enabled'
    ? '填行程 → 啟用並儲存。系統會依下方排程查價，符合條件時寄信。'
    : '填行程 → 啟用並儲存 → 確認下方排程狀態。也可按「立即查價」先查一次。';
  $('#enabled-help').textContent = view.mode === 'enabled'
    ? cloudSchedule.homeOnline ? '儲存後家用電腦會輪流查價，每條行程最快每小時一次'
      : `儲存後從下一輪安排，目前每條每天最多 ${view.checksPerRulePerDay} 次；停用後不再開始新查詢`
    : view.mode === 'not-eligible' ? '帳號尚未開通，請聯絡管理員'
      : '請先確認上方排程狀態；儲存不會立即查價或寄信';
}

async function refreshScheduleStatus() {
  const version = generation, request = ++scheduleRequest;
  cloudSchedule = null;
  renderScheduleState();
  if (user) renderRules();
  try {
    const { data, error } = await client.rpc('get_cloud_schedule_status');
    if (version !== generation || request !== scheduleRequest || !user) return;
    cloudSchedule = error ? null : normalizeScheduleStatus(data);
  } catch {
    if (version !== generation || request !== scheduleRequest || !user) return;
    cloudSchedule = null;
  }
  renderScheduleState();
  if (user) renderRules();
}

async function load() {
  if (!user) return;
  const version = generation;
  await refreshScheduleStatus();
  if (version !== generation || !user) return;
  const data = check(await client.from('watch_rules').select('*').order('created_at', { ascending: false }).limit(10));
  if (version !== generation || !user) return;
  rules = data;
  await refreshCloudJobs({ latest: true, refreshHistory: false });
  if (version !== generation || !user) return;
  await history(currentFilterRuleId);
  if (version !== generation || !user) return;
  renderRules();
  scheduleCloudPolling();
}

async function shareQuote(rule, row, url) {
  const publicUrl = new URL(url);
  for (const key of [...publicUrl.searchParams.keys()]) {
    if (!['tfs','tfu','hl','gl','curr'].includes(key)) publicUrl.searchParams.delete(key);
  }
  publicUrl.hash = '';
  const text = [
    airlines[rule.airline ?? 'IT'].name + '｜' + getAirportLabel(rule.origin) + ' → ' + getAirportLabel(rule.destination),
    rule.departure_date + (rule.return_date ? ' ～ ' + rule.return_date + ' 來回' : ' 單程'),
    rule.adults + ' 人含稅參考總價 ' + money(row.price),
    baggageCaption(rule, Number(row.price)),
    '查得於 ' + quoteTime(row.checked_at) + '，實際票價與行李以訂票頁為準。',
  ].join('\n');
  if (navigator.share && matchMedia('(pointer: coarse), (max-width: 600px)').matches) {
    try { await navigator.share({ text, url: publicUrl.href }); return; }
    catch (error) { if (error.name === 'AbortError') return; }
  }
  const message = text + '\n' + publicUrl.href;
  try {
    await navigator.clipboard.writeText(message);
    notice('已複製行程與報價，可以貼到 LINE。');
  } catch {
    window.prompt('請複製以下行程與報價', message);
  }
}

// Each Taipei day's lowest comparable fare over the last 30 days, drawn without a chart library
// (the page's content security policy allows only same-origin scripts).
function trendChart(trend) {
  const line = sparkline(trend?.daily);
  if (!line) return null;
  const svgNs = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNs, 'svg');
  svg.setAttribute('viewBox', '0 0 160 36');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', `近 30 天每日最低價走勢，最低 ${money(line.min)}，最高 ${money(line.max)}`);
  const path = document.createElementNS(svgNs, 'polyline');
  path.setAttribute('points', line.points);
  const dot = document.createElementNS(svgNs, 'circle');
  dot.setAttribute('cx', String(line.last[0]));
  dot.setAttribute('cy', String(line.last[1]));
  dot.setAttribute('r', '2.5');
  svg.append(path, dot);
  const figure = node('figure', '', 'fare-sparkline');
  figure.append(svg, node('figcaption', line.min === line.max
    ? `近 30 天每日最低都是 ${money(line.min)}` : `近 30 天每日最低 ${money(line.min)}～${money(line.max)}`));
  return figure;
}

function renderComparisons() {
  const groups = comparableTrips(rules, latestQuotes);
  $('#comparison').hidden = !groups.length;
  const list = $('#comparison-groups');
  list.replaceChildren();
  for (const group of groups) {
    const trip = group[0].rule;
    const section = node('section', '', 'compare-trip');
    section.append(node('h3', getAirportLabel(trip.origin) + ' → ' + getAirportLabel(trip.destination) + ' · ' + trip.adults + ' 人'),
      node('p', trip.departure_date + (trip.return_date ? ' ～ ' + trip.return_date : ' 單程'), 'muted small'));
    for (const { rule, row } of group) {
      const line = node('div', '', 'compare-fare');
      const times = (row.result.legs ?? []).map(leg =>
        [leg.origin, leg.departureTimeLabel, '→', leg.destination, leg.arrivalTimeLabel].join(' ')).join(' ／ ');
      line.append(node('strong', airlines[rule.airline ?? 'IT'].name), node('strong', money(row.price)),
        node('small', (times || '未記錄航班時間') + ' · ' + baggageCaption(rule, Number(row.price)) + ' · 查得於 ' + quoteTime(row.checked_at)));
      section.append(line);
    }
    list.append(section);
  }
}

function renderRules() {

  $('#total').textContent = rules.length;
  $('#active').textContent = rules.filter(r => !checkUnavailableReason(r, todayTaipei())).length;
  const countBadge = $('#list-count-badge');
  if (countBadge) countBadge.textContent = `已儲存 ${rules.length} / 10 組`;

  renderComparisons();
  $('#rules').replaceChildren();
  if (!rules.length) {
    $('#rules').append(node('p', '還沒有行程。\n請填寫下方或右側表單，啟用並儲存，再確認上方排程狀態。', 'empty'));
  }

  for (const r of rules) {
    const card = node('article', '', `watch ${r.enabled ? 'is-active' : 'is-paused'}`);
    card.dataset.id = r.id;
    if (currentFilterRuleId === r.id) card.classList.add('selected-watch');

    // Header
    const header = node('div', '', 'watch-header');
    const titleGroup = node('div', '', 'watch-title-group');
    const routeSpan = node('span', '', 'watch-route');
    routeSpan.append(
      node('span', getAirportLabel(r.origin)),
      node('span', '✈', 'watch-route-arrow'),
      node('span', getAirportLabel(r.destination))
    );
    titleGroup.append(routeSpan);

    const paused = pausedRuleNotice(r);
    const badge = node('span', isRuleScheduled(r, cloudSchedule, todayTaipei()) ? '● 每日查價' : r.enabled ? '● 已啟用' : paused ? '○ 已自動暫停' : '○ 已暫停', `badge ${r.enabled ? 'badge-active' : 'badge-paused'}`);
    header.append(titleGroup, badge);

    // Details List
    const details = node('div', '', 'watch-details-list');

    // Date row
    const dateRow = node('div', '', 'watch-detail-row');
    const dateIcon = node('span', '🗓', 'watch-detail-icon');
    let dateStr = r.departure_date;
    if (r.return_date) {
      dateStr += ` ～ ${r.return_date}`;
      const d1 = new Date(r.departure_date + 'T00:00:00Z');
      const d2 = new Date(r.return_date + 'T00:00:00Z');
      const diffDays = Math.round((d2 - d1) / (1000 * 60 * 60 * 24)) + 1;
      dateStr += ` (${diffDays}天)`;
    } else {
      dateStr += ' (單程)';
    }
    dateRow.append(dateIcon, node('span', dateStr));

    // Passenger & Budget row
    const paxRow = node('div', '', 'watch-detail-row');
    const paxIcon = node('span', '👤', 'watch-detail-icon');
    let paxText = `${r.adults} 位成人`;
    paxRow.append(paxIcon, node('span', paxText));

    const priceRow = node('div', '', 'watch-detail-row');
    const priceIcon = node('span', '🎯', 'watch-detail-icon');
    let priceText = r.target_price == null ? '未設預算目標' : `目標 NT$ ${Number(r.target_price).toLocaleString('zh-TW')}`;
    if (!latestQuotes.has(r.id) && r.target_price && r.adults > 1) {
      priceText += ` (平均每人約 NT$ ${Math.round(r.target_price / r.adults).toLocaleString('zh-TW')})`;
    }
    priceRow.append(priceIcon, node('span', priceText, r.target_price ? 'watch-target-tag' : ''));

    details.append(dateRow);
    if (!latestQuotes.has(r.id)) details.append(paxRow);
    details.append(priceRow);
    details.append(node('div', r.provider === 'google-flights' ? '來源：' + googleQuoteLabel(r.airline) : '來源：舊版虎航查價', 'watch-source'));

    // Conditions row
    const conditionsRow = node('div', '', 'watch-conditions-row');
    if (r.notify_new_low) {
      conditionsRow.append(node('span', `📉 ${r.new_low_days || 30} 天新低通知`, 'condition-pill'));
    }
    if (r.drop_amount) {
      conditionsRow.append(node('span', `降價達 NT$ ${Number(r.drop_amount).toLocaleString('zh-TW')} 通知`, 'condition-pill'));
    }
    if (r.drop_percent) {
      conditionsRow.append(node('span', `降幅達 ${r.drop_percent}% 通知`, 'condition-pill'));
    }

    // Actions
    const buttons = node('div', '', 'actions');
    const checkNow = node('button', '立即查價', 'check-now-btn');
    checkNow.type = 'button';
    const unavailable = checkUnavailableReason(r, todayTaipei()) || (cloudSchedule?.sourcePaused ? cloudErrorMessage('source-paused') : '');
    const currentJob = cloudJobs.get(r.id);
    const activeJob = isActiveJob(currentJob);
    const blocked = blocksManualCheck(cloudJobs.values(), r.id);
    checkNow.disabled = !!unavailable || blocked || dispatchingRules.size > 0;
    checkNow.title = unavailable || (blocked ? '請等目前的查價完成' : '手動查詢這條行程的票價');
    if (activeJob || dispatchingRules.has(r.id)) checkNow.textContent = dispatchingRules.has(r.id) ? '送出中…' : '查價中…';
    checkNow.onclick = () => startCloudCheck(r);
    const edit = node('button', '編輯', 'secondary');
    edit.type = 'button';
    edit.onclick = () => {
      resetRule();
      card.classList.add('editing-watch');
      for (const [k, v] of Object.entries(r)) {
        const input = form.elements.namedItem(k);
        if (input) {
          if (input.type === 'checkbox') input.checked = !!v;
          else input.value = v ?? '';
        }
      }
      form.elements.airline.disabled = r.provider !== 'google-flights';
      setTripType(r.return_date ? 'round' : 'oneway');
      syncDateLimits();
      $('#editor-title').textContent = `編輯行程：${r.origin} ➔ ${r.destination}`;
      const cancelBtn = $('#cancel-edit-btn');
      if (cancelBtn) cancelBtn.hidden = false;
      $('#reset-rule').textContent = '取消編輯';
      updateAirportBadges();
      updatePriceHint();
      form.scrollIntoView({ behavior: 'smooth', block: 'center' });
    };

    const view = node('button', '票價紀錄', 'secondary');
    view.type = 'button';
    view.onclick = () => action(view, async () => {
      await history(r.id);
      if (currentFilterRuleId === r.id) $('#history-title').focus();
    });

    const toggle = node('button', r.enabled ? '停用' : '啟用', 'secondary');
    toggle.type = 'button';
    toggle.onclick = () => action(toggle, async () => {
      const changed = check(await client.from('watch_rules').update({ enabled: !r.enabled }).eq('id', r.id).select('id').single());
      if (changed) {
        if (form.elements.id.value === r.id) form.elements.enabled.checked = !r.enabled;
        await load();
        notice(r.enabled ? '已停用此行程；不再開始新的每日查價，已執行中的查詢仍會繼續。'
          : savedRuleMessage({ ...r, enabled: true }, cloudSchedule, todayTaipei(), user?.email));
      }
    });

    const remove = node('button', '刪除', 'danger');
    remove.type = 'button';
    remove.onclick = () => {
      if (!confirm(`確定要刪除「${getAirportLabel(r.origin)} ➔ ${getAirportLabel(r.destination)}」行程及其所有歷史紀錄？`)) return;
      action(remove, async () => {
        check(await client.from('watch_rules').delete().eq('id', r.id).select('id').single());
        if (form.elements.id.value === r.id) resetRule();
        if (currentFilterRuleId === r.id) currentFilterRuleId = null;
        await load();
        notice('已刪除此行程');
      });
    };

    const quote = latestQuotes.get(r.id);
    const quoteUrl = trustedGoogleBookingUrl(quote?.result);
    const airlineName = airlines[r.airline ?? 'IT'].name;
    const bookLink = node('a', quoteUrl ? '查看參考行程 ↗' : airlineName + '官網 ↗', 'airline-link-btn');
    bookLink.href = quoteUrl ?? getAirlineUrl(r);
    bookLink.target = '_blank';
    bookLink.rel = 'noopener noreferrer';
    bookLink.title = quoteUrl ? '前往這次查得的 Google Flights 公開行程，確認價格後再訂票' : '前往' + airlineName + '官網確認實際票價';

    const checkArea = node('div', '', 'cloud-check-area');
    checkArea.append(checkNow);
    const presentation = dispatchingRules.has(r.id) && !activeJob
      ? { tone: 'pending', title: '正在送出查價…', detail: '請稍候，請勿重複提交。' }
      : jobPresentation(currentJob, Date.now(), { rule: r, schedule: cloudSchedule });
    const outcome = node('div', '', `cloud-job-status cloud-job-${presentation.tone}`);
    outcome.setAttribute('role', 'status');
    const showPriceInCard = quote && currentJob?.status === 'succeeded' &&
      Number(currentJob.total_price) === Number(quote.price) && !presentation.title.startsWith('先前查價');
    outcome.append(node('strong', showPriceInCard ? '最近查價已完成' : presentation.title), node('p', presentation.detail));
    if (currentJob?.finished_at) outcome.append(node('small', '工作完成於 ' + quoteTime(currentJob.finished_at)));
    checkArea.append(outcome);
    if (unavailable) checkArea.append(node('p', unavailable, 'muted small'));
    if (cloudJobsIssue) checkArea.append(node('p', cloudJobsIssue, 'cloud-status-warning'));
    if (r.provider !== 'google-flights') {
      const copy = node('button', '複製為新行程', 'secondary');
      copy.type = 'button';
      copy.onclick = () => {
        edit.onclick();
        form.elements.airline.disabled = false;
        form.elements.id.value = '';
        $('#editor-title').textContent = '新增雲端行程';
        notice('已複製行程內容。請確認日期，啟用並儲存，再確認上方排程狀態。');
      };
      checkArea.append(copy);
    }
    buttons.append(edit, view, toggle, remove);
    const fareActions = node('div', '', 'fare-actions');
    if (quoteUrl && quote) {
      const share = node('button', '分享給家人', 'secondary');
      share.type = 'button';
      share.onclick = () => action(share, () => shareQuote(r, quote, quoteUrl));
      fareActions.append(bookLink, share);
    }
    if (!fareActions.childElementCount) buttons.append(bookLink);
    card.append(header);
    if (paused) card.append(node('p', paused, 'rule-paused-notice'));
    if (quote) {
      const summary = node('div', '', 'fare-summary');
      summary.append(node('span', r.adults + ' 人' + (r.return_date ? '來回' : '單程') + '含稅參考總價'),
        node('strong', money(quote.price)));
      const caption = priceCaption(r, Number(quote.price));
      if (caption) summary.append(node('span', caption));
      const trend = trends.get(r.id);
      for (const line of trendCaption(trend)) summary.append(node('span', line, 'fare-trend'));
      const chart = trendChart(trend);
      if (chart) summary.append(chart);
      summary.append(node('span', baggageCaption(r, Number(quote.price)), 'fare-baggage'));
      summary.append(node('small', '報價查得於 ' + quoteTime(quote.checked_at)));
      card.append(summary);
      if (fareActions.childElementCount) card.append(fareActions);
    }
    card.append(details);
    if (conditionsRow.children.length) card.append(conditionsRow);
    card.append(checkArea, buttons);
    $('#rules').append(card);
  }
}

async function showSession(session, event) {
  generation++;
  historyRequest++;
  cloudJobsRequest++;
  scheduleRequest++;
  stopCloudPolling();
  cloudPollStartedAt = 0;
  cloudJobs = new Map();
  latestQuotes = new Map();
  trends = new Map();
  dispatchingRules.clear();
  cloudJobsIssue = '';
  cloudSchedule = null;
  renderScheduleState();
  currentFilterRuleId = null;
  user = session?.user || null;
  if (event === 'PASSWORD_RECOVERY') recovery = true;
  if (!user) recovery = false;

  $('#auth').hidden = !!user;
  $('#dashboard').hidden = !user || recovery;
  $('#recovery').hidden = !recovery;
  $('#account').hidden = !user;

  $('#email').textContent = user?.email || '';
  $('#recipient').textContent = user?.email || '';

  rules = [];
  $('#rules').replaceChildren();
  $('#history').replaceChildren();
  $('#history-insight').hidden = true;
  renderComparisons();
  resetRule();

  if (user && !recovery) {
    try {
      await load();
    } catch (e) {
      notice('暫時無法讀取行程，請重新整理。若仍無法使用，請聯絡管理員。', true);
    }
  }
}

// Authentication Listeners
client.auth.onAuthStateChange((event, session) => {
  if (event !== 'TOKEN_REFRESHED') setTimeout(() => showSession(session, event), 0);
});

$('#auth-form').onsubmit = e => {
  e.preventDefault();
  action($('#login'), async () => {
    check(await client.auth.signInWithPassword({
      email: $('#login-email').value.trim(),
      password: $('#login-password').value
    }));
    $('#login-password').value = '';
    notice('歡迎回來！登入成功');
  });
};

$('#signup').onclick = () => {
  if (!$('#auth-form').reportValidity()) return;
  action($('#signup'), async () => {
    const data = check(await client.auth.signUp({
      email: $('#login-email').value.trim(),
      password: $('#login-password').value,
      options: { emailRedirectTo: redirect }
    }));
    $('#login-password').value = '';
    notice(data.session ? '註冊成功！已自動登入；雲端查價僅開放已獲邀帳號。' : '註冊成功！請至信箱收取驗證連結；雲端查價需由管理員開通。');
  });
};

$('#forgot').onclick = () => {
  if (!$('#login-email').reportValidity()) return;
  action($('#forgot'), async () => {
    check(await client.auth.resetPasswordForEmail($('#login-email').value.trim(), { redirectTo: redirect }));
    notice('重設密碼信件已寄出，請查收您的 Email 信箱。');
  });
};

$('#password-form').onsubmit = e => {
  e.preventDefault();
  action(e.submitter, async () => {
    check(await client.auth.updateUser({ password: $('#new-password').value }));
    $('#new-password').value = '';
    recovery = false;
    await showSession((await client.auth.getSession()).data.session);
    notice('密碼已成功更新！');
  });
};

$('#logout').onclick = () => action($('#logout'), async () => {
  check(await client.auth.signOut());
  notice('已成功登出');
});

$('#refresh').onclick = () => action($('#refresh'), async () => {
  cloudPollStartedAt = Date.now();
  await load();
  notice('已更新最新監控與票價資料');
});

$('#reset-rule').onclick = resetRule;

const cancelEditBtn = $('#cancel-edit-btn');
if (cancelEditBtn) cancelEditBtn.onclick = resetRule;

const clearHistoryBtn = $('#clear-history-filter');
if (clearHistoryBtn) {
  clearHistoryBtn.onclick = () => action(clearHistoryBtn, () => history(null));
}

// UI Interactive Helpers
initDatalists();
updateAirportBadges();

form.elements.origin.oninput = updateAirportBadges;
form.elements.destination.oninput = updateAirportBadges;

const swapBtn = $('#swap-airports');
if (swapBtn) {
  swapBtn.onclick = () => {
    const orig = form.elements.origin.value;
    form.elements.origin.value = form.elements.destination.value;
    form.elements.destination.value = orig;
    updateAirportBadges();
  };
}

document.querySelectorAll('.airport-chip-btn').forEach(btn => {
  btn.onclick = () => {
    const target = btn.dataset.target;
    const code = btn.dataset.code;
    if (form.elements[target]) {
      form.elements[target].value = code;
      updateAirportBadges();
    }
  };
});

// Trip type toggle
const btnTripRound = $('#btn-trip-round');
const btnTripOneway = $('#btn-trip-oneway');
if (btnTripRound) btnTripRound.onclick = () => setTripType('round');
if (btnTripOneway) btnTripOneway.onclick = () => setTripType('oneway');

// Dates setup
syncDateLimits();
form.elements.departure_date.onchange = () => {
  syncDateLimits();
  const dep = form.elements.departure_date.value;
  if (dep) {
    form.elements.return_date.min = dep;
    if (form.elements.return_date.value && form.elements.return_date.value < dep) {
      form.elements.return_date.value = dep;
    }
  }
};

form.elements.return_date.oninput = () => {
  if (form.elements.return_date.value) {
    setTripType('round');
  }
};

document.querySelectorAll('.duration-chip-btn').forEach(btn => {
  btn.onclick = () => {
    const days = Number(btn.dataset.days);
    let dep = form.elements.departure_date.value;
    if (!dep) {
      const d = new Date(todayTaipei() + 'T00:00:00Z');
      d.setUTCDate(d.getUTCDate() + 14);
      dep = d.toISOString().slice(0, 10);
      form.elements.departure_date.value = dep;
      form.elements.return_date.min = dep;
    }
    const depDate = new Date(dep + 'T00:00:00Z');
    depDate.setUTCDate(depDate.getUTCDate() + days);
    form.elements.return_date.value = depDate.toISOString().slice(0, 10);
    setTripType('round');
  };
});

form.elements.target_price.oninput = updatePriceHint;
form.elements.adults.oninput = updatePriceHint;

// Save Rule Form Submit
form.onsubmit = e => {
  e.preventDefault();
  action(e.submitter, async () => {
    if (!user) throw Error('請先登入帳號');
    const values = Object.fromEntries(new FormData(form));
    const id = values.id;
    delete values.id;

    for (const k of ['adults', 'target_price', 'new_low_days', 'drop_amount', 'drop_percent', 'baggage_estimate']) {
      values[k] = values[k] === '' || values[k] === undefined ? null : Number(values[k]);
    }
    // A database without the baggage column rejects the field, so send it only when set or already stored.
    const editing = id ? rules.find(rule => rule.id === id) : null;
    if (values.baggage_estimate === null && !(editing && 'baggage_estimate' in editing)) delete values.baggage_estimate;
    values.origin = (values.origin || '').trim().toUpperCase();
    values.destination = (values.destination || '').trim().toUpperCase();
    values.return_date ||= null;
    values.enabled = form.elements.enabled.checked;
    values.notify_new_low = form.elements.notify_new_low.checked;

    if (!values.origin || values.origin.length !== 3) throw Error('請輸入 3 碼出發機場代碼 (如 TPE)');
    if (!values.destination || values.destination.length !== 3) throw Error('請輸入 3 碼抵達機場代碼 (如 NRT)');
    if (values.origin === values.destination) throw Error('出發地與目的地不能為同一個機場');
    if (values.return_date && values.return_date < values.departure_date) throw Error('回程日期不能早於出發日期');
    if (values.departure_date < todayTaipei() && values.enabled) throw Error('出發日期不能早於今天');

    const save = payload => id
      ? client.from('watch_rules').update(payload).eq('id', id).select('id').single()
      : client.from('watch_rules').insert({ ...payload, user_id: user.id, provider: 'google-flights', currency: 'TWD' }).select('id').single();
    let result = await save(values);
    // Until the database migration runs, keep saving the trip and say the estimate was not kept.
    const baggageSkipped = ['PGRST204', '42501'].includes(result.error?.code) && 'baggage_estimate' in values;
    if (baggageSkipped) {
      delete values.baggage_estimate;
      result = await save(values);
    }

    const data = check(result);
    form.elements.id.value = data.id;
    $('#editor-title').textContent = `編輯行程：${values.origin} ➔ ${values.destination}`;
    const cancelBtn = $('#cancel-edit-btn');
    if (cancelBtn) cancelBtn.hidden = false;
    $('#reset-rule').textContent = '取消編輯';
    await load();
    [...document.querySelectorAll('.watch')].find(card => card.dataset.id === data.id)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    const saved = savedRuleMessage({ ...values, provider: id ? rules.find(rule => rule.id === data.id)?.provider : 'google-flights' }, cloudSchedule, todayTaipei(), user?.email);
    notice(baggageSkipped ? saved + '（資料庫尚未更新，這次沒有存到行李預估。）' : saved);
  });
};

client.auth.getSession().then(({ data, error }) => {
  if (error) notice(error.message, true);
  else if (!location.hash.includes('type=recovery')) showSession(data.session);
});

document.addEventListener('visibilitychange', () => {
  stopCloudPolling();
  if (!document.hidden && user && !recovery) {
    const version = generation;
    Promise.all([refreshScheduleStatus(), refreshCloudJobs({ latest: true })]).then(() => {
      if (version !== generation || !user) return;
      renderRules();
      scheduleCloudPolling();
    }).catch(() => {});
  }
});
window.addEventListener('pagehide', stopCloudPolling);
