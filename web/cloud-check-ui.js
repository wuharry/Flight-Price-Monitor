const ACTIVE_STATUSES = new Set(['reserved', 'running']);
// Schedules the server may report; every round lasts 20 minutes. The two-round schedule stays
// accepted until the database migration to six rounds is applied, so the site can deploy first.
const SCHEDULES = [
  { roundStarts: ['08:00', '11:00', '14:00', '17:00', '20:00', '23:00'], scheduledDailyLimit: 30 },
  { roundStarts: ['09:00', '21:00'], scheduledDailyLimit: 10 },
];

function reportedRoundStarts(value) {
  if (Array.isArray(value.roundStarts) && value.roundMinutes === 20) return value.roundStarts;
  // The two-round database reports its morning and evening windows separately.
  if (value.windowStart === '09:00' && value.windowEnd === '09:20' &&
      value.eveningWindowStart === '21:00' && value.eveningWindowEnd === '21:20') return ['09:00', '21:00'];
  return null;
}

export function normalizeScheduleStatus(value) {
  if (!value || Array.isArray(value) || typeof value.enabled !== 'boolean' || typeof value.eligible !== 'boolean' ||
      value.timeZone !== 'Asia/Taipei' || value.manualDailyLimit !== 2) return null;
  const starts = reportedRoundStarts(value);
  const schedule = starts && SCHEDULES.find(candidate => candidate.scheduledDailyLimit === value.scheduledDailyLimit &&
    candidate.roundStarts.length === starts.length && candidate.roundStarts.every((start, index) => starts[index] === start));
  if (!schedule || !Number.isInteger(value.checksPerRulePerDay) || value.checksPerRulePerDay < 1 ||
      value.checksPerRulePerDay > schedule.roundStarts.length) return null;
  return { ...(typeof value.homeOnline === 'boolean' ? { homeOnline: value.homeOnline } : {}),
    ...(value.sourcePaused === true ? { sourcePaused: true } : {}), enabled: value.enabled, eligible: value.eligible, timeZone: value.timeZone,
    roundStarts: [...schedule.roundStarts], roundMinutes: 20, checksPerRulePerDay: value.checksPerRulePerDay,
    scheduledDailyLimit: value.scheduledDailyLimit, manualDailyLimit: value.manualDailyLimit };
}

function roundTimes(status) {
  const starts = status.roundStarts;
  return { list: starts.join('、'), first: starts[0], lastEnd: starts.at(-1).replace(/:00$/, ':20') };
}

export function schedulePresentation(value) {
  const status = normalizeScheduleStatus(value);
  if (!status) return { mode: 'unknown', title: '每日自動查價狀態未知',
    detail: '暫時無法確認排程狀態，請重新整理；這不代表已啟用。仍可嘗試按「立即查價」，每按一次只查一次。' };
  if (!status.eligible) return { mode: 'not-eligible', title: '這個帳號尚未開通雲端查價',
    detail: '請聯絡管理員開通。儲存行程不會立即查價或寄信。' };
  if (status.sourcePaused) return { mode: 'paused', title: '票價來源暫停查詢', detail: cloudErrorMessage('source-paused') };
  if (!status.enabled) return { mode: 'disabled', title: '每日自動查價尚未啟用',
    detail: '目前請按「立即查價」取得一次參考價。儲存行程不會立即查價或寄信，請等待管理員完成排程啟用。' };
  if (status.homeOnline) return { mode: 'enabled', title: '家用電腦優先查價',
    detail: '每條行程最快每小時查一次，輪流執行。雲端每天最多自動抽查一筆，家機離線時由雲端排程接手。' };
  const { list, first, lastEnd } = roundTimes(status);
  return { mode: 'enabled', checksPerRulePerDay: status.checksPerRulePerDay,
    title: `${status.homeOnline === false ? '雲端備援查價' : '每日自動查價已啟用'}｜每天 ${status.roundStarts.length} 輪`,
    detail: `台灣時間每天 ${list} 各一輪，每輪 20 分鐘內每 5 分鐘輪流查一筆。目前每條每天最多 ${status.checksPerRulePerDay} 次；啟用超過 5 條時，最久沒查的行程優先，公平輪流。啟用並儲存後從下一輪安排，${lastEnd} 後新增從隔天 ${first} 開始；電腦可以關機。當輪已手動查過的行程會略過自動查價。共用自動每日最多 ${status.scheduledDailyLimit} 次、額外手動 ${status.manualDailyLimit} 次，近 31 天合計最多 ${(status.scheduledDailyLimit + status.manualDailyLimit) * 31} 次；免費額度用完就停止。` };
}

export function isRuleScheduled(rule, status, today) {
  return schedulePresentation(status).mode === 'enabled' && !!rule && !checkUnavailableReason(rule, today);
}

export function savedRuleMessage(rule, status, today, email = '') {
  if (!rule.enabled) return '行程已儲存並停用；不會開始新的每日查價，已執行中的查詢仍會繼續。';
  const unavailable = checkUnavailableReason(rule, today);
  if (unavailable) return `行程已儲存。${unavailable}`;
  if (isRuleScheduled(rule, status, today)) {
    const trip = rule.origin && rule.destination ? ' ' + rule.origin + ' → ' + rule.destination : '這條行程';
    const [local, domain] = email.split('@');
    const inbox = local && domain ? local[0] + '•••@' + domain : '已驗證的信箱';
    const hasAlert = rule.target_price != null || rule.notify_new_low || rule.drop_amount || rule.drop_percent;
    const next = hasAlert ? '符合條件時會通知 ' + inbox + '。' : '目前只記錄票價，可在編輯行程時設定通知條件。';
    return '已開始追蹤' + trip + '。' + next + '可以關閉網頁。';
  }
  return `行程已儲存。${schedulePresentation(status).title}；儲存不會立即查價或寄信。`;
}

export function isActiveJob(job, now = Date.now()) {
  return !!job && ACTIVE_STATUSES.has(job.status) && Date.parse(job.expires_at) > now;
}

/** Shown on a rule that auto_disable_unmatched_rule() paused; empty once the owner re-enables it. */
export function pausedRuleNotice(rule) {
  if (!rule || rule.enabled || rule.disabled_reason !== 'no-matching-itinerary') return '';
  return '已自動暫停：連續 3 次查不到這個日期的直飛航班。為了不浪費每天的查價次數先停用；確認日期或航空公司後，按「啟用」就會重新追蹤。';
}

export function checkUnavailableReason(rule, today) {
  if (rule.provider !== 'google-flights') return '這是舊版行程，請複製為新行程後儲存，再使用雲端查價。';
  if (!rule.enabled) return '此行程已暫停，請先啟用。';
  if (rule.departure_date < today) return '出發日期已過，請先修改日期。';
  return '';
}

export function cloudErrorMessage(code) {
  const messages = {
    'source-paused': '票價來源限制了查詢，家機與雲端皆已暫停。',
    'source-rate-limited': '票價來源回覆限流，家機與雲端會共同冷卻至少一天。',
    'source-blocked': '票價來源拒絕存取或要求驗證，請聯絡管理員確認。',
    'unauthorized': '登入已過期，請重新登入後再查價。',
    'sign-in-required': '請先登入帳號，再使用雲端查價。',
    'account-not-allowed': '這個帳號尚未開通雲端查價，請聯絡管理員。',
    'origin-not-allowed': '目前的網站網址無法使用雲端查價，請由原本的網站連結重新開啟。',
    'not-allowed': '這個帳號尚未開通雲端查價，或行程已停用。請聯絡管理員。',
    'busy': '目前有一筆查價正在進行，請等完成後再試。',
    'cooldown': '請稍候 2 分鐘再查價，避免重複消耗免費額度。',
    'daily-limit': '今天的手動查價額度已用完，明天再試；這不表示每日自動查價已停用。',
    'manual-daily-limit': '今天的手動查價額度已用完，明天再試；這不表示每日自動查價已停用。',
    'monthly-limit': '近 31 天的手動或共用查價額度已達上限，暫時無法手動查價；請等較早的紀錄離開計算期間後再試。',
    'rolling-limit': '近 31 天的共用查價額度已用完，請等較早的紀錄離開計算期間後再試。',
    'rolling-month-limit': '近 31 天的共用查價額度已用完，請等較早的紀錄離開計算期間後再試。',
    'not-configured': '雲端查價尚未開通，請稍後再試或聯絡管理員。',
    'invalid-request': '查價要求無法使用，請重新整理行程後再試。',
    'unavailable': '雲端查價暫時無法使用，請稍後再試。',
    'cloud-start-rejected': '這次查價未能啟動，請稍後再試。',
    'dispatch-uncertain': '已送出查價要求，正在確認啟動狀態。請勿重複點擊。',
    'worker-failed': '這次查價未完成，請稍後再試。',
    'query-or-notification-failed': '查價或通知未完成，請查看票價紀錄，稍後再試。',
    'no-matching-itinerary': 'Google Flights 目前找不到指定航空公司、日期與航線的直飛報價；可稍後再查或自行調整日期。本次未取得或記錄票價，也未依此次報價產生新的通知。',
    'invalid-rule': '此行程無法查價，請確認日期與機場後重新儲存。',
    'expired': '這次查價等候逾時，尚未確認完成。請重新整理查看。',
  };
  const normalized = String(code || '').replace(/^cloud_check_/, '').replaceAll('_', '-');
  return messages[normalized] || '暫時無法啟動雲端查價。請稍後重新整理；若問題持續，請聯絡管理員。';
}

export function blocksManualCheck(jobs, ruleId, now = Date.now()) {
  return Array.from(jobs).some(job => isActiveJob(job, now) &&
    (job.trigger_source !== 'scheduled' || job.watch_rule_id === ruleId));
}

export function jobPresentation(job, now = Date.now(), { rule, schedule } = {}) {
  if (!job) {
    if (rule && !rule.enabled) return { tone: 'idle', title: '行程已暫停', detail: '此行程不會開始新的每日查價。重新啟用後，請確認上方排程狀態；已開始的查詢仍會繼續。' };
    const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Taipei' }).format(new Date(now));
    if (isRuleScheduled(rule, schedule, today)) {
      if (schedule.homeOnline) return { tone: 'idle', title: '等待家用電腦查價', detail: '可以關閉網站。查價完成後會更新票價紀錄。' };
      const { list, first, lastEnd } = roundTimes(normalizeScheduleStatus(schedule));
      return { tone: 'idle', title: '等待每日查價',
        detail: `每天 ${list}（台灣時間）各一輪；啟用並儲存後從下一輪安排。${lastEnd} 後新增從隔天 ${first} 開始，也可按「立即查價」。` };
    }
    return { tone: 'idle', title: '尚未查價', detail: rule && checkUnavailableReason(rule, today) || '請先確認上方排程狀態；也可按「立即查價」取得一次參考票價。' };
  }
  if (ACTIVE_STATUSES.has(job.status)) {
    if (!isActiveJob(job, now)) return { tone: 'error', title: '查價等候逾時', detail: cloudErrorMessage('expired') };
    return { tone: 'pending', title: job.status === 'reserved' ? '已送出，等候查價' : job.executor === 'home' ? '家用電腦查價中…' : '雲端查價中…', detail: '這一筆會在背景繼續執行，關閉網頁也可以；稍後回來查看結果。' };
  }
  if (job.status !== 'succeeded') return { tone: 'error', title: '這次查價未完成', detail: cloudErrorMessage(job.error_code || job.status) };
  const price = Number(job.total_price);
  const title = Number.isFinite(price) && price > 0 ? `參考含稅總價 NT$ ${price.toLocaleString('zh-TW')}` : '查價完成';
  let detail;
  if (job.email_status === 'preview') detail = '目前是預覽模式，沒有寄出郵件。';
  else if (job.notification_reason === 'duplicate-sent') detail = '7 天內已通知過相同或更低的價格，這次沒有再便宜，不重複寄信。';
  else if (job.notification_reason === 'duplicate-pending') detail = job.email_status === 'accepted'
    ? '已有一封通知在等待寄出，本輪寄信服務已接受郵件。' : '已有一封通知在等待寄出，這次不重複建立。';
  else if (job.notification_reason === 'no-alert') detail = job.email_status === 'accepted'
    ? '本次票價未達通知條件。本輪另有先前的通知已交給寄信服務。' : '本次票價未達設定的通知條件。';
  else if (job.email_status === 'accepted') detail = '通知已交給寄信服務，這不代表已送達收件匣。';
  else if (job.notification_reason === 'queued') detail = '已建立價格通知，尚未確認寄信服務接受。';
  else if (job.email_status === 'not-triggered') detail = '這次沒有寄出新通知。';
  else detail = '請查看票價紀錄與通知狀態。';
  // A job has no carrier snapshot. After editing a rule, keep its earlier result clearly historical.
  const editedSinceCheck = Date.parse(rule?.updated_at) > Date.parse(job.started_at || job.created_at);
  return { tone: 'success', title: editedSinceCheck ? '先前查價 · ' + title : title,
    detail: editedSinceCheck ? '行程設定已更新。可在票價紀錄核對當時的航空公司。' + detail : detail };
}

export function trustedGoogleBookingUrl(quote) {
  if (quote?.provider !== 'google-flights' || typeof quote.bookingUrl !== 'string') return null;
  try {
    const url = new URL(quote.bookingUrl);
    if (url.protocol !== 'https:' || url.hostname !== 'www.google.com' || url.port || url.username || url.password ||
        !/^\/travel\/flights(?:\/|$)/.test(url.pathname)) return null;
    return url.href;
  } catch { return null; }
}
