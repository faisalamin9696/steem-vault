import type { KeyRole } from "../types";
import { checkExchangeAccount } from "./exchanges";
import { isValidAccountName, isValidPublicKey } from "./validation";
import { publicKeyPrefix } from "./network";

/** A Steem operation tuple: `["transfer", { ... }]`. */
export type CustomOp = [string, Record<string, any>];

/**
 * Operations the Steem chain accepts. Anything outside this list is rejected by
 * the node, so the editor flags it before a signature is ever requested.
 */
const KNOWN_OPS = new Set<string>([
  "vote",
  "comment",
  "transfer",
  "transfer_to_vesting",
  "withdraw_vesting",
  "limit_order_create",
  "limit_order_create2",
  "limit_order_cancel",
  "feed_publish",
  "convert",
  "collateralized_convert",
  "account_create",
  "account_create_with_delegation",
  "account_update",
  "account_update2",
  "account_witness_vote",
  "account_witness_proxy",
  "witness_update",
  "witness_set_properties",
  "pow",
  "custom_json",
  "custom",
  "delete_comment",
  "comment_options",
  "set_withdraw_vesting_route",
  "claim_reward_balance",
  "delegate_vesting_shares",
  "update_proposal_votes",
  "update_proposal",
  "create_proposal",
  "remove_proposal",
  "recurrent_transfer",
  "transfer_to_savings",
  "transfer_from_savings",
  "cancel_transfer_from_savings",
  "decline_voting_rights",
  "escrow_transfer",
  "escrow_approve",
  "escrow_dispute",
  "escrow_release",
]);

/** Authority each operation needs. Defaults to active when not listed. */
const OP_ROLE: Record<string, KeyRole> = {
  vote: "posting",
  comment: "posting",
  delete_comment: "posting",
  comment_options: "posting",
  custom_json: "posting",
  claim_reward_balance: "posting",
  update_proposal_votes: "posting",
  pow: "posting",
  account_update: "owner",
  account_update2: "owner",
  decline_voting_rights: "owner",
};

const REQUIRED_FIELDS: Record<string, string[]> = {
  transfer: ["from", "to", "amount", "memo"],
  transfer_to_vesting: ["from", "amount"],
  withdraw_vesting: ["account", "vesting_shares"],
  delegate_vesting_shares: ["delegatee", "vesting_shares"],
  set_withdraw_vesting_route: ["from", "to", "percent", "auto_vest"],
  vote: ["voter", "author", "permlink"],
  comment: [
    "parent_author",
    "parent_permlink",
    "author",
    "permlink",
    "title",
    "body",
    "json_metadata",
  ],
  comment_options: [
    "author",
    "permlink",
    "max_accepted_payout",
    "percent",
    "allow_votes",
    "allow_curation_rewards",
    "extensions",
  ],
  custom_json: ["required_auths", "required_posting_auths", "id", "json"],
  claim_reward_balance: [
    "account",
    "reward_steem",
    "reward_sbd",
    "reward_vests",
  ],
  account_witness_vote: ["account", "witness", "approve"],
  account_witness_proxy: ["account", "proxy"],
  update_proposal_votes: ["voter", "proposal_ids", "approve"],
  transfer_to_savings: ["from", "to", "amount", "memo"],
  transfer_from_savings: ["from", "request_id", "to", "amount", "memo"],
  recurrent_transfer: ["from", "to", "amount", "memo", "recurrence", "executions"],
  account_update: ["account", "memo_key", "json_metadata"],
  witness_update: ["owner", "url", "block_signing_key", "props", "fee"],
  create_proposal: [
    "creator",
    "receiver",
    "start_date",
    "end_date",
    "daily_pay",
    "subject",
    "permlink",
  ],
  remove_proposal: ["proposal_owner", "proposal_ids"],
  update_proposal: ["proposal_id", "creator", "daily_pay", "subject", "permlink"],
};

const ACCOUNT_FIELDS = new Set([
  "account",
  "from",
  "to",
  "delegatee",
  "voter",
  "author",
  "parent_author",
  "proxy",
  "receiver",
  "creator",
  "new_account_name",
  "witness",
  "publisher",
  "following",
  "follower",
  "proposal_owner",
]);

const ASSET_FIELDS = new Set([
  "amount",
  "vesting_shares",
  "reward_steem",
  "reward_sbd",
  "reward_vests",
  "fee",
  "daily_pay",
  "max_accepted_payout",
  "collateral_amount",
  "steem_amount",
  "sbd_amount",
  "initial_vesting_shares",
]);

const PUBLIC_KEY_FIELDS = new Set([
  "signing_key",
  "memo_key",
  "block_signing_key",
  "new_owner_key",
  "new_active_key",
  "new_posting_key",
]);

const ASSET_RE = /^(?:0|[1-9]\d*)\.\d{3} (?:STEEM|SBD|TESTS|TBD)$/;
const VESTS_RE = /^(?:0|[1-9]\d*)\.\d{6} VESTS$/;

function isPlainObject(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function findPlaceholders(value: unknown, found = new Set<string>()): string[] {
  if (typeof value === "string") {
    for (const match of value.matchAll(/\{\{[^{}]+\}\}/g)) found.add(match[0]);
    return [...found];
  }
  if (Array.isArray(value)) {
    for (const item of value) findPlaceholders(item, found);
    return [...found];
  }
  if (isPlainObject(value)) {
    for (const item of Object.values(value)) findPlaceholders(item, found);
  }
  return [...found];
}

function syntaxDetail(raw: string, message: string): string {
  if (/line \d+/i.test(message)) return message;
  const match = /position (\d+)/i.exec(message);
  if (!match) return message;
  const position = Number(match[1]);
  const before = raw.slice(0, position);
  const line = before.split("\n").length;
  const column = position - before.lastIndexOf("\n");
  return `${message} (line ${line}, column ${column})`;
}

/** The authority a set of operations needs, or null when they conflict. */
/** custom_json (and legacy custom) escalate to active when required_auths is used. */
function roleForOp(name: string, payload?: Record<string, any>): KeyRole {
  if (name === "custom_json" || name === "custom") {
    const required = payload?.required_auths;
    return Array.isArray(required) && required.length > 0 ? "active" : "posting";
  }
  return OP_ROLE[name] ?? "active";
}

export function authorityFor(ops: CustomOp[]): KeyRole | null {
  const roles = new Set<KeyRole>();
  for (const [name, payload] of ops) roles.add(roleForOp(name, payload));
  if (roles.size === 0) return null;
  if (roles.size > 1) return null;
  return roles.values().next().value as KeyRole;
}

export function authoritiesFor(ops: CustomOp[]): KeyRole[] {
  const roles = new Set<KeyRole>();
  for (const [name, payload] of ops) roles.add(roleForOp(name, payload));
  return [...roles];
}

export interface CustomValidation {
  ok: boolean;
  ops: CustomOp[];
  errors: string[];
  warnings: string[];
  /** Authority needed when all operations agree, otherwise null. */
  requiredRole: KeyRole | null;
}

export function validateCustomOperations(raw: string): CustomValidation {
  const errors: string[] = [];
  const warnings: string[] = [];

  const fail = (): CustomValidation => ({
    ok: false,
    ops: [],
    errors,
    warnings,
    requiredRole: null,
  });

  const trimmed = raw.trim();
  if (!trimmed) {
    errors.push("Enter at least one operation.");
    return fail();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    errors.push(`JSON syntax error: ${syntaxDetail(trimmed, (err as Error).message)}`);
    return fail();
  }

  // A single operation may be written as ["op", {...}].
  const list = Array.isArray(parsed) && typeof parsed[0] === "string" ? [parsed] : parsed;

  if (!Array.isArray(list) || list.length === 0) {
    errors.push(
      'Operations must be a non-empty array, e.g. [["transfer", { ... }]].',
    );
    return fail();
  }

  const ops: CustomOp[] = [];

  list.forEach((entry, index) => {
    const where = `Operation ${index + 1}`;

    if (!Array.isArray(entry) || entry.length !== 2) {
      errors.push(`${where}: use the shape ["operation_name", { ... }].`);
      return;
    }

    const [name, payload] = entry as [unknown, unknown];

    if (typeof name !== "string" || !name) {
      errors.push(`${where}: the operation name must be a non-empty string.`);
      return;
    }

    if (!KNOWN_OPS.has(name)) {
      errors.push(`${where}: "${name}" is not a known Steem operation.`);
    }

    if (!isPlainObject(payload)) {
      errors.push(`${where}: the payload must be a JSON object.`);
      return;
    }

    const placeholders = findPlaceholders(payload);
    if (placeholders.length > 0) {
      errors.push(
        `${where}: replace the ${
          placeholders.length === 1 ? "placeholder" : "placeholders"
        } ${placeholders.join(", ")}.`,
      );
    }

    for (const field of REQUIRED_FIELDS[name] ?? []) {
      if (payload[field] === undefined) {
        errors.push(`${where}: "${field}" is required for ${name}.`);
      }
    }

    for (const [field, value] of Object.entries(payload)) {
      if (typeof value === "string" && value !== "") {
        // Placeholders are reported once above; skip type checks for them.
        if (/\{\{[^{}]+\}\}/.test(value)) continue;

        if (ACCOUNT_FIELDS.has(field) && !isValidAccountName(value)) {
          errors.push(
            `${where}: "${field}" is not a valid account name ("${value}").`,
          );
        }

        if (ASSET_FIELDS.has(field)) {
          const valid = value.endsWith("VESTS")
            ? VESTS_RE.test(value)
            : ASSET_RE.test(value);
          if (!valid) {
            errors.push(
              `${where}: "${field}" must look like "1.000 STEEM", "1.000 SBD" or "1.000000 VESTS".`,
            );
          }
        }

        if (PUBLIC_KEY_FIELDS.has(field) && !isValidPublicKey(value)) {
          errors.push(
            `${where}: "${field}" is not a valid ${publicKeyPrefix()} public key.`,
          );
        }

        if (field === "json_metadata") {
          try {
            JSON.parse(value);
          } catch {
            errors.push(`${where}: "${field}" must be valid JSON encoded as a string.`);
          }
        }
      }
    }

    if (name === "witness_update") {
      if (!isPlainObject(payload.props)) {
        errors.push(`${where}: "props" must be a JSON object.`);
      } else {
        const fee = payload.props.account_creation_fee;
        if (typeof fee === "string" && !/\{\{[^{}]+\}\}/.test(fee)) {
          const parsedFee = Number.parseFloat(fee);
          if (!ASSET_RE.test(fee) || !Number.isFinite(parsedFee) || parsedFee <= 0) {
            errors.push(
              `${where}: "props.account_creation_fee" must be a positive STEEM amount, e.g. "3.000 STEEM".`,
            );
          }
        }

        const maxBlockSize = payload.props.maximum_block_size;
        if (
          maxBlockSize !== undefined &&
          (!Number.isInteger(maxBlockSize) ||
            maxBlockSize < 128 ||
            maxBlockSize > 65536)
        ) {
          errors.push(
            `${where}: "props.maximum_block_size" must be an integer between 128 and 65536.`,
          );
        }

        const interest = payload.props.sbd_interest_rate;
        if (
          interest !== undefined &&
          (!Number.isInteger(interest) || interest < 0 || interest > 10000)
        ) {
          errors.push(
            `${where}: "props.sbd_interest_rate" must be an integer between 0 and 10000 basis points.`,
          );
        }
      }
    }

    if (
      name === "custom_json" &&
      typeof payload.id === "string" &&
      !/^[a-z0-9_]{1,32}$/.test(payload.id)
    ) {
      errors.push(
        `${where}: "id" must be 1-32 lowercase letters, digits or underscores.`,
      );
    }

    if (
      name === "custom_json" &&
      typeof payload.json === "string" &&
      !/\{\{[^{}]+\}\}/.test(payload.json)
    ) {
      try {
        JSON.parse(payload.json);
      } catch {
        errors.push(
          `${where}: "json" must be valid JSON encoded as a string, e.g. "[\\"follow\\", {...}]".`,
        );
      }
    }

    for (const field of ["required_auths", "required_posting_auths"]) {
      const value = payload[field];
      if (Array.isArray(value)) {
        value.forEach((account) => {
          if (typeof account !== "string") {
            errors.push(`${where}: "${field}" contains an invalid account name.`);
          } else if (
            !/\{\{[^{}]+\}\}/.test(account) &&
            !isValidAccountName(account)
          ) {
            errors.push(`${where}: "${field}" contains an invalid account name.`);
          }
        });
      }
    }

    if (Array.isArray(payload.proposal_ids)) {
      payload.proposal_ids.forEach((id: unknown) => {
        if (!Number.isInteger(id) || (id as number) <= 0) {
          errors.push(`${where}: "proposal_ids" must be positive integers.`);
        }
      });
    }

    if (payload.percent !== undefined) {
      if (!Number.isInteger(payload.percent) || payload.percent < 0 || payload.percent > 10000) {
        errors.push(`${where}: "percent" must be an integer between 0 and 10000.`);
      }
    }

    if (payload.weight !== undefined) {
      if (
        !Number.isInteger(payload.weight) ||
        payload.weight < -10000 ||
        payload.weight > 10000
      ) {
        errors.push(`${where}: "weight" must be an integer between -10000 and 10000.`);
      }
    }

    if (
      ["transfer", "transfer_to_savings", "transfer_from_savings", "recurrent_transfer"].includes(
        name,
      ) &&
      typeof payload.to === "string" &&
      !/\{\{[^{}]+\}\}/.test(payload.to)
    ) {
      const exchange = checkExchangeAccount(payload.to);
      if (exchange.verified) {
        if (typeof payload.memo !== "string" || !payload.memo.trim()) {
          warnings.push(
            `${where}: @${payload.to} is a verified exchange deposit account. Add the exact memo/tag from the exchange or the funds may be lost.`,
          );
        }
      } else if (exchange.reason) {
        warnings.push(
          `${where}: @${payload.to} resembles ${
            exchange.closest ? `@${exchange.closest}` : "a verified exchange account"
          } but is not verified. Copy the exact deposit account from the exchange.`,
        );
      }
    }

    ops.push([name, payload]);
  });

  if (ops.length > 0) {
    const authorities = authoritiesFor(ops);
    if (authorities.length > 1) {
      errors.push(
        `These operations need different keys (${authorities.join(", ")}). Split them into separate transactions.`,
      );
    }

    const ownerOp = ops.find(([name]) => OP_ROLE[name] === "owner");
    if (ownerOp) {
      warnings.push(
        `"${ownerOp[0]}" requires the owner key. Double-check every field before signing.`,
      );
    }
  }

  return {
    ok: errors.length === 0,
    ops,
    errors,
    warnings,
    requiredRole: ops.length > 0 ? authorityFor(ops) : null,
  };
}
