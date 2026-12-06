/**
 * Cached USD prices for STEEM and SBD.
 *
 * CoinGecko's free endpoint is rate-limited, so the wallet keeps a small
 * localStorage cache and shares one in-flight request across the whole app.
 * Callers always get the freshest cached value immediately; a network refresh
 * happens in the background only when the cache is older than the TTL.
 */

export interface TokenPrices {
  /** USD price of one STEEM. */
  steem: number;
  /** USD price of one SBD. */
  sbd: number;
  /** Unix milliseconds when the prices were fetched. */
  fetchedAt: number;
  /** `live` for a fresh response, `cache` for a served cache entry. */
  source: "live" | "cache";
}

const CACHE_KEY = "steem_token_prices_v1";
const CACHE_TTL_MS = 5 * 60 * 1000;
const FAILURE_BACKOFF_MS = 60 * 1000;
const REQUEST_TIMEOUT_MS = 12_000;
const ENDPOINT =
  "https://api.coingecko.com/api/v3/simple/price?ids=steem,steem-dollars&vs_currencies=usd";

let memory: TokenPrices | null = null;
let loadedFromStorage = false;
let inflight: Promise<TokenPrices | null> | null = null;
let lastFailureAt = 0;

function isValidPrice(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function readStorage(): TokenPrices | null {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<TokenPrices>;
    if (!isValidPrice(parsed.steem) || !isValidPrice(parsed.sbd)) return null;
    if (!Number.isFinite(parsed.fetchedAt)) return null;
    return {
      steem: parsed.steem,
      sbd: parsed.sbd,
      fetchedAt: Number(parsed.fetchedAt),
      source: "cache",
    };
  } catch {
    return null;
  }
}

function writeStorage(prices: TokenPrices): void {
  try {
    localStorage.setItem(
      CACHE_KEY,
      JSON.stringify({
        steem: prices.steem,
        sbd: prices.sbd,
        fetchedAt: prices.fetchedAt,
      }),
    );
  } catch {
    // Price caching is best-effort.
  }
}

function loadMemory(): TokenPrices | null {
  if (memory) return memory;
  if (!loadedFromStorage) {
    loadedFromStorage = true;
    memory = readStorage();
  }
  return memory;
}

/** Last known prices without starting a request. */
export function getCachedTokenPrices(): TokenPrices | null {
  return loadMemory();
}

export function isPriceCacheFresh(prices: TokenPrices | null): boolean {
  if (!prices) return false;
  return Date.now() - prices.fetchedAt < CACHE_TTL_MS;
}

/**
 * Return cached prices and refresh them when stale.
 *
 * - `force` bypasses the TTL (used by the manual refresh button).
 * - A failed request keeps the previous cache and backs off for a minute so a
 *   rate-limited endpoint is not hammered.
 */
export async function getTokenPrices(force = false): Promise<TokenPrices | null> {
  const cached = loadMemory();
  const now = Date.now();

  if (!force && cached && now - cached.fetchedAt < CACHE_TTL_MS) {
    return cached;
  }
  if (!force && lastFailureAt && now - lastFailureAt < FAILURE_BACKOFF_MS) {
    return cached;
  }
  if (inflight) return inflight;

  inflight = (async () => {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
      const response = await fetch(ENDPOINT, {
        signal: controller.signal,
        headers: { accept: "application/json" },
      }).finally(() => clearTimeout(timer));

      if (!response.ok) {
        throw new Error(`Price service returned HTTP ${response.status}.`);
      }

      const payload: any = await response.json();
      const steem = Number(payload?.steem?.usd);
      const sbd = Number(payload?.["steem-dollars"]?.usd);
      if (!isValidPrice(steem) || !isValidPrice(sbd)) {
        throw new Error("Price service returned an unexpected payload.");
      }

      const fresh: TokenPrices = {
        steem,
        sbd,
        fetchedAt: Date.now(),
        source: "live",
      };
      memory = fresh;
      writeStorage(fresh);
      lastFailureAt = 0;
      return fresh;
    } catch (err) {
      lastFailureAt = Date.now();
      console.warn("Unable to refresh STEEM prices:", err);
      return cached;
    } finally {
      inflight = null;
    }
  })();

  return inflight;
}

/** Convert a USD value into the wallet's display currency. */
export function usdToDisplay(
  valueUsd: number,
  currency: "USD" | "SBD",
  prices: TokenPrices | null,
): number {
  if (currency === "USD") return valueUsd;
  const sbdPrice = prices?.sbd;
  if (!isValidPrice(sbdPrice)) return valueUsd;
  return valueUsd / sbdPrice;
}

/** Short relative age for the price tooltip/label. */
export function formatPriceAge(fetchedAt: number): string {
  const seconds = Math.max(0, Math.round((Date.now() - fetchedAt) / 1000));
  if (seconds < 45) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  return `${hours}h ago`;
}
