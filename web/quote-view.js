const currency = new Intl.NumberFormat('zh-TW', { maximumFractionDigits: 2 });
const taipeiTime = new Intl.DateTimeFormat('zh-TW', {
  timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hour12: false,
});

const taipeiDay = new Intl.DateTimeFormat('zh-TW', { timeZone: 'Asia/Taipei', month: 'numeric', day: 'numeric' });

export const money = value => 'NT$' + currency.format(value);
export const quoteTime = value => taipeiTime.format(new Date(value)) + '（台灣時間）';
const shortDay = value => taipeiDay.format(new Date(value));

/** Google's LCC fares normally exclude checked bags; an owner estimate only changes what is shown. */
export function baggageCaption(rule, price) {
  const estimate = rule.baggage_estimate == null ? NaN : Number(rule.baggage_estimate);
  return Number.isFinite(estimate) && estimate >= 0
    ? '含托運行李預估約 ' + money(price + estimate) + '（行李 ' + money(estimate) + '）'
    : '托運行李通常另計，以訂票頁為準';
}

/** Plain-language comparison from one dashboard_price_trends() row. */
export function trendCaption(trend) {
  if (!trend || !(Number(trend.latest_price) > 0)) return [];
  const latest = Number(trend.latest_price), lines = [];
  if (trend.previous_price != null) {
    const change = latest - Number(trend.previous_price);
    lines.push(change === 0 ? '與上次查價相同' : (change < 0 ? '比上次便宜 ' : '比上次貴 ') + money(Math.abs(change)));
  }
  const lowest = Number(trend.lowest_price);
  if (Number(trend.samples) > 1 && Number.isFinite(lowest)) {
    lines.push(lowest < latest ? '追蹤以來最低 ' + money(lowest) + '（' + shortDay(trend.lowest_checked_at) + '）'
      : '目前是追蹤以來最低價');
  }
  return lines;
}

/** Polyline points for each Taipei day's lowest fare, spaced by date; null below two days. */
export function sparkline(daily, width = 160, height = 36) {
  const days = (Array.isArray(daily) ? daily : [])
    .map(item => ({ time: Date.parse(item.day + 'T00:00:00Z'), low: Number(item.low) }))
    .filter(item => Number.isFinite(item.time) && Number.isFinite(item.low) && item.low > 0)
    .sort((a, b) => a.time - b.time);
  if (days.length < 2) return null;
  const lows = days.map(item => item.low), min = Math.min(...lows), max = Math.max(...lows);
  const first = days[0].time, spanX = days.at(-1).time - first;
  const round = value => Math.round(value * 10) / 10;
  // A flat run is drawn through the middle instead of along the bottom edge.
  const y = low => max === min ? height / 2 : height - 3 - (low - min) / (max - min) * (height - 6);
  const points = days.map(item => [round((item.time - first) / spanX * (width - 4) + 2), round(y(item.low))]);
  return { points: points.map(point => point.join(',')).join(' '), last: points.at(-1), min, max, days: days.length };
}

export function matchesRule(row, rule) {
  const q = row.result;
  return !!q && row.watch_rule_id === rule.id && q.provider === rule.provider &&
    (q.airline ?? 'IT') === (rule.airline ?? 'IT') && q.origin === rule.origin && q.destination === rule.destination &&
    q.departureDate === rule.departure_date && (q.returnDate ?? null) === (rule.return_date ?? null) &&
    q.adults === rule.adults && row.currency === rule.currency && (!q.currency || q.currency === rule.currency) &&
    Number.isFinite(Number(row.price)) && Number(row.price) > 0 && Number.isFinite(Date.parse(row.checked_at));
}

export function priceCaption(rule, price) {
  const parts = [];
  if (rule.adults > 1) parts.push('平均每人約 ' + money(Math.round(price / rule.adults)));
  if (rule.target_price != null) {
    const difference = price - Number(rule.target_price);
    parts.push(difference === 0 ? '剛好符合預算' : (difference < 0 ? '低於預算 ' : '高於預算 ') + money(Math.abs(difference)));
  }
  return parts.join(' · ');
}

export function historyInsight(rows) {
  if (!rows.length) return '這組條件還沒有可比較的報價。';
  if (rows.length === 1) return '目前顯示 1 筆符合行程條件的報價。';
  const change = Number(rows[0].price) - Number(rows[1].price);
  const comparison = change === 0 ? '與上次相同' : (change < 0 ? '比上次便宜 ' : '比上次貴 ') + money(Math.abs(change));
  const lowest = Math.min(...rows.map(row => Number(row.price)));
  return comparison + '。這 ' + rows.length + ' 筆同條件報價中，最低 ' + money(lowest) + '。';
}

export function comparableTrips(rules, quotes) {
  const groups = new Map();
  for (const rule of rules) {
    const row = quotes.get(rule.id);
    if (!row || rule.provider !== 'google-flights') continue;
    const key = JSON.stringify([rule.origin, rule.destination, rule.departure_date, rule.return_date ?? null, rule.adults, rule.currency]);
    if (!groups.has(key)) groups.set(key, new Map());
    const carriers = groups.get(key);
    const airline = rule.airline ?? 'IT';
    const previous = carriers.get(airline);
    if (!previous || Date.parse(previous.row.checked_at) < Date.parse(row.checked_at)) carriers.set(airline, { rule, row });
  }
  return [...groups.values()].filter(group => group.size > 1)
    .map(group => [...group.values()].sort((a, b) => a.row.price - b.row.price));
}
