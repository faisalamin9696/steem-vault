#!/usr/bin/env node
/**
 * Steem Vault testnet smoke suite.
 *
 * Exercises every read-only RPC surface the wallet uses, with the same
 * parameter shapes the app sends. Run with:
 *
 *   node scripts/testnet-smoke.mjs
 *
 * Exit code is non-zero when a check fails, so CI can gate on it.
 */
const TESTNET = "https://testapi.moecki.online";
const MAINNET_NODES = [
  "https://api.steemit.com",
  "https://api.justyy.com",
  "https://steemd.steemworld.org",
  "https://api.moecki.online",
];
const EXPECTED_CHAIN_ID =
  "18dcf0a285365fc58b71f18b3d3fec954aa0c141c44e4e5cb4cf777b9eab274e";

// Wallet operation filter, mirrored from src/lib/steem.ts.
const WALLET_OPS = new Set([
  "transfer",
  "transfer_to_vesting",
  "transfer_to_savings",
  "transfer_from_savings",
  "cancel_transfer_from_savings",
  "withdraw_vesting",
  "fill_vesting_withdraw",
  "claim_reward_balance",
  "delegate_vesting_shares",
  "return_vesting_delegation",
  "interest",
  "fill_convert_request",
  "fill_order",
]);

const results = [];
let rpcId = 0;

async function rpc(url, method, params, timeoutMs = 20000) {
  const id = ++rpcId;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      signal: controller.signal,
    });
    const text = await response.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      throw new Error(`HTTP ${response.status}: ${text.slice(0, 160)}`);
    }
    if (body.error) {
      throw new Error(`RPC ${body.error.code}: ${body.error.message}`);
    }
    if (!("result" in body)) throw new Error("response has no result");
    return body.result;
  } finally {
    clearTimeout(timer);
  }
}

const condenser = (method, params) => rpc(TESTNET, "call", ["condenser_api", method, params]);

async function check(name, fn) {
  const started = Date.now();
  try {
    const detail = await fn();
    results.push({ name, ok: true, ms: Date.now() - started, detail });
    console.log(`PASS  ${name}${detail ? ` — ${detail}` : ""}`);
  } catch (error) {
    results.push({
      name,
      ok: false,
      ms: Date.now() - started,
      detail: error.message,
    });
    console.log(`FAIL  ${name} — ${error.message}`);
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const isArray = Array.isArray;
const nonEmptyString = (value) => typeof value === "string" && value.length > 0;

console.log(`\nSteem Vault testnet smoke — ${new Date().toISOString()}\nNode: ${TESTNET}\n`);

// 1. Chain identity -----------------------------------------------------------
await check("chain/version", async () => {
  const version = await condenser("get_version", []);
  assert(nonEmptyString(version.blockchain_version), "missing blockchain_version");
  return `blockchain ${version.blockchain_version}`;
});

await check("chain/chain-id", async () => {
  const version = await rpc(TESTNET, "database_api.get_version", {});
  assert(nonEmptyString(version.chain_id), "missing chain_id");
  assert(
    version.chain_id === EXPECTED_CHAIN_ID,
    `chain id ${version.chain_id} != ${EXPECTED_CHAIN_ID}`,
  );
  return version.chain_id;
});

// 2. Dashboard ---------------------------------------------------------------
let props;
await check("dashboard/dynamic-global-properties", async () => {
  props = await condenser("get_dynamic_global_properties", []);
  assert(Number.isFinite(Number(props.head_block_number)), "head_block_number");
  assert(/TESTS$/.test(props.total_vesting_fund_steem), "expected TESTS supply");
  assert(/VESTS$/.test(props.total_vesting_shares), "expected VESTS supply");
  return `head #${props.head_block_number}, ${props.total_vesting_fund_steem}`;
});

await check("dashboard/vesting-ratio", async () => {
  const fund = parseFloat(props.total_vesting_fund_steem);
  const shares = parseFloat(props.total_vesting_shares);
  const ratio = fund / shares;
  assert(ratio > 0 && Number.isFinite(ratio), "ratio");
  return `${ratio.toFixed(6)} TESTS per VEST`;
});

await check("dashboard/median-price", async () => {
  const price = await condenser("get_current_median_history_price", []);
  assert(parseFloat(price.base) > 0, "base price");
  assert(parseFloat(price.quote) > 0, "quote price");
  return `${price.base} / ${price.quote}`;
});

// 3. Accounts and authorities ------------------------------------------------
let accounts;
await check("accounts/get-accounts", async () => {
  accounts = await condenser("get_accounts", [["moecki", "steempro", "test", "does-not-exist"]]);
  assert(isArray(accounts), "not an array");
  assert(accounts.length >= 1, "no accounts returned");
  assert(!accounts.some((a) => a.name === "does-not-exist"), "unknown account returned");
  for (const account of accounts) {
    assert(/(TESTS|TBD)$/.test(account.balance), `${account.name}.balance not TESTS`);
    assert(/(TESTS|TBD)$/.test(account.sbd_balance), `${account.name}.sbd_balance not TBD`);
    assert(/VESTS$/.test(account.vesting_shares), `${account.name}.vesting_shares`);
  }
  return `${accounts.map((a) => `@${a.name} ${a.balance}`).join("; ")}`;
});

await check("accounts/authorities-parse", async () => {
  for (const account of accounts) {
    for (const role of ["owner", "active", "posting"]) {
      assert(isArray(account[role]?.key_auths), `${account.name}.${role}.key_auths`);
      assert(Number.isFinite(account[role]?.weight_threshold), `${account.name}.${role}.threshold`);
    }
    assert(nonEmptyString(account.memo_key), `${account.name}.memo_key`);
  }
  return `${accounts.length} accounts`;
});

await check("accounts/witness-state", async () => {
  const [account] = await condenser("get_accounts", [["moecki"]]);
  assert(isArray(account.witness_votes), "witness_votes");
  assert(typeof account.proxy === "string", "proxy");
  return `${account.witness_votes.length} witness votes, proxy "${account.proxy}"`;
});

// 4. History -----------------------------------------------------------------
let historyRows;
await check("history/first-page", async () => {
  historyRows = await condenser("get_account_history", ["moecki", -1, 100]);
  assert(isArray(historyRows), "not an array");
  assert(historyRows.length <= 100, "limit above 100 was not clamped");
  return `${historyRows.length} rows`;
});

await check("history/ascending-indexes", async () => {
  const indexes = historyRows.map((row) => Number(row[0]));
  const ascending = indexes.every((value, i) => i === 0 || value > indexes[i - 1]);
  assert(ascending, "history indexes are not ascending");
  return `${indexes[0]}..${indexes[indexes.length - 1]}`;
});

await check("history/wallet-op-filter", async () => {
  const counts = new Map();
  let wallet = 0;
  for (const row of historyRows) {
    const entry = row[1];
    const op = entry?.op;
    const type = isArray(op) ? op[0] : op?.type;
    counts.set(type, (counts.get(type) ?? 0) + 1);
    if (WALLET_OPS.has(type)) wallet += 1;
  }
  const top = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([type, count]) => `${type}:${count}`)
    .join(", ");
  return `${wallet} wallet ops of ${historyRows.length} (${top})`;
});

await check("history/limit-contract", async () => {
  try {
    await condenser("get_account_history", ["moecki", -1, 101]);
    return "node accepted limit 101 (wallet never sends more than 100)";
  } catch (error) {
    return `limit 101 rejected: ${error.message}`;
  }
});

// Mirrors fetchTransferBatch/fetchAccountTransfers so the cursor walks a rich
// mainnet account (testnet accounts are too new to page). Catches the classic
// off-by-one where a page claims the history ended after the first batch.
await check("history/paging-cursor", async () => {
  const node = MAINNET_NODES[0];
  const account = "moecki";
  const pageSize = 10;
  const seen = new Set();
  let from = -1;
  let pages = 0;
  let ended = false;

  for (let page = 0; page < 3 && !ended; page += 1) {
    let collected = 0;
    let batches = 0;
    while (collected < pageSize && !ended && batches < 40) {
      batches += 1;
      const fetchLimit = from === -1 ? 100 : Math.min(100, Math.max(1, from));
      const rows = await rpc(node, "call", [
        "condenser_api",
        "get_account_history",
        [account, from, fetchLimit],
      ]);
      if (!isArray(rows) || rows.length === 0) {
        ended = true;
        break;
      }
      let oldest = Number.POSITIVE_INFINITY;
      for (let i = rows.length - 1; i >= 0 && collected < pageSize; i -= 1) {
        const index = Number(rows[i][0]);
        const type = isArray(rows[i][1]?.op) ? rows[i][1].op[0] : "";
        oldest = index;
        if (!WALLET_OPS.has(type)) continue;
        assert(!seen.has(index), `row ${index} repeated across pages`);
        seen.add(index);
        collected += 1;
      }
      if (oldest <= 0) {
        ended = true;
        break;
      }
      const next = oldest - 1;
      assert(next < from || from === -1, `cursor did not move down (${from} -> ${next})`);
      from = next;
    }
    assert(collected > 0, `page ${page + 1} returned no wallet rows`);
    pages += 1;
  }

  assert(pages >= 2, "could not page past the first batch");
  return `${pages} pages, ${seen.size} wallet rows, no duplicates`;
});

// 5. Power and savings -------------------------------------------------------
await check("power/outgoing-delegations", async () => {
  const result = await condenser("get_vesting_delegations", ["moecki", "", 100]);
  assert(isArray(result), "not an array");
  return `${result.length} outgoing delegation(s)`;
});

await check("savings/withdrawals", async () => {
  const result = await condenser("get_savings_withdraw_from", ["moecki"]);
  assert(isArray(result), "not an array");
  return `${result.length} pending withdrawal(s)`;
});

await check("power/withdraw-routes", async () => {
  const result = await condenser("get_withdraw_routes", ["moecki", "outgoing"]);
  assert(isArray(result) || (result && typeof result === "object"), "bad shape");
  return `${isArray(result) ? result.length : 1} route(s)`;
});

// 6. Witnesses ---------------------------------------------------------------
let topWitness;
await check("witnesses/top-list", async () => {
  const list = await condenser("get_witnesses_by_vote", ["", 100]);
  assert(isArray(list), "not an array");
  assert(list.length > 0, "empty witness list");
  topWitness = list[0];
  assert(nonEmptyString(topWitness.owner), "owner");
  assert(nonEmptyString(topWitness.signing_key), "signing_key");
  return `${list.length} witnesses, top @${topWitness.owner}`;
});

await check("witnesses/by-account", async () => {
  const witness = await condenser("get_witness_by_account", [topWitness.owner]);
  assert(witness?.owner === topWitness.owner, "owner mismatch");
  // Steem's `get_witness_by_account` omits votes_count on this node; the
  // wallet tolerates it and renders 0 for witnesses outside the top list.
  assert(
    witness.votes_count === undefined || Number.isFinite(Number(witness.votes_count)),
    "votes_count",
  );
  return `@${witness.owner}, votes ${witness.votes ?? "unavailable"}, votes_count ${
    witness.votes_count ?? "absent"
  }`;
});

// 7. Governance --------------------------------------------------------------
await check("governance/proposals", async () => {
  const proposals = await condenser("list_proposals", [
    ["", 0],
    100,
    "by_creator",
    "ascending",
    "all",
  ]);
  assert(isArray(proposals), "not an array");
  return `${proposals.length} proposal(s)`;
});

await check("governance/proposal-votes", async () => {
  const votes = await condenser("list_proposal_votes", [
    ["moecki", 0],
    1000,
    "by_voter_proposal",
    "ascending",
    "all",
  ]);
  assert(isArray(votes), "not an array");
  return `${votes.length} vote record(s)`;
});

// 8. Mainnet node health -----------------------------------------------------
console.log("\nMainnet node health:");
for (const node of MAINNET_NODES) {
  const started = Date.now();
  try {
    const version = await rpc(node, "call", ["condenser_api", "get_version", []], 8000);
    const ms = Date.now() - started;
    results.push({
      name: `mainnet/${node}`,
      ok: true,
      ms,
      detail: `blockchain ${version.blockchain_version}`,
    });
    console.log(`PASS  ${node} — ${ms} ms, blockchain ${version.blockchain_version}`);
  } catch (error) {
    const ms = Date.now() - started;
    results.push({ name: `mainnet/${node}`, ok: false, ms, detail: error.message });
    console.log(`FAIL  ${node} — ${error.message}`);
  }
}

// Summary --------------------------------------------------------------------
const failed = results.filter((result) => !result.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed.`);
if (failed.length) {
  console.log(`\nFailures:\n${failed.map((f) => `  - ${f.name}: ${f.detail}`).join("\n")}`);
}

process.exitCode = failed.length ? 1 : 0;
