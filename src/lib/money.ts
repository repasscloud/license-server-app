// Display formatting for integer minor units. Never used for arithmetic.

const ZERO_DECIMAL = new Set(['bif', 'clp', 'djf', 'gnf', 'jpy', 'kmf', 'krw', 'mga', 'pyg', 'rwf', 'ugx', 'vnd', 'vuv', 'xaf', 'xof', 'xpf']);

export const currencyDigits = (currency: string) => (ZERO_DECIMAL.has(currency.toLowerCase()) ? 0 : 2);

/** An amount typed by a person ("2499", "2,499.00") as integer minor units; null when it is not an exact amount. */
export function parseMoney(text: string, currency: string): number | null {
  const digits = currencyDigits(currency);
  const m = /^(\d{1,9})(?:\.(\d{1,2}))?$/.exec(text.trim().replace(/,(?=\d{3}(\D|$))/g, ''));
  if (!m || (m[2] && m[2].length > digits)) return null;
  return Number(m[1]! + (m[2] ?? '').padEnd(digits, '0'));
}

/** Minor units as a plain number for an input field ("2499.00"). */
export const moneyInput = (minor: number, currency: string) => (minor / 10 ** currencyDigits(currency)).toFixed(currencyDigits(currency));

/** "1,234.50 AUD" (JPY and other zero-decimal currencies have no fraction). */
export function money(minor: number, currency: string): string {
  const digits = currencyDigits(currency);
  const neg = minor < 0;
  const [whole, frac] = (Math.abs(minor) / 10 ** digits).toFixed(digits).split('.');
  const grouped = whole!.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${neg ? '-' : ''}${grouped}${frac ? `.${frac}` : ''} ${currency.toUpperCase()}`;
}
