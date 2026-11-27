import type { AlertContext, AlertRecord, AlertTrigger, PriceHistory, WatchRule } from '../types/index.js';

export function checkTriggerConditions(rule: WatchRule, current: number, history: PriceHistory[], now: Date): AlertTrigger | null {
  const money = (value: number) => 'NT$' + value.toLocaleString('zh-TW');
  if (rule.targetPrice !== undefined && current <= rule.targetPrice) return {
    type: 'below_target', currentPrice: current, targetPrice: rule.targetPrice,
    difference: rule.targetPrice - current,
    reason: `含稅票價 ${money(current)} 已達目標 ${money(rule.targetPrice)}`,
  };
  const cutoff = now.getTime() - rule.newLowDays * 86400000;
  const prior = history.filter(row => Date.parse(row.checkedAt) >= cutoff && Date.parse(row.checkedAt) < now.getTime());
  const minimum = prior.length ? Math.min(...prior.map(row => row.price)) : null;
  if (rule.notifyNewLow && minimum !== null && current < minimum) return {
    type: 'new_low', currentPrice: current, previousPrice: minimum, difference: minimum - current,
    reason: `創下近 ${rule.newLowDays} 日監控新低，較先前最低 ${money(minimum)} 便宜 ${money(minimum - current)}`,
  };
  // Compare with the most recent sample at/before 24 h ago, at most 48 h old.
  const baseline = history.filter(row => {
    const age = now.getTime() - Date.parse(row.checkedAt);
    return age >= 86400000 && age <= 2 * 86400000;
  }).sort((a, b) => b.checkedAt.localeCompare(a.checkedAt))[0];
  if (!baseline || baseline.price <= 0) return null;
  const difference = Math.round((baseline.price - current) * 100) / 100;
  if (rule.dropAmount !== undefined && difference >= rule.dropAmount) return {
    type: 'drop_amount', currentPrice: current, previousPrice: baseline.price, difference,
    reason: `較約 24 小時前下降 ${money(difference)}`,
  };
  const percent = difference / baseline.price * 100;
  if (rule.dropPercent !== undefined && percent >= rule.dropPercent) return {
    type: 'drop_percent', currentPrice: current, previousPrice: baseline.price, difference,
    reason: `較約 24 小時前下降 ${percent.toFixed(1)}%`,
  };
  return null;
}

/** Earlier comparable quotes for the notification text, from the history already read for the trigger. */
export function alertContext(rule: WatchRule, history: PriceHistory[], now: Date): AlertContext {
  const cutoff = now.getTime() - rule.newLowDays * 86400000;
  const prior = history.filter(row => Date.parse(row.checkedAt) < now.getTime())
    .sort((a, b) => b.checkedAt.localeCompare(a.checkedAt));
  const inWindow = prior.filter(row => Date.parse(row.checkedAt) >= cutoff);
  const lowest = inWindow.reduce<PriceHistory | undefined>((best, row) => !best || row.price < best.price ? row : best, undefined);
  return { windowDays: rule.newLowDays,
    ...(lowest ? { lowest: { price: lowest.price, checkedAt: lowest.checkedAt } } : {}),
    ...(prior[0] ? { previous: { price: prior[0].price, checkedAt: prior[0].checkedAt } } : {}) };
}

/**
 * Repeat-notification rule shared by every repository; store_price_check() in src/db/schema.sql
 * implements the same rule in SQL. Within RENOTIFY_WINDOW_DAYS of the last pending or sent
 * notification for the same search, a new one is created only when the price fell by
 * renotifyStep() of that notified price, or when a budget alert follows a check above the budget
 * (the price went back up and then dropped under the budget again).
 */
export const RENOTIFY_WINDOW_DAYS = 7;
/**
 * 2% of the notified fare, at most NT$200. An owner's smaller drop threshold wins, so a rule set
 * to report NT$100 drops keeps doing so. Integer cent arithmetic keeps this identical to SQL numeric.
 */
export function renotifyStep(notifiedPrice: number, rule: { dropAmount?: number; dropPercent?: number } = {}): number {
  const cents = Math.round(notifiedPrice * 100);
  const steps = [200, Math.ceil(cents * 2 / 10000)];
  if (rule.dropAmount !== undefined) steps.push(rule.dropAmount);
  if (rule.dropPercent !== undefined) steps.push(Math.ceil(cents * Math.round(rule.dropPercent * 100) / 1000000));
  return Math.min(...steps);
}
export type AlertDecision = 'queued' | 'duplicate-pending' | 'duplicate-sent';

export function decideAlert(alert: AlertRecord, alerts: readonly AlertRecord[], history: readonly PriceHistory[]): AlertDecision {
  const created = Date.parse(alert.createdAt);
  const previous = alerts.filter(row => row.watchRuleId === alert.watchRuleId && row.searchKey === alert.searchKey &&
      (row.status === 'pending' || row.status === 'sent') &&
      Date.parse(row.createdAt) > created - RENOTIFY_WINDOW_DAYS * 86400000)
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
  if (!previous || alert.price <= previous.price - renotifyStep(previous.price, alert.payload.rule ?? {})) return 'queued';
  const target = alert.payload.rule?.targetPrice;
  const rearmed = alert.type === 'below_target' && target !== undefined && history.some(row =>
    row.watchRuleId === previous.watchRuleId && row.searchKey === previous.searchKey && row.price > target &&
    Date.parse(row.checkedAt) > Date.parse(previous.createdAt) && Date.parse(row.checkedAt) < created);
  return rearmed ? 'queued' : previous.status === 'pending' ? 'duplicate-pending' : 'duplicate-sent';
}
