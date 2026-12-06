import { Client } from "./steemClient";
import {
  AccountData,
  KeyRole,
  MedianPrice,
  OperationTuple,
  ProposalInfo,
  SavingsWithdrawal,
  WithdrawRoute,
  WitnessInfo,
} from "../types";
import { normalizeAccountName, samePublicKey } from "./validation";
import { assetSymbol } from "./network";

/**
 * Graphene's null public key disables block production for a witness until a
 * real signing key is broadcast again. It is chain-prefixed (STM on mainnet,
 * TST on the testnet), so call `steemNullKey()` from `lib/network` instead of
 * hardcoding one prefix.
 */

// ---------------------------------------------------------------------------
// VESTS ↔ STEEM Conversion
// ---------------------------------------------------------------------------

/**
 * Approximate fallback ratio (STEEM per VESTS).
 * Used only when live chain data has not yet been fetched.
 */
export const VESTS_FALLBACK_RATIO = 0.0005;

export interface VestingRatio {
  /** STEEM per 1 VEST (e.g. 0.000621 means 1 VEST = 0.000621 STEEM) */
  ratio: number;
  totalVestingFundSteem: number;
  totalVestingShares: number;
}

export async function fetchVestingRatio(client: Client): Promise<VestingRatio> {
  const props = await client.database.getDynamicGlobalProperties();
  const fundStr: string =
    (props as any).total_vesting_fund_steem ?? `0 ${assetSymbol("STEEM")}`;
  const sharesStr: string = (props as any).total_vesting_shares ?? "1 VESTS";

  const totalVestingFundSteem = parseFloat(fundStr);
  const totalVestingShares = parseFloat(sharesStr);

  const ratio =
    totalVestingShares > 0
      ? totalVestingFundSteem / totalVestingShares
      : VESTS_FALLBACK_RATIO;

  return { ratio, totalVestingFundSteem, totalVestingShares };
}

export function vestsToSteem(vests: number, ratio: number): number {
  return vests * ratio;
}

export function steemToVests(steem: number, ratio: number): number {
  if (ratio <= 0) return 0;
  return steem / ratio;
}

export function parseVestsString(vestsString: string, ratio: number): number {
  const amount = parseFloat(vestsString);
  return isNaN(amount) ? 0 : vestsToSteem(amount, ratio);
}

/** Steem proposal/witness vote totals are micro-VESTS. */
export function microVestsToSp(totalVotes: string, ratio: number | null): number | null {
  const parsed = parseFloat(totalVotes);
  if (!Number.isFinite(parsed) || ratio === null) return null;
  return (parsed / 1e6) * ratio;
}

// ---------------------------------------------------------------------------
// Live chain reads
// ---------------------------------------------------------------------------

export async function fetchAccount(
  client: Client,
  accountName: string,
): Promise<AccountData | null> {
  const result = await client.database.getAccounts([
    normalizeAccountName(accountName),
  ]);
  return result && result.length > 0 ? (result[0] as unknown as AccountData) : null;
}

export async function accountExists(
  client: Client,
  accountName: string,
): Promise<boolean> {
  try {
    const account = await fetchAccount(client, accountName);
    return Boolean(account);
  } catch {
    return false;
  }
}

export async function fetchMedianPrice(client: Client): Promise<MedianPrice> {
  const price = await client.database.call("get_current_median_history_price", []);
  return {
    base: String(price?.base ?? `0.000 ${assetSymbol("SBD")}`),
    quote: String(price?.quote ?? `1.000 ${assetSymbol("STEEM")}`),
  };
}

export async function fetchSavingsWithdrawals(
  client: Client,
  accountName: string,
): Promise<SavingsWithdrawal[]> {
  const result = await client.database.call("get_savings_withdraw_from", [
    normalizeAccountName(accountName),
  ]);
  if (!Array.isArray(result)) return [];
  return result.map((item: any) => ({
    id: Number(item.id),
    request_id: Number(item.request_id),
    to: String(item.to),
    amount: String(item.amount),
    memo: String(item.memo ?? ""),
    complete: String(item.complete ?? ""),
  }));
}

export async function fetchWithdrawRoutes(
  client: Client,
  accountName: string,
): Promise<WithdrawRoute[]> {
  const result = await client.call("condenser_api", "get_withdraw_routes", [
    normalizeAccountName(accountName),
    "outgoing",
  ]);
  const list = Array.isArray(result) ? result : result ? [result] : [];
  return list.map((item: any) => ({
    id: Number(item.id ?? 0),
    from_account: String(item.from_account ?? accountName),
    to_account: String(item.to_account),
    percent: Number(item.percent ?? 0),
    auto_vest: Boolean(item.auto_vest),
  }));
}

// ---------------------------------------------------------------------------
// Account transfer history
// ---------------------------------------------------------------------------

/**
 * Wallet history operations, matching the official Steemit wallet query:
 * `?ops=transfer,transfer_to_vesting,...`.
 *
 * Several of these (interest, fill_*, return_vesting_delegation,
 * fill_vesting_withdraw) are virtual operations, so virtual entries are kept —
 * only the operation type decides what the history shows.
 */
export const WALLET_OPS = [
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
] as const;

const WALLET_OP_SET = new Set<string>(WALLET_OPS);

export type TransferDirection = "in" | "out" | "self";

export interface AccountTransfer {
  /** Account history index; stable per account and used for pagination. */
  index: number;
  txId: string;
  timestamp: string;
  type: string;
  direction: TransferDirection;
  /** Accounts involved; empty when the operation has none to show. */
  from: string;
  to: string;
  /** Raw asset amounts, e.g. `["12.345 STEEM"]`. Empty for amount-less ops. */
  amounts: string[];
  memo: string;
}

export interface AccountTransferPage {
  transfers: AccountTransfer[];
  /** Cursor for the next (older) page, or null when the history ends. */
  nextStart: number | null;
}

/** Keep a positive amount, so zero-valued reward parts are not listed. */
function positive(amount: unknown): string[] {
  const text = String(amount ?? "").trim();
  return parseFloat(text) > 0 ? [text] : [];
}

function parseWalletEntry(
  entry: any,
  account: string,
): Omit<AccountTransfer, "index"> | null {
  if (!entry) return null;
  const op = entry.op;
  const type = Array.isArray(op) ? String(op[0] ?? "") : String(op?.type ?? "");
  const value = Array.isArray(op) ? op[1] : op?.value;
  if (!WALLET_OP_SET.has(type) || !value) return null;

  const isSelf = (name: unknown) =>
    String(name ?? "").toLowerCase() === account;
  const base = {
    txId: String(entry.trx_id ?? ""),
    timestamp: String(entry.timestamp ?? ""),
    type,
    memo: String(value.memo ?? ""),
  };

  switch (type) {
    case "transfer":
    case "transfer_to_vesting":
    case "transfer_to_savings":
    case "transfer_from_savings": {
      const from = String(value.from ?? "");
      const to = String(value.to || value.from || "");
      if (!from) return null;
      // Power up and savings deposits always leave the liquid balance, even
      // when the account is also the recipient.
      const direction: TransferDirection =
        type === "transfer_to_vesting" || type === "transfer_to_savings"
          ? isSelf(from)
            ? "out"
            : "in"
          : type === "transfer_from_savings"
            ? isSelf(to)
              ? "in"
              : "out"
            : isSelf(from)
              ? isSelf(to)
                ? "self"
                : "out"
              : "in";
      return { ...base, from, to, amounts: positive(value.amount), direction };
    }
    case "cancel_transfer_from_savings":
      return {
        ...base,
        from: String(value.from ?? ""),
        to: "",
        amounts: [],
        direction: "out",
      };
    case "withdraw_vesting":
      return {
        ...base,
        from: String(value.account ?? ""),
        to: "",
        amounts: positive(value.vesting_shares),
        direction: "out",
      };
    case "fill_vesting_withdraw":
      return {
        ...base,
        from: String(value.from ?? ""),
        to: String(value.to ?? ""),
        // The account receives STEEM for the VESTS that finished powering down.
        amounts: positive(value.deposited),
        direction: isSelf(value.to) ? "in" : "out",
      };
    case "claim_reward_balance":
      return {
        ...base,
        from: "",
        to: "",
        amounts: [
          ...positive(value.reward_steem),
          ...positive(value.reward_sbd),
          ...positive(value.reward_vests),
        ],
        direction: "in",
      };
    case "delegate_vesting_shares":
      return {
        ...base,
        from: String(value.delegator ?? ""),
        to: String(value.delegatee ?? ""),
        amounts: positive(value.vesting_shares),
        direction: isSelf(value.delegator) ? "out" : "in",
      };
    case "return_vesting_delegation":
      return {
        ...base,
        from: "",
        to: "",
        amounts: positive(value.vesting_shares),
        direction: "in",
      };
    case "interest":
      return {
        ...base,
        from: "",
        to: "",
        amounts: positive(value.interest),
        direction: "in",
      };
    case "fill_convert_request":
      return {
        ...base,
        from: "",
        to: "",
        amounts: positive(value.amount_out),
        direction: "in",
      };
    case "fill_order": {
      // The order owner receives the other side of the trade.
      const mine = isSelf(value.current_owner);
      return {
        ...base,
        from: mine ? String(value.open_owner ?? "") : "",
        to: mine ? "" : String(value.current_owner ?? ""),
        amounts: positive(mine ? value.open_pays : value.current_pays),
        direction: "in",
      };
    }
    default:
      return null;
  }
}

/** `condenser_api.get_account_history` rejects any limit above 100. */
const HISTORY_BATCH_SIZE = 100;

/** Batches scanned per page before handing the cursor back to the caller. */
const HISTORY_MAX_BATCHES = 40;

/** Time budget for one page, so a slow node cannot stall the tab. */
const HISTORY_SCAN_BUDGET_MS = 5000;

interface TransferBatch {
  transfers: AccountTransfer[];
  /** Cursor for the next (older) batch, or null when the history ends. */
  nextFrom: number | null;
}

/**
 * Fetch a single history batch and keep its newest `limit` transfer operations.
 *
 * Follows the official Steem wallet route: one RPC per call, the limit clamped
 * to the cursor, and a cursor that resumes below the oldest row actually read,
 * so rows dropped by the limit are picked up by the next batch instead of being
 * skipped. Rows arrive oldest first, so they are walked backwards.
 */
async function fetchTransferBatch(
  client: Client,
  account: string,
  from: number,
  limit: number,
): Promise<TransferBatch> {
  const fetchLimit =
    from === -1
      ? HISTORY_BATCH_SIZE
      : Math.min(HISTORY_BATCH_SIZE, Math.max(1, from));

  const rows = await client.database.call("get_account_history", [
    account,
    from,
    fetchLimit,
  ]);
  if (!Array.isArray(rows) || rows.length === 0) {
    return { transfers: [], nextFrom: null };
  }

  const transfers: AccountTransfer[] = [];
  let oldestIndex = Number.POSITIVE_INFINITY;

  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i];
    const index = Array.isArray(row) ? Number(row[0]) : Number(row?.index);
    const entry = Array.isArray(row) ? row[1] : row;
    if (!Number.isFinite(index)) continue;
    oldestIndex = Math.min(oldestIndex, index);

    const parsed = parseWalletEntry(entry, account);
    if (!parsed) continue;
    transfers.push({ ...parsed, index });
    if (transfers.length >= limit) break;
  }

  // Index 0 is the first entry the account ever wrote: nothing older remains.
  if (!Number.isFinite(oldestIndex) || oldestIndex <= 0) {
    return { transfers, nextFrom: null };
  }
  return { transfers, nextFrom: oldestIndex - 1 };
}

/**
 * Read one page of transfer operations from the account history, newest first.
 *
 * A page can span several batches because transfers are mixed with votes,
 * rewards and other history entries. The scan stops when the page is full, when
 * the history ends, or when the batch/time budget runs out — the returned
 * `nextStart` always continues from exactly where this page stopped.
 */
export async function fetchAccountTransfers(
  client: Client,
  accountName: string,
  start: number,
  pageSize: number,
): Promise<AccountTransferPage> {
  const account = normalizeAccountName(accountName);
  const deadline = Date.now() + HISTORY_SCAN_BUDGET_MS;
  const transfers: AccountTransfer[] = [];

  let cursor = start;
  let batches = 0;

  while (
    transfers.length < pageSize &&
    batches < HISTORY_MAX_BATCHES &&
    Date.now() < deadline
  ) {
    batches += 1;
    const batch = await fetchTransferBatch(
      client,
      account,
      cursor,
      pageSize - transfers.length,
    );
    transfers.push(...batch.transfers);
    if (batch.nextFrom === null) {
      return { transfers, nextStart: null };
    }
    cursor = batch.nextFrom;
  }

  return { transfers, nextStart: cursor };
}

export async function fetchOutgoingDelegations(
  client: Client,
  accountName: string,
): Promise<{ delegatee: string; vesting_shares: string }[]> {
  const result = await client.database.getVestingDelegations(
    normalizeAccountName(accountName),
    "",
    100,
  );
  return (result ?? []).map((delegation: any) => ({
    delegatee: String(delegation.delegatee),
    vesting_shares: String(delegation.vesting_shares),
  }));
}

/** Fetch every proposal and sort by total votes (real RPC, no mock data). */
export async function fetchProposals(client: Client): Promise<ProposalInfo[]> {
  const collected: any[] = [];
  let start: [string, number] = ["", 0];

  // list_proposals requires the by_creator cursor; page until exhausted.
  for (let page = 0; page < 10; page += 1) {
    const batch = await client.database.call("list_proposals", [
      start,
      100,
      "by_creator",
      "ascending",
      "all",
    ]);
    if (!Array.isArray(batch) || batch.length === 0) break;
    collected.push(...batch);
    if (batch.length < 100) break;
    const last = batch[batch.length - 1];
    start = [String(last.creator), Number(last.proposal_id)];
  }

  const seen = new Set<number>();
  const proposals: ProposalInfo[] = [];
  for (const proposal of collected) {
    const id = Number(proposal.proposal_id);
    if (seen.has(id)) continue;
    seen.add(id);
    proposals.push({
      id: Number(proposal.id),
      proposal_id: id,
      creator: String(proposal.creator),
      receiver: String(proposal.receiver),
      start_date: String(proposal.start_date),
      end_date: String(proposal.end_date),
      daily_pay: String(proposal.daily_pay),
      subject: String(proposal.subject),
      permlink: String(proposal.permlink),
      total_votes: String(proposal.total_votes ?? "0"),
      status: proposal.status ? String(proposal.status) : undefined,
      voted: false,
    });
  }

  return proposals.sort(
    (a, b) => parseFloat(b.total_votes) - parseFloat(a.total_votes),
  );
}

export async function fetchVotedProposalIds(
  client: Client,
  voter: string,
): Promise<Set<number>> {
  const result = await client.database.call("list_proposal_votes", [
    [normalizeAccountName(voter), 0],
    1000,
    "by_voter_proposal",
    "ascending",
    "all",
  ]);

  const ids = new Set<number>();
  if (!Array.isArray(result)) return ids;
  for (const vote of result) {
    if (vote?.voter === normalizeAccountName(voter) && vote?.proposal) {
      ids.add(Number(vote.proposal.proposal_id));
    }
  }
  return ids;
}

/** Top witnesses ordered by vote weight. */
export async function fetchWitnesses(client: Client): Promise<WitnessInfo[]> {
  const list = await client.database.call("get_witnesses_by_vote", ["", 100]);
  if (!Array.isArray(list)) return [];

  return list.map((witness: any, index: number) => ({
    owner: String(witness.owner),
    created: witness.created ? String(witness.created) : undefined,
    votes: String(witness.votes ?? "0"),
    votes_count: Number(witness.votes_count ?? 0),
    url: String(witness.url ?? ""),
    signing_key: String(witness.signing_key ?? ""),
    running_version: witness.running_version
      ? String(witness.running_version)
      : undefined,
    props: {
      account_creation_fee: String(
        witness.props?.account_creation_fee ?? `0.000 ${assetSymbol("STEEM")}`,
      ),
      maximum_block_size: Number(witness.props?.maximum_block_size ?? 0),
      sbd_interest_rate: Number(witness.props?.sbd_interest_rate ?? 0),
    },
    rank: index + 1,
    voted: false,
  }));
}

export async function fetchWitnessByAccount(
  client: Client,
  accountName: string,
): Promise<WitnessInfo | null> {
  const witness = await client.database.call("get_witness_by_account", [
    normalizeAccountName(accountName),
  ]);
  if (!witness || !witness.owner) return null;
  return {
    owner: String(witness.owner),
    created: witness.created ? String(witness.created) : undefined,
    votes: String(witness.votes ?? "0"),
    votes_count: Number(witness.votes_count ?? 0),
    url: String(witness.url ?? ""),
    signing_key: String(witness.signing_key ?? ""),
    running_version: witness.running_version
      ? String(witness.running_version)
      : undefined,
    props: {
      account_creation_fee: String(
        witness.props?.account_creation_fee ?? `0.000 ${assetSymbol("STEEM")}`,
      ),
      maximum_block_size: Number(witness.props?.maximum_block_size ?? 0),
      sbd_interest_rate: Number(witness.props?.sbd_interest_rate ?? 0),
    },
    voted: false,
  };
}

export async function fetchAccountWitnessState(
  client: Client,
  accountName: string,
): Promise<{ witnessVotes: string[]; proxy: string }> {
  const account = await fetchAccount(client, accountName);
  return {
    witnessVotes: account?.witness_votes ?? [],
    proxy: account?.proxy ?? "",
  };
}

// ---------------------------------------------------------------------------
// Broadcast operations
// ---------------------------------------------------------------------------

/**
 * Build Steem operations for the wallet.
 *
 * The frontend never signs or broadcasts directly: `App` builds the
 * transaction and asks Rust to sign it (or sign and broadcast) after a native
 * confirmation. Keeping the operation builders pure makes that split clean.
 */
export const steemOps = {
  claimRewards: (
    accountName: string,
    rewardSteem: string,
    rewardSbd: string,
    rewardVests: string,
  ): OperationTuple[] => [
    [
      "claim_reward_balance",
      {
        account: accountName,
        reward_steem: rewardSteem,
        reward_vests: rewardVests,
        reward_sbd: rewardSbd,
      },
    ],
  ],

  transfer: (
    from: string,
    to: string,
    amount: string,
    memo: string,
  ): OperationTuple[] => [
    ["transfer", { from, to: normalizeAccountName(to), amount, memo }],
  ],

  savingsOperation: (
    mode: "deposit" | "withdraw",
    from: string,
    to: string,
    amount: string,
    memo: string,
    requestId: number,
  ): OperationTuple[] =>
    mode === "deposit"
      ? [
          [
            "transfer_to_savings",
            { from, to: normalizeAccountName(to), amount, memo },
          ],
        ]
      : [
          [
            "transfer_from_savings",
            {
              from,
              request_id: requestId,
              to: normalizeAccountName(to),
              amount,
              memo,
            },
          ],
        ],

  cancelSavingsWithdrawal: (
    from: string,
    requestId: number,
  ): OperationTuple[] => [
    ["cancel_transfer_from_savings", { from, request_id: requestId }],
  ],

  powerUp: (from: string, to: string, amount: string): OperationTuple[] => [
    ["transfer_to_vesting", { from, to: normalizeAccountName(to), amount }],
  ],

  powerDown: (account: string, vestingShares: string): OperationTuple[] => [
    ["withdraw_vesting", { account, vesting_shares: vestingShares }],
  ],

  delegate: (
    delegator: string,
    delegatee: string,
    vestingShares: string,
  ): OperationTuple[] => [
    [
      "delegate_vesting_shares",
      {
        delegator,
        delegatee: normalizeAccountName(delegatee),
        vesting_shares: vestingShares,
      },
    ],
  ],

  setRoute: (
    fromAccount: string,
    toAccount: string,
    percent: number,
    autoVest: boolean,
  ): OperationTuple[] => [
    [
      "set_withdraw_vesting_route",
      {
        from_account: fromAccount,
        to_account: normalizeAccountName(toAccount),
        percent,
        auto_vest: autoVest,
      },
    ],
  ],

  updateMemoKey: (
    account: string,
    newMemoKey: string,
    jsonMetadata: string,
  ): OperationTuple[] => [
    [
      "account_update",
      {
        account,
        memo_key: newMemoKey.trim(),
        json_metadata: jsonMetadata || "",
      },
    ],
  ],

  updateAuthority: (
    account: string,
    role: "owner" | "active" | "posting",
    authority: {
      weight_threshold: number;
      key_auths: [string, number][];
      account_auths: [string, number][];
      address_auths?: [string, number][];
    },
    memoKey: string,
    jsonMetadata: string,
  ): OperationTuple[] => {
    const payload: Record<string, unknown> = {
      account,
      memo_key: memoKey,
      json_metadata: jsonMetadata || "",
    };
    payload[role] = {
      weight_threshold: authority.weight_threshold,
      key_auths: authority.key_auths,
      account_auths: authority.account_auths,
      address_auths: authority.address_auths ?? [],
    };
    return [["account_update", payload]];
  },

  voteWitness: (
    account: string,
    witness: string,
    approve: boolean,
  ): OperationTuple[] => [
    [
      "account_witness_vote",
      { account, witness: normalizeAccountName(witness), approve },
    ],
  ],

  setProxy: (account: string, proxy: string): OperationTuple[] => [
    [
      "account_witness_proxy",
      { account, proxy: proxy ? normalizeAccountName(proxy) : "" },
    ],
  ],

  updateWitnessParams: (
    owner: string,
    url: string,
    signingKey: string,
    creationFee: string,
    maxBlockSize: number,
    sbdInterestBasisPoints: number,
  ): OperationTuple[] => [
    [
      "witness_update",
      {
        owner,
        url,
        block_signing_key: signingKey,
        props: {
          account_creation_fee: creationFee,
          maximum_block_size: maxBlockSize,
          sbd_interest_rate: sbdInterestBasisPoints,
        },
        fee: `0.000 ${assetSymbol("STEEM")}`,
      },
    ],
  ],

  voteProposal: (
    voter: string,
    proposalIds: number[],
    approve: boolean,
  ): OperationTuple[] => [
    [
      "update_proposal_votes",
      { voter, proposal_ids: proposalIds, approve, extensions: [] },
    ],
  ],

  changeRecoveryAccount: (
    accountToRecover: string,
    newRecoveryAccount: string,
  ): OperationTuple[] => [
    [
      "change_recovery_account",
      {
        account_to_recover: normalizeAccountName(accountToRecover),
        new_recovery_account: normalizeAccountName(newRecoveryAccount),
        extensions: [],
      },
    ],
  ],

  requestAccountRecovery: (
    recoveryAuthority: string,
    accountToRecover: string,
    newOwnerKey: string,
  ): OperationTuple[] => [
    [
      "request_account_recovery",
      {
        recovery_authority: normalizeAccountName(recoveryAuthority),
        account_to_recover: normalizeAccountName(accountToRecover),
        new_owner_authority: {
          weight_threshold: 1,
          key_auths: [[newOwnerKey.trim(), 1]],
          account_auths: [],
          address_auths: [],
        },
        extensions: [],
      },
    ],
  ],
};

/** Compare two public keys by body, so STM and TST prefixes match the same key. */

/** Compare a public key returned by Rust with the account's on-chain authority. */
export function verifyPublicKey(
  publicKey: string | null,
  role: KeyRole,
  account: AccountData,
): boolean {
  if (!publicKey) return false;
  if (role === "memo") return samePublicKey(account.memo_key, publicKey);
  const authority = account[role];
  return Boolean(
    authority?.key_auths?.some(([key]) => samePublicKey(key, publicKey)),
  );
}
