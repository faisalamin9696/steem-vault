/** The four Steem authority levels a wallet can hold a private key for. */
export type KeyRole = "owner" | "active" | "posting" | "memo";

/** A Steem operation tuple: `["transfer", { ... }]`. */
export type OperationTuple = [string, Record<string, unknown>];

export interface AccountAuthority {
  weight_threshold: number;
  key_auths: [string, number][];
  account_auths: [string, number][];
  address_auths?: [string, number][];
}

export interface AccountData {
  name: string;
  balance: string; // STEEM balance
  sbd_balance: string; // SBD balance
  vesting_shares: string; // Vesting shares (SP)
  delegated_vesting_shares: string; // Delegated SP
  received_vesting_shares: string; // Received SP
  savings_balance: string; // Saved STEEM
  savings_sbd_balance: string; // Saved SBD
  savings_withdraw_requests?: number;
  reward_steem_balance?: string;
  reward_sbd_balance?: string;
  reward_vesting_balance?: string;
  reward_vesting_steem?: string;
  vesting_withdraw_rate?: string;
  next_vesting_withdrawal?: string;
  to_withdraw?: string | number;
  withdrawn?: string | number;
  witness_votes?: string[];
  proxy?: string;
  json_metadata?: string;
  memo_key: string;
  recovery_account: string;
  reset_account?: string;
  last_owner_update?: string;
  last_account_recovery?: string;
  posting: AccountAuthority;
  active: AccountAuthority;
  owner: AccountAuthority;
}

export interface WitnessInfo {
  owner: string;
  created?: string;
  votes: string;
  votes_sp?: number;
  url: string;
  votes_count?: number;
  signing_key: string;
  props: {
    account_creation_fee: string;
    maximum_block_size: number;
    sbd_interest_rate: number;
  };
  running_version?: string;
  rank?: number;
  voted?: boolean;
}

export interface ProposalInfo {
  id: number;
  proposal_id: number;
  creator: string;
  receiver: string;
  start_date: string;
  end_date: string;
  daily_pay: string;
  subject: string;
  permlink: string;
  total_votes: string;
  votes_sp?: number;
  status?: string;
  voted?: boolean;
}

export interface SavingsWithdrawal {
  id: number;
  request_id: number;
  to: string;
  amount: string;
  memo: string;
  complete: string;
}

export interface WithdrawRoute {
  id: number;
  from_account: string;
  to_account: string;
  percent: number;
  auto_vest: boolean;
}

export interface TransactionLog {
  id: string;
  timestamp: Date;
  type: string;
  details: string;
  status: "pending" | "success" | "failed";
}

export interface NotificationItem {
  id: string;
  type: "success" | "error" | "info";
  message: string;
}

/** Only non-sensitive metadata is persisted outside the encrypted vault. */
export interface SavedAccount {
  username: string;
  hasKeys?: boolean;
}

export interface ConfirmationDetail {
  label: string;
  value: string;
  mono?: boolean;
  danger?: boolean;
}

export interface ConfirmationOptions {
  title: string;
  description?: string;
  details?: ConfirmationDetail[];
  danger?: boolean;
  confirmLabel?: string;
  /** Require re-entering the master password before proceeding. */
  requirePassword?: boolean;
}

export interface BroadcastOptions {
  /** Which authority signs the transaction. Defaults to active. */
  role?: KeyRole;
  /**
   * Ordered fallbacks used when the preferred key is not loaded. For example a
   * posting operation can fall back to the active key, which the chain also
   * accepts for posting authority.
   */
  fallbackRoles?: KeyRole[];
  /** Show a confirmation dialog before signing. */
  confirm?: ConfirmationOptions;
}

export type BroadcastFn = (
  buildOperations: () => OperationTuple[] | Promise<OperationTuple[]>,
  successMsg: string,
  options?: BroadcastOptions,
) => Promise<void>;

export interface MedianPrice {
  base: string;
  quote: string;
}
