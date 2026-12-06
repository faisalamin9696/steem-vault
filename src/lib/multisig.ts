import { invoke } from "@tauri-apps/api/core";
import { Client } from "./steemClient";
import type { AccountAuthority, AccountData } from "../types";
import { CustomOp, validateCustomOperations } from "./customOps";
import { isValidAccountName, samePublicKey } from "./validation";

/**
 * Multi-signature support for Steem.
 *
 * Steem has no on-chain transaction proposal queue. An account becomes
 * multi-signature when its authority threshold exceeds a single signer's
 * weight. Every co-signer must then sign the *same* transaction before it is
 * broadcast. A Steem transaction can live for at most 60 minutes
 * (`STEEM_MAX_TIME_UNTIL_EXPIRATION`), so this module builds one immutable
 * transaction, verifies partial signatures against it, and tracks the
 * authority weight those signatures satisfy.
 */

export type MultisigRole = "owner" | "active" | "posting";

export const MULTISIG_APP = "steemvault-multisig";
export const MULTISIG_VERSION = 1;
export const MULTISIG_MAX_MINUTES = 60;

export const MULTISIG_ROLES: MultisigRole[] = ["active", "posting", "owner"];

export interface MultisigTransaction {
  ref_block_num: number;
  ref_block_prefix: number;
  /** Chain time, `YYYY-MM-DDTHH:MM:SS` (UTC, no suffix). */
  expiration: string;
  operations: CustomOp[];
  extensions: unknown[];
}

export interface MultisigSignature {
  /** 130 hex characters (65-byte ECDSA signature). */
  signature: string;
  /** Public key recovered from the signature, e.g. `STM...`. */
  publicKey: string;
  /** Account that produced the signature, when known. */
  signer?: string;
  addedAt?: string;
}

export interface MultisigPackage {
  app: typeof MULTISIG_APP;
  version: number;
  account: string;
  authority: MultisigRole;
  threshold: number;
  transaction: MultisigTransaction;
  signatures: MultisigSignature[];
  note?: string;
  createdAt: string;
}

export interface AuthoritySlot {
  id: string;
  kind: "key" | "account";
  value: string;
  weight: number;
  signed: boolean;
  signer?: string;
  publicKey?: string;
}

export interface WeightSummary {
  slots: AuthoritySlot[];
  collected: number;
  threshold: number;
  total: number;
  ready: boolean;
  unrecognized: MultisigSignature[];
  signers: string[];
}

export interface InvalidSignature {
  signature: string;
  error: string;
}

// ---------------------------------------------------------------------------
// Transaction construction
// ---------------------------------------------------------------------------

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim();
  if (!clean || clean.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(clean)) {
    throw new Error("The node returned an invalid block id.");
  }
  const bytes = new Uint8Array(clean.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

export function clampExpirationMinutes(value: number): number {
  if (!Number.isFinite(value)) return MULTISIG_MAX_MINUTES;
  return Math.min(MULTISIG_MAX_MINUTES, Math.max(1, Math.round(value)));
}

/**
 * Build the immutable transaction every co-signer will sign.
 *
 * The expiration is anchored to the node's head-block time, exactly like
 * dsteem's own broadcaster, but can be extended up to the chain maximum.
 */
export async function buildMultisigTransaction(
  client: Client,
  operations: CustomOp[],
  expirationMinutes: number,
): Promise<MultisigTransaction> {
  const props: any = await client.database.getDynamicGlobalProperties();
  const headId = String(props?.head_block_id ?? "");
  const headNumber = Number(props?.head_block_number);
  const chainTime = Date.parse(`${String(props?.time ?? "").replace(/Z$/, "")}Z`);

  if (!Number.isInteger(headNumber) || headNumber <= 0) {
    throw new Error("The node returned an invalid head block number.");
  }
  if (!Number.isFinite(chainTime)) {
    throw new Error("The node returned an invalid chain time.");
  }

  const blockBytes = hexToBytes(headId);
  if (blockBytes.length < 8) {
    throw new Error("The node returned an invalid head block id.");
  }
  const view = new DataView(
    blockBytes.buffer,
    blockBytes.byteOffset,
    blockBytes.byteLength,
  );

  const minutes = clampExpirationMinutes(expirationMinutes);
  const expiration = new Date(chainTime + minutes * 60_000)
    .toISOString()
    .slice(0, -5);

  return {
    ref_block_num: headNumber & 0xffff,
    ref_block_prefix: view.getUint32(4, true),
    expiration,
    operations,
    extensions: [],
  };
}

// ---------------------------------------------------------------------------
// Signing / verification
// ---------------------------------------------------------------------------

export async function transactionFingerprint(
  transaction: MultisigTransaction,
  nodeUrl?: string,
): Promise<string> {
  return invoke<string>("steem_transaction_fingerprint", { transaction, nodeUrl });
}

export async function recoverSignaturePublicKey(
  transaction: MultisigTransaction,
  signature: string,
  nodeUrl?: string,
): Promise<string> {
  const digest = await transactionFingerprint(transaction, nodeUrl);
  return invoke<string>("steem_recover_public_key", {
    digestHex: digest,
    signatureHex: signature,
  });
}

/**
 * Recover public keys for every signature and drop invalid or duplicate
 * entries. A signature is only meaningful for one transaction digest, so a
 * signature copied from a different request cannot be counted.
 */
export async function prepareSignatures(
  transaction: MultisigTransaction,
  signatures: MultisigSignature[],
  nodeUrl?: string,
): Promise<{ valid: MultisigSignature[]; invalid: InvalidSignature[] }> {
  const digest = await transactionFingerprint(transaction, nodeUrl);
  const valid: MultisigSignature[] = [];
  const invalid: InvalidSignature[] = [];
  const seenSignatures = new Set<string>();
  const seenKeys = new Set<string>();

  for (const item of signatures) {
    const signature = String(item.signature ?? "").trim().toLowerCase();
    if (!signature) continue;
    try {
      const publicKey = await invoke<string>("steem_recover_public_key", {
        digestHex: digest,
        signatureHex: signature,
      });
      if (seenSignatures.has(signature) || seenKeys.has(publicKey)) continue;
      seenSignatures.add(signature);
      seenKeys.add(publicKey);
      valid.push({ ...item, signature, publicKey });
    } catch (err) {
      invalid.push({
        signature,
        error: (err as Error).message || "Invalid signature.",
      });
    }
  }

  return { valid, invalid };
}

export function mergeSignatures(
  current: MultisigSignature[],
  incoming: MultisigSignature[],
): MultisigSignature[] {
  const merged = [...current];
  const seen = new Set(current.map((item) => item.signature.toLowerCase()));
  const keys = new Set(current.map((item) => item.publicKey));
  for (const item of incoming) {
    const signature = item.signature.toLowerCase();
    if (seen.has(signature) || keys.has(item.publicKey)) continue;
    seen.add(signature);
    keys.add(item.publicKey);
    merged.push({ ...item, signature });
  }
  return merged;
}

// ---------------------------------------------------------------------------
// Authority accounting
// ---------------------------------------------------------------------------

/**
 * Conservative check that the recovered keys satisfy an authority's own
 * threshold. Nested account authorities are not resolved here, so this can
 * only under-count; the chain remains the source of truth on broadcast.
 */
function authoritySatisfiedByKeys(
  authority: AccountAuthority | undefined,
  publicKeys: Set<string>,
): boolean {
  if (!authority) return false;
  let collected = 0;
  for (const [key, weight] of authority.key_auths ?? []) {
    if ([...publicKeys].some((candidate) => samePublicKey(key, candidate))) {
      collected += weight;
    }
  }
  return collected >= authority.weight_threshold;
}

/**
 * Match signatures to authority entries and sum the satisfied weight.
 *
 * - A signature that recovers a key in `key_auths` satisfies that entry.
 * - A signature whose signer account is in `account_auths` satisfies that
 *   entry when the recovered key is one of the signer account's keys for the
 *   same role **and** the signer account's own threshold is met by the keys
 *   collected so far. This mirrors how the chain evaluates account
 *   authorities without over-counting a single sub-key.
 */
export function summarizeAuthority(
  authority: AccountAuthority,
  signatures: MultisigSignature[],
  role: MultisigRole,
  signerAccounts: Record<string, AccountData | null>,
): WeightSummary {
  const slots: AuthoritySlot[] = [
    ...(authority.key_auths ?? []).map(([key, weight]) => ({
      id: `key:${key}`,
      kind: "key" as const,
      value: key,
      weight,
      signed: false,
    })),
    ...(authority.account_auths ?? []).map(([account, weight]) => ({
      id: `account:${account}`,
      kind: "account" as const,
      value: account,
      weight,
      signed: false,
    })),
  ];

  const unrecognized: MultisigSignature[] = [];
  const recoveredKeys = new Set(signatures.map((item) => item.publicKey));

  for (const signature of signatures) {
    const publicKey = signature.publicKey;

    const keySlot = slots.find(
      (slot) =>
        slot.kind === "key" && samePublicKey(slot.value, publicKey),
    );
    if (keySlot) {
      if (!keySlot.signed) {
        keySlot.signed = true;
        keySlot.signer = signature.signer;
        keySlot.publicKey = publicKey;
      }
      continue;
    }

    let matched = false;
    for (const slot of slots) {
      if (slot.kind !== "account" || slot.signed) continue;
      if (signature.signer && signature.signer !== slot.value) continue;
      const account = signerAccounts[slot.value];
      const roleAuthority = account?.[role];
      if (!roleAuthority) continue;
      const keys = (roleAuthority.key_auths ?? []).map(([key]) => key);
      if (!keys.some((key) => samePublicKey(key, publicKey))) continue;
      // Require the signer account's own threshold to be met by the recovered
      // keys. Checking only membership would let one sub-key satisfy a
      // multi-signature account authority.
      if (!authoritySatisfiedByKeys(roleAuthority, recoveredKeys)) continue;
      slot.signed = true;
      slot.signer = slot.value;
      slot.publicKey = publicKey;
      matched = true;
      break;
    }

    if (!matched) unrecognized.push(signature);
  }

  const collected = slots
    .filter((slot) => slot.signed)
    .reduce((sum, slot) => sum + slot.weight, 0);
  const total = slots.reduce((sum, slot) => sum + slot.weight, 0);

  return {
    slots,
    collected,
    threshold: authority.weight_threshold,
    total,
    ready: collected >= authority.weight_threshold,
    unrecognized,
    signers: Array.from(
      new Set(
        slots
          .filter((slot) => slot.signed)
          .map((slot) => slot.signer || slot.value),
      ),
    ),
  };
}

export function sameAuthority(
  left: AccountAuthority | undefined,
  right: AccountAuthority | undefined,
): boolean {
  if (!left || !right) return false;
  if (left.weight_threshold !== right.weight_threshold) return false;

  const normalize = (pairs: [string, number][] | undefined) =>
    [...(pairs ?? [])]
      .map(([value, weight]) => `${value}:${weight}`)
      .sort()
      .join("|");

  return (
    normalize(left.key_auths) === normalize(right.key_auths) &&
    normalize(left.account_auths) === normalize(right.account_auths)
  );
}

// ---------------------------------------------------------------------------
// Request package
// ---------------------------------------------------------------------------

function isPlainObject(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeSignatures(value: unknown): MultisigSignature[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new Error("The request's signature list is malformed.");
  }

  const signatures: MultisigSignature[] = [];
  for (const item of value) {
    let signature = "";
    let signer: string | undefined;
    let publicKey = "";

    if (typeof item === "string") {
      signature = item.trim();
    } else if (isPlainObject(item)) {
      signature = String(item.signature ?? "").trim();
      signer =
        typeof item.signer === "string" && item.signer
          ? item.signer.toLowerCase()
          : undefined;
      publicKey = typeof item.publicKey === "string" ? item.publicKey : "";
    } else {
      throw new Error("The request's signature list contains an invalid entry.");
    }

    if (!/^[0-9a-fA-F]{130}$/.test(signature)) {
      throw new Error("The request contains a malformed signature.");
    }

    signatures.push({
      signature: signature.toLowerCase(),
      publicKey,
      signer,
      addedAt:
        isPlainObject(item) && typeof item.addedAt === "string"
          ? item.addedAt
          : undefined,
    });
  }

  return signatures;
}

function normalizeTransaction(value: unknown): MultisigTransaction {
  if (!isPlainObject(value)) {
    throw new Error("The request is missing its transaction.");
  }

  const refBlockNum = Number(value.ref_block_num);
  const refBlockPrefix = Number(value.ref_block_prefix);
  if (
    !Number.isInteger(refBlockNum) ||
    refBlockNum < 0 ||
    refBlockNum > 0xffff
  ) {
    throw new Error("The request has an invalid reference block number.");
  }
  if (
    !Number.isInteger(refBlockPrefix) ||
    refBlockPrefix < 0 ||
    refBlockPrefix > 0xffffffff
  ) {
    throw new Error("The request has an invalid reference block prefix.");
  }

  const expiration = String(value.expiration ?? "");
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(expiration)) {
    throw new Error("The request has an invalid expiration timestamp.");
  }

  const validation = validateCustomOperations(
    JSON.stringify(value.operations ?? null),
  );
  if (!validation.ok) {
    throw new Error(
      `The request contains invalid operations: ${validation.errors[0]}`,
    );
  }

  return {
    ref_block_num: refBlockNum,
    ref_block_prefix: refBlockPrefix,
    expiration,
    operations: validation.ops,
    extensions: Array.isArray(value.extensions) ? value.extensions : [],
  };
}

export function parseMultisigPackage(raw: string): MultisigPackage {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("This is not a valid multisig request (invalid JSON).");
  }

  if (!isPlainObject(parsed) || parsed.app !== MULTISIG_APP) {
    throw new Error("This is not a SteemVault multisig request.");
  }
  if (Number(parsed.version) !== MULTISIG_VERSION) {
    throw new Error("This multisig request uses an unsupported version.");
  }

  const account = String(parsed.account ?? "").trim().toLowerCase();
  if (!isValidAccountName(account)) {
    throw new Error("The request has an invalid account name.");
  }

  const authority = String(parsed.authority ?? "") as MultisigRole;
  if (!MULTISIG_ROLES.includes(authority)) {
    throw new Error("The request has an invalid authority level.");
  }

  const threshold = Number(parsed.threshold);
  if (!Number.isInteger(threshold) || threshold < 1) {
    throw new Error("The request has an invalid authority threshold.");
  }

  return {
    app: MULTISIG_APP,
    version: MULTISIG_VERSION,
    account,
    authority,
    threshold,
    transaction: normalizeTransaction(parsed.transaction),
    signatures: normalizeSignatures(parsed.signatures),
    note:
      typeof parsed.note === "string"
        ? parsed.note.slice(0, 500)
        : undefined,
    createdAt:
      typeof parsed.createdAt === "string"
        ? parsed.createdAt
        : new Date().toISOString(),
  };
}

/** Accept a package, a signature array, or a single raw signature. */
export function parseSignatureInput(raw: string): {
  package: MultisigPackage | null;
  signatures: MultisigSignature[];
} {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("Paste a request package or a signature.");

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    if (/^[0-9a-fA-F]{130}$/.test(trimmed)) {
      return {
        package: null,
        signatures: [{ signature: trimmed.toLowerCase(), publicKey: "" }],
      };
    }
    throw new Error("Paste a valid multisig package or a 130-character signature.");
  }

  if (isPlainObject(parsed) && parsed.app === MULTISIG_APP) {
    const pkg = parseMultisigPackage(trimmed);
    return { package: pkg, signatures: pkg.signatures };
  }

  if (typeof parsed === "string" && /^[0-9a-fA-F]{130}$/.test(parsed)) {
    return {
      package: null,
      signatures: [{ signature: parsed.toLowerCase(), publicKey: "" }],
    };
  }

  if (Array.isArray(parsed)) {
    return { package: null, signatures: normalizeSignatures(parsed) };
  }

  if (isPlainObject(parsed) && typeof parsed.signature === "string") {
    return { package: null, signatures: normalizeSignatures([parsed]) };
  }

  throw new Error("This JSON is not a multisig request or a signature list.");
}

export function buildMultisigPackage(args: {
  account: string;
  authority: MultisigRole;
  threshold: number;
  transaction: MultisigTransaction;
  signatures: MultisigSignature[];
  note?: string;
}): MultisigPackage {
  return {
    app: MULTISIG_APP,
    version: MULTISIG_VERSION,
    account: args.account,
    authority: args.authority,
    threshold: args.threshold,
    transaction: args.transaction,
    signatures: args.signatures.map((item) => ({
      signature: item.signature,
      publicKey: item.publicKey,
      signer: item.signer,
      addedAt: item.addedAt,
    })),
    note: args.note?.slice(0, 500),
    createdAt: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Expiration helpers
// ---------------------------------------------------------------------------

export function expirationTime(transaction: MultisigTransaction): number {
  return Date.parse(`${transaction.expiration}Z`);
}

export function remainingMs(
  transaction: MultisigTransaction,
  now = Date.now(),
): number {
  const expires = expirationTime(transaction);
  return Number.isFinite(expires) ? expires - now : 0;
}

export function formatRemaining(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "Expired";
  const totalSeconds = Math.floor(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes >= 60) {
    const hours = Math.floor(minutes / 60);
    return `${hours}h ${minutes % 60}m`;
  }
  return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
}

/** Shorten a public key for dense UI rows. */
export function shortenKey(key: string): string {
  if (key.length <= 16) return key;
  return `${key.slice(0, 7)}…${key.slice(-5)}`;
}
