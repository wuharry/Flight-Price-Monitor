const currency = new Intl.NumberFormat('zh-TW', { maximumFractionDigits: 2 });
const taipeiTime = new Intl.DateTimeFormat('zh-TW', {
  timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hour12: false,
});

export const money = value => 'NT$' + currency.format(value);
export const quoteTime = value => taipeiTime.format(new Date(value)) + '（台灣時間）';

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
