//! Opt-in write-path matrix against the Steem testnet.
//!
//! The unit tests cover signing offline; this suite signs *and broadcasts*
//! every wallet operation so a testnet run can confirm the node accepts the
//! exact operation shapes the app builds. It is ignored by default and needs
//! funded testnet keys, so it can never run in CI or touch a mainnet node.
//!
//! PowerShell:
//!
//! ```powershell
//! $env:STEEMVAULT_TESTNET_ACCOUNT="myaccount"
//! $env:STEEMVAULT_TESTNET_ACTIVE_WIF="5..."
//! $env:STEEMVAULT_TESTNET_POSTING_WIF="5..."
//! # Optional: fund an empty test account first.
//! $env:STEEMVAULT_TESTNET_FUNDER="funderaccount"
//! $env:STEEMVAULT_TESTNET_FUNDER_WIF="5..."
//! cargo test --test testnet_write_paths -- --ignored --nocapture
//! ```
//!
//! Every value it writes is tiny and is reverted where the chain allows it.

use serde_json::{json, Value};
use steem_core::{ChainId, Operation, PrivateKey, Transaction};
use steem_rpc::RpcClient;

const NODE: &str = "https://testapi.moecki.online";
const PINNED_CHAIN_ID: &str = "18dcf0a285365fc58b71f18b3d3fec954aa0c141c44e4e5cb4cf777b9eab274e";
const TRANSFER: &str = "0.001 TESTS";
const POWER_UP: &str = "2.000 TESTS";
const SAVINGS: &str = "0.010 TESTS";
const DELEGATION: &str = "0.200000 VESTS";
const DELEGATEE: &str = "moecki";
const POWER_DOWN: &str = "0.100000 VESTS";

fn env(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

/// Retry a read RPC. Public testnet nodes occasionally time out mid-run.
fn retry<T, F>(label: &str, mut call: F) -> T
where
    F: FnMut() -> Result<T, steem_rpc::RpcError>,
{
    let mut last = None;
    for attempt in 1..=3 {
        match call() {
            Ok(value) => return value,
            Err(error) => {
                eprintln!("retry {attempt}/3 for {label}: {error}");
                last = Some(error);
                std::thread::sleep(std::time::Duration::from_secs(2));
            }
        }
    }
    panic!("{label}: {}", last.expect("attempted"));
}

fn load_key(name: &str) -> Option<PrivateKey> {
    let wif = env(name)?;
    Some(PrivateKey::from_wif(&wif).unwrap_or_else(|error| panic!("{name}: {error}")))
}

struct Harness {
    client: RpcClient,
    chain: ChainId,
    account: String,
    active: PrivateKey,
    posting: Option<PrivateKey>,
    passed: Vec<String>,
    skipped: Vec<String>,
    failed: Vec<String>,
}

impl Harness {
    fn broadcast(&mut self, key: &PrivateKey, label: &str, ops: Vec<Value>) -> Option<Value> {
        let result = self.try_broadcast(key, ops);
        match result {
            Ok(response) => {
                let block = response
                    .get("block_num")
                    .map(Value::to_string)
                    .unwrap_or_else(|| "accepted".to_string());
                println!("PASS  {label} (block {block})");
                self.passed.push(label.to_string());
                Some(response)
            }
            Err(error) => {
                println!("FAIL  {label} — {error}");
                self.failed.push(format!("{label}: {error}"));
                None
            }
        }
    }

    fn try_broadcast(&self, key: &PrivateKey, ops: Vec<Value>) -> Result<Value, String> {
        let operations = ops
            .iter()
            .map(|tuple| Operation::from_tuple(tuple).map_err(|error| error.to_string()))
            .collect::<Result<Vec<_>, _>>()?;
        let props = self
            .client
            .get_dynamic_global_properties()
            .map_err(|error| error.to_string())?;
        let transaction = Transaction::from_chain(
            props.head_block_number,
            &props.head_block_id,
            &props.time,
            1,
            operations,
        )
        .map_err(|error| error.to_string())?;
        let signed = transaction
            .sign(key, &self.chain)
            .map_err(|error| error.to_string())?;
        self.client
            .broadcast_transaction_synchronous_with_prefix(&signed, "TST")
            .map_err(|error| error.to_string())
    }

    fn account(&self) -> Value {
        let accounts = retry("get_accounts", || {
            self.client.get_accounts(&[self.account.as_str()])
        });
        accounts.first().cloned().expect("account exists")
    }

    fn skip(&mut self, label: &str, reason: &str) {
        println!("SKIP  {label} — {reason}");
        self.skipped.push(label.to_string());
    }
}

fn amount(value: &Value, field: &str) -> String {
    value
        .get(field)
        .and_then(Value::as_str)
        .unwrap_or("0.000000 VESTS")
        .to_string()
}

fn numeric(value: &Value, field: &str) -> f64 {
    value
        .get(field)
        .and_then(Value::as_str)
        .and_then(|text| text.split_whitespace().next())
        .and_then(|number| number.parse::<f64>().ok())
        .or_else(|| value.get(field).and_then(Value::as_f64))
        .unwrap_or(0.0)
}

#[test]
#[ignore = "broadcasts to the Steem testnet; run explicitly with funded test keys"]
fn testnet_write_paths() {
    let account = env("STEEMVAULT_TESTNET_ACCOUNT").expect("STEEMVAULT_TESTNET_ACCOUNT");
    let active = load_key("STEEMVAULT_TESTNET_ACTIVE_WIF").expect("STEEMVAULT_TESTNET_ACTIVE_WIF");
    let posting = load_key("STEEMVAULT_TESTNET_POSTING_WIF");
    let client = RpcClient::new(NODE).expect("testnet client");
    let chain = client.get_chain_id().expect("chain id");
    assert_eq!(chain.to_hex(), PINNED_CHAIN_ID, "unexpected testnet chain id");

    let mut harness = Harness {
        client,
        chain,
        account: account.clone(),
        active,
        posting,
        passed: Vec::new(),
        skipped: Vec::new(),
        failed: Vec::new(),
    };

    let mut snapshot = harness.account();

    // Optional auto-funding: when the account has no liquid TESTS and a
    // funder key is supplied, send a small amount from the funder first.
    // This keeps the suite runnable with one command on a fresh testnet.
    let funder_name = env("STEEMVAULT_TESTNET_FUNDER");
    let funder_wif = env("STEEMVAULT_TESTNET_FUNDER_WIF");
    if numeric(&snapshot, "balance") < 5.0 {
        if let (Some(funder), Some(wif)) = (funder_name, funder_wif) {
            let funder_key = PrivateKey::from_wif(&wif).expect("funder WIF");
            println!("\nFunding @{account} from @{funder}...\n");
            harness.try_broadcast(
                &funder_key,
                vec![json!([
                    "transfer",
                    { "from": funder, "to": account, "amount": "8.000 TESTS", "memo": "steem-vault testnet suite" }
                ])],
            ).expect("funder transfer");
            for _ in 0..20 {
                std::thread::sleep(std::time::Duration::from_millis(1500));
                snapshot = harness.account();
                if numeric(&snapshot, "balance") >= 5.0 {
                    break;
                }
            }
            println!("Balance now {}\n", amount(&snapshot, "balance"));
        } else {
            println!(
                "NOTE  liquid balance is {}; set STEEMVAULT_TESTNET_FUNDER and \
                 STEEMVAULT_TESTNET_FUNDER_WIF to auto-fund the value paths\n",
                amount(&snapshot, "balance")
            );
        }
    }

    let balance = numeric(&snapshot, "balance");
    let memo_key = snapshot
        .get("memo_key")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();

    println!("\nTestnet write paths for @{account}\n");

    // 1. Liquid transfer to self.
    if balance >= 0.002 {
        harness.broadcast(
            &harness.active.clone(),
            "transfer (self)",
            vec![json!([
                "transfer",
                { "from": account, "to": account, "amount": TRANSFER, "memo": "steem-vault testnet" }
            ])],
        );
    } else {
        harness.skip("transfer (self)", "liquid balance below 0.002 TESTS");
    }

    // 2. Power up.
    if balance >= 0.002 {
        harness.broadcast(
            &harness.active.clone(),
            "transfer_to_vesting",
            vec![json!([
                "transfer_to_vesting",
                { "from": account, "to": account, "amount": POWER_UP }
            ])],
        );
        // VESTS are credited in the next block, so refresh before the
        // delegation and power-down steps.
        std::thread::sleep(std::time::Duration::from_secs(3));
        snapshot = harness.account();
    } else {
        harness.skip("transfer_to_vesting", "liquid balance below 0.002 TESTS");
    }

    // 3. Savings deposit, then withdraw and cancel the withdrawal.
    if balance >= 0.011 {
        harness.broadcast(
            &harness.active.clone(),
            "transfer_to_savings",
            vec![json!([
                "transfer_to_savings",
                { "from": account, "to": account, "amount": SAVINGS, "memo": "" }
            ])],
        );

        harness.broadcast(
            &harness.active.clone(),
            "transfer_from_savings",
            vec![json!([
                "transfer_from_savings",
                { "from": account, "request_id": 1, "to": account, "amount": SAVINGS, "memo": "" }
            ])],
        );

        // The withdrawal is indexed in the next block; poll briefly.
        let mut request_id = None;
        for _ in 0..10 {
            std::thread::sleep(std::time::Duration::from_millis(1500));
            let withdrawals: Value = retry("savings withdrawals", || {
                harness.client.call(
                    "condenser_api.get_savings_withdraw_from",
                    json!([account]),
                )
            });
            request_id = withdrawals
                .as_array()
                .and_then(|rows| rows.last())
                .and_then(|row| row.get("request_id"))
                .and_then(Value::as_u64);
            if request_id.is_some() {
                break;
            }
        }
        match request_id {
            Some(request_id) => {
                harness.broadcast(
                    &harness.active.clone(),
                    "cancel_transfer_from_savings",
                    vec![json!([
                        "cancel_transfer_from_savings",
                        { "from": account, "request_id": request_id }
                    ])],
                );
            }
            None => harness.skip(
                "cancel_transfer_from_savings",
                "withdrawal not indexed yet; retry after a block",
            ),
        }
    } else {
        harness.skip("savings deposit/withdraw", "liquid balance below 0.011 TESTS");
    }

    // 4. Delegate then undelegate.
    if numeric(&snapshot, "vesting_shares") > 0.3 {
        harness.broadcast(
            &harness.active.clone(),
            "delegate_vesting_shares",
            vec![json!([
                "delegate_vesting_shares",
                { "delegator": account, "delegatee": DELEGATEE, "vesting_shares": DELEGATION }
            ])],
        );
        harness.broadcast(
            &harness.active.clone(),
            "delegate_vesting_shares (clear)",
            vec![json!([
                "delegate_vesting_shares",
                { "delegator": account, "delegatee": DELEGATEE, "vesting_shares": "0.000000 VESTS" }
            ])],
        );
        std::thread::sleep(std::time::Duration::from_secs(3));
        snapshot = harness.account();
    } else {
        harness.skip("delegate_vesting_shares", "not enough VESTS");
    }

    // 5. Power down, then cancel it.
    if numeric(&snapshot, "vesting_shares") > 0.1 {
        harness.broadcast(
            &harness.active.clone(),
            "withdraw_vesting",
            vec![json!([
                "withdraw_vesting",
                { "account": account, "vesting_shares": POWER_DOWN }
            ])],
        );
        harness.broadcast(
            &harness.active.clone(),
            "withdraw_vesting (stop)",
            vec![json!([
                "withdraw_vesting",
                { "account": account, "vesting_shares": "0.000000 VESTS" }
            ])],
        );
    } else {
        harness.skip("withdraw_vesting", "not enough VESTS");
    }

    // 6. Auto-vest route, then clear it.
    harness.broadcast(
        &harness.active.clone(),
        "set_withdraw_vesting_route",
        vec![json!([
            "set_withdraw_vesting_route",
            { "from_account": account, "to_account": account, "percent": 100, "auto_vest": true }
        ])],
    );
    harness.broadcast(
        &harness.active.clone(),
        "set_withdraw_vesting_route (clear)",
        vec![json!([
            "set_withdraw_vesting_route",
            { "from_account": account, "to_account": account, "percent": 0, "auto_vest": false }
        ])],
    );

    // 7. Witness vote and unvote.
    let votes: Vec<String> = snapshot
        .get("witness_votes")
        .and_then(Value::as_array)
        .map(|rows| rows.iter().filter_map(Value::as_str).map(str::to_string).collect())
        .unwrap_or_default();
    let witness: Value = retry("witness list", || {
        harness
            .client
            .call("condenser_api.get_witnesses_by_vote", json!(["", 50]))
    });
    let target = witness
        .as_array()
        .and_then(|rows| rows.iter().find(|row| {
            row.get("owner")
                .and_then(Value::as_str)
                .map(|owner| !votes.iter().any(|vote| vote == owner))
                .unwrap_or(false)
        }))
        .and_then(|row| row.get("owner"))
        .and_then(Value::as_str)
        .map(str::to_string);
    match target {
        Some(target) => {
            harness.broadcast(
                &harness.active.clone(),
                "account_witness_vote (approve)",
                vec![json!([
                    "account_witness_vote",
                    { "account": account, "witness": target, "approve": true }
                ])],
            );
            harness.broadcast(
                &harness.active.clone(),
                "account_witness_vote (revoke)",
                vec![json!([
                    "account_witness_vote",
                    { "account": account, "witness": target, "approve": false }
                ])],
            );
        }
        None => harness.skip("account_witness_vote", "already voting for every witness"),
    }

    // 8. Set a witness proxy, then clear it. The chain rejects clearing an
    // already-empty proxy (`account.proxy != o.proxy`), so set one first.
    let proxy: String = snapshot
        .get("proxy")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    if proxy.is_empty() {
        harness.broadcast(
            &harness.active.clone(),
            "account_witness_proxy (set)",
            vec![json!([
                "account_witness_proxy",
                { "account": account, "proxy": "initminer" }
            ])],
        );
    }
    harness.broadcast(
        &harness.active.clone(),
        "account_witness_proxy (clear)",
        vec![json!([
            "account_witness_proxy",
            { "account": account, "proxy": "" }
        ])],
    );

    // 9. Claim rewards when there are any.
    let reward_steem = amount(&snapshot, "reward_steem_balance");
    let reward_sbd = amount(&snapshot, "reward_sbd_balance");
    let reward_vests = amount(&snapshot, "reward_vesting_balance");
    if numeric(&snapshot, "reward_steem_balance") > 0.0
        || numeric(&snapshot, "reward_sbd_balance") > 0.0
        || numeric(&snapshot, "reward_vesting_balance") > 0.0
    {
        harness.broadcast(
            &harness.posting.clone().unwrap_or_else(|| harness.active.clone()),
            "claim_reward_balance",
            vec![json!([
                "claim_reward_balance",
                {
                    "account": account,
                    "reward_steem": reward_steem,
                    "reward_sbd": reward_sbd,
                    "reward_vests": reward_vests
                }
            ])],
        );
    } else {
        harness.skip("claim_reward_balance", "no pending rewards");
    }

    // 10. account_update round trip. The account's stored memo key on this
    // testnet was written with an invalid checksum, so first try it as-is,
    // then try a valid key derived from the active WIF.
    if !memo_key.is_empty() {
        let json_metadata = snapshot
            .get("json_metadata")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let op = |key: &str| {
            vec![json!([
                "account_update",
                { "account": account, "memo_key": key, "json_metadata": json_metadata }
            ])]
        };
        match harness.try_broadcast(&harness.active.clone(), op(&memo_key)) {
            Ok(_) => {
                println!("PASS  account_update (memo key, stored)");
                harness.passed.push("account_update (memo key)".to_string());
            }
            Err(stored_error) => {
                let active_public = harness.active.public_key().expect("active public key");
                let valid_key = active_public.to_string_with_prefix("TST");
                match harness.try_broadcast(&harness.active.clone(), op(&valid_key)) {
                    Ok(_) => {
                        println!(
                            "WARN  account_update (memo key) — stored key rejected ({stored_error}); valid key accepted"
                        );
                        harness
                            .passed
                            .push("account_update (memo key, valid key)".to_string());
                    }
                    Err(valid_error) => {
                        println!(
                            "FAIL  account_update (memo key) — stored: {stored_error}; valid: {valid_error}"
                        );
                        harness.failed.push(format!(
                            "account_update (memo key): stored: {stored_error}; valid: {valid_error}"
                        ));
                    }
                }
            }
        }
    } else {
        harness.skip("account_update (memo key)", "account has no memo key");
    }

    // 11. Posting-key custom JSON.
    if let Some(posting) = harness.posting.clone() {
        harness.broadcast(
            &posting,
            "custom_json (posting)",
            vec![json!([
                "custom_json",
                {
                    "required_auths": [],
                    "required_posting_auths": [account],
                    "id": "steemvault-testnet",
                    "json": "{\"source\":\"steem-vault\"}"
                }
            ])],
        );
    } else {
        harness.skip("custom_json (posting)", "STEEMVAULT_TESTNET_POSTING_WIF not set");
    }

    // 12. Proposal vote when the testnet has a proposal.
    let proposals: Value = retry("proposals", || {
        harness.client.call(
            "condenser_api.list_proposals",
            json!([["", 0], 10, "by_creator", "ascending", "all"]),
        )
    });
    match proposals
        .as_array()
        .and_then(|rows| rows.first())
        .and_then(|row| row.get("id"))
        .and_then(Value::as_u64)
    {
        Some(id) => {
            harness.broadcast(
                &harness.active.clone(),
                "update_proposal_votes (approve)",
                vec![json!([
                    "update_proposal_votes",
                    { "voter": account, "proposal_ids": [id], "approve": true, "extensions": [] }
                ])],
            );
            harness.broadcast(
                &harness.active.clone(),
                "update_proposal_votes (revoke)",
                vec![json!([
                    "update_proposal_votes",
                    { "voter": account, "proposal_ids": [id], "approve": false, "extensions": [] }
                ])],
            );
        }
        None => harness.skip("update_proposal_votes", "testnet has no proposals"),
    }

    println!(
        "\n{} passed, {} skipped, {} failed\n",
        harness.passed.len(),
        harness.skipped.len(),
        harness.failed.len()
    );
    if !harness.failed.is_empty() {
        panic!("{} write path(s) failed: {}", harness.failed.len(), harness.failed.join(" | "));
    }
}
