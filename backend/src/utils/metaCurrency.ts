// Meta offsets differ from ISO defaults (notably TWD, HUF and IDR).
// https://developers.facebook.com/docs/marketing-api/currencies/
// Keep an explicit allow-list: a new/unknown currency must never imply offset 100.
export const META_CURRENCY_OFFSETS = new Map<string, number>([
  ...'TWD JPY KRW CLP COP CRC HUF ISK IDR PYG VND'.split(' ').map(code => [code, 1] as [string, number]),
  ...('AED ARS AUD BDT BGN BHD BOB BRL CAD CHF CNY CZK DKK DZD EGP EUR FBZ GBP GTQ HKD HNL HRK ' +
    'ILS INR JOD KES LKR LTL LVL MOP MXN MYR NGN NIO NOK NZD PEN PHP PKR PLN QAR RON RSD RUB SAR SEK SGD SKK THB TRY UAH USD UYU VEF VES ZAR')
    .split(' ').map(code => [code, 100] as [string, number]),
]);

/** A Meta minor-unit amount as the user reads it (`3000`, `USD` → `$30.00`), or null when it cannot be shown. */
export function formatMetaMinor(minorUnits: unknown, currency: unknown): string | null {
  const offset = typeof currency === 'string' ? META_CURRENCY_OFFSETS.get(currency) : undefined;
  const value = typeof minorUnits === 'string' && minorUnits.trim() !== '' ? Number(minorUnits) : minorUnits;
  if (offset === undefined || typeof value !== 'number' || !Number.isFinite(value)) return null;
  return new Intl.NumberFormat('en-US', {
    style: 'currency', currency: currency as string, minimumFractionDigits: 2, maximumFractionDigits: 2,
  }).format(value / offset);
}
