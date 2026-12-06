import { CurrencyCode, NumberFormat } from "./preferences";
import { assetSymbol } from "../lib/network";

const NUMBER_LOCALES: Record<NumberFormat, string> = {
  comma: "en-US",
  dot: "de-DE",
  space: "fr-FR",
};

/** Format a numeric amount using the user's preferred separators. */
export function formatNumber(
  value: number,
  format: NumberFormat,
  decimals = 3,
): string {
  const safe = Number.isFinite(value) ? value : 0;
  return safe.toLocaleString(NUMBER_LOCALES[format], {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

/** Format a fiat-style estimate in the user's preferred currency. */
export function formatFiat(
  value: number,
  currency: CurrencyCode,
  format: NumberFormat,
): string {
  const amount = formatNumber(value, format, 2);
  return currency === "USD" ? `$${amount}` : `${amount} ${assetSymbol("SBD")}`;
}

/** Format a per-token STEEM/SBD price with 3 decimal places. */
export function formatFiatPrice(
  value: number,
  currency: CurrencyCode,
  format: NumberFormat,
): string {
  const amount = formatNumber(value, format, 3);
  return currency === "USD" ? `$${amount}` : `${amount} ${assetSymbol("SBD")}`;
}
