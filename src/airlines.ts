// Google Flights can show a localized carrier name on a leg and an English name in its seller block.
export const airlines = {
  IT: { website: 'https://www.tigerairtw.com/', name: '台灣虎航', aliases: ['Tigerair Taiwan', '臺灣虎航', '台湾虎航'] },
  MM: { website: 'https://www.flypeach.com/', name: '樂桃航空', aliases: ['Peach Aviation', 'Peach', '樂桃'] },
  TR: { website: 'https://www.flyscoot.com/', name: '酷航', aliases: ['Scoot'] },
  UO: { website: 'https://www.hkexpress.com/', name: '香港快運航空', aliases: ['HK Express', 'Hong Kong Express', '香港快運', '香港快運航空公司'] },
  '7C': { website: 'https://www.jejuair.net/', name: '濟州航空', aliases: ['Jeju Air', '濟州航空公司'] },
} as const;

export type AirlineCode = keyof typeof airlines;
export function isAirlineCode(value: unknown): value is AirlineCode {
  return typeof value === 'string' && Object.hasOwn(airlines, value);
}
export function googleQuoteLabel(code: AirlineCode = 'IT'): string {
  return `Google Flights ${code === 'IT' ? '虎航' : airlines[code].name}參考價`;
}

export function googleCarrierPatterns(code: AirlineCode) {
  const { name, aliases } = airlines[code];
  const names = [name, ...aliases].map(value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  return {
    leg: new RegExp(`^(?:${names})$`, 'i'),
    card: new RegExp(`搭乘\\s*(?:${names})\\s*的直達航班.*選擇航班`, 'i'),
    seller: new RegExp(`^透過\\s*(${names})\\s*預訂\\s*航空公司$`, 'i'),
  };
}
