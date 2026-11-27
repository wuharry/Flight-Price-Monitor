import { airlines, googleQuoteLabel } from '../airlines.js';
import { config } from '../config.js';
import type { AlertContext, AlertRecord, FlightPriceResult, WatchRule } from '../types/index.js';
import { sendGmail, type GmailFactory } from './gmail.js';
export interface NotificationSender { send(alert: AlertRecord): Promise<'sent' | 'preview'> }
const escapeHtml = (text: string) => text.replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
export interface EmailReceipt {
  provider: 'gmail' | 'resend';
  messageId: string;
  /** The submission service accepted the message; inbox delivery is not confirmed. */
  accepted: true;
}
const money = (value: number) => 'NT$' + value.toLocaleString('zh-TW');
const taipei = new Intl.DateTimeFormat('zh-TW', { timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit',
  day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
/** Recipients read times in Taiwan; a raw ISO timestamp is UTC and eight hours behind.
 * ICU separates the date and time with a thin space (U+2009); mail uses an ordinary one. */
export const taipeiTime = (iso: string) => taipei.format(new Date(iso)).replace(/\s+/g, ' ') + '（台灣時間）';
const htmlMessage = (subject: string, text: string, link?: { href: string; label: string }) =>
  `<div style="font:16px/1.7 sans-serif;max-width:620px;margin:auto"><h2>${escapeHtml(subject)}</h2><p style="white-space:pre-line">${escapeHtml(text)}</p>` +
  (link ? `<a href="${escapeHtml(link.href)}">${escapeHtml(link.label)}</a>` : '') + '</div>';
function baggageLine(total: number, estimate?: number) {
  return estimate === undefined ? '托運行李通常另外收費，請以訂票頁為準。'
    : `加上你填的托運行李預估 ${money(estimate)}，合計約 ${money(total + estimate)}（行李價格以訂票頁為準）。`;
}
/** Answers "is this a good price?" from comparable quotes saved before this check. */
export function priceComparisonLines(rule: Pick<WatchRule, 'targetPrice'>, total: number, context?: AlertContext): string[] {
  const lines: string[] = [];
  if (context?.previous) {
    const change = total - context.previous.price;
    lines.push(`上次查價：${money(context.previous.price)}（${taipeiTime(context.previous.checkedAt)}），` +
      (change === 0 ? '這次相同' : change < 0 ? '這次便宜 ' + money(-change) : '這次貴 ' + money(change)));
  }
  if (context?.lowest) {
    const { price, checkedAt } = context.lowest;
    lines.push(price > total ? `這是近 ${context.windowDays} 天查到的最低價（先前最低 ${money(price)}）`
      : price === total ? `和近 ${context.windowDays} 天最低價相同`
        : `近 ${context.windowDays} 天最低：${money(price)}（${taipeiTime(checkedAt)}）`);
  }
  if (rule.targetPrice !== undefined) {
    const gap = total - rule.targetPrice;
    lines.push(gap <= 0 ? `比你的預算 ${money(rule.targetPrice)} 低 ${money(-gap)}`
      : `離你的預算 ${money(rule.targetPrice)} 還差 ${money(gap)}`);
  }
  return lines;
}
function renderPriceMessage(result: FlightPriceResult, reason: string, subject: string,
  options: { comparison?: string[]; baggageEstimate?: number } = {}) {
  const google = 'reference' in result;
  const pricing = google ? [
    googleQuoteLabel(result.airline),
    `售票方（seller）：${result.reference.seller}`,
    `含稅參考總價：NT$${result.totalPrice.toLocaleString('zh-TW')}`,
    result.airline && result.airline !== 'IT' ? 'Google Flights 未提供未稅票價與稅費拆分。' :
      'Google Flights 未提供未稅票價與稅費拆分；未驗證 tigerLight 票價方案。',
    baggageLine(result.totalPrice, options.baggageEstimate),
    ...result.legs.map(leg => `${leg.requestedDate} ${leg.origin} → ${leg.destination}${leg.flightNumber ? ' ' + leg.flightNumber : ''}；出發 ${leg.departureTimeLabel}／抵達 ${leg.arrivalTimeLabel}`),
    '此為 Google Flights 所選行程的航空公司參考報價；合作夥伴資訊可能有最多 24 小時延遲。',
    'Google 頁面未獨立驗證行程年份；請在訂票頁確認完整日期、行李與付款條件。',
  ] : [
    `去程未稅：NT$${result.outboundPrice}`,
    ...(result.inboundPrice !== undefined ? [`回程未稅：NT$${result.inboundPrice}`] : []),
    `稅費：NT$${result.taxAndFees}`, `含稅總價：NT$${result.totalPrice}`,
    ...result.legs.map(leg => `${leg.flightNumber} ${leg.departureTime} ${leg.origin} → ${leg.destination}`),
    '票價方案：tigerLight；未含付款手續費、加購行李、餐點與選位。',
  ];
  const comparison = options.comparison ?? [];
  const text = [
    reason, '',
    ...(comparison.length ? [...comparison, ''] : []),
    `航線：${result.origin} → ${result.destination}`,
    `日期：${result.departureDate}${result.returnDate ? ' ～ ' + result.returnDate : '（單程）'}`,
    `旅客：${result.adults} 位成人，以下為所有旅客合計`,
    ...pricing,
    `查詢時間：${taipeiTime(result.checkedAt)}；價格與座位以航空公司結帳頁為準。`,
    '', `查看航班：${result.bookingUrl}`,
  ].join('\n');
  return { subject, text, html: htmlMessage(subject, text,
    { href: result.bookingUrl, label: google ? '查看 Google Flights 參考報價' : '前往航空公司查詢' }) };
}
export function renderEmail(alert: AlertRecord) {
  const { rule, result, trigger, context } = alert.payload;
  const provider = 'reference' in result ? googleQuoteLabel(result.airline) : rule.provider;
  const subject = `✈ ${provider} ${rule.origin} → ${rule.destination} NT$${result.totalPrice.toLocaleString('zh-TW')}`;
  return renderPriceMessage(result, trigger.reason, subject,
    { comparison: priceComparisonLines(rule, result.totalPrice, context), baggageEstimate: rule.baggageEstimate });
}
/** Sent once when repeated "no matching itinerary" results pause a rule (see auto_disable_unmatched_rule). */
export function renderRulePausedNotice(rule: WatchRule) {
  const dates = rule.departureDate + (rule.returnDate ? ' ～ ' + rule.returnDate : '（單程）');
  const subject = `✈ 已暫停追蹤 ${rule.origin} → ${rule.destination} ${dates}：連續 3 次查不到直飛`;
  const text = [
    `Google Flights 連續 3 次都找不到${airlines[rule.airline ?? 'IT'].name}在這個日期的直飛航班。為了不浪費每天的查價次數，系統先暫停追蹤這個行程。`,
    '可能的原因：航空公司沒有飛這條航線、這天沒有班次，或機票還沒開賣。', '',
    `航線：${rule.origin} → ${rule.destination}`, `日期：${dates}`, `旅客：${rule.adults} 位成人`, '',
    '請到 Flight Monitor 網站確認日期或航空公司；改好後按「啟用」，就會重新開始追蹤。',
  ].join('\n');
  return { subject, text, html: htmlMessage(subject, text) };
}
export class EmailService implements NotificationSender {
  private receipt: Readonly<EmailReceipt> | undefined;
  get lastReceipt(): Readonly<EmailReceipt> | undefined { return this.receipt; }
  constructor(private options = config, private request: typeof fetch = fetch,
    private recipient?: (alert: AlertRecord) => Promise<string>, private gmailFactory?: GmailFactory) {}
  async send(alert: AlertRecord): Promise<'sent' | 'preview'> {
    this.receipt = undefined;
    const message = renderEmail(alert);
    const to = this.options.EMAIL_MODE === 'preview' ? undefined :
      alert.payload.rule.userId ? await this.recipient?.(alert) : this.options.NOTIFICATION_TO_EMAIL;
    return this.sendMessage(message, alert.id, to);
  }
  async sendPriceTest(result: FlightPriceResult, id: string): Promise<'sent' | 'preview'> {
    this.receipt = undefined;
    const shortId = id.replace(/[^a-z0-9]/gi, '').slice(0, 8);
    if (shortId.length !== 8) throw new Error('Price test requires a unique ID of at least eight letters or digits');
    const provider = 'reference' in result ? googleQuoteLabel(result.airline) : result.provider;
    const subject = `Flight Monitor 查價與寄信測試 ${shortId}：${provider} ${result.origin} → ${result.destination} NT$${result.totalPrice.toLocaleString('zh-TW')}`;
    const message = renderPriceMessage(result,
      '這是實際查價與寄信測試，不代表符合監控門檻或已訂票。寄信服務接受郵件後，仍需由收件人確認收件匣及垃圾郵件。', subject);
    return this.sendMessage(message, id, this.options.NOTIFICATION_TO_EMAIL);
  }
  async sendRulePausedNotice(rule: WatchRule, to: string, id: string): Promise<'sent' | 'preview'> {
    this.receipt = undefined;
    return this.sendMessage(renderRulePausedNotice(rule), id, to);
  }
  private async sendMessage(message: ReturnType<typeof renderPriceMessage>, id: string, to?: string): Promise<'sent' | 'preview'> {
    if (this.options.EMAIL_MODE === 'preview') {
      console.log('[Email preview — not sent]\n' + message.subject + '\n' + message.text);
      return 'preview';
    }
    if (!to || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) throw new Error('No verified recipient for this monitoring rule');
    if (this.options.EMAIL_PROVIDER === 'gmail') {
      const messageId = await sendGmail(this.options.GMAIL_USER, this.options.GMAIL_APP_PASSWORD, to, message, id,
        { fromName: this.options.EMAIL_FROM_NAME, replyTo: this.options.EMAIL_REPLY_TO || undefined, factory: this.gmailFactory });
      // Acceptance by the submission server is not delivery; the ID is what a recipient's mail
      // admin needs to find the message in a quarantine.
      this.receipt = Object.freeze({ provider: 'gmail', messageId, accepted: true });
      console.log('[Email] Gmail accepted message ' + id + ' as ' + messageId);
      return 'sent';
    }
    let response: Response;
    try { response = await this.request('https://api.resend.com/emails', {
      method: 'POST', signal: AbortSignal.timeout(20000),
      headers: { Authorization: `Bearer ${this.options.RESEND_API_KEY}`, 'Content-Type': 'application/json',
        'Idempotency-Key': `flight-alert/${id}` },
      body: JSON.stringify({ from: this.options.NOTIFICATION_FROM_EMAIL, to: [to], ...message,
        ...(this.options.EMAIL_REPLY_TO ? { reply_to: this.options.EMAIL_REPLY_TO } : {}) }),
    }); } catch { throw new Error('Resend request failed before acceptance was confirmed'); }
    let body: { id?: string; error?: unknown };
    try { body = await response.json() as typeof body; }
    catch { throw new Error(`Resend returned an invalid response (HTTP ${response.status})`); }
    if (!response.ok || !body || typeof body !== 'object' || body.error || !body.id) throw new Error(`Resend delivery failed (HTTP ${response.status})`);
    const messageId = typeof body.id === 'string' && /^[a-z0-9_-]{1,128}$/i.test(body.id) ? body.id : '[unavailable]';
    this.receipt = Object.freeze({ provider: 'resend', messageId, accepted: true });
    console.log('[Email] Resend accepted message ' + id);
    return 'sent';
  }
}
