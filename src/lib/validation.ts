/** Steem account names are 3-16 chars, lowercase, and may contain . and - */
import { assetSymbol, publicKeyPrefix } from "./network";

const ACCOUNT_RE = /^[a-z][a-z0-9.-]{2,15}$/;
const BASE58_RE = /^[1-9A-HJ-NP-Za-km-z]+$/;

export function normalizeAccountName(value: string): string {
  return value.trim().toLowerCase();
}

export function isValidAccountName(value: string): boolean {
  const name = normalizeAccountName(value);
  if (!ACCOUNT_RE.test(name)) return false;
  if (name.includes("..") || name.includes("--")) return false;
  if (name.includes(".-") || name.includes("-.")) return false;
  if (name.endsWith(".") || name.endsWith("-")) return false;
  return true;
}

export function assertAccountName(value: string, label = "Account name"): string {
  const name = normalizeAccountName(value);
  if (!isValidAccountName(name)) {
    throw new Error(
      `${label} is invalid. Use 3-16 lowercase letters, numbers, dots or hyphens.`,
    );
  }
  return name;
}

/**
 * Cheap format check. The Rust backend validates the base58 checksum before
 * signing an operation that contains this key.
 */
export function isValidPublicKey(key: string, prefix = publicKeyPrefix()): boolean {
  if (!key) return false;
  const trimmed = key.trim();
  if (!trimmed.startsWith(prefix)) return false;
  const body = trimmed.slice(prefix.length);
  return body.length >= 40 && body.length <= 60 && BASE58_RE.test(body);
}

export function assertPublicKey(key: string, label = "Public key", prefix = publicKeyPrefix()): string {
  const trimmed = key.trim();
  if (!isValidPublicKey(trimmed, prefix)) {
    throw new Error(`${label} is not a valid ${prefix} public key.`);
  }
  return trimmed;
}

/**
 * Compare the key body, ignoring the chain prefix. The same secp256k1 key is
 * `STM…` on mainnet and `TST…` on the testnet, and Rust always renders the
 * mainnet form, so prefix-sensitive `===` checks break multisig on testnet.
 */
export function samePublicKey(left: string, right: string): boolean {
  if (left.length < 4 || right.length < 4) return false;
  return left.slice(3) === right.slice(3);
}

export type AssetSymbol = "STEEM" | "SBD" | "VESTS";
const ASSET_PRECISION: Record<AssetSymbol, number> = {
  STEEM: 3,
  SBD: 3,
  VESTS: 6,
};

/**
 * Parse a user amount and return a chain-ready asset string.
 * Rejects NaN, zero, negative, too many decimals and optionally over-balance.
 */
export function formatAssetAmount(
  value: string,
  symbol: AssetSymbol,
  options: { max?: number; min?: number; label?: string } = {},
): string {
  const raw = String(value ?? "").trim();
  if (!raw) throw new Error(`${options.label ?? "Amount"} is required.`);
  if (!/^\d+(\.\d+)?$/.test(raw)) {
    throw new Error(`${options.label ?? "Amount"} must be a positive number.`);
  }

  const precision = ASSET_PRECISION[symbol];
  const parts = raw.split(".");
  if (parts[1] && parts[1].length > precision) {
    throw new Error(
      `${options.label ?? "Amount"} supports at most ${precision} decimal places.`,
    );
  }

  const amount = Number(raw);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error(`${options.label ?? "Amount"} must be greater than zero.`);
  }

  const min = options.min ?? 0;
  if (amount < min) {
    throw new Error(
      `${options.label ?? "Amount"} must be at least ${min.toFixed(precision)} ${assetSymbol(symbol)}.`,
    );
  }

  if (options.max !== undefined) {
    const max = Number(options.max);
    if (Number.isFinite(max) && amount > max + 1e-9) {
      throw new Error(
        `${options.label ?? "Amount"} exceeds the available balance of ${max.toFixed(precision)} ${assetSymbol(symbol)}.`,
      );
    }
  }

  return `${amount.toFixed(precision)} ${assetSymbol(symbol)}`;
}

export function parseChainAmount(value: string | undefined): number {
  if (!value) return 0;
  const parsed = parseFloat(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** Strip the asset symbol so a chain amount can populate a number input. */
export function assetAmountInput(value: string | undefined): string {
  if (!value) return "";
  const match = /^\s*(\d+(?:\.\d+)?)/.exec(value);
  return match ? match[1] : "";
}

export function isValidMemo(memo: string, maxBytes = 2048): boolean {
  return new TextEncoder().encode(memo).length <= maxBytes;
}

export function assertMemo(memo: string, maxBytes = 2048): void {
  if (!isValidMemo(memo, maxBytes)) {
    throw new Error(`Memo is too long (maximum ${maxBytes} bytes).`);
  }
}

export function isValidNodeUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol === "https:") return true;
    if (url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname)) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function normalizeNodeUrl(value: string): string {
  const trimmed = value.trim().replace(/\/+$/, "");
  if (!isValidNodeUrl(trimmed)) {
    throw new Error("Node URL must use HTTPS (HTTP is only allowed for localhost).");
  }
  return trimmed;
}

export function formatDate(value: string | undefined): string {
  if (!value) return "—";
  try {
    const normalized = value.endsWith("Z") ? value : `${value}Z`;
    return new Date(normalized).toLocaleString();
  } catch {
    return value;
  }
}

export function formatDateShort(value: string | undefined): string {
  if (!value) return "—";
  try {
    const normalized = value.endsWith("Z") ? value : `${value}Z`;
    return new Date(normalized).toLocaleDateString(undefined, {
      year: "numeric",
      month: "short",
      day: "numeric",
    });
  } catch {
    return value;
  }
}
