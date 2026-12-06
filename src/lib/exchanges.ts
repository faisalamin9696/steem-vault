/**
 * Verified exchange deposit accounts.
 *
 * Exchanges use shared on-chain accounts and credit deposits by the memo/tag.
 * A transfer to one of these accounts without the correct memo can be lost
 * forever, and lookalike account names are a common phishing pattern. This
 * list is the source of truth for the transfer warning UI.
 */
const VERIFIED_RAW = `
bittrex
blocktrades
changelly
gopax-deposit
hitbtc-exchange
poloniex
upbit-exchange
onepagex
polo-wallet-01
bdhivesteem
htx-9tuqx5jg
mxcsteem
whitebit
gateiodeposit
bingxsteem
probitsteem
coinexofficial
whitebit
rudex
cold.dunamu
binance-hot2
qltsteemthumb
htx-tp4xztst
bithumbsend1
hot2.dunamu
hot4.dunamu
hot3.dunamu
hot5.dunamu
hot1.dunamu
polopw-01
htx-s8vznt82
bittrex
user.dunamu
bithumbrecv1
p4sp4sp4sp4s
deepcrypto8
`;

export const VERIFIED_EXCHANGES: string[] = Array.from(
  new Set(
    VERIFIED_RAW.trim()
      .split("\n")
      .map((name) => name.trim().toLowerCase())
      .filter(Boolean),
  ),
).sort();

const VERIFIED_SET = new Set(VERIFIED_EXCHANGES);

/**
 * Brand fragments that only make sense for an exchange account. A name that
 * contains one of these but is not in the verified list is a lookalike.
 */
const EXCHANGE_BRANDS = [
  "binance",
  "bittrex",
  "blocktrades",
  "changelly",
  "gopax",
  "hitbtc",
  "poloniex",
  "upbit",
  "onepagex",
  "bdhive",
  "huobi",
  "whitebit",
  "gateio",
  "bingx",
  "probit",
  "coinex",
  "rudex",
  "dunamu",
  "bithumb",
  "deepcrypto",
  "qltsteem",
  "polopw",
  "polo-wallet",
];

export type ExchangeReason = "exact" | "resembles" | "brand";

export interface ExchangeCheck {
  /** The recipient is exactly one of the verified deposit accounts. */
  verified: boolean;
  /** A verified account that the typed name resembles. */
  closest?: string;
  /** Why the name was flagged when it is not verified. */
  reason?: ExchangeReason;
}

function normalize(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;

  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      current[j] = Math.min(
        current[j - 1] + 1,
        previous[j] + 1,
        previous[j - 1] + cost,
      );
    }
    previous = current;
  }
  return previous[b.length];
}

/**
 * Classify a recipient account for the exchange deposit warning.
 *
 * - `exact`: a verified exchange account (memo almost always required).
 * - `resembles`: one or two characters away from a verified account.
 * - `brand`: contains an exchange brand but is not a verified account.
 */
export function checkExchangeAccount(value: string): ExchangeCheck {
  const name = value.trim().toLowerCase();
  if (!name) return { verified: false };
  if (VERIFIED_SET.has(name)) {
    return { verified: true, reason: "exact" };
  }

  const normalized = normalize(name);
  if (normalized.length < 4) return { verified: false };

  let closest = "";
  let closestDistance = Number.POSITIVE_INFINITY;
  for (const candidate of VERIFIED_EXCHANGES) {
    const distance = levenshtein(normalized, normalize(candidate));
    if (distance < closestDistance) {
      closestDistance = distance;
      closest = candidate;
    }
  }

  // Short names need an exact match; only flag close variants for names that
  // are long enough for the comparison to be meaningful.
  if (normalized.length >= 5 && closestDistance <= 2) {
    return { verified: false, closest, reason: "resembles" };
  }

  const brand = EXCHANGE_BRANDS.find((fragment) => normalized.includes(fragment));
  if (brand) {
    const family = VERIFIED_EXCHANGES.filter((candidate) =>
      normalize(candidate).includes(brand),
    );
    const suggestion =
      family.sort(
        (a, b) =>
          levenshtein(normalized, normalize(a)) -
          levenshtein(normalized, normalize(b)),
      )[0] ?? family[0];
    return { verified: false, closest: suggestion, reason: "brand" };
  }

  return { verified: false };
}

export function isVerifiedExchangeAccount(value: string): boolean {
  return VERIFIED_SET.has(value.trim().toLowerCase());
}
