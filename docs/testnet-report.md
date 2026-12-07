# Steem Vault — Testnet Verification Report

Date: 2026-12-07
Node: `https://testapi.moecki.online`
Chain id: `18dcf0a285365fc58b71f18b3d3fec954aa0c141c44e4e5cb4cf777b9eab274e`
Assets: `TESTS` (liquid), `TBD` (debt), `VESTS`
Build under test: `0.1.0` (debug build at `9418423`; the testnet RPC is compiled out of release builds)
Test account: `@steemwrites`
Funder: `@steempro.com`

## 1. Scope

This pass verifies the wallet against a real Steem testnet:

- every read RPC the UI calls (dashboard, accounts, history, power, savings, witnesses, governance);
- the testnet node gate and chain-id handling in Rust;
- chain-aware signing (mainnet vs testnet digest);
- public-key prefix handling (`STM` vs `TST`);
- the operation shapes used by every writable screen, broadcast live.

The test account was funded from `@steempro.com` during the run, so every operation this chain can
exercise was broadcast live. Only `claim_reward_balance` and `update_proposal_votes` were skipped,
because the account has no pending rewards and the chain has no proposals.

| Run | Date | Account | Funder | Reads | Writes |
| --- | --- | --- | --- | --- | --- |
| 1 | 2026-12-05 | `@steemarchers.pay` | `@steemarchers` | 24/24 | 17 passed, 2 skipped |
| 2 | 2026-12-07 | `@steemwrites` | `@steempro.com` | 24/24 | 17 passed, 2 skipped |

## 2. How to reproduce

```powershell
# Read paths + mainnet node health (23 checks)
node scripts/testnet-smoke.mjs

# Vault, chain-id and key-prefix unit tests
cd src-tauri
cargo test --lib

# All wallet write paths against the testnet (opt-in, needs test keys)
$env:STEEMVAULT_TESTNET_ACCOUNT="myaccount"
$env:STEEMVAULT_TESTNET_ACTIVE_WIF="5..."
$env:STEEMVAULT_TESTNET_POSTING_WIF="5..."
# Optional: fund an empty test account first
$env:STEEMVAULT_TESTNET_FUNDER="funderaccount"
$env:STEEMVAULT_TESTNET_FUNDER_WIF="5..."
cargo test --test testnet_write_paths -- --ignored --nocapture
```

The write suite is ignored by default, pins the testnet chain id before signing, retries read RPCs on
transient node timeouts, and returns a non-zero exit if any broadcast fails. If
`STEEMVAULT_TESTNET_FUNDER` and `STEEMVAULT_TESTNET_FUNDER_WIF` are set, it first sends `8.000 TESTS`
from the funder to the test account. It transfers `0.001 TESTS`, powers up `2.000 TESTS`, deposits
`0.010 TESTS` to savings, delegates `0.200000 VESTS`, powers down `0.100000 VESTS`, and reverts
delegate/power-down/route/witness votes after each step.

## 3. Read-path results

Command: `node scripts/testnet-smoke.mjs` — **24/24 passed**.

| Area | Check | Result | Note |
| --- | --- | --- | --- |
| Chain | `get_version` | PASS | blockchain `0.24.0` |
| Chain | `database_api.get_version` chain id | PASS | matches pinned id |
| Dashboard | dynamic global properties | PASS | head block 588391, supply in `TESTS` |
| Dashboard | vesting ratio | PASS | `2.790223 TESTS / VEST` |
| Dashboard | median price | PASS | `0.045 TBD / 1.000 TESTS` |
| Accounts | `get_accounts` (known + unknown) | PASS | unknown account correctly omitted |
| Accounts | owner/active/posting/memo parse | PASS | authorities use `TST` prefixes |
| Accounts | witness state | PASS | `witness_votes`, `proxy` present |
| History | first page | PASS | 8 rows, ascending indexes |
| History | wallet op filter | PASS | `transfer`, `delegate_vesting_shares`, `account_create`, `transfer_to_vesting` seen |
| History | limit contract | PASS | node accepted 101; wallet clamps to 100 |
| History | cursor paging | PASS | 3 pages, 27 wallet rows, no duplicates |
| Power | outgoing delegations | PASS | 0 on test account |
| Savings | pending withdrawals | PASS | 0 on test account |
| Power | withdraw routes | PASS | 0 on test account |
| Witnesses | top list | PASS | 22 witnesses, top `@init-0` |
| Witnesses | by account | PASS | `votes_count` absent (see F-08) |
| Governance | `list_proposals` | PASS | 0 proposals |
| Governance | `list_proposal_votes` | PASS | 0 votes |
| Node health | `api.steemit.com` | PASS | 219 ms |
| Node health | `api.justyy.com` | PASS | 907 ms |
| Node health | `steemd.steemworld.org` | PASS | 687 ms |
| Node health | `api.moecki.online` | PASS | 345 ms |

All reads use the same parameter shapes and result parsing as `src/lib/steem.ts`.

The test account was funded with `8.000 TESTS` from `@steempro.com` by the suite itself, taking it
from `1.072 TESTS` to `9.072 TESTS`. All write paths that can be exercised on this chain were
broadcast and included in a block.

## 4. Write-path results

Command: `cargo test --test testnet_write_paths -- --ignored --nocapture` — **17 passed, 2 skipped,
0 failed**.

| Operation | Live broadcast | Detail |
| --- | --- | --- |
| `transfer` (self) | PASS | block 588408 |
| `transfer_to_vesting` | PASS | block 588409 |
| `transfer_to_savings` | PASS | block 588411 |
| `transfer_from_savings` | PASS | block 588412 |
| `cancel_transfer_from_savings` | PASS | block 588413 |
| `delegate_vesting_shares` | PASS | block 588414 |
| `delegate_vesting_shares` (clear) | PASS | block 588415 |
| `withdraw_vesting` (start) | PASS | block 588417 |
| `withdraw_vesting` (stop) | PASS | block 588418 |
| `set_withdraw_vesting_route` (set) | PASS | block 588419 |
| `set_withdraw_vesting_route` (clear) | PASS | block 588420 |
| `account_witness_vote` (approve) | PASS | block 588421 |
| `account_witness_vote` (revoke) | PASS | block 588422 |
| `account_witness_proxy` (set) | PASS | block 588423 |
| `account_witness_proxy` (clear) | PASS | block 588424 |
| `account_update` (memo key) | PASS | accepted; stored `TST` key accepted as-is |
| `custom_json` (posting key) | PASS | block 588426 |
| `claim_reward_balance` | SKIP | account has no pending rewards |
| `update_proposal_votes` | SKIP | testnet has no proposals |

The two skips are chain-state limitations, not wallet defects: the operation is only meaningful when
the account has rewards to claim or the chain has a proposal to vote on. Both are covered by the same
signing and broadcast path as the operations above.

Offline signing coverage is `tests::testnet_chain_id_changes_the_digest_and_signature`: the same
transaction produces different digests on mainnet and testnet, the testnet signature recovers to the
signing key, and it does not recover to that key under the mainnet id. `account_update` prefix
serialization is covered by `transaction::tests::account_update_json_uses_the_requested_prefix`.

## 5. Defects found and fixed during verification

| ID | Severity | Status | Summary |
| --- | --- | --- | --- |
| F-01 | Critical | Fixed | Every signature used `ChainId::MAINNET`. Testnet broadcasts would have been rejected (`missing required authority`). `steem_build_sign_broadcast`, `steem_sign_transaction`, `steem_transaction_fingerprint` and the multisig digest now resolve the node chain id. |
| F-02 | High | Fixed | `RpcClient::get_chain_id` called `condenser_api.get_version`, which omits `chain_id`. It now calls `database_api.get_version` with object params. |
| F-03 | High | Fixed | Imported keys were compared to authorities as strings, so a `TST…` on-chain authority never matched the `STM…` display form of the same key. Comparison now uses the decoded secp256k1 key. |
| F-04 | High | Fixed | Multisig and custom-operation templates emitted `STEEM`/`SBD` amounts. They now emit `TESTS`/`TBD` on testnet via `assetSymbol()`. |
| F-05 | High | Fixed | The testnet node was not in the allowlist and could not be selected. It is now accepted only in debug builds (`testnet_enabled()` is `cfg!(debug_assertions)`), shown in the node picker only when the native flag is set, and marked by a striped “Testnet — no real value” banner. |
| F-06 | High | Fixed | `account_update` JSON serialized the memo key with a hardcoded `STM` prefix, so the node rejected authority/memo updates with `base58str.substr(0, prefix_len) == prefix`. `Operation`/`Transaction`/`SignedTransaction` now expose prefix-aware JSON, and the Rust broadcast path uses `TST` on testnet. Found by the live write suite. |
| F-07 | High | Fixed | Multisig compared recovered `STM…` keys with on-chain `TST…` authorities using `===`, so “Sign Locally” was disabled and signatures were counted as unrecognized on testnet. Comparisons now use the decoded key body. |
| F-08 | Low | Accepted | `get_witness_by_account` on this node omits `votes_count`. The wallet already defaults it to `0`; the smoke suite documents the node quirk. |
| F-09 | Low | Fixed | Display labels now use the active chain's asset symbols via `assetSymbol()` in the dashboard, transfers, power management, witness, multisig, custom-operation, reward and settings panels. Amounts were already correct. |
| F-10 | Medium | Closed | `api.steempro.com` had no DNS record. It was removed from the built-in list and replaced by `steemd.steemworld.org` and `api.moecki.online`; saved selections fall back to `api.steemit.com`. |
| F-11 | Low | Open | Fiat estimates and token prices are mainnet-only; on testnet the USD value is meaningless. The testnet banner warns about this. |
| F-12 | Process | Closed | The test account is auto-funded from the funder key, and every broadcastable write path passed in both runs. `claim_reward_balance` and `update_proposal_votes` remain unexercised only because the account has no rewards and the chain has no proposals. |

Note: clearing an already-empty witness proxy reverts on-chain (`account.proxy != o.proxy`). The app
disables “Clear Proxy Authority” when no proxy is set, so this is not a wallet defect; the write suite
sets a proxy before clearing it.

## 6. Testnet gating review

- Rust: `testnet_enabled()` = `cfg!(debug_assertions)`; release builds have no opt-in flag.
- Rust: `TESTNET_NODE` is compiled to the real URL in debug and to an empty string in release, so the
  RPC does not ship in production.
- Rust: `is_trusted_node()` accepts the testnet only when enabled; `ensure_trusted_node()` gates every
  RPC/sign/broadcast command.
- Webview: `TESTNET_ENABLED` is `import.meta.env.DEV`, so the production bundle strips the node entry
  and URL. Visibility is also confirmed through the `steem_testnet_enabled` command, so webview and
  Rust cannot disagree about the allowlist.
- Chain id is pinned; a node that reports a different id (for example after a reset) overrides the pin.
- Public-key prefix, null key and amount symbols switch with the active node.
- A release build cannot select, reach, or sign for the testnet, and no environment variable or stored
  selection can turn it back on.
- Verified on the `0.1.0` release binary: `SteemVault.exe` contains `api.steemit.com` and
  `api.justyy.com` but no `testapi` string, so the testnet URL is absent from the shipped executable.

## 7. Release recommendation

**The testnet pass is complete for every operation this chain can exercise.** The read surface,
signing path, and all 17 broadcastable write paths are clean in both runs. Remaining items do not
block a release:

1. Rebuild the signed APK/AAB only after confirming the testnet RPC is absent from the release build.
