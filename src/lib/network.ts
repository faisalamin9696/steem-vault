/**
 * Steem network profiles.
 *
 * The testnet is a separate chain with its own chain id, TESTS/TBD assets and
 * throwaway accounts. It exists only in development builds: production builds
 * strip the node URL and every testnet branch, so a shipped wallet cannot
 * select, reach, or sign for it.
 */
export const TESTNET_ENABLED = import.meta.env.DEV;
export const TESTNET_NODE = TESTNET_ENABLED
  ? "https://testapi.moecki.online"
  : "";

/** Normalize the same way the Rust node allowlist does. */
export function normalizeNetworkNode(value: string): string {
  return value.trim().replace(/\/+$/, "");
}

export function isTestnetNode(nodeUrl: string | undefined | null): boolean {
  if (!TESTNET_ENABLED || !TESTNET_NODE) return false;
  return normalizeNetworkNode(String(nodeUrl ?? "")) === TESTNET_NODE;
}

// The public-key prefix is chain-specific: mainnet uses STM, the testnet uses
// TST. Views validate keys against the active network without threading the
// node through every helper. Initialise from the persisted node so the first
// render after a reload already validates against the right chain.
let activePrefix = "STM";
try {
  const stored = localStorage.getItem("steem_node");
  if (isTestnetNode(stored)) activePrefix = "TST";
} catch {
  // Storage is unavailable before unlock; mainnet is the safe default.
}

export function setNetworkNode(nodeUrl: string): void {
  activePrefix = isTestnetNode(nodeUrl) ? "TST" : "STM";
}

export function publicKeyPrefix(): string {
  return activePrefix;
}

/** Graphene's null key, with the prefix of the active network. */
export function steemNullKey(): string {
  return `${publicKeyPrefix()}1111111111111111111111111111111114T1Anm`;
}

/**
 * Chain asset symbol for the active network. The testnet calls its liquid
 * token TESTS and its debt token TBD; broadcasting STEEM/SBD amounts to a
 * testnet node is rejected.
 */
export function assetSymbol(symbol: "STEEM" | "SBD" | "VESTS"): string {
  if (TESTNET_ENABLED && activePrefix === "TST") {
    if (symbol === "STEEM") return "TESTS";
    if (symbol === "SBD") return "TBD";
  }
  return symbol;
}
