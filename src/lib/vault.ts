import { invoke } from "@tauri-apps/api/core";
import { KeyRole, OperationTuple } from "../types";

/**
 * Encrypted vault storage.
 *
 * The Rust backend owns every cryptographic operation and holds the decrypted
 * account keys while the vault is unlocked. This module only moves ciphertext
 * between storage and the backend, and asks Rust for public keys, signatures
 * and memo operations. It never receives a private key.
 */

export const VAULT_META_KEY = "steem_vault_meta_v2";
export const VAULT_DATA_KEY = "steem_vault_data_v2";
export const VAULT_BLOB_KEY = "steem_vault_blob_v4";
export const VAULT_VERSION = 4;
/** Pre-envelope format, still accepted and migrated by Rust on unlock. */
export const VAULT_VERSION_LEGACY = 3;

const MIN_ARGON2_MEMORY_KIB = 19_456;
const MAX_ARGON2_MEMORY_KIB = 262_144;
const MAX_ARGON2_ITERATIONS = 4;
const MAX_ARGON2_PARALLELISM = 4;

/** Legacy secrets from pre-v3 builds. Removed on every startup. */
const LEGACY_SECRET_KEYS = [
  "steem_vault_lock_hash",
  "steem_vault_accounts_encrypted",
  "steem_active_wif",
  "steem_memo_wif",
  "steem_posting_wif",
  "steem_owner_wif",
] as const;

export interface HardwareFactor {
  label: string;
  credentialId: string;
  salt: string;
  enrolledAt: string;
}

export interface RecoveryFactor {
  salt: string;
  wrappedKey: string;
  createdAt: string;
}

/** Windows Hello or Android biometrics. Device-bound, so it cannot travel. */
export interface PlatformFactor {
  kind: "windows-hello" | "android-biometric" | string;
  label: string;
  /** Android only: the device secret sealed by the Keystore key. */
  sealedSecret?: string | null;
  check: string;
  createdAt: string;
}

export interface VaultMeta {
  version: number;
  kdf: "argon2id";
  /** Base64 encoded random salt. */
  salt: string;
  /** Argon2 memory cost in KiB. */
  memoryKib: number;
  /** Argon2 time cost (passes). */
  iterations: number;
  /** Argon2 parallelism / lanes. */
  parallelism: number;
  /** Base64 encrypted known plaintext, used to authenticate the password. */
  verifier?: string;
  /** v4: base64 data key wrapped by the active factor. */
  wrappedKey?: string;
  /** v4: which secret protects `wrappedKey`. */
  factor?: "password" | "hardware" | "platform";
  hardware?: HardwareFactor | null;
  platform?: PlatformFactor | null;
  recovery?: RecoveryFactor | null;
  createdAt: string;
}

export interface SecurityStatus {
  /** A USB FIDO2 security key is usable on this platform. */
  platformSupported: boolean;
  factor: "password" | "hardware" | "platform";
  hardware: HardwareFactor | null;
  hasRecovery: boolean;
  /** Windows Hello / Android biometrics are usable on this device. */
  deviceUnlockSupported: boolean;
  deviceUnlockLabel: string;
  deviceUnlock: PlatformFactor | null;
}

export interface HardwareEnableResult {
  meta: VaultMeta;
  encryptedData: string;
  recoveryCode: string;
  label: string;
}

export interface RecoveryCodeResult {
  meta: VaultMeta;
  encryptedData: string;
  recoveryCode: string;
}

export interface LockoutState {
  failures: number;
  maxAttempts: number;
  lockedUntil: number;
  remainingMs: number;
}

/** What the backend reveals about an unlocked account. Never a private key. */
export interface AccountSummary {
  username: string;
  owner: boolean;
  active: boolean;
  posting: boolean;
  memo: boolean;
}

/** Metadata and ciphertext committed together in one storage write. */
interface VaultBlob {
  meta: VaultMeta;
  data: string;
}

interface RustVaultInitResult {
  meta: VaultMeta;
  encryptedData: string;
}

interface RustVaultUnlockResult extends RustVaultInitResult {
  accounts: AccountSummary[];
}

interface RustVaultImportResult {
  meta: VaultMeta;
  encryptedData: string;
  username: string;
}

export interface KeychainImportResult {
  meta: VaultMeta;
  encryptedData: string;
  accounts: { username: string; roles: string[] }[];
  skipped: string[];
}

/** Keys pasted into the native prompt, matched to on-chain authorities. */
export interface PastedKeyImport {
  username: string;
  roles: string[];
  skipped: string[];
}

export interface VaultBackupPayload {
  format: "steem-vault-encrypted-backup";
  version?: number;
  exportedAt?: string;
  meta: VaultMeta;
  data: string;
}

function errorMessage(err: unknown): string {
  if (typeof err === "string") return err;
  if (err instanceof Error) return err.message;
  if (err && typeof err === "object" && "message" in err) {
    return String((err as { message: unknown }).message);
  }
  return "Vault operation failed.";
}

function purgeLegacySecrets(): void {
  try {
    for (const key of LEGACY_SECRET_KEYS) localStorage.removeItem(key);
  } catch {
    // Storage may be unavailable; there is nothing else to clean up.
  }
}

/** Read and validate the atomic vault blob, if one has been committed. */
function readBlob(): VaultBlob | null {
  try {
    const raw = localStorage.getItem(VAULT_BLOB_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<VaultBlob>;
    if (!parsed?.meta || typeof parsed.data !== "string") return null;
    return { meta: normalizeMeta(parsed.meta), data: parsed.data };
  } catch {
    return null;
  }
}

/**
 * Commit metadata and ciphertext in a single localStorage write.
 *
 * Splitting them across two keys lets a crash or quota failure leave a
 * mismatched pair that cannot be unlocked. The blob is the source of truth;
 * the legacy keys are removed once it is committed.
 */
function writeBlob(meta: VaultMeta, data: string): void {
  localStorage.setItem(VAULT_BLOB_KEY, JSON.stringify({ meta, data }));
  try {
    localStorage.removeItem(VAULT_META_KEY);
    localStorage.removeItem(VAULT_DATA_KEY);
  } catch {
    // The blob is already committed; stale legacy keys are harmless.
  }
}

/** Legacy split metadata, kept only so existing vaults can be migrated. */
function readLegacyMetaRaw(): unknown | null {
  try {
    const raw = localStorage.getItem(VAULT_META_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function readMetaRaw(): unknown | null {
  const blob = readBlob();
  if (blob) return blob.meta;
  return readLegacyMetaRaw();
}

/** Validate base64 without decoding it into memory. */
function base64ByteLength(value: string): number {
  const normalized = value.replace(/\s+/g, "");
  if (
    !normalized ||
    normalized.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(normalized)
  ) {
    throw new Error("The vault contains invalid base64 data.");
  }
  const padding = normalized.endsWith("==") ? 2 : normalized.endsWith("=") ? 1 : 0;
  return (normalized.length / 4) * 3 - padding;
}

/**
 * Validate vault metadata and normalise it. This mirrors the bounds enforced
 * by the Rust backend so a tampered or imported blob is rejected before any
 * key-derivation work is requested.
 */
function normalizeMeta(meta: Partial<VaultMeta>): VaultMeta {
  if (meta.version !== VAULT_VERSION && meta.version !== VAULT_VERSION_LEGACY) {
    throw new Error("This vault uses an unsupported version.");
  }
  if (meta.kdf !== "argon2id") {
    throw new Error("Only Argon2id vaults are supported.");
  }
  if (typeof meta.salt !== "string" || typeof meta.verifier !== "string") {
    throw new Error("The vault metadata is malformed.");
  }

  const memoryKib = Number(meta.memoryKib);
  const iterations = Number(meta.iterations);
  const parallelism = Number(meta.parallelism);
  if (
    !Number.isInteger(memoryKib) ||
    memoryKib < MIN_ARGON2_MEMORY_KIB ||
    memoryKib > MAX_ARGON2_MEMORY_KIB
  ) {
    throw new Error("The vault has unsafe Argon2 memory parameters.");
  }
  if (!Number.isInteger(iterations) || iterations < 1 || iterations > MAX_ARGON2_ITERATIONS) {
    throw new Error("The vault has unsafe Argon2 time parameters.");
  }
  if (
    !Number.isInteger(parallelism) ||
    parallelism < 1 ||
    parallelism > MAX_ARGON2_PARALLELISM
  ) {
    throw new Error("The vault has unsafe Argon2 parallelism parameters.");
  }

  const saltBytes = base64ByteLength(meta.salt);
  if (saltBytes < 16 || saltBytes > 64) {
    throw new Error("The vault metadata has an unsafe salt length.");
  }
  const verifierBytes = base64ByteLength(meta.verifier);
  if (verifierBytes < 29 || verifierBytes > 192) {
    throw new Error("The vault verifier is malformed or truncated.");
  }

  let wrappedKey: string | undefined;
  let factor: "password" | "hardware" | "platform" | undefined;
  let hardware: HardwareFactor | null = null;
  let platform: PlatformFactor | null = null;
  let recovery: RecoveryFactor | null = null;

  if (meta.version === VAULT_VERSION) {
    if (typeof meta.wrappedKey !== "string") {
      throw new Error("The vault is missing its wrapped data key.");
    }
    const wrappedBytes = base64ByteLength(meta.wrappedKey);
    if (wrappedBytes < 60 || wrappedBytes > 96) {
      throw new Error("The vault's wrapped data key is malformed.");
    }
    if (
      meta.factor !== "password" &&
      meta.factor !== "hardware" &&
      meta.factor !== "platform"
    ) {
      throw new Error("The vault has an unknown protection factor.");
    }
    wrappedKey = meta.wrappedKey;
    factor = meta.factor;

    if (meta.hardware) {
      const candidate = meta.hardware as Partial<HardwareFactor>;
      if (
        typeof candidate.label !== "string" ||
        typeof candidate.credentialId !== "string" ||
        typeof candidate.salt !== "string"
      ) {
        throw new Error("The enrolled security key record is malformed.");
      }
      const credentialBytes = base64ByteLength(candidate.credentialId);
      const hardwareSaltBytes = base64ByteLength(candidate.salt);
      if (credentialBytes < 1 || credentialBytes > 1_024 || hardwareSaltBytes !== 32) {
        throw new Error("The enrolled security key record is malformed.");
      }
      hardware = {
        label: candidate.label,
        credentialId: candidate.credentialId,
        salt: candidate.salt,
        enrolledAt:
          typeof candidate.enrolledAt === "string" ? candidate.enrolledAt : "",
      };
    }
    if (factor === "hardware" && !hardware) {
      throw new Error("This vault requires a security key but has no enrolled key.");
    }

    if (meta.platform) {
      const candidate = meta.platform as Partial<PlatformFactor>;
      if (
        typeof candidate.kind !== "string" ||
        typeof candidate.check !== "string"
      ) {
        throw new Error("The device-unlock record is malformed.");
      }
      if (base64ByteLength(candidate.check) !== 32) {
        throw new Error("The device-unlock record is malformed.");
      }
      if (candidate.sealedSecret != null) {
        if (typeof candidate.sealedSecret !== "string") {
          throw new Error("The sealed device secret is malformed.");
        }
        const sealedBytes = base64ByteLength(candidate.sealedSecret);
        if (sealedBytes < 60 || sealedBytes > 128) {
          throw new Error("The sealed device secret is malformed.");
        }
      }
      platform = {
        kind: candidate.kind,
        label: typeof candidate.label === "string" ? candidate.label : "",
        sealedSecret:
          typeof candidate.sealedSecret === "string"
            ? candidate.sealedSecret
            : null,
        check: candidate.check,
        createdAt:
          typeof candidate.createdAt === "string" ? candidate.createdAt : "",
      };
    }
    if (factor === "platform" && !platform) {
      throw new Error("This vault requires device unlock but has no enrolled device.");
    }
    if (factor === "platform" && platform?.kind === "android-biometric" && !platform.sealedSecret) {
      throw new Error("This vault is missing its sealed device secret.");
    }

    if (meta.recovery) {
      const candidate = meta.recovery as Partial<RecoveryFactor>;
      if (
        typeof candidate.salt !== "string" ||
        typeof candidate.wrappedKey !== "string"
      ) {
        throw new Error("The vault recovery record is malformed.");
      }
      const recoverySaltBytes = base64ByteLength(candidate.salt);
      const recoveryWrappedBytes = base64ByteLength(candidate.wrappedKey);
      if (
        recoverySaltBytes !== 32 ||
        recoveryWrappedBytes < 60 ||
        recoveryWrappedBytes > 96
      ) {
        throw new Error("The vault recovery record is malformed.");
      }
      recovery = {
        salt: candidate.salt,
        wrappedKey: candidate.wrappedKey,
        createdAt:
          typeof candidate.createdAt === "string" ? candidate.createdAt : "",
      };
    }
  }

  return {
    version: meta.version,
    kdf: "argon2id",
    salt: meta.salt,
    memoryKib,
    iterations,
    parallelism,
    verifier: meta.verifier,
    wrappedKey,
    factor,
    hardware,
    platform,
    recovery,
    createdAt:
      typeof meta.createdAt === "string" && meta.createdAt
        ? meta.createdAt
        : new Date().toISOString(),
  };
}

function readMeta(): VaultMeta | null {
  const parsed = readMetaRaw() as Partial<VaultMeta> | null;
  if (!parsed) return null;
  try {
    return normalizeMeta(parsed);
  } catch {
    return null;
  }
}

/**
 * Validate an exported backup before it is written to storage. The payload is
 * still encrypted, so this cannot verify the password; it only proves the file
 * is structurally sound and that KDF parameters are within safe bounds.
 */
export function parseVaultBackup(raw: string): VaultBackupPayload {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("This file is not a valid Steem Vault backup (invalid JSON).");
  }

  const payload = parsed as Partial<VaultBackupPayload> | null;
  if (!payload || payload.format !== "steem-vault-encrypted-backup") {
    throw new Error("This file is not a Steem Vault encrypted backup.");
  }
  if (typeof payload.data !== "string" || !payload.data) {
    throw new Error("The backup is missing its encrypted vault payload.");
  }
  if (base64ByteLength(payload.data) < 29) {
    throw new Error("The backup payload is malformed or truncated.");
  }
  if (!payload.meta || typeof payload.meta !== "object") {
    throw new Error("The backup is missing its vault metadata.");
  }

  return {
    format: "steem-vault-encrypted-backup",
    version: payload.version,
    exportedAt: payload.exportedAt,
    data: payload.data,
    meta: normalizeMeta(payload.meta),
  };
}

function normalizeAccountName(name: string): string {
  return name.trim().toLowerCase();
}

/**
 * In-memory vault session.
 *
 * The backend holds the decrypted account WIFs. This object only keeps the
 * account summaries it is allowed to see and the encrypted blob metadata.
 */
class SecureVault {
  private summaries: AccountSummary[] = [];
  private meta: VaultMeta | null = null;
  private unlocked = false;
  private pendingLock: Promise<void> = Promise.resolve();

  constructor() {
    purgeLegacySecrets();
    this.meta = readMeta();
  }

  isInitialized(): boolean {
    return Boolean(this.meta || readMetaRaw());
  }

  isUnlocked(): boolean {
    return this.unlocked;
  }

  getInfo(): {
    initialized: boolean;
    unlocked: boolean;
    accountCount: number;
    createdAt?: string;
    kdf?: VaultMeta["kdf"];
    memoryKib?: number;
    iterations?: number;
    parallelism?: number;
    factor?: VaultMeta["factor"];
    hardwareLabel?: string;
    hasRecovery?: boolean;
    version?: number;
  } {
    const meta = this.meta ?? readMeta();
    return {
      initialized: this.isInitialized(),
      unlocked: this.isUnlocked(),
      accountCount: this.summaries.length,
      createdAt: meta?.createdAt,
      kdf: meta?.kdf,
      memoryKib: meta?.memoryKib,
      iterations: meta?.iterations,
      parallelism: meta?.parallelism,
      factor: meta?.factor,
      hardwareLabel: meta?.hardware?.label,
      hasRecovery: Boolean(meta?.recovery),
      version: meta?.version,
    };
  }

  private applyCreated(created: RustVaultInitResult, summaries: AccountSummary[]): void {
    // Rust does not depend on a date library, so the display timestamp is
    // filled in here when it is absent. It has no security meaning.
    const meta: VaultMeta = {
      ...created.meta,
      createdAt:
        created.meta.createdAt ||
        this.meta?.createdAt ||
        new Date().toISOString(),
    };
    this.meta = meta;
    this.summaries = summaries;
    this.unlocked = true;
    writeBlob(meta, created.encryptedData);
  }

  private clearSession(): void {
    this.summaries = [];
    this.unlocked = false;
    this.meta = readMeta();
  }

  /** Create a brand new Argon2id vault through the native password window. */
  async setupWithPrompt(): Promise<void> {
    if (this.isInitialized()) {
      throw new Error("This wallet already has a master password.");
    }

    await this.pendingLock;
    this.summaries = [];
    const created = await invoke<RustVaultInitResult>("vault_init_native", {
      data: JSON.stringify({
        version: VAULT_VERSION,
        accounts: {},
        updatedAt: new Date().toISOString(),
      }),
    });
    this.applyCreated(created, []);
  }

  private applyUnlocked(result: RustVaultUnlockResult): string[] {
    this.meta = result.meta;
    this.summaries = result.accounts;
    this.unlocked = true;
    // Rust may have upgraded a v3 vault to the v4 envelope format during this
    // call; persist the returned metadata and ciphertext together.
    writeBlob(result.meta, result.encryptedData);
    return result.accounts.map((summary) => summary.username);
  }

  /** Unlock through the isolated native password window. */
  async unlockWithPrompt(): Promise<string[]> {
    this.clearSession();
    await this.pendingLock;
    try {
      const result = await invoke<RustVaultUnlockResult>("vault_unlock_native");
      return this.applyUnlocked(result);
    } catch (err) {
      throw new Error(errorMessage(err));
    }
  }

  /**
   * Unlock with the master password plus a one-time recovery code when the
   * enrolled security key is lost. The password is still entered natively.
   */
  async unlockWithRecovery(recoveryCode: string): Promise<string[]> {
    if (!recoveryCode.trim()) {
      throw new Error("Enter your recovery code.");
    }
    this.clearSession();
    await this.pendingLock;
    try {
      const result = await invoke<RustVaultUnlockResult>(
        "vault_unlock_recovery_native",
        { recoveryCode },
      );
      return this.applyUnlocked(result);
    } catch (err) {
      throw new Error(errorMessage(err));
    }
  }

  private async listAccounts(): Promise<AccountSummary[]> {
    if (!this.isUnlocked()) {
      throw new Error("Vault is locked. Please unlock it again.");
    }
    return invoke<AccountSummary[]>("vault_list_accounts");
  }

  /**
   * Import an account from a JSON key file. Rust opens the file dialog, reads
   * and validates the keys, and returns only the username. The WIFs never
   * enter the main webview.
   */
  async importAccountFile(nodeUrl: string): Promise<string> {
    if (!this.isUnlocked()) {
      throw new Error("Wallet is locked. Please unlock it again.");
    }
    const result = await invoke<RustVaultImportResult>(
      "vault_import_account_file",
      { nodeUrl },
    );
    this.meta = result.meta;
    writeBlob(result.meta, result.encryptedData);
    this.summaries = await this.listAccounts();
    return result.username;
  }

  /**
   * Import one or more accounts from a SteemKeychain `.kc` export. Rust opens
   * the file, decrypts it with the SteemKeychain password, validates each WIF
   * against the on-chain authority, and encrypts the matching keys.
   */
  async importKeychainFile(
    nodeUrl: string,
    keychainPassword: string,
  ): Promise<KeychainImportResult> {
    if (!this.isUnlocked()) {
      throw new Error("Wallet is locked. Please unlock it again.");
    }
    const result = await invoke<KeychainImportResult>(
      "vault_import_keychain_file",
      { nodeUrl, keychainPassword },
    );
    this.applyCreated(result, await this.listAccounts());
    return result;
  }

  /**
   * Save private keys pasted into the native prompt. Rust matches each WIF to
   * the account's posting, active, owner or memo authority, so the wallet
   * webview only learns which roles were stored.
   */
  async importPastedKeys(nodeUrl: string, account?: string): Promise<PastedKeyImport> {
    if (!this.isUnlocked()) {
      throw new Error("Wallet is locked. Please unlock it again.");
    }
    const result = await invoke<
      RustVaultImportResult & { roles: string[]; skipped: string[] }
    >("vault_import_pasted_keys", { nodeUrl, account: account || null });
    this.applyCreated(result, await this.listAccounts());
    return {
      username: result.username,
      roles: result.roles,
      skipped: result.skipped,
    };
  }

  async removeAccount(username: string): Promise<void> {
    if (!this.isUnlocked()) {
      throw new Error("Wallet is locked. Please unlock it again.");
    }

    const created = await invoke<RustVaultInitResult>("vault_remove_account", {
      username: normalizeAccountName(username),
    });
    const meta: VaultMeta = {
      ...created.meta,
      createdAt:
        created.meta.createdAt ||
        this.meta?.createdAt ||
        new Date().toISOString(),
    };
    this.meta = meta;
    writeBlob(meta, created.encryptedData);
    this.summaries = await this.listAccounts();
  }

  lock(): void {
    // Drop the backend session, which zeroizes the decrypted accounts and key.
    this.clearSession();
    this.pendingLock = this.pendingLock
      .then(() => this.lockBackend())
      .catch(() => undefined);
  }

  async wipe(): Promise<void> {
    // Rust owns the device identity; a cancelled native reset must leave the
    // encrypted vault untouched.
    await invoke("vault_reset");
    this.lock();
    try {
      localStorage.removeItem(VAULT_BLOB_KEY);
      localStorage.removeItem(VAULT_META_KEY);
      localStorage.removeItem(VAULT_DATA_KEY);
    } catch {
      // Ignore storage errors during a destructive wipe.
    }
    purgeLegacySecrets();
    this.meta = null;
  }

  private async lockBackend(): Promise<void> {
    try {
      await invoke("vault_lock");
    } catch {
      // The Rust session may already be gone; locking is best-effort.
    }
  }

  /**
   * Replace the on-device vault with an encrypted backup.
   *
   * Rust opens the native password window, verifies the backup password and
   * shows a warning before anything is written. The caller must unlock again
   * with the backup's master password.
   */
  async restoreBackup(raw: string, recoveryCode?: string): Promise<void> {
    const payload = parseVaultBackup(raw);

    try {
      await invoke<AccountSummary[]>("vault_restore_backup_native", {
        backup: raw,
        recoveryCode: recoveryCode?.trim() || null,
      });
    } catch (err) {
      throw new Error(
        errorMessage(err) ||
          "The backup could not be opened. Check the master password, the recovery code if it uses one, and the file.",
      );
    }

    // Drop any live session first so the old key cannot seal new data.
    this.lock();
    await this.pendingLock;

    writeBlob(payload.meta, payload.data);
    purgeLegacySecrets();

    this.meta = payload.meta;
    this.summaries = [];
    this.unlocked = false;
  }

  getAccountNames(): string[] {
    return this.summaries.map((summary) => summary.username).sort();
  }

  getKeyStatus(username: string): Record<KeyRole, boolean> {
    const summary = this.summaries.find(
      (item) => item.username === normalizeAccountName(username),
    );
    return {
      owner: Boolean(summary?.owner),
      active: Boolean(summary?.active),
      posting: Boolean(summary?.posting),
      memo: Boolean(summary?.memo),
    };
  }

  hasKey(username: string, role: KeyRole): boolean {
    return this.getKeyStatus(username)[role];
  }

  hasAnySigningKey(username: string): boolean {
    const status = this.getKeyStatus(username);
    return status.owner || status.active || status.posting;
  }

  /** Ask Rust for the STM public key of a loaded role. */
  async publicKey(username: string, role: KeyRole): Promise<string | null> {
    if (!this.isUnlocked()) return null;
    return invoke<string | null>("vault_public_key", {
      username: normalizeAccountName(username),
      role,
    });
  }

  /** Add a signature to an existing multisig transaction in Rust. */
  async signTransaction(
    transaction: unknown,
    username: string,
    role: KeyRole,
    nodeUrl: string,
  ): Promise<string> {
    if (!this.isUnlocked()) {
      throw new Error("Vault is locked. Please unlock it again.");
    }
    return invoke<string>("steem_sign_transaction", {
      nodeUrl,
      transaction,
      username: normalizeAccountName(username),
      role,
    });
  }

  /**
   * Build, sign and optionally broadcast a transaction in Rust.
   *
   * The webview supplies only the node URL, the operation list and the role.
   * The key stays in the Rust session.
   */
  async buildSignBroadcast(
    nodeUrl: string,
    username: string,
    role: KeyRole,
    operations: OperationTuple[],
    expirationMinutes = 1,
    broadcast = true,
  ): Promise<any> {
    if (!this.isUnlocked()) {
      throw new Error("Vault is locked. Please unlock it again.");
    }
    return invoke<any>("steem_build_sign_broadcast", {
      nodeUrl,
      username: normalizeAccountName(username),
      role,
      operations,
      expirationMinutes,
      broadcast,
    });
  }

  /** Encrypt a memo with the account's memo key. */
  async encryptMemo(
    username: string,
    recipient: string,
    memo: string,
  ): Promise<string> {
    if (!this.isUnlocked()) {
      throw new Error("Vault is locked. Please unlock it again.");
    }
    return invoke<string>("vault_encrypt_memo", {
      username: normalizeAccountName(username),
      recipient,
      memo,
    });
  }

  /**
   * Verify a password without unlocking or retaining it. Returns false for a
   * wrong password; throws when Rust has rate-limited further attempts.
   */
  /**
   * Re-authenticate through the isolated native prompt. Returns only after
   * Rust confirms the password; the webview never sees what was typed.
   */
  async verifyMasterPassword(): Promise<void> {
    try {
      await invoke("vault_verify_native");
    } catch (err) {
      throw new Error(errorMessage(err));
    }
  }

  /** Re-encrypt the vault under a new master password via the native window. */
  async changePasswordWithPrompt(): Promise<void> {
    if (!this.isUnlocked()) {
      throw new Error("Wallet is locked. Please unlock it again.");
    }

    const created = await invoke<RustVaultInitResult>(
      "vault_change_password_native",
    );
    this.applyCreated(created, this.summaries);
  }

  /** Protection factor, enrolled key and recovery-code state. */
  async securityStatus(): Promise<SecurityStatus> {
    return invoke<SecurityStatus>("vault_security_status");
  }

  /**
   * Enrol a USB security key. The master password is entered natively and the
   * key must be touched. Returns the new metadata plus a one-time recovery
   * code that the UI shows exactly once.
   */
  async enableHardwareKey(): Promise<HardwareEnableResult> {
    if (!this.isUnlocked()) {
      throw new Error("Wallet is locked. Please unlock it again.");
    }
    const result = await invoke<HardwareEnableResult>("hardware_enable_native");
    this.meta = result.meta;
    writeBlob(result.meta, result.encryptedData);
    return result;
  }

  /** Replace the enrolled key with the currently connected one. */
  async rotateHardwareKey(): Promise<HardwareEnableResult> {
    if (!this.isUnlocked()) {
      throw new Error("Wallet is locked. Please unlock it again.");
    }
    const result = await invoke<HardwareEnableResult>("hardware_rotate_native");
    this.meta = result.meta;
    writeBlob(result.meta, result.encryptedData);
    return result;
  }

  /** Stop requiring the security key. The password-only vault is kept. */
  async disableHardwareKey(): Promise<void> {
    if (!this.isUnlocked()) {
      throw new Error("Wallet is locked. Please unlock it again.");
    }
    const result = await invoke<RustVaultInitResult>("hardware_disable_native");
    this.applyCreated(result, this.summaries);
  }

  /** Generate a replacement recovery code. The previous code stops working. */
  async regenerateRecoveryCode(): Promise<RecoveryCodeResult> {
    if (!this.isUnlocked()) {
      throw new Error("Wallet is locked. Please unlock it again.");
    }
    const result = await invoke<RecoveryCodeResult>(
      "recovery_regenerate_native",
    );
    this.meta = result.meta;
    writeBlob(result.meta, result.encryptedData);
    return result;
  }

  /**
   * Set up Windows Hello or Android biometrics as a second factor. The master
   * password is entered natively and the device asks for confirmation. A
   * recovery code is always created, because the device factor cannot move to
   * another device.
   */
  async enableDeviceUnlock(): Promise<HardwareEnableResult> {
    if (!this.isUnlocked()) {
      throw new Error("Wallet is locked. Please unlock it again.");
    }
    const result = await invoke<HardwareEnableResult>("platform_enable_native");
    this.meta = result.meta;
    writeBlob(result.meta, result.encryptedData);
    return result;
  }

  /** Replace the device key, for example after re-enrolling biometrics. */
  async rotateDeviceUnlock(): Promise<HardwareEnableResult> {
    if (!this.isUnlocked()) {
      throw new Error("Wallet is locked. Please unlock it again.");
    }
    const result = await invoke<HardwareEnableResult>("platform_rotate_native");
    this.meta = result.meta;
    writeBlob(result.meta, result.encryptedData);
    return result;
  }

  /** Stop requiring the device factor. The password-only vault is kept. */
  async disableDeviceUnlock(): Promise<void> {
    if (!this.isUnlocked()) {
      throw new Error("Wallet is locked. Please unlock it again.");
    }
    const result = await invoke<RustVaultInitResult>("platform_disable_native");
    this.applyCreated(result, this.summaries);
  }

  /** Current brute-force lockout state, owned by Rust. */
  async getLockoutState(): Promise<LockoutState> {
    return invoke<LockoutState>("vault_lockout_state");
  }

  /** Encrypted payload for an offline backup, or null when none exists. */
  getEncryptedBackup(): { meta: VaultMeta; data: string } | null {
    const blob = readBlob();
    const meta = blob?.meta ?? this.meta ?? readMeta();
    if (!meta) return null;
    const data = blob?.data ?? localStorage.getItem(VAULT_DATA_KEY);
    return data ? { meta, data } : null;
  }
}

export const vault = new SecureVault();
