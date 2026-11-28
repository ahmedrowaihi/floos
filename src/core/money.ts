// ISO 4217 decimals, which gateways use. Intl's CLDR data differs for some currencies (IQD: 0 instead of 3).
const exponents = new Map<string, number>([
  ...Object.entries({
    BHD: 3,
    IQD: 3,
    JOD: 3,
    KWD: 3,
    LYD: 3,
    OMR: 3,
    TND: 3,
    CLF: 4,
    UYW: 4,
  }),
  ...[
    "BIF",
    "CLP",
    "DJF",
    "GNF",
    "ISK",
    "JPY",
    "KMF",
    "KRW",
    "PYG",
    "RWF",
    "UGX",
    "UYI",
    "VND",
    "VUV",
    "XAF",
    "XOF",
    "XPF",
  ].map((code): [string, number] => [code, 0]),
]);

/** Number of decimal places a currency uses (ISO 4217). */
export function minorUnits(currency: string): number {
  return exponents.get(currency.toUpperCase()) ?? 2;
}

/** Formats an integer amount in minor units as a decimal string: `toDecimal(1050, "SAR")` → `"10.50"`. */
export function toDecimal(amount: number, currency: string): string {
  assertAmount(amount);
  const e = minorUnits(currency);
  if (e === 0) {
    return String(amount);
  }
  const digits = String(amount).padStart(e + 1, "0");
  return `${digits.slice(0, -e)}.${digits.slice(-e)}`;
}

/** Parses a decimal string into minor units: `fromDecimal("10.5", "SAR")` → `1050`. */
export function fromDecimal(value: string, currency: string): number {
  const e = minorUnits(currency);
  const match = /^(\d+)(?:\.(\d+))?$/.exec(value.trim());
  if (!match) {
    throw new RangeError(`Invalid amount "${value}"`);
  }
  const fraction = (match[2] ?? "").replace(/0+$/, "");
  if (fraction.length > e) {
    throw new RangeError(`"${value}" has more than ${e} decimals for ${currency}`);
  }
  return Number(match[1]) * 10 ** e + Number(fraction.padEnd(e, "0") || "0");
}

export function assertAmount(amount: number): void {
  if (!Number.isSafeInteger(amount) || amount < 0) {
    throw new RangeError(`Amount must be a non-negative integer in minor units, got ${amount}`);
  }
}
