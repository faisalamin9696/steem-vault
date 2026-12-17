// Steem Vault Tauri backend.
//
// Security model
// --------------
// * Vault key derivation, AES-256-GCM sealing and password verification happen
//   in this process. The derived vault key and account WIFs never leave Rust:
//   every signature, broadcast and memo encryption runs here after a native
//   confirmation.
// * The master password is used only to derive an Argon2id key (memory-hard,
//   256 MiB / 4 passes / 4 lanes) and is then zeroized.
// * The master password is entered in an isolated native window, never in the
//   main wallet webview. There is deliberately no OS-keychain fast unlock:
//   reading a stored key without an OS user-presence check would let anyone
//   with access to an unlocked OS session open the vault.
// * Vault payloads and password verifiers are sealed with AES-256-GCM.
// * The derived key lives inside a zeroizing session and is dropped on lock.
// * Failed password attempts are rate-limited here, not in JavaScript, and the
//   ladder is persisted across restarts.
// * Metadata and input sizes are validated so a tampered vault cannot force an
//   attacker-controlled KDF cost or an unbounded allocation.
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{mpsc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use argon2::{Algorithm, Argon2, Params, Version};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use hkdf::Hkdf;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use tauri::{AppHandle, Manager};
#[cfg(any(target_os = "windows", target_os = "macos", target_os = "linux"))]
use tauri::{WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_fs::{FsExt, OpenOptions as FsOpenOptions};
use zeroize::{Zeroize, Zeroizing};

use steem_core::{
    AccountName, Asset, AssetSymbol, Authority, ChainId, Memo, Operation, PrivateKey, PublicKey,
    Signature, Transaction,
};
use steem_rpc::RpcClient;

mod hardware;
mod os_events;
mod platform;

/// Current on-disk format: envelope encryption (v4).
const VAULT_VERSION: u32 = 4;
/// Pre-envelope format. It is still accepted and migrated on unlock.
const VAULT_VERSION_LEGACY: u32 = 3;
const KDF_ARGON2ID: &str = "argon2id";
const FACTOR_PASSWORD: &str = "password";
const FACTOR_HARDWARE: &str = "hardware";
const FACTOR_PLATFORM: &str = "platform";
const RECOVERY_CODE_BYTES: usize = 20;

// 256 MiB memory, 4 passes, 4 lanes. This is deliberately well above the
// OWASP minimum and makes GPU/ASIC offline guessing extremely expensive.
const ARGON2_MEMORY_KIB: u32 = 262_144;
const ARGON2_ITERATIONS: u32 = 4;
const ARGON2_PARALLELISM: u32 = 4;

const SALT_BYTES: usize = 32;
const KEY_BYTES: usize = 32;
const NONCE_BYTES: usize = 12;
const VERIFIER_PLAINTEXT: &[u8] = b"steem-vault-verifier-v3";
const INCORRECT_PASSWORD: &str = "Incorrect master password.";

// Input bounds. These keep a hostile caller from pinning memory or CPU.
const MIN_PASSWORD_BYTES: usize = 12;
const MAX_PASSWORD_BYTES: usize = 1_024;
const MAX_PLAINTEXT_BYTES: usize = 1_048_576;
const MAX_CIPHERTEXT_BYTES: usize = 4 * 1_048_576;

// Brute-force ladder, shared by every password-checking command.
const MAX_ATTEMPTS: u32 = 5;
const LOCKOUT_LADDER_MS: [u64; 5] = [30_000, 60_000, 300_000, 900_000, 1_800_000];
const LOCKOUT_FILE: &str = "vault-lockout.json";
const VAULT_IDENTITY_FILE: &str = "vault-identity";
const VAULT_BLOB_FILE: &str = "vault-blob.json";

// Nodes the wallet ships with. Custom nodes must be approved once in a native
// dialog and are persisted here.
const DEFAULT_NODES: [&str; 4] = [
    "https://api.steemit.com",
    "https://api.justyy.com",
    "https://steemd.steemworld.org",
    "https://api.moecki.online",
];

// The Steem testnet is a separate chain: different chain id, TESTS/TBD assets
// and throwaway accounts. It is compiled into debug builds only. A release
// build has no testnet RPC and no chain-id override, so a shipped wallet
// cannot select, reach, or sign for it.
#[cfg(debug_assertions)]
const TESTNET_NODE: &str = "https://testapi.moecki.online";
#[cfg(not(debug_assertions))]
const TESTNET_NODE: &str = "";
const TESTNET_CHAIN_ID_HEX: &str =
    "18dcf0a285365fc58b71f18b3d3fec954aa0c141c44e4e5cb4cf777b9eab274e";

fn testnet_enabled() -> bool {
    cfg!(debug_assertions)
}

fn normalize_node(node_url: &str) -> String {
    node_url.trim().trim_end_matches('/').to_string()
}

fn is_testnet_node(node_url: &str) -> bool {
    testnet_enabled() && normalize_node(node_url) == TESTNET_NODE
}

/// Public-key prefix used by the chain behind this node. Steem parses
/// `account_update` keys from base58, so the JSON sent to the node must use
/// the chain's own prefix even though the key material is identical.
fn chain_prefix(node_url: &str) -> &'static str {
    if is_testnet_node(node_url) {
        "TST"
    } else {
        "STM"
    }
}

fn is_trusted_node(node_url: &str) -> bool {
    let normalized = normalize_node(node_url);
    DEFAULT_NODES.iter().any(|node| *node == normalized)
        || (testnet_enabled() && normalized == TESTNET_NODE)
}

/// Testnet signatures use the testnet chain id. A node that reports a
/// different id (for example after a testnet reset) wins, so an updated chain
/// keeps working without a new wallet build.
fn resolve_chain_id(client: &RpcClient, node_url: &str) -> ChainId {
    if is_testnet_node(node_url) {
        client.get_chain_id().unwrap_or_else(|_| {
            ChainId::from_hex(TESTNET_CHAIN_ID_HEX).unwrap_or(ChainId::MAINNET)
        })
    } else {
        ChainId::MAINNET
    }
}

/// A security key enrolled for this vault. The HMAC output itself is never
/// stored: the key derives it again from `salt` on every unlock.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HardwareFactor {
    pub label: String,
    /// Base64 credential id created on the key.
    pub credential_id: String,
    /// Base64 32-byte hmac-secret salt.
    pub salt: String,
    pub enrolled_at: String,
}

/// A one-time recovery code that wraps the data key. It is a fallback for a
/// lost security key; the master password is still required to unlock.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryFactor {
    /// Base64 32-byte HKDF salt.
    pub salt: String,
    /// Base64 wrapped data key (nonce || ciphertext || tag).
    pub wrapped_key: String,
    pub created_at: String,
}

/// A device-bound factor: Windows Hello or Android biometrics. Unlike the
/// security key it cannot travel, so a backup made with it needs the recovery
/// code to open on another device.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlatformFactor {
    /// `windows-hello` or `android-biometric`.
    pub kind: String,
    pub label: String,
    /// Android only: the device secret sealed by the Keystore key, encoded as
    /// base64(alias length, alias, GCM nonce, ciphertext). Windows Hello
    /// re-derives the secret from the credential instead.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sealed_secret: Option<String>,
    /// Base64 keyed hash of the device secret. It distinguishes "the device
    /// factor changed" from "wrong password" without weakening either.
    pub check: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultMeta {
    pub version: u32,
    pub kdf: String,
    /// Base64 encoded random salt.
    pub salt: String,
    /// Argon2 memory cost in KiB.
    pub memory_kib: u32,
    /// Argon2 time cost (passes).
    pub iterations: u32,
    /// Argon2 parallelism / lanes.
    pub parallelism: u32,
    /// Base64 encrypted known plaintext. It authenticates the master password
    /// for both v3 and v4 vaults without revealing the data key.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verifier: Option<String>,
    /// v4: base64 data key wrapped by the active factor's key.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wrapped_key: Option<String>,
    /// v4: `password`, `hardware` or `platform`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub factor: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hardware: Option<HardwareFactor>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub platform: Option<PlatformFactor>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recovery: Option<RecoveryFactor>,
    pub created_at: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultInitResult {
    pub meta: VaultMeta,
    pub encrypted_data: String,
}

/// Unlock result. It carries the (possibly migrated) format so the webview can
/// replace its stored blob after a v3 -> v4 upgrade.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultUnlockResult {
    pub meta: VaultMeta,
    pub encrypted_data: String,
    pub accounts: Vec<AccountSummary>,
}

struct UnlockedVault {
    meta: VaultMeta,
    encrypted_data: String,
    accounts: Vec<AccountSummary>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SecurityStatus {
    /// A USB FIDO2 security key is usable on this platform.
    pub platform_supported: bool,
    pub factor: String,
    pub hardware: Option<HardwareFactor>,
    pub has_recovery: bool,
    /// Windows Hello / Android biometrics are usable on this device.
    pub device_unlock_supported: bool,
    /// Friendly name for the device factor, e.g. "Windows Hello".
    pub device_unlock_label: String,
    pub device_unlock: Option<PlatformFactor>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HardwareEnableResult {
    pub meta: VaultMeta,
    pub encrypted_data: String,
    pub recovery_code: String,
    pub label: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryCodeResult {
    pub meta: VaultMeta,
    pub encrypted_data: String,
    pub recovery_code: String,
}

/// What the webview is allowed to know about an account. It never contains a
/// private key, only which roles are loaded.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountSummary {
    pub username: String,
    pub owner: bool,
    pub active: bool,
    pub posting: bool,
    pub memo: bool,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountKeysInput {
    pub owner: Option<String>,
    pub active: Option<String>,
    pub posting: Option<String>,
    pub memo: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ImportFile {
    username: String,
    owner: Option<String>,
    active: Option<String>,
    posting: Option<String>,
    memo: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct VaultImportResult {
    meta: VaultMeta,
    encrypted_data: String,
    username: String,
}

/// Result of saving keys that were pasted into the native key prompt.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct PastedKeyImportResult {
    meta: VaultMeta,
    encrypted_data: String,
    username: String,
    roles: Vec<String>,
    skipped: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LockoutFile {
    failures: u32,
    locked_until: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LockoutState {
    pub failures: u32,
    pub max_attempts: u32,
    pub locked_until: u64,
    pub remaining_ms: u64,
}

struct VaultSession {
    key: [u8; KEY_BYTES],
    meta: VaultMeta,
    /// The decrypted vault payload. It stays in Rust so the webview never
    /// receives account WIFs; `Zeroizing` wipes it when the session drops.
    accounts: Zeroizing<String>,
}

impl Drop for VaultSession {
    fn drop(&mut self) {
        self.key.zeroize();
    }
}

static SESSION: Mutex<Option<VaultSession>> = Mutex::new(None);

struct NativePasswordAnswer {
    password: Zeroizing<String>,
    current: Option<Zeroizing<String>>,
}

struct NativePasswordRequest {
    mode: String,
    title: String,
    message: String,
    sender: mpsc::Sender<Option<(String, String)>>,
}

static NATIVE_PASSWORD: Mutex<Option<NativePasswordRequest>> = Mutex::new(None);

/// Serialises password attempts so two concurrent calls cannot both spend the
/// Argon2 work or race the lockout counter.
static ATTEMPT_GATE: Mutex<()> = Mutex::new(());

fn with_attempt_gate<T>(f: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    let _guard = ATTEMPT_GATE
        .lock()
        .map_err(|_| "Vault state is unavailable.".to_string())?;
    f()
}

fn validate_password(password: &str) -> Result<(), String> {
    if password.len() > MAX_PASSWORD_BYTES {
        return Err("Master password is too long.".to_string());
    }
    Ok(())
}

/// New passwords must also satisfy the minimum length the UI advertises.
/// Existing passwords are only checked for the upper bound so a vault created
/// before this rule can still be unlocked.
fn validate_new_password(password: &str) -> Result<(), String> {
    if password.len() < MIN_PASSWORD_BYTES {
        return Err(format!(
            "Master password must be at least {MIN_PASSWORD_BYTES} characters."
        ));
    }
    validate_password(password)?;
    let has_upper = password.chars().any(char::is_uppercase);
    let has_lower = password.chars().any(char::is_lowercase);
    let has_digit = password.chars().any(|ch| ch.is_ascii_digit());
    let has_symbol = password
        .chars()
        .any(|ch| !ch.is_alphanumeric() && !ch.is_whitespace());
    if !(has_upper && has_lower && has_digit && has_symbol) {
        return Err(
            "Master password must include upper and lower case letters, a number and a symbol."
                .to_string(),
        );
    }
    Ok(())
}

fn validate_plaintext(data: &str) -> Result<(), String> {
    if data.len() > MAX_PLAINTEXT_BYTES {
        return Err("Vault payload is too large.".to_string());
    }
    Ok(())
}

fn validate_ciphertext(data: &str) -> Result<(), String> {
    if data.len() > MAX_CIPHERTEXT_BYTES {
        return Err("Encrypted vault payload is too large.".to_string());
    }
    Ok(())
}

fn normalize_account_name(value: &str) -> Result<String, String> {
    let lower = value.trim().to_lowercase();
    AccountName::new(lower.as_str())
        .map(|name| name.to_string())
        .map_err(|error| error.to_string())
}

/// Normalize the stored payload to `{version, accounts, updatedAt}` and return
/// the account map alongside it. Bare account maps from older builds are
/// accepted for migration.
fn normalize_vault_json(data: &str) -> Result<(Value, Value), String> {
    let parsed: Value =
        serde_json::from_str(data).map_err(|_| "The vault payload is corrupted.".to_string())?;
    let accounts = parsed
        .get("accounts")
        .cloned()
        .unwrap_or_else(|| parsed.clone());
    if !accounts.is_object() {
        return Err("The vault payload does not contain a valid account list.".to_string());
    }
    let version = parsed
        .get("version")
        .and_then(Value::as_u64)
        .unwrap_or(VAULT_VERSION as u64);
    let updated_at = parsed
        .get("updatedAt")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let normalized = json!({
        "version": version,
        "accounts": accounts.clone(),
        "updatedAt": updated_at,
    });
    Ok((normalized, accounts))
}

fn account_summaries(accounts: &Value) -> Vec<AccountSummary> {
    let mut summaries = Vec::new();
    if let Some(map) = accounts.as_object() {
        for (username, keys) in map {
            let has = |role: &str| {
                keys.get(role)
                    .and_then(Value::as_str)
                    .map(|wif| !wif.trim().is_empty())
                    .unwrap_or(false)
            };
            summaries.push(AccountSummary {
                username: username.clone(),
                owner: has("owner"),
                active: has("active"),
                posting: has("posting"),
                memo: has("memo"),
            });
        }
    }
    summaries.sort_by(|a, b| a.username.cmp(&b.username));
    summaries
}

fn account_wif<'a>(accounts: &'a Value, username: &str, role: &str) -> Result<&'a str, String> {
    let value = accounts
        .get(username)
        .and_then(|account| account.get(role))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|wif| !wif.is_empty())
        .ok_or_else(|| format!("The {role} key is not loaded for @{username}."))?;
    Ok(value)
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

fn format_duration(ms: u64) -> String {
    let total_seconds = ms.div_ceil(1_000);
    let minutes = total_seconds / 60;
    let seconds = total_seconds % 60;
    if minutes > 0 {
        format!("{minutes}m {seconds:02}s")
    } else {
        format!("{seconds}s")
    }
}

fn lockout_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_config_dir()
        .map_err(|err| format!("Unable to resolve the app data directory: {err}"))?;
    fs::create_dir_all(&dir)
        .map_err(|err| format!("Unable to create the app data directory: {err}"))?;
    Ok(dir.join(LOCKOUT_FILE))
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredVault {
    meta: VaultMeta,
    encrypted_data: String,
}

fn vault_blob_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_config_dir()
        .map_err(|err| format!("Unable to resolve the app data directory: {err}"))?;
    fs::create_dir_all(&dir)
        .map_err(|err| format!("Unable to create the app data directory: {err}"))?;
    Ok(dir.join(VAULT_BLOB_FILE))
}

fn read_stored_vault(app: &AppHandle) -> Result<Option<StoredVault>, String> {
    let path = vault_blob_path(app)?;
    match fs::read_to_string(&path) {
        Ok(raw) => serde_json::from_str::<StoredVault>(&raw)
            .map(Some)
            .map_err(|_| "The stored vault file is corrupted.".to_string()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!("Unable to read the stored vault: {error}")),
    }
}

fn write_stored_vault(
    app: &AppHandle,
    meta: &VaultMeta,
    encrypted_data: &str,
) -> Result<(), String> {
    let path = vault_blob_path(app)?;
    let temporary = path.with_extension("tmp");
    let stored = StoredVault {
        meta: meta.clone(),
        encrypted_data: encrypted_data.to_string(),
    };
    let encoded = serde_json::to_vec(&stored).map_err(|error| error.to_string())?;
    {
        use std::io::Write;
        let mut file = fs::File::create(&temporary)
            .map_err(|error| format!("Unable to write the stored vault: {error}"))?;
        file.write_all(&encoded)
            .map_err(|error| format!("Unable to write the stored vault: {error}"))?;
        file.sync_all()
            .map_err(|error| format!("Unable to sync the stored vault: {error}"))?;
    }
    if path.exists() {
        fs::remove_file(&path)
            .map_err(|error| format!("Unable to replace the stored vault: {error}"))?;
    }
    fs::rename(&temporary, &path)
        .map_err(|error| format!("Unable to install the stored vault: {error}"))
}

fn delete_stored_vault(app: &AppHandle) -> Result<(), String> {
    let path = vault_blob_path(app)?;
    match fs::remove_file(&path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("Unable to remove the stored vault: {error}")),
    }
}

fn vault_identity_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_config_dir()
        .map_err(|err| format!("Unable to resolve the app data directory: {err}"))?;
    fs::create_dir_all(&dir)
        .map_err(|err| format!("Unable to create the app data directory: {err}"))?;
    Ok(dir.join(VAULT_IDENTITY_FILE))
}

fn read_vault_identity(app: &AppHandle) -> Result<Option<String>, String> {
    let path = vault_identity_path(app)?;
    match fs::read_to_string(&path) {
        Ok(value) => {
            let value = value.trim().to_ascii_lowercase();
            if value.len() == 64 && value.chars().all(|ch| ch.is_ascii_hexdigit()) {
                Ok(Some(value))
            } else {
                Err("The vault identity file is corrupted. Reset the wallet.".to_string())
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!("Unable to read the vault identity: {error}")),
    }
}

fn write_vault_identity(app: &AppHandle, fingerprint: &str) -> Result<(), String> {
    let path = vault_identity_path(app)?;
    fs::write(&path, fingerprint)
        .map_err(|error| format!("Unable to persist the vault identity: {error}"))
}

fn remove_vault_identity(app: &AppHandle) -> Result<(), String> {
    let path = vault_identity_path(app)?;
    match fs::remove_file(&path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("Unable to remove the vault identity: {error}")),
    }
}

fn vault_fingerprint(meta: &VaultMeta, encrypted_data: &str) -> Result<String, String> {
    let meta_json = serde_json::to_vec(meta).map_err(|error| error.to_string())?;
    let mut hasher = Sha256::new();
    hasher.update(&meta_json);
    hasher.update(encrypted_data.as_bytes());
    Ok(hex::encode(hasher.finalize()))
}

fn read_lockout(path: &Path) -> LockoutFile {
    fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str::<LockoutFile>(&raw).ok())
        .unwrap_or_default()
}

fn write_lockout(path: &Path, state: &LockoutFile) -> Result<(), String> {
    let raw = serde_json::to_string(state)
        .map_err(|err| format!("Unable to serialize the lockout state: {err}"))?;

    // Write to a sibling file and rename so a crash mid-write cannot leave a
    // truncated counter that would silently reset the lockout.
    let tmp = path.with_extension("tmp");
    fs::write(&tmp, raw).map_err(|err| format!("Unable to persist the lockout state: {err}"))?;
    fs::rename(&tmp, path).map_err(|err| format!("Unable to persist the lockout state: {err}"))?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    }

    Ok(())
}

fn lockout_state(file: LockoutFile) -> LockoutState {
    LockoutState {
        failures: file.failures,
        max_attempts: MAX_ATTEMPTS,
        locked_until: file.locked_until,
        remaining_ms: file.locked_until.saturating_sub(now_ms()),
    }
}

fn ensure_not_locked(path: &Path) -> Result<(), String> {
    let state = lockout_state(read_lockout(path));
    if state.remaining_ms > 0 {
        return Err(format!(
            "Too many failed attempts. Try again in {}.",
            format_duration(state.remaining_ms)
        ));
    }
    Ok(())
}

fn record_failure(path: &Path) -> LockoutState {
    let mut file = read_lockout(path);
    file.failures = file.failures.saturating_add(1);

    if file.failures >= MAX_ATTEMPTS {
        let index = (file.failures - MAX_ATTEMPTS) as usize;
        let delay = LOCKOUT_LADDER_MS[index.min(LOCKOUT_LADDER_MS.len() - 1)];
        file.locked_until = now_ms().saturating_add(delay);
    }

    // Lockout persistence is defence in depth. If the disk is unavailable the
    // in-memory attempt still fails closed for this call.
    let _ = write_lockout(path, &file);
    lockout_state(file)
}

fn clear_failures(path: &Path) {
    let _ = write_lockout(path, &LockoutFile::default());
}

fn attempt_message(message: String, state: &LockoutState) -> String {
    if state.remaining_ms > 0 {
        return format!(
            "Too many failed attempts. Try again in {}.",
            format_duration(state.remaining_ms)
        );
    }

    let remaining = MAX_ATTEMPTS.saturating_sub(state.failures);
    if remaining == 0 {
        message
    } else {
        format!(
            "{message} {remaining} attempt{} remaining.",
            if remaining == 1 { "" } else { "s" }
        )
    }
}

fn derive_key(
    password: &str,
    salt: &[u8],
    memory_kib: u32,
    iterations: u32,
    parallelism: u32,
) -> Result<[u8; KEY_BYTES], String> {
    let params = Params::new(memory_kib, iterations, parallelism, Some(KEY_BYTES))
        .map_err(|err| format!("Invalid Argon2 parameters: {err}"))?;
    let argon2 = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);
    let mut key = [0u8; KEY_BYTES];
    argon2
        .hash_password_into(password.as_bytes(), salt, &mut key)
        .map_err(|err| format!("Argon2id key derivation failed: {err}"))?;
    Ok(key)
}

fn encrypt_bytes(key: &[u8; KEY_BYTES], plaintext: &[u8]) -> Result<String, String> {
    let cipher =
        Aes256Gcm::new_from_slice(key).map_err(|_| "Invalid AES-256-GCM key.".to_string())?;
    let mut nonce_bytes = [0u8; NONCE_BYTES];
    rand::rngs::OsRng.fill_bytes(&mut nonce_bytes);
    let ciphertext = cipher
        .encrypt(Nonce::from_slice(&nonce_bytes), plaintext)
        .map_err(|_| "AES-256-GCM encryption failed.".to_string())?;

    let mut output = Vec::with_capacity(NONCE_BYTES + ciphertext.len());
    output.extend_from_slice(&nonce_bytes);
    output.extend_from_slice(&ciphertext);
    Ok(STANDARD.encode(output))
}

fn decrypt_bytes(key: &[u8; KEY_BYTES], payload_b64: &str) -> Result<Vec<u8>, String> {
    let payload = STANDARD
        .decode(payload_b64)
        .map_err(|_| "Encrypted payload is not valid base64.".to_string())?;
    if payload.len() < NONCE_BYTES + 16 {
        return Err("Encrypted payload is malformed.".to_string());
    }
    let (nonce, ciphertext) = payload.split_at(NONCE_BYTES);
    let cipher =
        Aes256Gcm::new_from_slice(key).map_err(|_| "Invalid AES-256-GCM key.".to_string())?;
    cipher
        .decrypt(Nonce::from_slice(nonce), ciphertext)
        .map_err(|_| "Incorrect master password or corrupted vault.".to_string())
}

fn decode_salt(meta: &VaultMeta) -> Result<Vec<u8>, String> {
    let salt = STANDARD
        .decode(&meta.salt)
        .map_err(|_| "Vault metadata has an invalid salt.".to_string())?;
    if salt.len() < 16 || salt.len() > 64 {
        return Err("Vault metadata has an invalid salt length.".to_string());
    }
    Ok(salt)
}

fn random_key() -> [u8; KEY_BYTES] {
    let mut key = [0u8; KEY_BYTES];
    rand::rngs::OsRng.fill_bytes(&mut key);
    key
}

/// HKDF-SHA256 helper used for factor combination and recovery keys.
fn hkdf_key(ikm: &[u8], salt: &[u8], info: &[u8]) -> [u8; KEY_BYTES] {
    let hkdf = Hkdf::<Sha256>::new(Some(salt), ikm);
    let mut okm = [0u8; KEY_BYTES];
    // Expanding 32 bytes can never exceed HKDF's output limit.
    hkdf.expand(info, &mut okm)
        .expect("32-byte HKDF output is always valid");
    okm
}

/// The hardware factor key is HKDF(master-password key, key's HMAC output).
/// Both secrets are required: neither the password nor the physical key alone
/// can reconstruct it.
fn combine_hardware(password_key: &[u8; KEY_BYTES], hmac_output: &[u8; KEY_BYTES]) -> [u8; KEY_BYTES] {
    hkdf_key(
        password_key,
        hmac_output,
        b"steemvault-hardware-factor-v1",
    )
}

/// The device factor key is HKDF(master-password key, device secret). The
/// password is still required, so losing the device alone never opens the vault
/// and losing the password alone never opens it either.
fn combine_platform(password_key: &[u8; KEY_BYTES], secret: &[u8; KEY_BYTES]) -> [u8; KEY_BYTES] {
    hkdf_key(password_key, secret, b"steemvault-platform-factor-v1")
}

/// Keyed hash of the device secret, stored so a changed or reset device factor
/// produces a clear message instead of a misleading "wrong password".
fn platform_check(secret: &[u8; KEY_BYTES]) -> String {
    STANDARD.encode(hkdf_key(
        secret,
        b"steemvault-platform-check-salt",
        b"steemvault-platform-check-v1",
    ))
}

fn wrap_key(kek: &[u8; KEY_BYTES], data_key: &[u8; KEY_BYTES]) -> Result<String, String> {
    encrypt_bytes(kek, data_key)
}

fn unwrap_key(kek: &[u8; KEY_BYTES], wrapped: &str) -> Result<[u8; KEY_BYTES], String> {
    let raw = decrypt_bytes(kek, wrapped)?;
    if raw.len() != KEY_BYTES {
        return Err("The vault data key is malformed.".to_string());
    }
    let mut key = [0u8; KEY_BYTES];
    key.copy_from_slice(&raw);
    Ok(key)
}

fn decode_meta_key(value: &str) -> Result<[u8; KEY_BYTES], String> {
    let decoded = STANDARD
        .decode(value)
        .map_err(|_| "The vault contains an invalid recovery salt.".to_string())?;
    if decoded.len() != KEY_BYTES {
        return Err("The vault contains a malformed recovery salt.".to_string());
    }
    let mut key = [0u8; KEY_BYTES];
    key.copy_from_slice(&decoded);
    Ok(key)
}

fn generate_recovery_code() -> String {
    let mut raw = [0u8; RECOVERY_CODE_BYTES];
    rand::rngs::OsRng.fill_bytes(&mut raw);
    hex::encode_upper(raw)
}

/// Strip the display separators and validate a recovery code.
fn parse_recovery_code(code: &str) -> Result<Vec<u8>, String> {
    let cleaned: String = code
        .chars()
        .filter(|ch| !ch.is_whitespace() && *ch != '-')
        .collect();
    let expected = RECOVERY_CODE_BYTES * 2;
    if cleaned.len() != expected || !cleaned.chars().all(|ch| ch.is_ascii_hexdigit()) {
        return Err(format!(
            "Recovery codes are {expected} hexadecimal characters. Check the code and try again."
        ));
    }
    hex::decode(cleaned).map_err(|_| "The recovery code is not valid hexadecimal.".to_string())
}

fn recovery_kek(code: &str, salt: &[u8]) -> Result<[u8; KEY_BYTES], String> {
    let secret = parse_recovery_code(code)?;
    Ok(hkdf_key(
        &secret,
        salt,
        b"steemvault-recovery-factor-v1",
    ))
}

fn new_recovery(code: &str, data_key: &[u8; KEY_BYTES]) -> Result<RecoveryFactor, String> {
    let mut salt = [0u8; KEY_BYTES];
    rand::rngs::OsRng.fill_bytes(&mut salt);
    let kek = recovery_kek(code, &salt)?;
    Ok(RecoveryFactor {
        salt: STANDARD.encode(salt),
        wrapped_key: wrap_key(&kek, data_key)?,
        created_at: now_ms().to_string(),
    })
}

fn format_recovery_code(code: &str) -> String {
    let upper = code.to_ascii_uppercase();
    upper
        .as_bytes()
        .chunks(5)
        .map(|chunk| String::from_utf8_lossy(chunk).to_string())
        .collect::<Vec<_>>()
        .join("-")
}

fn validate_meta(meta: &VaultMeta) -> Result<(), String> {
    if !matches!(meta.version, VAULT_VERSION | VAULT_VERSION_LEGACY) || meta.kdf != KDF_ARGON2ID {
        return Err("Unsupported vault format. Re-import or reset the wallet.".to_string());
    }
    // Bound attacker-controlled KDF parameters so a tampered vault or a
    // malicious backup cannot exhaust memory or CPU. The upper bounds are the
    // parameters this build actually creates; the lower bound still exceeds
    // OWASP guidance so older vaults keep working.
    if meta.memory_kib < 19_456 || meta.memory_kib > ARGON2_MEMORY_KIB {
        return Err("Vault metadata has unsafe Argon2 memory parameters.".to_string());
    }
    if meta.iterations < 1 || meta.iterations > ARGON2_ITERATIONS {
        return Err("Vault metadata has unsafe Argon2 time parameters.".to_string());
    }
    if meta.parallelism < 1 || meta.parallelism > ARGON2_PARALLELISM {
        return Err("Vault metadata has unsafe Argon2 parallelism parameters.".to_string());
    }
    // The verifier is nonce (12) + tag (16) + known plaintext. Reject a
    // tampered metadata blob that would make the verifier decode unbounded.
    let verifier = meta
        .verifier
        .as_deref()
        .ok_or_else(|| "Vault metadata is missing its password verifier.".to_string())?;
    if verifier.len() < 40 || verifier.len() > 256 {
        return Err("Vault metadata has an invalid password verifier.".to_string());
    }
    if meta.version == VAULT_VERSION {
        let wrapped = meta
            .wrapped_key
            .as_deref()
            .ok_or_else(|| "Vault metadata is missing its wrapped data key.".to_string())?;
        let wrapped_bytes = STANDARD
            .decode(wrapped)
            .map_err(|_| "Vault metadata has an invalid wrapped data key.".to_string())?;
        if wrapped_bytes.len() < NONCE_BYTES + 16 + KEY_BYTES || wrapped_bytes.len() > 96 {
            return Err("Vault metadata has a malformed wrapped data key.".to_string());
        }
        match meta.factor.as_deref() {
            Some(FACTOR_PASSWORD) => {}
            Some(FACTOR_HARDWARE) => {
                if meta.hardware.is_none() {
                    return Err(
                        "This vault requires a security key but has no enrolled key.".to_string()
                    );
                }
            }
            Some(FACTOR_PLATFORM) => {
                let record = meta.platform.as_ref().ok_or_else(|| {
                    "This vault requires device unlock but has no enrolled device.".to_string()
                })?;
                if record.kind != platform::KIND_WINDOWS_HELLO
                    && record.kind != platform::KIND_ANDROID_BIOMETRIC
                {
                    return Err("Vault metadata has an unknown device-unlock kind.".to_string());
                }
                let check = STANDARD.decode(&record.check).map_err(|_| {
                    "Vault metadata has an invalid device-unlock check.".to_string()
                })?;
                if check.len() != KEY_BYTES {
                    return Err("Vault metadata has an invalid device-unlock check.".to_string());
                }
                if record.kind == platform::KIND_ANDROID_BIOMETRIC {
                    let sealed = record.sealed_secret.as_deref().ok_or_else(|| {
                        "Vault metadata is missing its sealed device secret.".to_string()
                    })?;
                    platform::sealed_secret_from_b64(sealed)?;
                }
            }
            _ => return Err("Vault metadata has an unknown protection factor.".to_string()),
        }
        if let Some(hw) = &meta.hardware {
            hardware::credential_id_from_b64(&hw.credential_id)?;
            hardware::salt_from_b64(&hw.salt)?;
        }
        if let Some(recovery) = &meta.recovery {
            decode_meta_key(&recovery.salt)?;
            let wrapped = STANDARD
                .decode(&recovery.wrapped_key)
                .map_err(|_| "The vault recovery key is malformed.".to_string())?;
            if wrapped.len() < NONCE_BYTES + 16 + KEY_BYTES || wrapped.len() > 96 {
                return Err("The vault recovery key is malformed.".to_string());
            }
        }
    }
    decode_salt(meta)?;
    Ok(())
}

/// Derive the vault key from a password using the cost parameters stored in
/// validated metadata. The key never leaves Rust.
fn derive_session_key(
    password: &str,
    meta: &VaultMeta,
) -> Result<Zeroizing<[u8; KEY_BYTES]>, String> {
    let salt = decode_salt(meta)?;
    Ok(Zeroizing::new(derive_key(
        password,
        &salt,
        meta.memory_kib,
        meta.iterations,
        meta.parallelism,
    )?))
}

/// Constant-time check that a derived key decrypts the stored verifier.
fn password_matches(key: &[u8; KEY_BYTES], meta: &VaultMeta) -> bool {
    meta.verifier
        .as_deref()
        .and_then(|verifier| decrypt_bytes(key, verifier).ok())
        .map(|verifier| verifier.as_slice().ct_eq(VERIFIER_PLAINTEXT).unwrap_u8() == 1)
        .unwrap_or(false)
}

/// Ask the enrolled key for its hmac-secret output.
fn hardware_output(meta: &VaultMeta) -> Result<[u8; KEY_BYTES], String> {
    let record = meta
        .hardware
        .as_ref()
        .ok_or_else(|| "This vault has no enrolled security key.".to_string())?;
    let credential_id = hardware::credential_id_from_b64(&record.credential_id)?;
    let salt = hardware::salt_from_b64(&record.salt)?;
    hardware::assert(&credential_id, &salt)
}

/// Ask this device (Windows Hello or Android biometrics) for the vault secret.
/// The check value catches a re-enrolled or reset device factor before the
/// caller reports a wrong password.
fn platform_secret(meta: &VaultMeta) -> Result<[u8; KEY_BYTES], String> {
    let record = meta
        .platform
        .as_ref()
        .ok_or_else(|| "This vault has no device unlock set up.".to_string())?;
    let secret = platform::secret(record.sealed_secret.as_deref())?;
    if platform_check(&secret) != record.check {
        return Err(
            "The device unlock for this vault no longer matches this device. Use your recovery code, then set device unlock up again."
                .to_string(),
        );
    }
    Ok(secret)
}

/// Optional extra secrets a factor contributes: (security key, device).
type FactorSecrets = (Option<[u8; KEY_BYTES]>, Option<[u8; KEY_BYTES]>);

/// Ask the active factor for whatever extra secret it needs. This is the only
/// place that prompts for a key touch or a device confirmation.
fn factor_secrets(meta: &VaultMeta) -> Result<FactorSecrets, String> {
    if meta.version != VAULT_VERSION {
        return Ok((None, None));
    }
    match meta.factor.as_deref() {
        Some(FACTOR_HARDWARE) => Ok((Some(hardware_output(meta)?), None)),
        Some(FACTOR_PLATFORM) => Ok((None, Some(platform_secret(meta)?))),
        _ => Ok((None, None)),
    }
}

fn new_meta(
    salt: &[u8],
    verifier: String,
    wrapped_key: String,
    created_at: String,
) -> VaultMeta {
    VaultMeta {
        version: VAULT_VERSION,
        kdf: KDF_ARGON2ID.to_string(),
        salt: STANDARD.encode(salt),
        memory_kib: ARGON2_MEMORY_KIB,
        iterations: ARGON2_ITERATIONS,
        parallelism: ARGON2_PARALLELISM,
        verifier: Some(verifier),
        wrapped_key: Some(wrapped_key),
        factor: Some(FACTOR_PASSWORD.to_string()),
        hardware: None,
        platform: None,
        recovery: None,
        created_at,
    }
}

/// Resolve the data-encryption key for the metadata's protection factor.
fn resolve_data_key(
    password_key: &[u8; KEY_BYTES],
    meta: &VaultMeta,
    hardware_output: Option<[u8; KEY_BYTES]>,
    device_secret: Option<[u8; KEY_BYTES]>,
) -> Result<[u8; KEY_BYTES], String> {
    if meta.version == VAULT_VERSION_LEGACY {
        return Ok(*password_key);
    }
    let factor = meta
        .factor
        .as_deref()
        .ok_or_else(|| "Vault metadata is missing its protection factor.".to_string())?;
    let kek = match factor {
        FACTOR_PASSWORD => *password_key,
        FACTOR_HARDWARE => {
            let output = hardware_output
                .ok_or_else(|| "Touch your enrolled security key to unlock.".to_string())?;
            combine_hardware(password_key, &output)
        }
        FACTOR_PLATFORM => {
            let secret = device_secret
                .ok_or_else(|| "Confirm it is you with your device to unlock.".to_string())?;
            combine_platform(password_key, &secret)
        }
        _ => return Err("Unsupported vault protection factor.".to_string()),
    };
    let wrapped = meta
        .wrapped_key
        .as_deref()
        .ok_or_else(|| "Vault metadata is missing its wrapped data key.".to_string())?;
    unwrap_key(&kek, wrapped)
}

/// Decrypt and install a session. A v3 vault is upgraded to the v4 envelope
/// format in the same step, so existing vaults keep their password.
fn unlock_with_key(
    password_key: &[u8; KEY_BYTES],
    mut meta: VaultMeta,
    mut encrypted_data: String,
    hardware_output: Option<[u8; KEY_BYTES]>,
    device_secret: Option<[u8; KEY_BYTES]>,
) -> Result<UnlockedVault, String> {
    let legacy = meta.version == VAULT_VERSION_LEGACY;
    let data_key = resolve_data_key(password_key, &meta, hardware_output, device_secret)?;

    let plaintext = decrypt_bytes(&data_key, &encrypted_data)?;
    let data = Zeroizing::new(
        String::from_utf8(plaintext)
            .map_err(|_| "Vault payload is not valid UTF-8.".to_string())?,
    );
    let (normalized, accounts) = normalize_vault_json(data.as_str())?;
    let normalized = Zeroizing::new(normalized.to_string());

    if legacy {
        let wrapped = wrap_key(password_key, &data_key)?;
        meta.version = VAULT_VERSION;
        meta.factor = Some(FACTOR_PASSWORD.to_string());
        meta.wrapped_key = Some(wrapped);
        meta.hardware = None;
        meta.platform = None;
        meta.recovery = None;
        encrypted_data = encrypt_bytes(&data_key, normalized.as_bytes())?;
    }

    *SESSION
        .lock()
        .map_err(|_| "Vault state is unavailable.".to_string())? = Some(VaultSession {
        key: data_key,
        meta: meta.clone(),
        accounts: normalized,
    });

    Ok(UnlockedVault {
        meta,
        encrypted_data,
        accounts: account_summaries(&accounts),
    })
}

fn vault_init_blocking(password: String, data: String) -> Result<VaultInitResult, String> {
    validate_new_password(&password)?;
    validate_plaintext(&data)?;
    let password = Zeroizing::new(password);
    let data = Zeroizing::new(data);
    let mut salt = [0u8; SALT_BYTES];
    rand::rngs::OsRng.fill_bytes(&mut salt);

    let password_key = Zeroizing::new(derive_key(
        &password,
        &salt,
        ARGON2_MEMORY_KIB,
        ARGON2_ITERATIONS,
        ARGON2_PARALLELISM,
    )?);
    let data_key = random_key();
    let verifier = encrypt_bytes(&password_key, VERIFIER_PLAINTEXT)?;
    let wrapped_key = wrap_key(&password_key, &data_key)?;
    let encrypted_data = encrypt_bytes(&data_key, data.as_bytes())?;
    let meta = new_meta(&salt, verifier, wrapped_key, String::new());

    *SESSION
        .lock()
        .map_err(|_| "Vault state is unavailable.".to_string())? = Some(VaultSession {
        key: data_key,
        meta: meta.clone(),
        accounts: data,
    });

    Ok(VaultInitResult {
        meta,
        encrypted_data,
    })
}

fn vault_unlock_blocking(
    password: String,
    meta: VaultMeta,
    encrypted_data: String,
) -> Result<UnlockedVault, String> {
    validate_password(&password)?;
    validate_ciphertext(&encrypted_data)?;
    let password = Zeroizing::new(password);
    validate_meta(&meta)?;

    let password_key = derive_session_key(&password, &meta)?;
    if !password_matches(&password_key, &meta) {
        return Err(INCORRECT_PASSWORD.to_string());
    }

    let (hardware, device) = factor_secrets(&meta)?;
    unlock_with_key(&password_key, meta, encrypted_data, hardware, device)
}

/// Decrypt a vault payload without installing it as the active session.
/// Used to validate an imported backup before it replaces on-disk state.
/// A backup made with a security key or device unlock on another machine can
/// still be opened here with its recovery code.
fn vault_preview_blocking(
    password: String,
    meta: VaultMeta,
    encrypted_data: String,
    recovery_code: Option<String>,
) -> Result<Vec<AccountSummary>, String> {
    validate_password(&password)?;
    validate_ciphertext(&encrypted_data)?;
    let password = Zeroizing::new(password);
    validate_meta(&meta)?;

    let password_key = derive_session_key(&password, &meta)?;
    if !password_matches(&password_key, &meta) {
        return Err(INCORRECT_PASSWORD.to_string());
    }

    let data_key = match recovery_code {
        Some(code) if !code.trim().is_empty() => {
            let code = Zeroizing::new(code);
            parse_recovery_code(&code)?;
            let recovery = meta
                .recovery
                .as_ref()
                .ok_or_else(|| "This backup has no recovery code.".to_string())?;
            let salt = decode_meta_key(&recovery.salt)?;
            let recovery_key = recovery_kek(&code, &salt)?;
            unwrap_key(&recovery_key, &recovery.wrapped_key)?
        }
        _ => {
            let (hardware, device) = factor_secrets(&meta)?;
            resolve_data_key(&password_key, &meta, hardware, device)?
        }
    };

    let plaintext = decrypt_bytes(&data_key, &encrypted_data)?;
    let data = Zeroizing::new(
        String::from_utf8(plaintext)
            .map_err(|_| "Vault payload is not valid UTF-8.".to_string())?,
    );
    let (_, accounts) = normalize_vault_json(data.as_str())?;
    Ok(account_summaries(&accounts))
}

fn vault_change_password_blocking(
    current_password: String,
    new_password: String,
) -> Result<VaultInitResult, String> {
    validate_password(&current_password)?;
    validate_new_password(&new_password)?;
    let current_password = Zeroizing::new(current_password);
    let new_password = Zeroizing::new(new_password);

    let (current_meta, data_key, accounts) = {
        let guard = SESSION
            .lock()
            .map_err(|_| "Vault state is unavailable.".to_string())?;
        let session = guard
            .as_ref()
            .ok_or_else(|| "Vault is locked.".to_string())?;
        (
            session.meta.clone(),
            session.key,
            Zeroizing::new(session.accounts.to_string()),
        )
    };

    // Prove the caller knows the current password before rotating the key.
    let current_key = derive_session_key(&current_password, &current_meta)?;
    if !password_matches(&current_key, &current_meta) {
        return Err("Current master password is incorrect.".to_string());
    }

    let mut new_salt = [0u8; SALT_BYTES];
    rand::rngs::OsRng.fill_bytes(&mut new_salt);
    let new_key = Zeroizing::new(derive_key(
        &new_password,
        &new_salt,
        ARGON2_MEMORY_KIB,
        ARGON2_ITERATIONS,
        ARGON2_PARALLELISM,
    )?);
    let verifier = encrypt_bytes(&new_key, VERIFIER_PLAINTEXT)?;

    // With a hardware or device factor the wrapping key also needs that
    // factor's secret, so changing the password asks for a touch or a
    // device confirmation.
    let wrapping_key = match current_meta.factor.as_deref() {
        Some(FACTOR_HARDWARE) => combine_hardware(&new_key, &hardware_output(&current_meta)?),
        Some(FACTOR_PLATFORM) => combine_platform(&new_key, &platform_secret(&current_meta)?),
        _ => *new_key,
    };
    let wrapped_key = wrap_key(&wrapping_key, &data_key)?;
    let encrypted_data = encrypt_bytes(&data_key, accounts.as_bytes())?;

    let mut meta = current_meta;
    meta.version = VAULT_VERSION;
    meta.salt = STANDARD.encode(new_salt);
    meta.verifier = Some(verifier);
    meta.wrapped_key = Some(wrapped_key);

    *SESSION
        .lock()
        .map_err(|_| "Vault state is unavailable.".to_string())? = Some(VaultSession {
        key: data_key,
        meta: meta.clone(),
        accounts,
    });

    Ok(VaultInitResult {
        meta,
        encrypted_data,
    })
}

fn vault_init_inner(
    app: &AppHandle,
    password: String,
    data: String,
) -> Result<VaultInitResult, String> {
    if read_vault_identity(app)?.is_some() {
        let approved = app
            .dialog()
            .message(
                "A vault already exists on this device.\n\nReset it and create a new vault? The existing encrypted keys will be removed from the app.",
            )
            .title("Reset existing vault?")
            .kind(MessageDialogKind::Warning)
            .buttons(MessageDialogButtons::OkCancelCustom(
                "Reset".to_string(),
                "Cancel".to_string(),
            ))
            .blocking_show();
        if !approved {
            return Err("Vault initialization cancelled.".to_string());
        }
        lock_session();
        delete_stored_vault(app)?;
        remove_vault_identity(app)?;
        if let Ok(path) = lockout_path(app) {
            let _ = fs::remove_file(path);
        }
    }
    let result = vault_init_blocking(password, data)?;
    if let Err(error) = write_stored_vault(app, &result.meta, &result.encrypted_data) {
        lock_session();
        return Err(error);
    }
    let fingerprint = vault_fingerprint(&result.meta, &result.encrypted_data)?;
    if let Err(error) = write_vault_identity(app, &fingerprint) {
        lock_session();
        return Err(error);
    }
    if let Ok(path) = lockout_path(app) {
        clear_failures(&path);
    }
    Ok(result)
}

/// Create a new vault after the master password is entered in the isolated
/// native window. The main webview never receives the password.
#[tauri::command]
async fn vault_init_native(app: AppHandle, data: String) -> Result<VaultInitResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let answer = prompt_native_password(
            &app,
            "setup",
            "Create master password",
            "Choose a master password. It cannot be recovered if lost.",
        )?;
        with_attempt_gate(|| vault_init_inner(&app, answer.password.to_string(), data))
    })
    .await
    .map_err(|err| format!("Vault task failed: {err}"))?
}

fn vault_unlock_stored(app: &AppHandle, password: String) -> Result<VaultUnlockResult, String> {
    let stored = read_stored_vault(app)?
        .ok_or_else(|| "No vault is configured on this device.".to_string())?;
    let fingerprint = vault_fingerprint(&stored.meta, &stored.encrypted_data)?;
    if let Some(existing) = read_vault_identity(app)? {
        if existing != fingerprint {
            return Err("This vault does not match the vault stored on this device.".to_string());
        }
    }
    let path = lockout_path(app)?;
    ensure_not_locked(&path)?;
    match vault_unlock_blocking(password, stored.meta, stored.encrypted_data) {
        Ok(unlocked) => {
            // The meta may have been upgraded from v3 to v4 during this call.
            if let Err(error) = write_stored_vault(app, &unlocked.meta, &unlocked.encrypted_data) {
                lock_session();
                return Err(error);
            }
            let fingerprint = vault_fingerprint(&unlocked.meta, &unlocked.encrypted_data)?;
            if let Err(error) = write_vault_identity(app, &fingerprint) {
                lock_session();
                return Err(error);
            }
            clear_failures(&path);
            Ok(VaultUnlockResult {
                meta: unlocked.meta,
                encrypted_data: unlocked.encrypted_data,
                accounts: unlocked.accounts,
            })
        }
        Err(err) => {
            if err == INCORRECT_PASSWORD {
                let state = record_failure(&path);
                Err(attempt_message(err, &state))
            } else {
                Err(err)
            }
        }
    }
}

/// The stored vault's extra factor, when it needs one. Returns the factor kind
/// and a friendly name so the unlock prompt can explain what to do next.
fn stored_vault_factor(app: &AppHandle) -> Option<(String, String)> {
    let stored = read_stored_vault(app).ok().flatten()?;
    if stored.meta.version != VAULT_VERSION {
        return None;
    }
    match stored.meta.factor.as_deref() {
        Some(FACTOR_HARDWARE) => Some((
            FACTOR_HARDWARE.to_string(),
            "your security key".to_string(),
        )),
        Some(FACTOR_PLATFORM) => {
            let label = stored
                .meta
                .platform
                .as_ref()
                .map(|record| record.label.clone())
                .filter(|label| !label.trim().is_empty())
                .unwrap_or_else(|| "your device".to_string());
            Some((FACTOR_PLATFORM.to_string(), label))
        }
        _ => None,
    }
}

/// Unlock the device vault after the master password is entered in the
/// isolated native window. When a security key or device unlock is enrolled,
/// the same command then asks for that factor and combines both.
#[tauri::command]
async fn vault_unlock_native(app: AppHandle) -> Result<VaultUnlockResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let message = match stored_vault_factor(&app) {
            Some((kind, _)) if kind == FACTOR_HARDWARE => {
                "Enter your master password, then touch your security key when it blinks."
                    .to_string()
            }
            Some((_, label)) => {
                format!("Enter your master password, then confirm it is you with {label}.")
            }
            None => "Enter your master password to unlock the wallet.".to_string(),
        };
        let answer = prompt_native_password(&app, "confirm", "Unlock Steem Vault", &message)?;
        with_attempt_gate(|| vault_unlock_stored(&app, answer.password.to_string()))
    })
    .await
    .map_err(|err| format!("Vault task failed: {err}"))?
}

/// Unlock with the master password plus a one-time recovery code when the
/// enrolled security key is lost. The password still has to be correct.
fn vault_unlock_recovery_blocking(
    password: String,
    recovery_code: String,
    meta: VaultMeta,
    encrypted_data: String,
) -> Result<VaultUnlockResult, String> {
    validate_password(&password)?;
    validate_ciphertext(&encrypted_data)?;
    validate_meta(&meta)?;
    let password = Zeroizing::new(password);
    let recovery_code = Zeroizing::new(recovery_code);

    let password_key = derive_session_key(&password, &meta)?;
    if !password_matches(&password_key, &meta) {
        return Err(INCORRECT_PASSWORD.to_string());
    }
    let recovery = meta
        .recovery
        .as_ref()
        .ok_or_else(|| "This vault has no recovery code.".to_string())?;
    let salt = decode_meta_key(&recovery.salt)?;
    let recovery_key = recovery_kek(&recovery_code, &salt)?;
    let data_key = unwrap_key(&recovery_key, &recovery.wrapped_key)?;

    let plaintext = decrypt_bytes(&data_key, &encrypted_data)?;
    let data = Zeroizing::new(
        String::from_utf8(plaintext)
            .map_err(|_| "Vault payload is not valid UTF-8.".to_string())?,
    );
    let (normalized, accounts) = normalize_vault_json(data.as_str())?;

    *SESSION
        .lock()
        .map_err(|_| "Vault state is unavailable.".to_string())? = Some(VaultSession {
        key: data_key,
        meta: meta.clone(),
        accounts: Zeroizing::new(normalized.to_string()),
    });

    Ok(VaultUnlockResult {
        meta,
        encrypted_data,
        accounts: account_summaries(&accounts),
    })
}

#[tauri::command]
async fn vault_unlock_recovery_native(
    app: AppHandle,
    recovery_code: String,
) -> Result<VaultUnlockResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        // Validate the code before spending an Argon2 derivation on it.
        parse_recovery_code(&recovery_code)?;
        let answer = prompt_native_password(
            &app,
            "confirm",
            "Recover with code",
            "Enter your master password. Your recovery code is used after it is verified.",
        )?;
        with_attempt_gate(|| {
            let stored = read_stored_vault(&app)?
                .ok_or_else(|| "No vault is configured on this device.".to_string())?;
            // Refuse a vault file that does not belong to this device, exactly
            // like the password-only unlock path.
            let fingerprint = vault_fingerprint(&stored.meta, &stored.encrypted_data)?;
            if let Some(existing) = read_vault_identity(&app)? {
                if existing != fingerprint {
                    return Err(
                        "This vault does not match the vault stored on this device.".to_string(),
                    );
                }
            }
            let path = lockout_path(&app)?;
            ensure_not_locked(&path)?;
            match vault_unlock_recovery_blocking(
                answer.password.to_string(),
                recovery_code,
                stored.meta,
                stored.encrypted_data,
            ) {
                Ok(result) => {
                    let fingerprint =
                        vault_fingerprint(&result.meta, &result.encrypted_data)?;
                    write_vault_identity(&app, &fingerprint)?;
                    clear_failures(&path);
                    Ok(result)
                }
                Err(err) => {
                    if err == INCORRECT_PASSWORD {
                        let state = record_failure(&path);
                        Err(attempt_message(err, &state))
                    } else {
                        Err(err)
                    }
                }
            }
        })
    })
    .await
    .map_err(|err| format!("Vault task failed: {err}"))?
}

/// Re-authenticate the active vault without exposing the password to the main
/// webview. Used before exporting a backup or wiping the device.
#[tauri::command]
async fn vault_verify_native(app: AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let answer = prompt_native_password(
            &app,
            "confirm",
            "Confirm master password",
            "Enter your master password to continue.",
        )?;
        with_attempt_gate(|| {
            let path = lockout_path(&app)?;
            ensure_not_locked(&path)?;
            match verify_active_password(&answer.password) {
                Ok(()) => {
                    clear_failures(&path);
                    Ok(())
                }
                Err(err) => {
                    let state = record_failure(&path);
                    Err(attempt_message(err, &state))
                }
            }
        })
    })
    .await
    .map_err(|err| format!("Vault task failed: {err}"))?
}

fn vault_change_password_inner(
    app: &AppHandle,
    current_password: String,
    new_password: String,
) -> Result<VaultInitResult, String> {
    let path = lockout_path(app)?;
    ensure_not_locked(&path)?;

    match vault_change_password_blocking(current_password, new_password) {
        Ok(result) => {
            if let Err(error) = write_stored_vault(app, &result.meta, &result.encrypted_data) {
                lock_session();
                return Err(error);
            }
            let fingerprint = vault_fingerprint(&result.meta, &result.encrypted_data)?;
            if let Err(error) = write_vault_identity(app, &fingerprint) {
                lock_session();
                return Err(error);
            }
            clear_failures(&path);
            Ok(result)
        }
        Err(err) => {
            let state = record_failure(&path);
            Err(attempt_message(err, &state))
        }
    }
}

/// Change the master password after both values are entered in the isolated
/// native window. The webview only receives the re-encrypted vault metadata.
#[tauri::command]
async fn vault_change_password_native(app: AppHandle) -> Result<VaultInitResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let answer = prompt_native_password(
            &app,
            "change",
            "Change master password",
            "Enter your current password, then choose and confirm a new one.",
        )?;
        let current = answer
            .current
            .ok_or_else(|| "Current master password is required.".to_string())?;
        with_attempt_gate(|| {
            vault_change_password_inner(&app, current.to_string(), answer.password.to_string())
        })
    })
    .await
    .map_err(|err| format!("Vault task failed: {err}"))?
}

fn persist_vault_meta(
    app: &AppHandle,
    meta: &VaultMeta,
    encrypted_data: &str,
) -> Result<(), String> {
    write_stored_vault(app, meta, encrypted_data)?;
    let fingerprint = vault_fingerprint(meta, encrypted_data)?;
    write_vault_identity(app, &fingerprint)
}

struct SecuritySession {
    meta: VaultMeta,
    data_key: Zeroizing<[u8; KEY_BYTES]>,
    accounts: Zeroizing<String>,
}

fn current_security_session() -> Result<SecuritySession, String> {
    let guard = SESSION
        .lock()
        .map_err(|_| "Vault state is unavailable.".to_string())?;
    let session = guard
        .as_ref()
        .ok_or_else(|| "Vault is locked.".to_string())?;
    if session.meta.version != VAULT_VERSION {
        return Err("Unlock the vault once to upgrade its format first.".to_string());
    }
    Ok(SecuritySession {
        meta: session.meta.clone(),
        data_key: Zeroizing::new(session.key),
        accounts: Zeroizing::new(session.accounts.to_string()),
    })
}

fn install_security_session(
    meta: &VaultMeta,
    data_key: &[u8; KEY_BYTES],
    accounts: &str,
) -> Result<(), String> {
    *SESSION
        .lock()
        .map_err(|_| "Vault state is unavailable.".to_string())? = Some(VaultSession {
        key: *data_key,
        meta: meta.clone(),
        accounts: Zeroizing::new(accounts.to_string()),
    });
    Ok(())
}

fn verify_session_password(
    password_key: &[u8; KEY_BYTES],
    meta: &VaultMeta,
) -> Result<(), String> {
    if password_matches(password_key, meta) {
        Ok(())
    } else {
        Err(INCORRECT_PASSWORD.to_string())
    }
}

fn hardware_enable_inner(
    app: &AppHandle,
    password: String,
) -> Result<HardwareEnableResult, String> {
    let session = current_security_session()?;
    let password = Zeroizing::new(password);
    let password_key = derive_session_key(&password, &session.meta)?;
    verify_session_password(&password_key, &session.meta)?;

    if session.meta.hardware.is_some() {
        return Err("A security key is already enrolled. Rotate it instead.".to_string());
    }
    if session.meta.factor.as_deref() == Some(FACTOR_PLATFORM) {
        return Err(
            "This vault already uses device unlock. Remove device unlock before enrolling a security key."
                .to_string(),
        );
    }

    let enrolled = hardware::enroll()?;
    let combined = combine_hardware(&password_key, &enrolled.hmac_output);
    let wrapped_key = wrap_key(&combined, &session.data_key)?;
    let recovery_code = generate_recovery_code();
    let recovery = new_recovery(&recovery_code, &session.data_key)?;

    let mut meta = session.meta;
    meta.version = VAULT_VERSION;
    meta.factor = Some(FACTOR_HARDWARE.to_string());
    meta.wrapped_key = Some(wrapped_key);
    meta.hardware = Some(HardwareFactor {
        label: enrolled.label.clone(),
        credential_id: hardware::credential_id_to_b64(&enrolled.credential_id),
        salt: hardware::salt_to_b64(&enrolled.hmac_salt),
        enrolled_at: now_ms().to_string(),
    });
    meta.recovery = Some(recovery);

    let encrypted_data = encrypt_bytes(&session.data_key, session.accounts.as_bytes())?;
    install_security_session(&meta, &session.data_key, session.accounts.as_str())?;
    persist_vault_meta(app, &meta, &encrypted_data)?;

    Ok(HardwareEnableResult {
        meta,
        encrypted_data,
        recovery_code: format_recovery_code(&recovery_code),
        label: enrolled.label,
    })
}

fn hardware_disable_inner(app: &AppHandle, password: String) -> Result<VaultInitResult, String> {
    let session = current_security_session()?;
    let password = Zeroizing::new(password);
    let password_key = derive_session_key(&password, &session.meta)?;
    verify_session_password(&password_key, &session.meta)?;

    let wrapped_key = wrap_key(&password_key, &session.data_key)?;
    let mut meta = session.meta;
    meta.factor = Some(FACTOR_PASSWORD.to_string());
    meta.wrapped_key = Some(wrapped_key);
    meta.hardware = None;
    meta.platform = None;
    meta.recovery = None;

    let encrypted_data = encrypt_bytes(&session.data_key, session.accounts.as_bytes())?;
    install_security_session(&meta, &session.data_key, session.accounts.as_str())?;
    persist_vault_meta(app, &meta, &encrypted_data)?;

    Ok(VaultInitResult {
        meta,
        encrypted_data,
    })
}

fn hardware_rotate_inner(
    app: &AppHandle,
    password: String,
) -> Result<HardwareEnableResult, String> {
    let session = current_security_session()?;
    let password = Zeroizing::new(password);
    let password_key = derive_session_key(&password, &session.meta)?;
    verify_session_password(&password_key, &session.meta)?;

    if session.meta.factor.as_deref() != Some(FACTOR_HARDWARE) {
        return Err("No security key is enrolled for this vault.".to_string());
    }

    let enrolled = hardware::enroll()?;
    let combined = combine_hardware(&password_key, &enrolled.hmac_output);
    let wrapped_key = wrap_key(&combined, &session.data_key)?;

    let mut meta = session.meta;
    meta.wrapped_key = Some(wrapped_key);
    meta.hardware = Some(HardwareFactor {
        label: enrolled.label.clone(),
        credential_id: hardware::credential_id_to_b64(&enrolled.credential_id),
        salt: hardware::salt_to_b64(&enrolled.hmac_salt),
        enrolled_at: now_ms().to_string(),
    });

    let encrypted_data = encrypt_bytes(&session.data_key, session.accounts.as_bytes())?;
    install_security_session(&meta, &session.data_key, session.accounts.as_str())?;
    persist_vault_meta(app, &meta, &encrypted_data)?;

    Ok(HardwareEnableResult {
        meta,
        encrypted_data,
        recovery_code: String::new(),
        label: enrolled.label,
    })
}

fn recovery_regenerate_inner(
    app: &AppHandle,
    password: String,
) -> Result<RecoveryCodeResult, String> {
    let session = current_security_session()?;
    let password = Zeroizing::new(password);
    let password_key = derive_session_key(&password, &session.meta)?;
    verify_session_password(&password_key, &session.meta)?;

    let recovery_code = generate_recovery_code();
    let recovery = new_recovery(&recovery_code, &session.data_key)?;

    let mut meta = session.meta;
    meta.recovery = Some(recovery);
    let encrypted_data = encrypt_bytes(&session.data_key, session.accounts.as_bytes())?;
    install_security_session(&meta, &session.data_key, session.accounts.as_str())?;
    persist_vault_meta(app, &meta, &encrypted_data)?;

    Ok(RecoveryCodeResult {
        meta,
        encrypted_data,
        recovery_code: format_recovery_code(&recovery_code),
    })
}

fn platform_enable_inner(
    app: &AppHandle,
    password: String,
) -> Result<HardwareEnableResult, String> {
    let session = current_security_session()?;
    let password = Zeroizing::new(password);
    let password_key = derive_session_key(&password, &session.meta)?;
    verify_session_password(&password_key, &session.meta)?;

    if session.meta.factor.as_deref() == Some(FACTOR_HARDWARE) {
        return Err(
            "This vault requires a security key. Remove it before setting up device unlock."
                .to_string(),
        );
    }
    if session.meta.platform.is_some() {
        return Err("Device unlock is already set up. Replace it instead.".to_string());
    }
    if !platform::available() {
        return Err(
            "Device unlock is not available on this device. Set up a screen lock or biometrics first."
                .to_string(),
        );
    }

    let enrolled = platform::enroll()?;
    let secret = Zeroizing::new(enrolled.secret);
    let combined = combine_platform(&password_key, &secret);
    let wrapped_key = wrap_key(&combined, &session.data_key)?;
    // A device factor cannot move to another device, so a recovery code is not
    // optional here: without it a reset device would lock the vault forever.
    let recovery_code = generate_recovery_code();
    let recovery = new_recovery(&recovery_code, &session.data_key)?;

    let mut meta = session.meta;
    meta.version = VAULT_VERSION;
    meta.factor = Some(FACTOR_PLATFORM.to_string());
    meta.wrapped_key = Some(wrapped_key);
    meta.hardware = None;
    meta.platform = Some(PlatformFactor {
        kind: enrolled.kind.to_string(),
        label: enrolled.label.clone(),
        sealed_secret: enrolled.sealed_secret,
        check: platform_check(&secret),
        created_at: now_ms().to_string(),
    });
    meta.recovery = Some(recovery);

    let encrypted_data = encrypt_bytes(&session.data_key, session.accounts.as_bytes())?;
    install_security_session(&meta, &session.data_key, session.accounts.as_str())?;
    persist_vault_meta(app, &meta, &encrypted_data)?;

    Ok(HardwareEnableResult {
        meta,
        encrypted_data,
        recovery_code: format_recovery_code(&recovery_code),
        label: enrolled.label,
    })
}

fn platform_disable_inner(app: &AppHandle, password: String) -> Result<VaultInitResult, String> {
    let session = current_security_session()?;
    let password = Zeroizing::new(password);
    let password_key = derive_session_key(&password, &session.meta)?;
    verify_session_password(&password_key, &session.meta)?;

    if session.meta.platform.is_none() {
        return Err("Device unlock is not set up for this vault.".to_string());
    }

    let wrapped_key = wrap_key(&password_key, &session.data_key)?;
    let mut meta = session.meta;
    meta.factor = Some(FACTOR_PASSWORD.to_string());
    meta.wrapped_key = Some(wrapped_key);
    meta.platform = None;
    meta.recovery = None;

    let encrypted_data = encrypt_bytes(&session.data_key, session.accounts.as_bytes())?;
    install_security_session(&meta, &session.data_key, session.accounts.as_str())?;
    persist_vault_meta(app, &meta, &encrypted_data)?;

    Ok(VaultInitResult {
        meta,
        encrypted_data,
    })
}

fn platform_rotate_inner(
    app: &AppHandle,
    password: String,
) -> Result<HardwareEnableResult, String> {
    let session = current_security_session()?;
    let password = Zeroizing::new(password);
    let password_key = derive_session_key(&password, &session.meta)?;
    verify_session_password(&password_key, &session.meta)?;

    if session.meta.factor.as_deref() != Some(FACTOR_PLATFORM) {
        return Err("Device unlock is not set up for this vault.".to_string());
    }

    let enrolled = platform::enroll()?;
    let secret = Zeroizing::new(enrolled.secret);
    let combined = combine_platform(&password_key, &secret);
    let wrapped_key = wrap_key(&combined, &session.data_key)?;

    let mut meta = session.meta;
    meta.wrapped_key = Some(wrapped_key);
    meta.platform = Some(PlatformFactor {
        kind: enrolled.kind.to_string(),
        label: enrolled.label.clone(),
        sealed_secret: enrolled.sealed_secret,
        check: platform_check(&secret),
        created_at: now_ms().to_string(),
    });

    let encrypted_data = encrypt_bytes(&session.data_key, session.accounts.as_bytes())?;
    install_security_session(&meta, &session.data_key, session.accounts.as_str())?;
    persist_vault_meta(app, &meta, &encrypted_data)?;

    Ok(HardwareEnableResult {
        meta,
        encrypted_data,
        recovery_code: String::new(),
        label: enrolled.label,
    })
}

fn prompt_password_for_security(
    app: &AppHandle,
    title: &str,
    message: &str,
) -> Result<Zeroizing<String>, String> {
    let answer = prompt_native_password(app, "confirm", title, message)?;
    Ok(Zeroizing::new(answer.password.to_string()))
}

#[tauri::command]
async fn hardware_enable_native(app: AppHandle) -> Result<HardwareEnableResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let password = prompt_password_for_security(
            &app,
            "Enable security key",
            "Enter your master password, then touch your USB security key when it blinks.",
        )?;
        with_attempt_gate(|| hardware_enable_inner(&app, password.to_string()))
    })
    .await
    .map_err(|error| format!("Security key task failed: {error}"))?
}

#[tauri::command]
async fn hardware_disable_native(app: AppHandle) -> Result<VaultInitResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let password = prompt_password_for_security(
            &app,
            "Remove security key",
            "Enter your master password to remove the security-key requirement from this vault.",
        )?;
        with_attempt_gate(|| hardware_disable_inner(&app, password.to_string()))
    })
    .await
    .map_err(|error| format!("Security key task failed: {error}"))?
}

#[tauri::command]
async fn hardware_rotate_native(app: AppHandle) -> Result<HardwareEnableResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let password = prompt_password_for_security(
            &app,
            "Replace security key",
            "Enter your master password, then touch the replacement security key when it blinks.",
        )?;
        with_attempt_gate(|| hardware_rotate_inner(&app, password.to_string()))
    })
    .await
    .map_err(|error| format!("Security key task failed: {error}"))?
}

#[tauri::command]
async fn recovery_regenerate_native(app: AppHandle) -> Result<RecoveryCodeResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let password = prompt_password_for_security(
            &app,
            "New recovery code",
            "Enter your master password to generate a replacement recovery code. The old code stops working.",
        )?;
        with_attempt_gate(|| recovery_regenerate_inner(&app, password.to_string()))
    })
    .await
    .map_err(|error| format!("Recovery task failed: {error}"))?
}

#[tauri::command]
async fn platform_enable_native(app: AppHandle) -> Result<HardwareEnableResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let label = platform::label();
        let message = format!(
            "Enter your master password, then confirm it is you with {label}. A recovery code is created so a reset device cannot lock you out."
        );
        let password = prompt_password_for_security(&app, "Set up device unlock", &message)?;
        with_attempt_gate(|| platform_enable_inner(&app, password.to_string()))
    })
    .await
    .map_err(|error| format!("Device unlock task failed: {error}"))?
}

#[tauri::command]
async fn platform_disable_native(app: AppHandle) -> Result<VaultInitResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let password = prompt_password_for_security(
            &app,
            "Remove device unlock",
            "Enter your master password to remove the device-unlock requirement from this vault.",
        )?;
        with_attempt_gate(|| platform_disable_inner(&app, password.to_string()))
    })
    .await
    .map_err(|error| format!("Device unlock task failed: {error}"))?
}

#[tauri::command]
async fn platform_rotate_native(app: AppHandle) -> Result<HardwareEnableResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let label = platform::label();
        let message = format!(
            "Enter your master password, then confirm it is you with {label} again to replace the device key."
        );
        let password = prompt_password_for_security(&app, "Replace device unlock", &message)?;
        with_attempt_gate(|| platform_rotate_inner(&app, password.to_string()))
    })
    .await
    .map_err(|error| format!("Device unlock task failed: {error}"))?
}

/// Android only: true once if the device screen turned off since the previous
/// call. The webview uses it for the "lock only when the device locks" policy.
#[tauri::command]
fn device_screen_lock_seen() -> bool {
    platform::consume_screen_off()
}

#[tauri::command]
async fn vault_security_status(app: AppHandle) -> Result<SecurityStatus, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let meta = {
            let guard = SESSION
                .lock()
                .map_err(|_| "Vault state is unavailable.".to_string())?;
            match guard.as_ref() {
                Some(session) => session.meta.clone(),
                None => read_stored_vault(&app)?
                    .map(|stored| stored.meta)
                    .ok_or_else(|| "No vault is configured on this device.".to_string())?,
            }
        };
        validate_meta(&meta)?;
        Ok(SecurityStatus {
            platform_supported: hardware::platform_supported(),
            factor: meta
                .factor
                .clone()
                .unwrap_or_else(|| FACTOR_PASSWORD.to_string()),
            hardware: meta.hardware,
            has_recovery: meta.recovery.is_some(),
            device_unlock_supported: platform::available(),
            device_unlock_label: platform::label(),
            device_unlock: meta.platform,
        })
    })
    .await
    .map_err(|error| format!("Security status task failed: {error}"))?
}


fn parse_backup_payload(raw: &str) -> Result<(VaultMeta, String), String> {
    let parsed: Value = serde_json::from_str(raw)
        .map_err(|_| "The selected file is not a valid Steem Vault backup.".to_string())?;
    if parsed.get("format").and_then(Value::as_str) != Some("steem-vault-encrypted-backup") {
        return Err("The selected file is not a Steem Vault backup.".to_string());
    }
    let meta: VaultMeta = serde_json::from_value(
        parsed
            .get("meta")
            .cloned()
            .ok_or_else(|| "The backup is missing its vault metadata.".to_string())?,
    )
    .map_err(|_| "The backup has invalid vault metadata.".to_string())?;
    let encrypted_data = parsed
        .get("data")
        .and_then(Value::as_str)
        .ok_or_else(|| "The backup is missing its encrypted vault data.".to_string())?
        .to_string();
    validate_ciphertext(&encrypted_data)?;
    Ok((meta, encrypted_data))
}

/// Replace the device vault with an encrypted backup after the backup password
/// is entered in the isolated native window and the user approves a warning.
#[tauri::command]
async fn vault_restore_backup_native(
    app: AppHandle,
    backup: String,
    recovery_code: Option<String>,
) -> Result<Vec<AccountSummary>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let backup = Zeroizing::new(backup);
        let (meta, encrypted_data) = parse_backup_payload(backup.as_str())?;
        let using_recovery = recovery_code
            .as_deref()
            .map(|code| !code.trim().is_empty())
            .unwrap_or(false);
        let message = if using_recovery {
            "Enter the master password that protects this backup. Its recovery code is used after the password is verified."
        } else {
            match meta.factor.as_deref() {
                Some(FACTOR_HARDWARE) if meta.version == VAULT_VERSION => {
                    "Enter the master password that protects this backup, then touch its security key when it blinks."
                }
                Some(FACTOR_PLATFORM) if meta.version == VAULT_VERSION => {
                    "Enter the master password that protects this backup, then confirm it is you on this device."
                }
                _ => "Enter the master password that protects this backup.",
            }
        };
        let answer = prompt_native_password(&app, "confirm", "Restore encrypted backup", message)?;
        with_attempt_gate(|| {
            let path = lockout_path(&app)?;
            ensure_not_locked(&path)?;
            let fingerprint = vault_fingerprint(&meta, &encrypted_data)?;
            let accounts = match vault_preview_blocking(
                answer.password.to_string(),
                meta.clone(),
                encrypted_data.clone(),
                recovery_code,
            ) {
                Ok(accounts) => accounts,
                Err(err) => {
                    let state = record_failure(&path);
                    return Err(attempt_message(err, &state));
                }
            };
            let approved = app
                .dialog()
                .message(
                    "Replace the vault on this device with this backup?\n\nThe device vault identity will be changed to the backup's identity.",
                )
                .title("Restore encrypted backup?")
                .kind(MessageDialogKind::Warning)
                .buttons(MessageDialogButtons::OkCancelCustom(
                    "Replace".to_string(),
                    "Cancel".to_string(),
                ))
                .blocking_show();
            if !approved {
                return Err("Backup restore cancelled.".to_string());
            }
            lock_session();
            write_stored_vault(&app, &meta, &encrypted_data)?;
            write_vault_identity(&app, &fingerprint)?;
            clear_failures(&path);
            Ok(accounts)
        })
    })
    .await
    .map_err(|error| format!("Vault task failed: {error}"))?
}

/// Return the account names and key presence for the unlocked vault.
#[tauri::command]
fn vault_list_accounts() -> Result<Vec<AccountSummary>, String> {
    let guard = SESSION
        .lock()
        .map_err(|_| "Vault state is unavailable.".to_string())?;
    let session = guard
        .as_ref()
        .ok_or_else(|| "Vault is locked.".to_string())?;
    let (_, accounts) = normalize_vault_json(session.accounts.as_str())?;
    Ok(account_summaries(&accounts))
}

fn describe_key_roles(keys: &AccountKeysInput) -> String {
    let mut roles = Vec::new();
    for (role, wif) in [
        ("owner", &keys.owner),
        ("active", &keys.active),
        ("posting", &keys.posting),
        ("memo", &keys.memo),
    ] {
        if wif
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .is_some()
        {
            roles.push(role);
        }
    }
    roles.join(", ")
}

fn validate_account_keys(keys: &AccountKeysInput) -> Result<(), String> {
    let mut found = false;
    for (role, wif) in [
        ("owner", &keys.owner),
        ("active", &keys.active),
        ("posting", &keys.posting),
        ("memo", &keys.memo),
    ] {
        if let Some(wif) = wif {
            let wif = wif.trim();
            if !wif.is_empty() {
                found = true;
                PrivateKey::from_wif(wif)
                    .map_err(|_| format!("The {role} key is not a valid WIF."))?;
            }
        }
    }
    if !found {
        return Err("No valid private keys were provided.".to_string());
    }
    Ok(())
}

/// Merge keys into an account and re-seal the vault. The webview only receives
/// ciphertext; the merged WIFs stay in Rust.
fn merge_account_keys(
    session: &mut VaultSession,
    username: &str,
    keys: &AccountKeysInput,
) -> Result<VaultInitResult, String> {
    let (mut normalized, accounts) = normalize_vault_json(session.accounts.as_str())?;
    let mut account = accounts.get(username).cloned().unwrap_or_else(|| json!({}));
    for (role, wif) in [
        ("owner", &keys.owner),
        ("active", &keys.active),
        ("posting", &keys.posting),
        ("memo", &keys.memo),
    ] {
        if let Some(wif) = wif {
            let wif = wif.trim();
            if !wif.is_empty() {
                account[role] = json!(wif);
            }
        }
    }
    normalized["accounts"][username] = account;
    normalized["updatedAt"] = json!(now_ms().to_string());
    let next_accounts = Zeroizing::new(normalized.to_string());
    let encrypted_data = encrypt_bytes(&session.key, next_accounts.as_bytes())?;
    session.accounts = next_accounts;
    Ok(VaultInitResult {
        meta: session.meta.clone(),
        encrypted_data,
    })
}

fn verify_import_keys(
    account: &Value,
    username: &str,
    keys: &AccountKeysInput,
) -> Result<(), String> {
    let mut found = false;
    for (role, wif) in [
        ("owner", &keys.owner),
        ("active", &keys.active),
        ("posting", &keys.posting),
        ("memo", &keys.memo),
    ] {
        if let Some(wif) = wif {
            let wif = wif.trim();
            if wif.is_empty() {
                continue;
            }
            found = true;
            let key = PrivateKey::from_wif(wif)
                .map_err(|_| format!("The {role} key is not a valid WIF."))?;
            let public = key
                .public_key()
                .map_err(|error| error.to_string())?
                .to_string();
            let expected: Vec<String> = if role == "memo" {
                account
                    .get("memo_key")
                    .and_then(Value::as_str)
                    .map(|value| vec![value.to_string()])
                    .unwrap_or_default()
            } else {
                account
                    .get(role)
                    .and_then(|authority| authority.get("key_auths"))
                    .and_then(Value::as_array)
                    .map(|pairs| {
                        pairs
                            .iter()
                            .filter_map(|pair| {
                                pair.get(0).and_then(Value::as_str).map(str::to_string)
                            })
                            .collect()
                    })
                    .unwrap_or_default()
            };
            if !expected.contains(&public) {
                return Err(format!(
                    "The {role} key does not match @{username}'s {role} authority."
                ));
            }
        }
    }
    if !found {
        return Err("The file does not contain any private keys.".to_string());
    }
    Ok(())
}

/// Test-only: the UI imports keys from a native file dialog instead.
#[cfg(test)]
#[tauri::command]
fn vault_add_account(username: String, keys: AccountKeysInput) -> Result<VaultInitResult, String> {
    let username = normalize_account_name(&username)?;
    validate_account_keys(&keys)?;
    let mut guard = SESSION
        .lock()
        .map_err(|_| "Vault state is unavailable.".to_string())?;
    let session = guard
        .as_mut()
        .ok_or_else(|| "Vault is locked.".to_string())?;
    merge_account_keys(session, &username, &keys)
}

fn read_picked_file(
    app: &AppHandle,
    file: tauri_plugin_fs::FilePath,
    max_bytes: usize,
) -> Result<Vec<u8>, String> {
    let mut raw = Vec::new();
    match file {
        tauri_plugin_fs::FilePath::Path(path) => {
            let handle = fs::File::open(&path)
                .map_err(|error| format!("Unable to open the selected file: {error}"))?;
            if let Ok(metadata) = handle.metadata() {
                if metadata.len() > max_bytes as u64 {
                    return Err(format!(
                        "The selected file is too large (maximum {} KiB).",
                        max_bytes / 1024
                    ));
                }
            }
            handle
                .take(max_bytes as u64 + 1)
                .read_to_end(&mut raw)
                .map_err(|error| format!("Unable to read the selected file: {error}"))?;
        }
        uri => {
            let mut options = FsOpenOptions::new();
            options.read(true);
            let handle = app
                .fs()
                .open(uri, options)
                .map_err(|error| format!("Unable to open the selected file: {error}"))?;
            handle
                .take(max_bytes as u64 + 1)
                .read_to_end(&mut raw)
                .map_err(|error| format!("Unable to read the selected file: {error}"))?;
        }
    }
    if raw.len() > max_bytes {
        return Err(format!(
            "The selected file is too large (maximum {} KiB).",
            max_bytes / 1024
        ));
    }
    Ok(raw)
}

#[derive(Deserialize, Default)]
struct KeychainAccountKeys {
    #[serde(default)]
    owner: Option<String>,
    #[serde(default)]
    active: Option<String>,
    #[serde(default)]
    posting: Option<String>,
    #[serde(default)]
    memo: Option<String>,
}

impl Drop for KeychainAccountKeys {
    fn drop(&mut self) {
        for value in [
            &mut self.owner,
            &mut self.active,
            &mut self.posting,
            &mut self.memo,
        ]
        .into_iter()
        .flatten()
        {
            value.zeroize();
        }
    }
}

#[derive(Deserialize)]
struct KeychainAccount {
    name: String,
    #[serde(default)]
    keys: KeychainAccountKeys,
}

#[derive(Deserialize)]
struct KeychainExport {
    #[serde(default)]
    list: Vec<KeychainAccount>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct KeychainImportedAccount {
    username: String,
    roles: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct KeychainImportResult {
    meta: VaultMeta,
    encrypted_data: String,
    accounts: Vec<KeychainImportedAccount>,
    skipped: Vec<String>,
}

fn decrypt_keychain_export(raw: &str, password: &str) -> Result<KeychainExport, String> {
    use aes::cipher::{block_padding::Pkcs7, BlockDecryptMut, KeyIvInit};
    use pbkdf2::pbkdf2_hmac;
    use sha1::Sha1;

    let raw = raw.trim().trim_start_matches('\u{feff}');
    if raw.len() < 65 {
        return Err("The selected file is not a valid SteemKeychain export.".to_string());
    }
    let salt = hex::decode(&raw[..32])
        .map_err(|_| "The SteemKeychain export has an invalid salt.".to_string())?;
    let iv = hex::decode(&raw[32..64])
        .map_err(|_| "The SteemKeychain export has an invalid IV.".to_string())?;
    if salt.len() != 16 || iv.len() != 16 {
        return Err("The SteemKeychain export has invalid encryption parameters.".to_string());
    }
    let encoded: String = raw[64..].chars().filter(|ch| !ch.is_whitespace()).collect();
    let ciphertext = STANDARD
        .decode(encoded.as_bytes())
        .map_err(|_| "The SteemKeychain export has invalid ciphertext.".to_string())?;
    let mut key = Zeroizing::new([0u8; 32]);
    pbkdf2_hmac::<Sha1>(password.as_bytes(), &salt, 100, &mut *key);
    let mut data = Zeroizing::new(ciphertext);
    let decryptor = cbc::Decryptor::<aes::Aes256>::new_from_slices(&*key, &iv)
        .map_err(|_| "The SteemKeychain export has invalid encryption parameters.".to_string())?;
    let plaintext = decryptor
        .decrypt_padded_mut::<Pkcs7>(&mut data[..])
        .map_err(|_| {
            "The SteemKeychain password is incorrect or the export is corrupted.".to_string()
        })?;
    serde_json::from_slice::<KeychainExport>(plaintext)
        .map_err(|_| "The decrypted SteemKeychain export is not valid.".to_string())
}

fn keychain_expected_keys(account: &Value, role: &str) -> Vec<String> {
    if role == "memo" {
        account
            .get("memo_key")
            .and_then(Value::as_str)
            .map(|value| vec![value.to_string()])
            .unwrap_or_default()
    } else {
        account
            .get(role)
            .and_then(|authority| authority.get("key_auths"))
            .and_then(Value::as_array)
            .map(|pairs| {
                pairs
                    .iter()
                    .filter_map(|pair| pair.get(0).and_then(Value::as_str).map(str::to_string))
                    .collect()
            })
            .unwrap_or_default()
    }
}

fn keychain_key_matches(account: &Value, role: &str, wif: &str) -> bool {
    let Ok(key) = PrivateKey::from_wif(wif.trim()) else {
        return false;
    };
    let Ok(public) = key.public_key() else {
        return false;
    };
    // Compare the decoded key, not the display string: mainnet authorities use
    // the STM prefix while the testnet uses TST for the same key material.
    keychain_expected_keys(account, role)
        .iter()
        .filter_map(|expected| expected.parse::<PublicKey>().ok())
        .any(|expected| expected == public)
}

fn keychain_keys_for(
    account: &Value,
    username: &str,
    keys: &KeychainAccountKeys,
) -> (AccountKeysInput, Vec<String>, Vec<String>) {
    let mut imported = AccountKeysInput {
        owner: None,
        active: None,
        posting: None,
        memo: None,
    };
    let mut roles = Vec::new();
    let mut skipped = Vec::new();
    for (role, wif) in [
        ("owner", &keys.owner),
        ("active", &keys.active),
        ("posting", &keys.posting),
        ("memo", &keys.memo),
    ] {
        let Some(wif) = wif else { continue };
        if wif.trim().is_empty() {
            continue;
        }
        if keychain_key_matches(account, role, wif) {
            let value = Some(wif.clone());
            match role {
                "owner" => imported.owner = value,
                "active" => imported.active = value,
                "posting" => imported.posting = value,
                "memo" => imported.memo = value,
                _ => {}
            }
            roles.push(role.to_string());
        } else {
            skipped.push(format!(
                "@{username}: {role} key does not match the on-chain authority"
            ));
        }
    }
    (imported, roles, skipped)
}

fn import_account_file_blocking(
    app: AppHandle,
    node_url: String,
) -> Result<VaultImportResult, String> {
    let node_url = ensure_trusted_node(&node_url)?;
    let file = app
        .dialog()
        .file()
        .add_filter("JSON", &["json"])
        .set_title("Select account key file")
        .blocking_pick_file();
    let file = match file {
        Some(file) => file,
        None => return Err("Import cancelled.".to_string()),
    };
    let raw = read_picked_file(&app, file, 65_536)?;
    let raw = String::from_utf8(raw).map_err(|_| "The key file is not valid UTF-8.".to_string())?;
    let file: ImportFile =
        serde_json::from_str(&raw).map_err(|_| "The key file is not valid JSON.".to_string())?;
    let username = normalize_account_name(&file.username)?;
    let keys = AccountKeysInput {
        owner: file.owner,
        active: file.active,
        posting: file.posting,
        memo: file.memo,
    };
    validate_account_keys(&keys)?;

    let client = RpcClient::new(node_url).map_err(|error| error.to_string())?;
    let accounts = client
        .get_accounts(&[username.as_str()])
        .map_err(|error| error.to_string())?;
    let account = accounts
        .first()
        .ok_or_else(|| format!("Account @{username} was not found on the selected node."))?;
    verify_import_keys(account, &username, &keys)?;

    let roles = describe_key_roles(&keys);
    let approved = app
            .dialog()
            .message(format!(
                "Import keys for @{username}?\n\nRoles: {roles}\n\nRust will encrypt them with your master password."
            ))
            .title("Import account keys?")
            .kind(MessageDialogKind::Warning)
            .buttons(MessageDialogButtons::OkCancelCustom(
                "Import".to_string(),
                "Cancel".to_string(),
            ))
            .blocking_show();
    if !approved {
        return Err("Import cancelled.".to_string());
    }

    let mut guard = SESSION
        .lock()
        .map_err(|_| "Vault state is unavailable.".to_string())?;
    let session = guard
        .as_mut()
        .ok_or_else(|| "Vault is locked.".to_string())?;
    let created = merge_account_keys(session, &username, &keys)?;
    if let Err(error) = write_stored_vault(&app, &created.meta, &created.encrypted_data) {
        lock_session();
        return Err(error);
    }
    let fingerprint = vault_fingerprint(&created.meta, &created.encrypted_data)?;
    if let Err(error) = write_vault_identity(&app, &fingerprint) {
        lock_session();
        return Err(error);
    }
    Ok(VaultImportResult {
        meta: created.meta,
        encrypted_data: created.encrypted_data,
        username,
    })
}

/// Import an account from a JSON key file. The file is selected and read by
/// Rust, so the WIFs never enter the webview.
#[tauri::command]
async fn vault_import_account_file(
    app: AppHandle,
    node_url: String,
) -> Result<VaultImportResult, String> {
    let result =
        tauri::async_runtime::spawn_blocking(move || import_account_file_blocking(app, node_url))
            .await
            .map_err(|error| format!("Import task failed: {error}"))?;
    if let Err(error) = &result {
        eprintln!("[vault-import] {error}");
    }
    result
}

/// Split pasted text into candidate keys. One key per line is the documented
/// form, but commas and spaces work too.
fn split_pasted_keys(raw: &str) -> Vec<&str> {
    raw.split(|character: char| character.is_whitespace() || character == ',' || character == ';')
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .collect()
}

/// Store a pasted WIF in the first empty slot for its role.
fn assign_pasted_key(keys: &mut AccountKeysInput, role: &str, wif: &str) {
    let slot = match role {
        "owner" => &mut keys.owner,
        "active" => &mut keys.active,
        "posting" => &mut keys.posting,
        _ => &mut keys.memo,
    };
    if slot.is_none() {
        *slot = Some(wif.to_string());
    }
}

/// Read keys from the native prompt, match each one to the account's on-chain
/// authority, and store the matches. The keys only ever exist in Rust.
fn import_pasted_keys_blocking(
    app: AppHandle,
    node_url: String,
    account_hint: Option<String>,
) -> Result<PastedKeyImportResult, String> {
    let node_url = ensure_trusted_node(&node_url)?;
    let (account, raw) = prompt_native_keys(&app, account_hint.as_deref().unwrap_or(""))?;
    let username = normalize_account_name(&account)?;
    let raw = Zeroizing::new(raw);

    let candidates = split_pasted_keys(&raw);
    if candidates.is_empty() {
        return Err("Paste at least one private key.".to_string());
    }

    let client = RpcClient::new(node_url).map_err(|error| error.to_string())?;
    let accounts = client
        .get_accounts(&[username.as_str()])
        .map_err(|error| error.to_string())?;
    let account = accounts
        .first()
        .ok_or_else(|| format!("@{username} was not found on the selected node."))?;

    let mut keys = AccountKeysInput::default();
    let mut roles: Vec<String> = Vec::new();
    let mut skipped: Vec<String> = Vec::new();
    for (index, candidate) in candidates.iter().enumerate() {
        if PrivateKey::from_wif(candidate).is_err() {
            skipped.push(format!(
                "Entry {} is not a valid Steem private key (WIF).",
                index + 1
            ));
            continue;
        }
        let mut matched = false;
        for role in ["owner", "active", "posting", "memo"] {
            if !keychain_key_matches(account, role, candidate) {
                continue;
            }
            assign_pasted_key(&mut keys, role, candidate);
            if !roles.iter().any(|value| value == role) {
                roles.push(role.to_string());
            }
            matched = true;
        }
        if !matched {
            skipped.push(format!(
                "Entry {} does not match any key authority of @{username}.",
                index + 1
            ));
        }
    }

    if roles.is_empty() {
        return Err(format!(
            "None of the pasted keys match @{username}'s on-chain authorities."
        ));
    }

    let mut summary = format!(
        "Save keys for @{username}?\n\nRoles: {}\n\nRust will encrypt them with your master password.",
        roles.join(", ")
    );
    if roles.iter().any(|role| role == "owner") {
        summary.push_str("\n\n⚠ The owner key can change all other keys. Keep it offline.");
    }
    if !skipped.is_empty() {
        summary.push_str("\n\nSkipped:");
        for line in skipped.iter().take(5) {
            summary.push_str(&format!("\n• {line}"));
        }
    }
    let approved = app
        .dialog()
        .message(summary)
        .title("Save pasted keys?")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            "Save".to_string(),
            "Cancel".to_string(),
        ))
        .blocking_show();
    if !approved {
        return Err("Key import cancelled.".to_string());
    }

    let mut guard = SESSION
        .lock()
        .map_err(|_| "Vault state is unavailable.".to_string())?;
    let session = guard
        .as_mut()
        .ok_or_else(|| "Vault is locked.".to_string())?;
    let created = merge_account_keys(session, &username, &keys)?;
    if let Err(error) = write_stored_vault(&app, &created.meta, &created.encrypted_data) {
        lock_session();
        return Err(error);
    }
    let fingerprint = vault_fingerprint(&created.meta, &created.encrypted_data)?;
    if let Err(error) = write_vault_identity(&app, &fingerprint) {
        lock_session();
        return Err(error);
    }
    Ok(PastedKeyImportResult {
        meta: created.meta,
        encrypted_data: created.encrypted_data,
        username,
        roles,
        skipped,
    })
}

/// Save private keys pasted into the native prompt. Useful when the user has
/// no `.json` or `.kc` file to pick, which is the usual case on phones.
#[tauri::command]
async fn vault_import_pasted_keys(
    app: AppHandle,
    node_url: String,
    account: Option<String>,
) -> Result<PastedKeyImportResult, String> {
    let result = tauri::async_runtime::spawn_blocking(move || {
        import_pasted_keys_blocking(app, node_url, account)
    })
    .await
    .map_err(|error| format!("Import task failed: {error}"))?;
    if let Err(error) = &result {
        eprintln!("[vault-pasted-keys] {error}");
    }
    result
}

/// Import one or more accounts from a SteemKeychain `.kc` export. The file and
/// its password are processed entirely in Rust; only summaries are returned.
#[tauri::command]
async fn vault_import_keychain_file(
    app: AppHandle,
    node_url: String,
    keychain_password: String,
) -> Result<KeychainImportResult, String> {
    let node_url = ensure_trusted_node(&node_url)?;
    let password = Zeroizing::new(keychain_password);
    let result = tauri::async_runtime::spawn_blocking(move || {
        let file = app
            .dialog()
            .file()
            .add_filter("SteemKeychain", &["kc"])
            .set_title("Select SteemKeychain export")
            .blocking_pick_file();
        let file = match file {
            Some(file) => file,
            None => return Err("Import cancelled.".to_string()),
        };
        let raw = read_picked_file(&app, file, 1_048_576)?;
        let raw = String::from_utf8(raw)
            .map_err(|_| "The SteemKeychain export is not valid UTF-8.".to_string())?;
        let export = decrypt_keychain_export(&raw, &password)?;
        if export.list.is_empty() {
            return Err("The SteemKeychain export contains no accounts.".to_string());
        }

        let usernames = export
            .list
            .iter()
            .map(|account| normalize_account_name(&account.name))
            .collect::<std::result::Result<Vec<_>, _>>()?;
        let refs = usernames.iter().map(String::as_str).collect::<Vec<_>>();
        let client = RpcClient::new(node_url).map_err(|error| error.to_string())?;
        let on_chain = client
            .get_accounts(&refs)
            .map_err(|error| error.to_string())?;

        let mut prepared = Vec::new();
        let mut skipped = Vec::new();
        for account in &export.list {
            let username = normalize_account_name(&account.name)?;
            let Some(chain_account) = on_chain.iter().find(|value| {
                value
                    .get("name")
                    .and_then(Value::as_str)
                    .map(|name| name.eq_ignore_ascii_case(&username))
                    .unwrap_or(false)
            }) else {
                skipped.push(format!("@{username}: account not found on the selected node"));
                continue;
            };
            let (keys, roles, mut account_skipped) =
                keychain_keys_for(chain_account, &username, &account.keys);
            skipped.append(&mut account_skipped);
            if roles.is_empty() {
                skipped.push(format!("@{username}: no keys matched the on-chain authority"));
                continue;
            }
            prepared.push((username, keys, roles));
        }

        if prepared.is_empty() {
            let details = skipped
                .iter()
                .take(10)
                .map(|line| format!("\n• {line}"))
                .collect::<String>();
            return Err(format!(
                "No SteemKeychain keys matched the on-chain authorities.{details}"
            ));
        }

        let mut summary = format!(
            "Import {} account(s) from SteemKeychain?\n\nThe keys will be encrypted with your Steem Vault master password.",
            prepared.len()
        );
        for (username, _, roles) in &prepared {
            summary.push_str(&format!("\n\n@{username}: {}", roles.join(", ")));
        }
        if !skipped.is_empty() {
            summary.push_str("\n\nSkipped keys:");
            for line in skipped.iter().take(10) {
                summary.push_str(&format!("\n• {line}"));
            }
        }
        let approved = app
            .dialog()
            .message(summary)
            .title("Import SteemKeychain accounts?")
            .kind(MessageDialogKind::Warning)
            .buttons(MessageDialogButtons::OkCancelCustom(
                "Import".to_string(),
                "Cancel".to_string(),
            ))
            .blocking_show();
        if !approved {
            return Err("Import cancelled.".to_string());
        }

        let mut imported = Vec::new();
        let created = {
            let mut guard = SESSION
                .lock()
                .map_err(|_| "Vault state is unavailable.".to_string())?;
            let session = guard
                .as_mut()
                .ok_or_else(|| "Vault is locked.".to_string())?;
            let mut last = None;
            for (username, keys, roles) in prepared {
                last = Some(merge_account_keys(session, &username, &keys)?);
                imported.push(KeychainImportedAccount { username, roles });
            }
            last.ok_or_else(|| "No accounts were imported.".to_string())?
        };

        if let Err(error) = write_stored_vault(&app, &created.meta, &created.encrypted_data) {
            lock_session();
            return Err(error);
        }
        let fingerprint = vault_fingerprint(&created.meta, &created.encrypted_data)?;
        if let Err(error) = write_vault_identity(&app, &fingerprint) {
            lock_session();
            return Err(error);
        }
        Ok(KeychainImportResult {
            meta: created.meta,
            encrypted_data: created.encrypted_data,
            accounts: imported,
            skipped,
        })
    })
    .await
    .map_err(|error| format!("Import task failed: {error}"))?;
    if let Err(error) = &result {
        eprintln!("[vault-keychain-import] {error}");
    }
    result
}

fn remove_account_blocking(username: String) -> Result<VaultInitResult, String> {
    let username = normalize_account_name(&username)?;
    let mut guard = SESSION
        .lock()
        .map_err(|_| "Vault state is unavailable.".to_string())?;
    let session = guard
        .as_mut()
        .ok_or_else(|| "Vault is locked.".to_string())?;
    let (mut normalized, _) = normalize_vault_json(session.accounts.as_str())?;
    if let Some(accounts) = normalized
        .get_mut("accounts")
        .and_then(Value::as_object_mut)
    {
        accounts.remove(&username);
    }
    normalized["updatedAt"] = json!(now_ms().to_string());
    let next_accounts = Zeroizing::new(normalized.to_string());
    let encrypted_data = encrypt_bytes(&session.key, next_accounts.as_bytes())?;
    session.accounts = next_accounts;
    Ok(VaultInitResult {
        meta: session.meta.clone(),
        encrypted_data,
    })
}

/// Remove an account and re-seal the vault after a native confirmation.
#[tauri::command]
async fn vault_remove_account(app: AppHandle, username: String) -> Result<VaultInitResult, String> {
    let username = normalize_account_name(&username)?;
    tauri::async_runtime::spawn_blocking(move || {
        let password = prompt_native_password(
            &app,
            "confirm",
            "Confirm master password",
            &format!("Enter your master password to remove @{username} from this device."),
        )?;
        verify_active_password(&password.password)?;
        let approved = app
            .dialog()
            .message(format!(
                "Remove @{username} from this device?\n\nThe encrypted private keys will be deleted."
            ))
            .title("Remove account?")
            .kind(MessageDialogKind::Warning)
            .buttons(MessageDialogButtons::OkCancelCustom(
                "Remove".to_string(),
                "Cancel".to_string(),
            ))
            .blocking_show();
        if !approved {
            return Err("Removal cancelled.".to_string());
        }
        let result = remove_account_blocking(username)?;
        if let Err(error) = write_stored_vault(&app, &result.meta, &result.encrypted_data) {
            lock_session();
            return Err(error);
        }
        let fingerprint = vault_fingerprint(&result.meta, &result.encrypted_data)?;
        if let Err(error) = write_vault_identity(&app, &fingerprint) {
            lock_session();
            return Err(error);
        }
        Ok(result)
    })
    .await
    .map_err(|error| format!("Removal task failed: {error}"))?
}

/// Return the STM public key for a loaded role, or `None` when it is absent.
#[tauri::command]
fn vault_public_key(username: String, role: String) -> Result<Option<String>, String> {
    let username = normalize_account_name(&username)?;
    validate_role(&role)?;
    let guard = SESSION
        .lock()
        .map_err(|_| "Vault state is unavailable.".to_string())?;
    let session = guard
        .as_ref()
        .ok_or_else(|| "Vault is locked.".to_string())?;
    let (_, accounts) = normalize_vault_json(session.accounts.as_str())?;
    let wif = match account_wif(&accounts, &username, &role) {
        Ok(wif) => wif,
        Err(_) => return Ok(None),
    };
    let key = PrivateKey::from_wif(wif).map_err(|error| error.to_string())?;
    Ok(Some(
        key.public_key()
            .map_err(|error| error.to_string())?
            .to_string(),
    ))
}

/// Sign a 32-byte transaction digest with a loaded key. Test-only: the
/// webview must use `steem_sign_transaction` or `steem_build_sign_broadcast`,
/// both of which require a native confirmation.
#[cfg(test)]
#[tauri::command]
fn vault_sign_digest(username: String, role: String, digest_hex: String) -> Result<String, String> {
    let username = normalize_account_name(&username)?;
    validate_role(&role)?;
    let digest = hex::decode(digest_hex.trim())
        .map_err(|_| "The transaction digest is not valid hex.".to_string())?;
    if digest.len() != 32 {
        return Err("The transaction digest must be 32 bytes.".to_string());
    }
    let mut digest_bytes = [0u8; 32];
    digest_bytes.copy_from_slice(&digest);

    let guard = SESSION
        .lock()
        .map_err(|_| "Vault state is unavailable.".to_string())?;
    let session = guard
        .as_ref()
        .ok_or_else(|| "Vault is locked.".to_string())?;
    let (_, accounts) = normalize_vault_json(session.accounts.as_str())?;
    let wif = account_wif(&accounts, &username, &role)?;
    let key = PrivateKey::from_wif(wif).map_err(|error| error.to_string())?;
    key.sign_digest(&digest_bytes)
        .map(|signature| signature.to_hex())
        .map_err(|error| error.to_string())
}

/// Encrypt a memo with the account's memo key.
#[tauri::command]
fn vault_encrypt_memo(username: String, recipient: String, memo: String) -> Result<String, String> {
    let username = normalize_account_name(&username)?;
    let recipient: PublicKey = recipient
        .trim()
        .parse()
        .map_err(|_| "The recipient memo key is not a valid Steem public key.".to_string())?;
    if memo.len() > 2048 {
        return Err("The memo is too long.".to_string());
    }
    let guard = SESSION
        .lock()
        .map_err(|_| "Vault state is unavailable.".to_string())?;
    let session = guard
        .as_ref()
        .ok_or_else(|| "Vault is locked.".to_string())?;
    let (_, accounts) = normalize_vault_json(session.accounts.as_str())?;
    let wif = account_wif(&accounts, &username, "memo")?;
    let key = PrivateKey::from_wif(wif).map_err(|error| error.to_string())?;
    let nonce = Memo::random_nonce();
    Memo::encrypt(&key, &recipient, &memo, nonce).map_err(|error| error.to_string())
}

/// Decrypt a memo with the account's memo key. Test-only: the UI has no
/// decryption path, so this is not exposed to the webview.
#[cfg(test)]
#[tauri::command]
fn vault_decrypt_memo(username: String, memo: String) -> Result<String, String> {
    let username = normalize_account_name(&username)?;
    let guard = SESSION
        .lock()
        .map_err(|_| "Vault state is unavailable.".to_string())?;
    let session = guard
        .as_ref()
        .ok_or_else(|| "Vault is locked.".to_string())?;
    let (_, accounts) = normalize_vault_json(session.accounts.as_str())?;
    let wif = account_wif(&accounts, &username, "memo")?;
    let key = PrivateKey::from_wif(wif).map_err(|error| error.to_string())?;
    Memo::decrypt(&key, &memo).map_err(|error| error.to_string())
}

/// Operations that must re-authenticate with the master password inside Rust,
/// rather than relying only on the webview confirmation dialog.
fn requires_reauthentication(role: &str, operations: &[Operation]) -> bool {
    role == "owner"
        || operations.iter().any(|operation| {
            matches!(
                operation,
                Operation::AccountUpdate { .. }
                    | Operation::AccountWitnessProxy { .. }
                    | Operation::WitnessUpdate { .. }
                    | Operation::RequestAccountRecovery { .. }
                    | Operation::ChangeRecoveryAccount { .. }
                    | Operation::SetWithdrawVestingRoute { .. }
            )
        })
}

fn verify_active_password(password: &str) -> Result<(), String> {
    validate_password(password)?;
    let guard = SESSION
        .lock()
        .map_err(|_| "Vault state is unavailable.".to_string())?;
    let session = guard
        .as_ref()
        .ok_or_else(|| "Vault is locked.".to_string())?;
    let derived = derive_session_key(password, &session.meta)?;
    if password_matches(&derived, &session.meta) {
        Ok(())
    } else {
        Err("Master password is incorrect.".to_string())
    }
}

fn validate_role(role: &str) -> Result<(), String> {
    match role {
        "owner" | "active" | "posting" | "memo" => Ok(()),
        other => Err(format!("Unknown key role {other:?}.")),
    }
}

fn validate_node_url(node_url: &str) -> Result<(), String> {
    let trimmed = node_url.trim();
    if trimmed.len() > 2048 {
        return Err("Node URL is too long.".to_string());
    }
    if trimmed.starts_with("https://") {
        return Ok(());
    }
    if trimmed.starts_with("http://localhost") || trimmed.starts_with("http://127.0.0.1") {
        return Ok(());
    }
    Err("Node URL must use HTTPS (HTTP is only allowed for localhost).".to_string())
}

fn ensure_trusted_node(node_url: &str) -> Result<String, String> {
    validate_node_url(node_url)?;
    let normalized = normalize_node(node_url);
    if is_trusted_node(&normalized) {
        Ok(normalized)
    } else {
        Err("This node is not supported. Choose one of the built-in Steem nodes.".to_string())
    }
}

fn confirm_signing(
    app: &AppHandle,
    title: &str,
    message: &str,
    action_label: &str,
) -> Result<(), String> {
    let approved = app
        .dialog()
        .message(message.to_string())
        .title(title.to_string())
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            action_label.to_string(),
            "Cancel".to_string(),
        ))
        .blocking_show();
    if approved {
        Ok(())
    } else {
        Err("Signing was cancelled.".to_string())
    }
}

fn confirm_owner_authority(app: &AppHandle) -> Result<(), String> {
    let approved = app
        .dialog()
        .message(
            "Owner authority is the highest privilege and can change account ownership.\n\nContinue?",
        )
        .title("Owner authority warning")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            "Continue".to_string(),
            "Cancel".to_string(),
        ))
        .blocking_show();
    if approved {
        Ok(())
    } else {
        Err("Signing was cancelled.".to_string())
    }
}

/// Format a VESTS amount with its current SP equivalent. The raw chain amount
/// stays visible because it is the value actually signed.
fn format_vests_with_sp(vesting_shares: &Asset, ratio: Option<f64>) -> String {
    if let Some(ratio) = ratio {
        if vesting_shares.symbol == AssetSymbol::Vests {
            let vests = vesting_shares.amount as f64 / 1_000_000.0;
            let sp = vests * ratio;
            return format!("≈ {sp:.3} SP ({vesting_shares})");
        }
    }
    vesting_shares.to_string()
}

/// Fetch the live STEEM-per-VESTS ratio. Returns `None` when the node is
/// unavailable; the dialog then falls back to the raw VESTS amount.
fn fetch_vesting_ratio(client: &RpcClient) -> Option<f64> {
    let props: Value = client
        .call("condenser_api.get_dynamic_global_properties", json!([]))
        .ok()?;
    let fund: Asset = props
        .get("total_vesting_fund_steem")?
        .as_str()?
        .parse()
        .ok()?;
    let shares: Asset = props.get("total_vesting_shares")?.as_str()?.parse().ok()?;
    if fund.symbol != AssetSymbol::Steem || shares.symbol != AssetSymbol::Vests {
        return None;
    }
    let fund_steem = fund.amount as f64 / 10f64.powi(fund.precision() as i32);
    let shares_vests = shares.amount as f64 / 10f64.powi(shares.precision() as i32);
    if shares_vests <= 0.0 {
        return None;
    }
    let ratio = fund_steem / shares_vests;
    (ratio.is_finite() && ratio > 0.0 && ratio <= 1.0).then_some(ratio)
}

fn safe_text(value: &str, max_chars: usize) -> String {
    let mut output = String::new();
    for (index, ch) in value.chars().enumerate() {
        if index >= max_chars {
            output.push('…');
            break;
        }
        output.push(if ch.is_control() { ' ' } else { ch });
    }
    output.trim().to_string()
}

fn describe_authority(authority: &Authority) -> String {
    let keys = authority
        .key_auths
        .iter()
        .map(|(key, weight)| format!("{key}:{weight}"))
        .collect::<Vec<_>>()
        .join(",");
    let accounts = authority
        .account_auths
        .iter()
        .map(|(name, weight)| format!("@{name}:{weight}"))
        .collect::<Vec<_>>()
        .join(",");
    format!(
        "threshold={} keys=[{}] accounts=[{}]",
        authority.weight_threshold, keys, accounts
    )
}

/// Render every signed field in a bounded, single-line-per-operation form.
/// Control characters are stripped so an untrusted memo or payload cannot
/// forge extra lines in the native consent dialog.
fn describe_operations(operations: &[Operation], vesting_ratio: Option<f64>) -> String {
    let lines: Vec<String> = operations
        .iter()
        .map(|operation| match operation {
            Operation::Transfer {
                from,
                to,
                amount,
                memo,
            } => {
                let memo = if memo.is_empty() {
                    String::new()
                } else {
                    format!(" memo=\"{}\"", safe_text(memo, 300))
                };
                format!("• Transfer {amount} from @{from} to @{to}{memo}")
            }
            Operation::TransferToVesting { from, to, amount } => {
                format!("• Power up {amount} from @{from} for @{to}")
            }
            Operation::WithdrawVesting {
                account,
                vesting_shares,
            } => format!(
                "• Power down {} for @{account}",
                format_vests_with_sp(vesting_shares, vesting_ratio)
            ),
            Operation::DelegateVestingShares {
                delegator,
                delegatee,
                vesting_shares,
            } => format!(
                "• Delegate {} from @{delegator} to @{delegatee}",
                format_vests_with_sp(vesting_shares, vesting_ratio)
            ),
            Operation::Vote {
                voter,
                author,
                permlink,
                weight,
            } => format!("• Vote {weight} bp by @{voter} on @{author}/{permlink}"),
            Operation::Comment {
                parent_author,
                parent_permlink,
                author,
                permlink,
                title,
                body,
                json_metadata,
            } => {
                let metadata = if json_metadata.is_empty() {
                    String::new()
                } else {
                    format!(" metadata=\"{}\"", safe_text(json_metadata, 200))
                };
                let title = safe_text(title, 120);
                let body = safe_text(body, 200);
                let body_len = body.len();
                if parent_author.is_empty() {
                    format!(
                        "• Post @{author}/{permlink} title=\"{title}\" body=\"{body}\" ({body_len} bytes){metadata}"
                    )
                } else {
                    format!(
                        "• Comment @{author}/{permlink} on @{parent_author}/{parent_permlink} title=\"{title}\" body=\"{body}\" ({body_len} bytes){metadata}"
                    )
                }
            }
            Operation::AccountUpdate {
                account,
                owner,
                active,
                posting,
                memo_key,
                json_metadata,
            } => {
                let mut parts = vec![format!("memo_key={memo_key}")];
                for (name, authority) in [
                    ("owner", owner),
                    ("active", active),
                    ("posting", posting),
                ] {
                    parts.push(format!(
                        "{name}={}",
                        authority
                            .as_ref()
                            .map(describe_authority)
                            .unwrap_or_else(|| "unchanged".to_string())
                    ));
                }
                if !json_metadata.is_empty() {
                    parts.push(format!(
                        "metadata=\"{}\"",
                        safe_text(json_metadata, 300)
                    ));
                }
                format!("• Account update @{account}: {}", parts.join("; "))
            }
            Operation::AccountWitnessVote {
                account,
                witness,
                approve,
            } => format!(
                "• {} witness @{witness} by @{account}",
                if *approve {
                    "Vote for"
                } else {
                    "Remove vote for"
                }
            ),
            Operation::AccountWitnessProxy { account, proxy } => {
                if proxy.is_empty() {
                    format!("• Clear witness proxy for @{account}")
                } else {
                    format!("• Set witness proxy for @{account} to @{proxy}")
                }
            }
            Operation::CustomJson {
                required_auths,
                required_posting_auths,
                id,
                json,
            } => {
                let auths = required_auths
                    .iter()
                    .chain(required_posting_auths.iter())
                    .map(|account| format!("@{account}"))
                    .collect::<Vec<_>>()
                    .join(",");
                format!(
                    "• Custom JSON id=\"{}\" auths=[{}] payload=\"{}\" ({} bytes)",
                    safe_text(id, 80),
                    auths,
                    safe_text(json, 500),
                    json.len()
                )
            }
            Operation::ClaimRewardBalance {
                account,
                reward_steem,
                reward_sbd,
                reward_vests,
            } => format!(
                "• Claim rewards for @{account}: {reward_steem}, {reward_sbd}, {}",
                format_vests_with_sp(reward_vests, vesting_ratio)
            ),
            Operation::TransferToSavings {
                from,
                to,
                amount,
                memo,
            } => {
                let memo = if memo.is_empty() {
                    String::new()
                } else {
                    format!(" memo=\"{}\"", safe_text(memo, 300))
                };
                format!("• Deposit {amount} from @{from} to @{to}'s savings{memo}")
            }
            Operation::TransferFromSavings {
                from,
                to,
                amount,
                memo,
                request_id,
            } => {
                let memo = if memo.is_empty() {
                    String::new()
                } else {
                    format!(" memo=\"{}\"", safe_text(memo, 300))
                };
                format!(
                    "• Withdraw {amount} from @{from}'s savings to @{to} (request {request_id}){memo}"
                )
            }
            Operation::RecurrentTransfer {
                from,
                to,
                amount,
                memo,
                recurrence,
                executions,
            } => {
                let memo = if memo.is_empty() {
                    String::new()
                } else {
                    format!(" memo=\"{}\"", safe_text(memo, 300))
                };
                format!(
                    "• Recurrent transfer {amount} from @{from} to @{to} every {recurrence} hours, {executions} executions{memo}"
                )
            }
            Operation::SetWithdrawVestingRoute {
                from_account,
                to_account,
                percent,
                auto_vest,
            } => format!(
                "• Route {:.2}% of @{from_account}'s power-down to @{to_account} ({})",
                *percent as f64 / 100.0,
                if *auto_vest {
                    "as SP"
                } else {
                    "as liquid STEEM"
                }
            ),
            Operation::WitnessUpdate {
                owner,
                url,
                block_signing_key,
                props,
                fee,
            } => format!(
                "• Update witness @{owner} url=\"{}\" block_signing_key={block_signing_key} fee={fee} props[creation_fee={}, max_block_size={}, sbd_interest={}]",
                safe_text(url, 300),
                props.account_creation_fee,
                props.maximum_block_size,
                props.sbd_interest_rate
            ),
            Operation::UpdateProposalVotes {
                voter,
                proposal_ids,
                approve,
            } => {
                let ids = proposal_ids
                    .iter()
                    .take(50)
                    .map(ToString::to_string)
                    .collect::<Vec<_>>()
                    .join(",");
                let suffix = if proposal_ids.len() > 50 { "…" } else { "" };
                format!(
                    "• {} proposals [{ids}{suffix}] by @{voter}",
                    if *approve {
                        "Support"
                    } else {
                        "Remove support for"
                    }
                )
            }
            Operation::ChangeRecoveryAccount {
                account_to_recover,
                new_recovery_account,
            } => format!(
                "• Change recovery partner for @{account_to_recover} to @{new_recovery_account}"
            ),
            Operation::RequestAccountRecovery {
                recovery_account,
                account_to_recover,
                new_owner_authority,
            } => format!(
                "• Request recovery of @{account_to_recover} via @{recovery_account} new_owner_authority[{}]",
                describe_authority(new_owner_authority)
            ),
            Operation::CancelTransferFromSavings { from, request_id } => {
                format!("• Cancel savings withdrawal {request_id} for @{from}")
            }
        })
        .collect();

    let mut output = String::new();
    for (index, line) in lines.iter().enumerate() {
        if index > 0 {
            output.push('\n');
        }
        for ch in line.chars() {
            output.push(if ch.is_control() { ' ' } else { ch });
        }
    }

    if output.chars().count() > 32_768 {
        let mut truncated: String = output.chars().take(32_768).collect();
        truncated.push_str("\n… output truncated");
        truncated
    } else {
        output
    }
}

fn decode_digest(value: &str) -> Result<[u8; 32], String> {
    let bytes = hex::decode(value.trim())
        .map_err(|_| "The transaction digest is not valid hex.".to_string())?;
    if bytes.len() != 32 {
        return Err("The transaction digest must be 32 bytes.".to_string());
    }
    let mut digest = [0u8; 32];
    digest.copy_from_slice(&bytes);
    Ok(digest)
}

/// Generic `condenser_api` read proxy. The webview never holds private keys.
#[tauri::command]
async fn steem_rpc_call(node_url: String, method: String, params: Value) -> Result<Value, String> {
    let node_url = ensure_trusted_node(&node_url)?;
    if !method.starts_with("condenser_api.") {
        return Err("Only condenser_api methods are allowed.".to_string());
    }
    if method.contains("broadcast") {
        return Err(
            "Broadcast methods must use the confirmed signing and broadcast path.".to_string(),
        );
    }
    if serde_json::to_vec(&params)
        .map_err(|error| error.to_string())?
        .len()
        > 1_048_576
    {
        return Err("The RPC parameters exceed the 1 MiB safety limit.".to_string());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let client = RpcClient::new(node_url).map_err(|error| error.to_string())?;
        client
            .call::<Value>(&method, params)
            .map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| format!("Steem RPC task failed: {error}"))?
}

/// Broadcast an already-signed transaction and return dsteem-compatible `{id}`.
#[tauri::command]
async fn steem_rpc_broadcast(
    app: AppHandle,
    node_url: String,
    transaction: Value,
) -> Result<Value, String> {
    let node_url = ensure_trusted_node(&node_url)?;
    if serde_json::to_vec(&transaction)
        .map_err(|error| error.to_string())?
        .len()
        > 1_048_576
    {
        return Err("The transaction exceeds the 1 MiB safety limit.".to_string());
    }
    let parsed = Transaction::from_json_value(&transaction).map_err(|error| error.to_string())?;
    if parsed.operations.len() > 100 {
        return Err("A transaction cannot contain more than 100 operations.".to_string());
    }
    if !parsed.extensions.is_empty() {
        return Err("Transactions with extensions are not supported.".to_string());
    }
    let bytes = parsed.serialize().map_err(|error| error.to_string())?;
    let transaction_id = steem_core::transaction_id(&bytes);

    tauri::async_runtime::spawn_blocking(move || {
        let client = RpcClient::new(node_url).map_err(|error| error.to_string())?;
        let vesting_ratio = fetch_vesting_ratio(&client);
        let summary = format!(
            "Transaction ID: {transaction_id}\n\n{}",
            describe_operations(&parsed.operations, vesting_ratio)
        );
        confirm_signing(&app, "Broadcast signed transaction?", &summary, "Broadcast")?;
        let response = client
            .call::<Value>("condenser_api.broadcast_transaction", json!([transaction]))
            .map_err(|error| error.to_string())?;
        let mut result = json!({ "id": transaction_id });
        if let Some(object) = response.as_object() {
            for (key, value) in object {
                result[key] = value.clone();
            }
        }
        Ok(result)
    })
    .await
    .map_err(|error| format!("Steem broadcast task failed: {error}"))?
}

/// Build, sign and optionally broadcast a transaction in Rust.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
async fn steem_build_sign_broadcast(
    app: AppHandle,
    node_url: String,
    username: String,
    role: String,
    operations: Vec<Value>,
    expiration_minutes: u32,
    broadcast: bool,
) -> Result<Value, String> {
    let node_url = ensure_trusted_node(&node_url)?;
    let username = normalize_account_name(&username)?;
    validate_role(&role)?;
    let operations = operations
        .iter()
        .map(Operation::from_tuple)
        .collect::<std::result::Result<Vec<_>, _>>()
        .map_err(|error| error.to_string())?;
    if operations.len() > 100 {
        return Err("A transaction cannot contain more than 100 operations.".to_string());
    }
    for operation in &operations {
        let size = serde_json::to_vec(&operation.to_tuple())
            .map_err(|error| error.to_string())?
            .len();
        if size > 8_192 {
            return Err("An operation exceeds the 8 KiB safety limit.".to_string());
        }
    }
    if requires_reauthentication(&role, &operations) {
        let password = prompt_native_password(
            &app,
            "confirm",
            "Confirm master password",
            "Enter your master password to authorize this operation.",
        )?;
        verify_active_password(&password.password)?;
    }
    let minutes = expiration_minutes.clamp(1, 60);
    let risk = if role == "owner" {
        "\n\n⚠ Owner authority can change account ownership."
    } else {
        ""
    };

    tauri::async_runtime::spawn_blocking(move || {
        let client = RpcClient::new(node_url.clone()).map_err(|error| error.to_string())?;
        let chain_id = resolve_chain_id(&client, &node_url);
        let prefix = chain_prefix(&node_url);
        let vesting_ratio = fetch_vesting_ratio(&client);
        let summary = format!(
            "Account: @{username}\nAuthority: {role}\nNode: {node_url}\nExpires in: {minutes} minute(s)\n\n{}\n\n{}{}",
            describe_operations(&operations, vesting_ratio),
            if broadcast {
                "This will sign and broadcast the transaction."
            } else {
                "This will sign the transaction."
            },
            risk
        );
        if role == "owner" {
            confirm_owner_authority(&app)?;
        }
        confirm_signing(
            &app,
            if broadcast {
                "Sign and broadcast transaction?"
            } else {
                "Sign transaction?"
            },
            &summary,
            if broadcast { "Sign & Send" } else { "Sign" },
        )?;
        let props = client
            .get_dynamic_global_properties()
            .map_err(|error| error.to_string())?;
        let transaction = Transaction::from_chain(
            props.head_block_number,
            &props.head_block_id,
            &props.time,
            minutes,
            operations,
        )
        .map_err(|error| error.to_string())?;

        let (signed, transaction_id) = {
            let guard = SESSION
                .lock()
                .map_err(|_| "Vault state is unavailable.".to_string())?;
            let session = guard
                .as_ref()
                .ok_or_else(|| "Vault is locked.".to_string())?;
            let (_, accounts) = normalize_vault_json(session.accounts.as_str())?;
            let wif = account_wif(&accounts, &username, &role)?;
            let key = PrivateKey::from_wif(wif).map_err(|error| error.to_string())?;
            let signed = transaction
                .sign(&key, &chain_id)
                .map_err(|error| error.to_string())?;
            let bytes = transaction.serialize().map_err(|error| error.to_string())?;
            (signed, steem_core::transaction_id(&bytes))
        };

        let mut result = json!({
            "id": transaction_id,
            "transaction": signed.to_json_value_with_prefix(prefix),
        });
        if broadcast {
            let response = client
                .broadcast_transaction_with_prefix(&signed, prefix)
                .map_err(|error| error.to_string())?;
            result["broadcast"] = response;
        }
        Ok(result)
    })
    .await
    .map_err(|error| format!("Steem transaction task failed: {error}"))?
}

/// Digest hex for a transaction JSON, used by multisig.
#[tauri::command]
async fn steem_transaction_fingerprint(
    transaction: Value,
    node_url: Option<String>,
) -> Result<String, String> {
    let parsed = Transaction::from_json_value(&transaction).map_err(|error| error.to_string())?;
    let bytes = parsed.serialize().map_err(|error| error.to_string())?;
    let chain_id = match node_url {
        Some(node_url) => {
            let node_url = ensure_trusted_node(&node_url)?;
            tauri::async_runtime::spawn_blocking(move || {
                let client = RpcClient::new(node_url.clone()).map_err(|error| error.to_string())?;
                Ok::<ChainId, String>(resolve_chain_id(&client, &node_url))
            })
            .await
            .map_err(|error| format!("Digest task failed: {error}"))??
        }
        None => ChainId::MAINNET,
    };
    let digest = steem_core::transaction_digest(&bytes, &chain_id);
    Ok(hex::encode(digest))
}

/// Recover the public key from a compact signature over a transaction digest.
#[tauri::command]
fn steem_recover_public_key(digest_hex: String, signature_hex: String) -> Result<String, String> {
    let digest = decode_digest(&digest_hex)?;
    let signature = Signature::from_hex(&signature_hex).map_err(|error| error.to_string())?;
    signature
        .recover(&digest)
        .map(|key| key.to_string())
        .map_err(|error| error.to_string())
}

/// Verify a compact signature against a digest and public key.
#[tauri::command]
fn steem_verify_signature(
    digest_hex: String,
    signature_hex: String,
    public_key: String,
) -> Result<bool, String> {
    let digest = decode_digest(&digest_hex)?;
    let signature = Signature::from_hex(&signature_hex).map_err(|error| error.to_string())?;
    let public_key: PublicKey = public_key
        .parse()
        .map_err(|error: steem_core::Error| error.to_string())?;
    Ok(signature.verify(&digest, public_key).is_ok())
}

#[tauri::command]
fn steem_validate_wif(wif: String) -> bool {
    PrivateKey::from_wif(&wif).is_ok()
}

#[tauri::command]
fn steem_public_key_from_wif(wif: String) -> Result<String, String> {
    let key = PrivateKey::from_wif(&wif).map_err(|error| error.to_string())?;
    key.public_key()
        .map(|public| public.to_string())
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn steem_validate_public_key(public_key: String) -> bool {
    public_key.trim().parse::<PublicKey>().is_ok()
}

/// Add a signature to an existing multisig transaction after a native review.
#[tauri::command]
async fn steem_sign_transaction(
    app: AppHandle,
    node_url: String,
    transaction: Value,
    username: String,
    role: String,
) -> Result<String, String> {
    let node_url = ensure_trusted_node(&node_url)?;
    let username = normalize_account_name(&username)?;
    validate_role(&role)?;
    let parsed = Transaction::from_json_value(&transaction).map_err(|error| error.to_string())?;
    if parsed.operations.len() > 100 {
        return Err("A transaction cannot contain more than 100 operations.".to_string());
    }
    if serde_json::to_vec(&transaction)
        .map_err(|error| error.to_string())?
        .len()
        > 1_048_576
    {
        return Err("The transaction exceeds the 1 MiB safety limit.".to_string());
    }
    if !parsed.extensions.is_empty() {
        return Err("Transactions with extensions are not supported.".to_string());
    }
    parsed
        .expiration_timestamp()
        .map_err(|error| error.to_string())?;
    if requires_reauthentication(&role, &parsed.operations) {
        let password = prompt_native_password(
            &app,
            "confirm",
            "Confirm master password",
            "Enter your master password to authorize this signature.",
        )?;
        verify_active_password(&password.password)?;
    }
    let risk = if role == "owner" {
        "\n\n⚠ Owner authority can change account ownership."
    } else {
        ""
    };

    tauri::async_runtime::spawn_blocking(move || {
        let client = RpcClient::new(node_url.clone()).ok();
        let chain_id = client
            .as_ref()
            .map(|client| resolve_chain_id(client, &node_url))
            .unwrap_or(ChainId::MAINNET);
        let vesting_ratio = client.as_ref().and_then(fetch_vesting_ratio);
        let summary = format!(
            "Account: @{username}\nAuthority: {role}\nExpires: {}\n\n{}\n\nThis adds a signature but does not broadcast.{}",
            parsed.expiration,
            describe_operations(&parsed.operations, vesting_ratio),
            risk
        );
        if role == "owner" {
            confirm_owner_authority(&app)?;
        }
        confirm_signing(&app, "Sign multisig transaction?", &summary, "Sign")?;
        let guard = SESSION
            .lock()
            .map_err(|_| "Vault state is unavailable.".to_string())?;
        let session = guard
            .as_ref()
            .ok_or_else(|| "Vault is locked.".to_string())?;
        let (_, accounts) = normalize_vault_json(session.accounts.as_str())?;
        let wif = account_wif(&accounts, &username, &role)?;
        let key = PrivateKey::from_wif(wif).map_err(|error| error.to_string())?;
        let digest = parsed
            .digest(&chain_id)
            .map_err(|error| error.to_string())?;
        key.sign_digest(&digest)
            .map(|signature| signature.to_hex())
            .map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| format!("Signing task failed: {error}"))?
}

/// Return whether a node is one of the built-in Steem nodes.
#[tauri::command]
fn steem_set_node(node_url: String) -> Result<bool, String> {
    validate_node_url(&node_url)?;
    let normalized = normalize_node(&node_url);
    Ok(is_trusted_node(&normalized))
}

/// Whether this build exposes the Steem testnet.
#[tauri::command]
fn steem_testnet_enabled() -> bool {
    testnet_enabled()
}

/// Clear the native session immediately. Safe to call from OS callbacks that
/// must not depend on the webview processing an event.
#[cfg(any(target_os = "windows", target_os = "macos", target_os = "linux"))]
fn prompt_native_password(
    app: &AppHandle,
    mode: &str,
    title: &str,
    message: &str,
) -> Result<NativePasswordAnswer, String> {
    let (sender, receiver) = mpsc::channel();
    {
        let mut guard = NATIVE_PASSWORD
            .lock()
            .map_err(|_| "Password prompt state is unavailable.".to_string())?;
        if guard.is_some() {
            return Err("A password prompt is already open.".to_string());
        }
        *guard = Some(NativePasswordRequest {
            mode: mode.to_string(),
            title: title.to_string(),
            message: message.to_string(),
            sender: sender.clone(),
        });
    }

    let height = if mode == "confirm" { 330.0 } else { 480.0 };
    let window = match WebviewWindowBuilder::new(
        app,
        "native-password",
        WebviewUrl::App("native-password.html".into()),
    )
    .title("Steem Vault")
    .inner_size(430.0, height)
    .resizable(false)
    .center()
    .always_on_top(true)
    .build()
    {
        Ok(window) => window,
        Err(error) => {
            if let Ok(mut guard) = NATIVE_PASSWORD.lock() {
                *guard = None;
            }
            return Err(format!("Unable to open the password window: {error}"));
        }
    };
    let _ = window.set_focus();
    // A user closing the window is a cancellation, not a five-minute wait.
    window.on_window_event(move |event| {
        if matches!(event, tauri::WindowEvent::Destroyed) {
            let _ = sender.send(None);
        }
    });

    let response = receiver.recv_timeout(Duration::from_secs(300));
    let _ = window.close();
    if let Ok(mut guard) = NATIVE_PASSWORD.lock() {
        *guard = None;
    }
    match response {
        Ok(Some((password, current))) => {
            let password = Zeroizing::new(password);
            if password.is_empty() {
                return Err("Enter your master password.".to_string());
            }
            validate_password(&password)?;
            let current = if current.is_empty() {
                None
            } else {
                Some(Zeroizing::new(current))
            };
            Ok(NativePasswordAnswer { password, current })
        }
        Ok(None) => Err("Password prompt cancelled.".to_string()),
        Err(_) => Err("Password prompt timed out.".to_string()),
    }
}

#[cfg(target_os = "android")]
static MOBILE_PASSWORD: Mutex<
    Option<(u64, mpsc::Sender<Result<(String, String, String), String>>)>,
> = Mutex::new(None);
#[cfg(target_os = "android")]
static MOBILE_PASSWORD_REQUEST: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

/// Android cannot create a second WebView window, so the prompt is an Android
/// AlertDialog. The dialog is owned by the Activity and the result is sent
/// directly to Rust through JNI; the wallet WebView never receives it.
#[cfg(target_os = "android")]
fn prompt_native_password(
    app: &AppHandle,
    mode: &str,
    title: &str,
    message: &str,
) -> Result<NativePasswordAnswer, String> {
    use std::sync::atomic::Ordering;

    let need_current = mode == "change";
    let need_confirm = mode == "setup" || mode == "change";
    let request_id = MOBILE_PASSWORD_REQUEST.fetch_add(1, Ordering::SeqCst);
    let (sender, receiver) = mpsc::channel();
    {
        let mut guard = MOBILE_PASSWORD
            .lock()
            .map_err(|_| "Password prompt state is unavailable.".to_string())?;
        if guard.is_some() {
            return Err("A password prompt is already open.".to_string());
        }
        *guard = Some((request_id, sender.clone()));
    }

    let title = title.to_string();
    let message = message.to_string();
    let fallback = sender;
    if let Err(error) = app.run_on_main_thread(move || {
        if let Err(error) =
            show_android_password_dialog(&title, &message, need_current, need_confirm, request_id)
        {
            eprintln!("[native-password] {error}");
            if let Ok(mut guard) = MOBILE_PASSWORD.lock() {
                if guard.as_ref().map(|(id, _)| *id) == Some(request_id) {
                    *guard = None;
                }
            }
            let _ = fallback.send(Err(error));
        }
    }) {
        if let Ok(mut guard) = MOBILE_PASSWORD.lock() {
            if guard.as_ref().map(|(id, _)| *id) == Some(request_id) {
                *guard = None;
            }
        }
        return Err(format!("Unable to open the password dialog: {error}"));
    }

    let response = receiver.recv_timeout(Duration::from_secs(300));
    if let Ok(mut guard) = MOBILE_PASSWORD.lock() {
        if guard.as_ref().map(|(id, _)| *id) == Some(request_id) {
            *guard = None;
        }
    }

    match response {
        Ok(Ok((password, confirm, current))) => {
            if password.is_empty() && confirm.is_empty() && current.is_empty() {
                return Err("Password prompt cancelled.".to_string());
            }
            let password = Zeroizing::new(password);
            validate_password(&password)?;
            if need_confirm {
                validate_new_password(&password)?;
                let confirm = Zeroizing::new(confirm);
                if *password != *confirm {
                    return Err("Passwords do not match.".to_string());
                }
            }
            let current = if current.is_empty() {
                None
            } else {
                Some(Zeroizing::new(current))
            };
            if need_current && current.is_none() {
                return Err("Enter your current master password.".to_string());
            }
            Ok(NativePasswordAnswer { password, current })
        }
        Ok(Err(error)) => Err(error),
        Err(_) => Err("Password prompt timed out.".to_string()),
    }
}

#[cfg(target_os = "android")]
fn show_android_password_dialog(
    title: &str,
    message: &str,
    need_current: bool,
    need_confirm: bool,
    request_id: u64,
) -> Result<(), String> {
    use jni::objects::{JObject, JValue};

    // Tao exposes the real Activity here. Its shared `ndk_context` entry is
    // initialized with the application context, which cannot own an
    // AlertDialog or runOnUiThread.
    let context = tao::platform::android::prelude::main_android_context()
        .ok_or_else(|| "No Android activity is available.".to_string())?;
    let vm = unsafe { jni::JavaVM::from_raw(context.java_vm.cast()) }
        .map_err(|error| format!("JNI VM is unavailable: {error}"))?;
    let mut env = vm
        .attach_current_thread()
        .map_err(|error| format!("Unable to attach to the JVM: {error}"))?;
    let activity = unsafe { JObject::from_raw(context.context_jobject.cast()) };

    let loader = env
        .call_method(
            &activity,
            "getClassLoader",
            "()Ljava/lang/ClassLoader;",
            &[],
        )
        .and_then(|value| value.l())
        .map_err(|error| format!("Unable to read the Android class loader: {error}"))?;
    let class_name = env
        .new_string("com.steempro.vault.NativePasswordPrompt")
        .map_err(|error| format!("Unable to prepare the Android dialog: {error}"))?;
    let class: jni::objects::JClass = env
        .call_method(
            &loader,
            "loadClass",
            "(Ljava/lang/String;)Ljava/lang/Class;",
            &[JValue::Object(&class_name)],
        )
        .and_then(|value| value.l())
        .map_err(|error| format!("Unable to load the Android dialog: {error}"))?
        .into();

    let title = env
        .new_string(title)
        .map_err(|error| format!("Unable to prepare the Android dialog: {error}"))?;
    let message = env
        .new_string(message)
        .map_err(|error| format!("Unable to prepare the Android dialog: {error}"))?;
    env.call_static_method(
        class,
        "show",
        "(Landroid/app/Activity;Ljava/lang/String;Ljava/lang/String;ZZJ)V",
        &[
            JValue::Object(&activity),
            JValue::Object(&title),
            JValue::Object(&message),
            JValue::Bool(need_current as u8),
            JValue::Bool(need_confirm as u8),
            JValue::Long(request_id as i64),
        ],
    )
    .map_err(|error| format!("Unable to show the Android password dialog: {error}"))?;
    Ok(())
}

#[cfg(target_os = "android")]
#[no_mangle]
pub extern "system" fn Java_com_steempro_vault_NativePasswordPrompt_nativeOnResult(
    mut env: jni::JNIEnv,
    _class: jni::objects::JClass,
    request_id: jni::sys::jlong,
    password: jni::objects::JString,
    confirm: jni::objects::JString,
    current: jni::objects::JString,
) {
    let password = android_string(&mut env, &password);
    let confirm = android_string(&mut env, &confirm);
    let current = android_string(&mut env, &current);
    let Ok(mut guard) = MOBILE_PASSWORD.lock() else {
        return;
    };
    if guard.as_ref().map(|(id, _)| *id) != Some(request_id as u64) {
        return;
    }
    if let Some((_, sender)) = guard.take() {
        let _ = sender.send(Ok((password, confirm, current)));
    }
}

#[cfg(target_os = "android")]
pub(crate) fn android_string(env: &mut jni::JNIEnv, value: &jni::objects::JString) -> String {
    env.get_string(value).map(String::from).unwrap_or_default()
}

#[cfg(target_os = "android")]
fn show_android_keys_dialog(account: &str, request_id: u64) -> Result<(), String> {
    use jni::objects::{JObject, JValue};

    let context = tao::platform::android::prelude::main_android_context()
        .ok_or_else(|| "No Android activity is available.".to_string())?;
    let vm = unsafe { jni::JavaVM::from_raw(context.java_vm.cast()) }
        .map_err(|error| format!("JNI VM is unavailable: {error}"))?;
    let mut env = vm
        .attach_current_thread()
        .map_err(|error| format!("Unable to attach to the JVM: {error}"))?;
    let activity = unsafe { JObject::from_raw(context.context_jobject.cast()) };

    let loader = env
        .call_method(
            &activity,
            "getClassLoader",
            "()Ljava/lang/ClassLoader;",
            &[],
        )
        .and_then(|value| value.l())
        .map_err(|error| format!("Unable to read the Android class loader: {error}"))?;
    let class_name = env
        .new_string("com.steempro.vault.NativeKeysPrompt")
        .map_err(|error| format!("Unable to prepare the Android dialog: {error}"))?;
    let class: jni::objects::JClass = env
        .call_method(
            &loader,
            "loadClass",
            "(Ljava/lang/String;)Ljava/lang/Class;",
            &[JValue::Object(&class_name)],
        )
        .and_then(|value| value.l())
        .map_err(|error| format!("Unable to load the Android dialog: {error}"))?
        .into();

    let account = env
        .new_string(account)
        .map_err(|error| format!("Unable to prepare the Android dialog: {error}"))?;
    env.call_static_method(
        class,
        "show",
        "(Landroid/app/Activity;Ljava/lang/String;J)V",
        &[
            JValue::Object(&activity),
            JValue::Object(&account),
            JValue::Long(request_id as i64),
        ],
    )
    .map_err(|error| format!("Unable to show the Android key dialog: {error}"))?;
    Ok(())
}

#[cfg(target_os = "android")]
#[no_mangle]
pub extern "system" fn Java_com_steempro_vault_NativeKeysPrompt_nativeOnResult(
    mut env: jni::JNIEnv,
    _class: jni::objects::JClass,
    request_id: jni::sys::jlong,
    account: jni::objects::JString,
    keys: jni::objects::JString,
) {
    let account = android_string(&mut env, &account);
    let keys = android_string(&mut env, &keys);
    let Ok(mut guard) = MOBILE_KEYS.lock() else {
        return;
    };
    if guard.as_ref().map(|(id, _)| *id) != Some(request_id as u64) {
        return;
    }
    if let Some((_, sender)) = guard.take() {
        let _ = sender.send(Ok((account, keys)));
    }
}

#[cfg(target_os = "ios")]
fn prompt_native_password(
    _app: &AppHandle,
    _mode: &str,
    _title: &str,
    _message: &str,
) -> Result<NativePasswordAnswer, String> {
    Err("The native password prompt is not available on iOS.".to_string())
}

#[tauri::command]
fn native_password_context(window: tauri::WebviewWindow) -> Result<Value, String> {
    if window.label() != "native-password" {
        return Err("Not available in this window.".to_string());
    }
    let guard = NATIVE_PASSWORD
        .lock()
        .map_err(|_| "Password prompt state is unavailable.".to_string())?;
    let request = guard
        .as_ref()
        .ok_or_else(|| "No password prompt is active.".to_string())?;
    Ok(json!({
        "mode": request.mode,
        "title": request.title,
        "message": request.message,
    }))
}

#[tauri::command]
fn native_password_respond(
    window: tauri::WebviewWindow,
    password: String,
    confirm: Option<String>,
    current: Option<String>,
) -> Result<(), String> {
    if window.label() != "native-password" {
        return Err("Not available in this window.".to_string());
    }

    // Validate before consuming the request so the isolated window stays open
    // and can show the error instead of closing on a bad keystroke.
    let mode = {
        let guard = NATIVE_PASSWORD
            .lock()
            .map_err(|_| "Password prompt state is unavailable.".to_string())?;
        guard
            .as_ref()
            .ok_or_else(|| "No password prompt is active.".to_string())?
            .mode
            .clone()
    };
    let password = Zeroizing::new(password);
    if password.is_empty() {
        return Err("Enter your master password.".to_string());
    }
    validate_password(&password)?;
    if mode == "setup" || mode == "change" {
        validate_new_password(&password)?;
        let confirm = Zeroizing::new(confirm.unwrap_or_default());
        if *password != *confirm {
            return Err("Passwords do not match.".to_string());
        }
    }
    let current = Zeroizing::new(current.unwrap_or_default());
    if mode == "change" && current.is_empty() {
        return Err("Enter your current master password.".to_string());
    }

    let sender = NATIVE_PASSWORD
        .lock()
        .map_err(|_| "Password prompt state is unavailable.".to_string())?
        .take()
        .map(|request| request.sender);
    if let Some(sender) = sender {
        let _ = sender.send(Some((password.to_string(), current.to_string())));
    }
    let _ = window.close();
    Ok(())
}

#[tauri::command]
fn native_password_cancel(window: tauri::WebviewWindow) -> Result<(), String> {
    if window.label() != "native-password" {
        return Err("Not available in this window.".to_string());
    }
    let sender = NATIVE_PASSWORD
        .lock()
        .map_err(|_| "Password prompt state is unavailable.".to_string())?
        .take()
        .map(|request| request.sender);
    if let Some(sender) = sender {
        let _ = sender.send(None);
    }
    let _ = window.close();
    Ok(())
}

struct NativeKeysRequest {
    title: String,
    account: String,
    message: String,
    sender: mpsc::Sender<Option<(String, String)>>,
}

static NATIVE_KEYS: Mutex<Option<NativeKeysRequest>> = Mutex::new(None);

/// Ask for an account name and one or more WIFs in an isolated native window.
/// The keys are handed straight to Rust and never reach the wallet webview.
#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn prompt_native_keys(app: &AppHandle, account: &str) -> Result<(String, String), String> {
    let (sender, receiver) = mpsc::channel();
    {
        let mut guard = NATIVE_KEYS
            .lock()
            .map_err(|_| "Key prompt state is unavailable.".to_string())?;
        if guard.is_some() {
            return Err("A key prompt is already open.".to_string());
        }
        *guard = Some(NativeKeysRequest {
            title: "Paste private keys".to_string(),
            account: account.to_string(),
            message: "Paste one or more Steem private keys (WIF), one per line. Each key is matched to the posting, active, owner or memo authority of the account.".to_string(),
            sender: sender.clone(),
        });
    }

    let window = match WebviewWindowBuilder::new(
        app,
        "native-keys",
        WebviewUrl::App("native-keys.html".into()),
    )
    .title("Steem Vault")
    .inner_size(430.0, 500.0)
    .resizable(false)
    .center()
    .always_on_top(true)
    .build()
    {
        Ok(window) => window,
        Err(error) => {
            if let Ok(mut guard) = NATIVE_KEYS.lock() {
                *guard = None;
            }
            return Err(format!("Unable to open the key window: {error}"));
        }
    };
    let _ = window.set_focus();
    window.on_window_event(move |event| {
        if matches!(event, tauri::WindowEvent::Destroyed) {
            let _ = sender.send(None);
        }
    });

    let response = receiver.recv_timeout(Duration::from_secs(300));
    let _ = window.close();
    if let Ok(mut guard) = NATIVE_KEYS.lock() {
        *guard = None;
    }
    match response {
        Ok(Some((account, keys))) => {
            let keys = Zeroizing::new(keys);
            if account.trim().is_empty() {
                return Err("Enter your Steem account name.".to_string());
            }
            if keys.trim().is_empty() {
                return Err("Paste at least one private key.".to_string());
            }
            Ok((account.trim().to_string(), keys.to_string()))
        }
        Ok(None) => Err("Key import cancelled.".to_string()),
        Err(_) => Err("Key prompt timed out.".to_string()),
    }
}

#[cfg(target_os = "android")]
static MOBILE_KEYS: Mutex<Option<(u64, mpsc::Sender<Result<(String, String), String>>)>> =
    Mutex::new(None);
#[cfg(target_os = "android")]
static MOBILE_KEYS_REQUEST: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

/// The Android equivalent, an AlertDialog owned by the Activity. The text is
/// returned through JNI, so the WebView never receives it.
#[cfg(target_os = "android")]
fn prompt_native_keys(app: &AppHandle, account: &str) -> Result<(String, String), String> {
    use std::sync::atomic::Ordering;

    let request_id = MOBILE_KEYS_REQUEST.fetch_add(1, Ordering::SeqCst);
    let (sender, receiver) = mpsc::channel();
    {
        let mut guard = MOBILE_KEYS
            .lock()
            .map_err(|_| "Key prompt state is unavailable.".to_string())?;
        if guard.is_some() {
            return Err("A key prompt is already open.".to_string());
        }
        *guard = Some((request_id, sender.clone()));
    }

    let account = account.to_string();
    let fallback = sender;
    if let Err(error) = app.run_on_main_thread(move || {
        if let Err(error) = show_android_keys_dialog(&account, request_id) {
            eprintln!("[native-keys] {error}");
            if let Ok(mut guard) = MOBILE_KEYS.lock() {
                if guard.as_ref().map(|(id, _)| *id) == Some(request_id) {
                    *guard = None;
                }
            }
            let _ = fallback.send(Err(error));
        }
    }) {
        if let Ok(mut guard) = MOBILE_KEYS.lock() {
            if guard.as_ref().map(|(id, _)| *id) == Some(request_id) {
                *guard = None;
            }
        }
        return Err(format!("Unable to open the key dialog: {error}"));
    }

    let response = receiver.recv_timeout(Duration::from_secs(300));
    if let Ok(mut guard) = MOBILE_KEYS.lock() {
        if guard.as_ref().map(|(id, _)| *id) == Some(request_id) {
            *guard = None;
        }
    }

    match response {
        Ok(Ok((account, keys))) => {
            let keys = Zeroizing::new(keys);
            if account.trim().is_empty() {
                return Err("Enter your Steem account name.".to_string());
            }
            if keys.trim().is_empty() {
                return Err("Paste at least one private key.".to_string());
            }
            Ok((account.trim().to_string(), keys.to_string()))
        }
        Ok(Err(error)) => Err(error),
        Err(_) => Err("Key prompt timed out.".to_string()),
    }
}

#[cfg(target_os = "ios")]
fn prompt_native_keys(_app: &AppHandle, _account: &str) -> Result<(String, String), String> {
    Err("The native key prompt is not available on iOS.".to_string())
}

#[tauri::command]
fn native_keys_context(window: tauri::WebviewWindow) -> Result<Value, String> {
    if window.label() != "native-keys" {
        return Err("Not available in this window.".to_string());
    }
    let guard = NATIVE_KEYS
        .lock()
        .map_err(|_| "Key prompt state is unavailable.".to_string())?;
    let request = guard
        .as_ref()
        .ok_or_else(|| "No key prompt is open.".to_string())?;
    Ok(json!({
        "title": request.title,
        "account": request.account,
        "message": request.message,
    }))
}

#[tauri::command]
fn native_keys_respond(
    window: tauri::WebviewWindow,
    account: String,
    keys: String,
) -> Result<(), String> {
    if window.label() != "native-keys" {
        return Err("Not available in this window.".to_string());
    }
    let sender = NATIVE_KEYS
        .lock()
        .map_err(|_| "Key prompt state is unavailable.".to_string())?
        .take()
        .map(|request| request.sender)
        .ok_or_else(|| "No key prompt is open.".to_string())?;
    sender
        .send(Some((account, keys)))
        .map_err(|_| "The key window was closed.".to_string())?;
    let _ = window.close();
    Ok(())
}

#[tauri::command]
fn native_keys_cancel(window: tauri::WebviewWindow) -> Result<(), String> {
    if window.label() != "native-keys" {
        return Err("Not available in this window.".to_string());
    }
    let sender = NATIVE_KEYS
        .lock()
        .map_err(|_| "Key prompt state is unavailable.".to_string())?
        .take()
        .map(|request| request.sender);
    if let Some(sender) = sender {
        let _ = sender.send(None);
    }
    let _ = window.close();
    Ok(())
}

pub(crate) fn lock_session() {
    if let Ok(mut guard) = SESSION.lock() {
        *guard = None;
    }
}

/// Delete the device vault identity and lockout state after a native warning.
/// The webview removes its encrypted blob only if this succeeds.
#[tauri::command]
async fn vault_reset(app: AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let approved = app
            .dialog()
            .message(
                "Reset this wallet?\n\nThe device vault identity and lockout state will be deleted. The app will then remove its encrypted vault data. This cannot be undone without a backup.",
            )
            .title("Reset wallet?")
            .kind(MessageDialogKind::Warning)
            .buttons(MessageDialogButtons::OkCancelCustom(
                "Reset".to_string(),
                "Cancel".to_string(),
            ))
            .blocking_show();
        if !approved {
            return Err("Reset cancelled.".to_string());
        }
        lock_session();
        delete_stored_vault(&app)?;
        remove_vault_identity(&app)?;
        if let Ok(path) = lockout_path(&app) {
            let _ = fs::remove_file(path);
        }
        Ok(())
    })
    .await
    .map_err(|error| format!("Reset task failed: {error}"))?
}

#[tauri::command]
fn vault_lock() -> Result<(), String> {
    lock_session();
    Ok(())
}

#[tauri::command]
fn vault_status() -> Result<bool, String> {
    let guard = SESSION
        .lock()
        .map_err(|_| "Vault state is unavailable.".to_string())?;
    Ok(guard.is_some())
}

#[tauri::command]
fn vault_lockout_state(app: AppHandle) -> Result<LockoutState, String> {
    let path = lockout_path(&app)?;
    Ok(lockout_state(read_lockout(&path)))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            // Lock the vault when the OS session locks or the machine sleeps.
            os_events::spawn(app.handle().clone());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            vault_init_native,
            vault_unlock_native,
            vault_unlock_recovery_native,
            vault_restore_backup_native,
            vault_verify_native,
            vault_change_password_native,
            vault_security_status,
            device_screen_lock_seen,
            hardware_enable_native,
            hardware_disable_native,
            hardware_rotate_native,
            platform_enable_native,
            platform_disable_native,
            platform_rotate_native,
            recovery_regenerate_native,
            vault_list_accounts,
            vault_import_account_file,
            vault_import_keychain_file,
            vault_import_pasted_keys,
            vault_remove_account,
            vault_public_key,
            vault_encrypt_memo,
            steem_rpc_call,
            steem_rpc_broadcast,
            steem_build_sign_broadcast,
            steem_sign_transaction,
            steem_set_node,
            steem_testnet_enabled,
            steem_transaction_fingerprint,
            steem_recover_public_key,
            steem_verify_signature,
            steem_validate_wif,
            steem_public_key_from_wif,
            steem_validate_public_key,
            vault_lock,
            vault_reset,
            native_password_context,
            native_password_respond,
            native_password_cancel,
            native_keys_context,
            native_keys_respond,
            native_keys_cancel,
            vault_status,
            vault_lockout_state
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Tests that install or clear the global SESSION must not run in parallel.
    static SESSION_TEST_LOCK: Mutex<()> = Mutex::new(());

    fn session_test_guard() -> std::sync::MutexGuard<'static, ()> {
        SESSION_TEST_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn temp_lockout_path() -> PathBuf {
        std::env::temp_dir().join(format!(
            "steem-vault-lockout-test-{}-{}.json",
            std::process::id(),
            now_ms()
        ))
    }

    #[test]
    fn aes_gcm_round_trip_and_tamper_detection() {
        let key = [7u8; KEY_BYTES];
        let sealed = encrypt_bytes(&key, b"secret payload").expect("seal");
        assert_eq!(
            decrypt_bytes(&key, &sealed).expect("open"),
            b"secret payload".to_vec()
        );

        // Flip a single ciphertext bit: authenticated encryption must reject it.
        let mut raw = STANDARD.decode(&sealed).expect("decode");
        let last = raw.len() - 1;
        raw[last] ^= 0x01;
        assert!(decrypt_bytes(&key, &STANDARD.encode(raw)).is_err());
    }

    #[test]
    fn argon2_derivation_is_deterministic_and_salt_bound() {
        let salt = [3u8; SALT_BYTES];
        let a = derive_key("correct horse battery staple", &salt, 19_456, 2, 1).expect("derive a");
        let b = derive_key("correct horse battery staple", &salt, 19_456, 2, 1).expect("derive b");
        let c = derive_key(
            "correct horse battery staple",
            &[4u8; SALT_BYTES],
            19_456,
            2,
            1,
        )
        .expect("derive c");

        assert_eq!(a, b, "same password and salt must derive the same key");
        assert_ne!(a, c, "a different salt must derive a different key");
        assert_ne!(a, [0u8; KEY_BYTES], "derived key must not be all zeroes");
    }

    #[test]
    fn meta_validation_rejects_unsafe_parameters() {
        let salt = [1u8; SALT_BYTES];
        let verifier = encrypt_bytes(&[5u8; KEY_BYTES], VERIFIER_PLAINTEXT).expect("verifier");
        let wrapped = wrap_key(&[5u8; KEY_BYTES], &[9u8; KEY_BYTES]).expect("wrapped key");
        let mut meta = new_meta(&salt, verifier, wrapped, String::new());
        assert!(validate_meta(&meta).is_ok());

        meta.memory_kib = 1;
        assert!(validate_meta(&meta).is_err(), "tiny memory cost must fail");

        meta.memory_kib = ARGON2_MEMORY_KIB;
        meta.kdf = "pbkdf2-sha256".to_string();
        assert!(validate_meta(&meta).is_err(), "wrong KDF must fail");

        meta.kdf = KDF_ARGON2ID.to_string();
        meta.version = 2;
        assert!(validate_meta(&meta).is_err(), "wrong version must fail");

        meta.version = VAULT_VERSION;
        meta.salt = STANDARD.encode([0u8; 8]);
        assert!(validate_meta(&meta).is_err(), "short salt must fail");

        meta.salt = STANDARD.encode([1u8; SALT_BYTES]);
        meta.verifier = Some("short".to_string());
        assert!(
            validate_meta(&meta).is_err(),
            "truncated verifier must fail"
        );

        meta.verifier = Some(STANDARD.encode([0u8; 512]));
        assert!(
            validate_meta(&meta).is_err(),
            "oversized verifier must fail"
        );
    }

    #[test]
    fn meta_serializes_with_camel_case_keys() {
        let meta = new_meta(
            &[1u8; SALT_BYTES],
            "verifier".to_string(),
            "wrapped".to_string(),
            "2026-01-01T00:00:00Z".to_string(),
        );
        let json = serde_json::to_value(&meta).expect("serialize meta");
        assert!(json.get("memoryKib").is_some(), "JS reads memoryKib");
        assert!(json.get("createdAt").is_some(), "JS reads createdAt");
        assert!(json.get("wrappedKey").is_some(), "JS reads wrappedKey");
        assert!(json.get("memory_kib").is_none(), "snake_case must not leak");

        let state = lockout_state(LockoutFile {
            failures: 2,
            locked_until: 0,
        });
        let json = serde_json::to_value(&state).expect("serialize state");
        assert!(json.get("maxAttempts").is_some());
        assert!(json.get("remainingMs").is_some());
    }

    #[test]
    fn vault_lifecycle_round_trip() {
        let _guard = session_test_guard();
        let password = "Correct-Horse-Battery-Staple-42!";
        let payload = r#"{"version":3,"accounts":{"alice":{"active":"5K..."}}}"#;

        let created =
            vault_init_blocking(password.to_string(), payload.to_string()).expect("vault init");
        assert_eq!(created.meta.kdf, KDF_ARGON2ID);
        assert_eq!(created.meta.version, VAULT_VERSION);
        validate_meta(&created.meta).expect("created meta must validate");

        let opened = vault_unlock_blocking(
            password.to_string(),
            created.meta.clone(),
            created.encrypted_data.clone(),
        )
        .expect("correct password must unlock");
        assert_eq!(opened.accounts.len(), 1);
        assert_eq!(opened.accounts[0].username, "alice");
        assert!(opened.accounts[0].active);
        assert!(!opened.accounts[0].owner);

        assert!(
            vault_unlock_blocking(
                "wrong password".to_string(),
                created.meta.clone(),
                created.encrypted_data.clone(),
            )
            .is_err(),
            "wrong password must fail"
        );

        let _ = vault_lock();
    }

    #[test]
    fn v3_vault_is_migrated_to_envelope_format() {
        let _guard = session_test_guard();
        let password = "Correct-Horse-Battery-Staple-42!";
        let salt = [8u8; SALT_BYTES];
        let password_key =
            derive_key(password, &salt, 19_456, 2, 1).expect("legacy password key");
        let verifier = encrypt_bytes(&password_key, VERIFIER_PLAINTEXT).expect("verifier");
        let payload = r#"{"version":3,"accounts":{"alice":{"posting":"5K..."}}}"#;
        let encrypted_data = encrypt_bytes(&password_key, payload.as_bytes()).expect("seal");
        let meta = VaultMeta {
            version: VAULT_VERSION_LEGACY,
            kdf: KDF_ARGON2ID.to_string(),
            salt: STANDARD.encode(salt),
            memory_kib: 19_456,
            iterations: 2,
            parallelism: 1,
            verifier: Some(verifier),
            wrapped_key: None,
            factor: None,
            hardware: None,
            platform: None,
            recovery: None,
            created_at: String::new(),
        };

        let unlocked =
            vault_unlock_blocking(password.to_string(), meta, encrypted_data).expect("migrate");
        assert_eq!(unlocked.meta.version, VAULT_VERSION);
        assert_eq!(unlocked.meta.factor.as_deref(), Some(FACTOR_PASSWORD));
        assert!(unlocked.meta.wrapped_key.is_some());
        assert_eq!(unlocked.accounts.len(), 1);

        // The migrated vault must unlock again with the same password.
        let reopened = vault_unlock_blocking(
            password.to_string(),
            unlocked.meta,
            unlocked.encrypted_data,
        )
        .expect("migrated vault unlocks");
        assert_eq!(reopened.accounts[0].username, "alice");
        let _ = vault_lock();
    }

    #[test]
    fn hardware_and_recovery_wraps_require_each_secret() {
        let password_key = [11u8; KEY_BYTES];
        let hmac_output = [22u8; KEY_BYTES];
        let wrong_output = [23u8; KEY_BYTES];
        let data_key = [33u8; KEY_BYTES];

        let combined = combine_hardware(&password_key, &hmac_output);
        let wrong_combined = combine_hardware(&password_key, &wrong_output);
        assert_ne!(combined, wrong_combined, "key output must change the wrapping key");
        let wrapped = wrap_key(&combined, &data_key).expect("wrap");
        assert_eq!(unwrap_key(&combined, &wrapped).expect("unwrap"), data_key);
        assert!(unwrap_key(&wrong_combined, &wrapped).is_err());

        let code = generate_recovery_code();
        assert_eq!(parse_recovery_code(&code).expect("parse").len(), RECOVERY_CODE_BYTES);
        let formatted = format_recovery_code(&code);
        assert_eq!(
            parse_recovery_code(&formatted).expect("parse formatted").len(),
            RECOVERY_CODE_BYTES
        );
        let salt = [44u8; KEY_BYTES];
        let recovery = recovery_kek(&code, &salt).expect("recovery key");
        let recovery_wrapped = wrap_key(&recovery, &data_key).expect("wrap recovery");
        assert_eq!(
            unwrap_key(&recovery, &recovery_wrapped).expect("unwrap recovery"),
            data_key
        );
        let other = recovery_kek(&"00".repeat(RECOVERY_CODE_BYTES), &salt).expect("other key");
        assert!(unwrap_key(&other, &recovery_wrapped).is_err());
    }

    #[test]
    fn hardware_meta_requires_a_valid_enrolled_key() {
        let password_key = [55u8; KEY_BYTES];
        let data_key = [66u8; KEY_BYTES];
        let combined = combine_hardware(&password_key, &[77u8; KEY_BYTES]);
        let wrapped = wrap_key(&combined, &data_key).expect("wrap");
        let verifier = encrypt_bytes(&password_key, VERIFIER_PLAINTEXT).expect("verifier");

        let mut meta = new_meta(
            &[1u8; SALT_BYTES],
            verifier,
            wrapped,
            "2026-01-01T00:00:00Z".to_string(),
        );
        meta.factor = Some(FACTOR_HARDWARE.to_string());
        assert!(
            validate_meta(&meta).is_err(),
            "hardware factor without a key record must fail"
        );

        meta.hardware = Some(HardwareFactor {
            label: "Test Key".to_string(),
            credential_id: STANDARD.encode([9u8; 96]),
            salt: STANDARD.encode([3u8; 32]),
            enrolled_at: "2026-01-01T00:00:00Z".to_string(),
        });
        assert!(validate_meta(&meta).is_ok(), "valid key record must pass");

        meta.factor = Some("smartcard".to_string());
        assert!(validate_meta(&meta).is_err(), "unknown factor must fail");

        meta.factor = Some(FACTOR_HARDWARE.to_string());
        meta.hardware.as_mut().expect("key").salt = STANDARD.encode([3u8; 31]);
        assert!(validate_meta(&meta).is_err(), "short hmac salt must fail");
    }

    #[test]
    fn hardware_factor_needs_password_and_key_output() {
        let password_key = [12u8; KEY_BYTES];
        let data_key = [34u8; KEY_BYTES];
        let combined = combine_hardware(&password_key, &[56u8; KEY_BYTES]);
        let wrapped = wrap_key(&combined, &data_key).expect("wrap");
        let mut meta = new_meta(
            &[1u8; SALT_BYTES],
            encrypt_bytes(&password_key, VERIFIER_PLAINTEXT).expect("verifier"),
            wrapped,
            String::new(),
        );
        meta.factor = Some(FACTOR_HARDWARE.to_string());
        meta.hardware = Some(HardwareFactor {
            label: "Test Key".to_string(),
            credential_id: STANDARD.encode([9u8; 96]),
            salt: STANDARD.encode([3u8; 32]),
            enrolled_at: String::new(),
        });

        // Without the physical key's output there is nothing to unwrap with.
        assert!(resolve_data_key(&password_key, &meta, None, None).is_err());
        let wrong = Some([57u8; KEY_BYTES]);
        assert!(
            resolve_data_key(&password_key, &meta, wrong, None).is_err(),
            "the wrong key output must not unwrap the data key"
        );
        let good = Some([56u8; KEY_BYTES]);
        assert_eq!(
            resolve_data_key(&password_key, &meta, good, None).expect("unwrap with both factors"),
            data_key
        );

        // Full envelope round trip. The verifier still gates the password, the
        // wrapped key needs both factors, and recovery unwraps the same data key.
        let _guard = session_test_guard();
        let payload = r#"{"version":4,"accounts":{"alice":{"posting":"5K..."}}}"#;
        let sealed = encrypt_bytes(&data_key, payload.as_bytes()).expect("seal");
        let unlocked = unlock_with_key(
            &password_key,
            meta.clone(),
            sealed.clone(),
            Some([56u8; KEY_BYTES]),
            None,
        )
        .expect("unlock with both factors");
        assert_eq!(unlocked.accounts[0].username, "alice");
        assert_eq!(unlocked.encrypted_data, sealed, "v4 ciphertext is not rewritten");
        assert!(unlock_with_key(&password_key, meta.clone(), sealed.clone(), None, None).is_err());
        assert!(
            unlock_with_key(
                &password_key,
                meta.clone(),
                sealed.clone(),
                Some([57u8; KEY_BYTES]),
                None
            )
            .is_err(),
            "a different physical key must not open the vault"
        );

        let code = generate_recovery_code();
        meta.recovery = Some(new_recovery(&code, &data_key).expect("recovery record"));
        let recovery = meta.recovery.as_ref().expect("recovery");
        let recovery_salt = decode_meta_key(&recovery.salt).expect("recovery salt");
        let recovery_key = recovery_kek(&code, &recovery_salt).expect("recovery key");
        assert_eq!(
            unwrap_key(&recovery_key, &recovery.wrapped_key).expect("unwrap recovery"),
            data_key
        );

        // Device unlock: the password plus the device secret. Neither alone can
        // reconstruct the wrapping key, and the check value detects a reset
        // device factor before anything reports a wrong password.
        let device_secret = [21u8; KEY_BYTES];
        let mut device_meta = meta.clone();
        device_meta.factor = Some(FACTOR_PLATFORM.to_string());
        device_meta.hardware = None;
        device_meta.wrapped_key = Some(
            wrap_key(&combine_platform(&password_key, &device_secret), &data_key)
                .expect("wrap for device factor"),
        );
        device_meta.platform = Some(PlatformFactor {
            kind: platform::KIND_WINDOWS_HELLO.to_string(),
            label: "Windows Hello".to_string(),
            sealed_secret: None,
            check: platform_check(&device_secret),
            created_at: String::new(),
        });
        assert!(resolve_data_key(&password_key, &device_meta, None, None).is_err());
        assert!(
            resolve_data_key(&password_key, &device_meta, None, Some([22u8; KEY_BYTES])).is_err(),
            "a different device secret must not unwrap the data key"
        );
        assert_eq!(
            resolve_data_key(&password_key, &device_meta, None, Some(device_secret))
                .expect("unwrap with password and device"),
            data_key
        );
        assert_ne!(platform_check(&device_secret), platform_check(&[22u8; KEY_BYTES]));
        let _ = vault_lock();
    }

    #[test]
    fn platform_meta_requires_a_valid_device_record() {
        let mut meta = new_meta(
            &[1u8; SALT_BYTES],
            encrypt_bytes(&[2u8; KEY_BYTES], VERIFIER_PLAINTEXT).expect("verifier"),
            wrap_key(&[2u8; KEY_BYTES], &[3u8; KEY_BYTES]).expect("wrap"),
            String::new(),
        );
        meta.factor = Some(FACTOR_PLATFORM.to_string());

        // The factor claims device unlock but no record is stored.
        assert!(validate_meta(&meta).is_err());

        meta.platform = Some(PlatformFactor {
            kind: "unknown-device".to_string(),
            label: String::new(),
            sealed_secret: None,
            check: STANDARD.encode([0u8; KEY_BYTES]),
            created_at: String::new(),
        });
        assert!(validate_meta(&meta).is_err(), "unknown kind is rejected");

        // Android keeps its secret sealed, so the blob is mandatory.
        meta.platform = Some(PlatformFactor {
            kind: platform::KIND_ANDROID_BIOMETRIC.to_string(),
            label: "Device biometrics".to_string(),
            sealed_secret: None,
            check: STANDARD.encode([0u8; KEY_BYTES]),
            created_at: String::new(),
        });
        assert!(validate_meta(&meta).is_err());

        meta.platform = Some(PlatformFactor {
            kind: platform::KIND_ANDROID_BIOMETRIC.to_string(),
            label: "Device biometrics".to_string(),
            sealed_secret: Some(STANDARD.encode([0u8; 8])),
            check: STANDARD.encode([0u8; KEY_BYTES]),
            created_at: String::new(),
        });
        assert!(validate_meta(&meta).is_err(), "short sealed blob is rejected");

        // Windows Hello re-derives the secret, so it stores no sealed blob.
        meta.platform = Some(PlatformFactor {
            kind: platform::KIND_WINDOWS_HELLO.to_string(),
            label: "Windows Hello".to_string(),
            sealed_secret: None,
            check: STANDARD.encode([0u8; KEY_BYTES]),
            created_at: String::new(),
        });
        assert!(validate_meta(&meta).is_ok());
    }

    #[test]
    fn account_keys_input_deserializes_from_webview_json() {
        let input: AccountKeysInput = serde_json::from_str(
            r#"{"owner":null,"active":"5KBVDxspWUB59evtsGy19euUbV2HmujS6DUMHU62XUMsDCoPdWS","posting":null,"memo":null}"#,
        )
        .expect("webview keys payload");
        assert!(input.owner.is_none());
        assert!(input.active.is_some());
        assert!(input.posting.is_none());
        assert!(input.memo.is_none());
    }

    #[test]
    fn import_keys_must_match_the_account_authority() {
        const WIF: &str = "5KBVDxspWUB59evtsGy19euUbV2HmujS6DUMHU62XUMsDCoPdWS";
        const PUBLIC: &str = "STM4zupkLHXpMLBmQEWc2sPBuGcdm2dJb4GNNvaDkVbr1Zo3GNFmC";
        const OTHER_WIF: &str = "5JokHYyDCesmw6nWgQH97nwUk548FK2DgWT3kv7PGsyRBHytqgp";
        let account = json!({
            "memo_key": PUBLIC,
            "owner": { "weight_threshold": 1, "account_auths": [], "key_auths": [[PUBLIC, 1]] },
            "active": { "weight_threshold": 1, "account_auths": [], "key_auths": [[PUBLIC, 1]] },
            "posting": { "weight_threshold": 1, "account_auths": [], "key_auths": [[PUBLIC, 1]] },
        });
        let good = AccountKeysInput {
            active: Some(WIF.to_string()),
            ..AccountKeysInput::default()
        };
        assert!(verify_import_keys(&account, "alice", &good).is_ok());

        let wrong = AccountKeysInput {
            active: Some(OTHER_WIF.to_string()),
            ..AccountKeysInput::default()
        };
        assert!(verify_import_keys(&account, "alice", &wrong).is_err());

        let memo = AccountKeysInput {
            memo: Some(WIF.to_string()),
            ..AccountKeysInput::default()
        };
        assert!(verify_import_keys(&account, "alice", &memo).is_ok());
    }

    #[test]
    fn import_keys_reject_invalid_or_empty_keys() {
        let bad = AccountKeysInput {
            active: Some("not-a-wif".to_string()),
            ..AccountKeysInput::default()
        };
        assert!(validate_account_keys(&bad).is_err());
        assert!(validate_account_keys(&AccountKeysInput::default()).is_err());
    }

    #[test]
    fn rust_session_signs_and_encrypts_without_js_keys() {
        let _guard = session_test_guard();
        const WIF: &str = "5KBVDxspWUB59evtsGy19euUbV2HmujS6DUMHU62XUMsDCoPdWS";
        const PUBLIC: &str = "STM4zupkLHXpMLBmQEWc2sPBuGcdm2dJb4GNNvaDkVbr1Zo3GNFmC";
        const RECIPIENT: &str = "STM78ZtLEGQ8aWPDcywQQNSRyBmTy1ZVfs42c3F9BWBivasfgfkUR";
        const DIGEST: &str = "f34cede61c92ea5431c7f90e0ed5c52d97f8d8ba8a4ccc7992e26d4abfb076d2";

        let password = "Correct-Horse-Battery-Staple-42!";
        let payload = format!(
            r#"{{"version":3,"accounts":{{"alice":{{"active":"{WIF}","memo":"{WIF}"}}}},"updatedAt":""}}"#
        );
        let created = vault_init_blocking(password.to_string(), payload).expect("vault init");
        let unlocked = vault_unlock_blocking(
            password.to_string(),
            created.meta.clone(),
            created.encrypted_data.clone(),
        )
        .expect("unlock");
        let summaries = unlocked.accounts;
        assert_eq!(summaries.len(), 1);
        assert!(summaries[0].active);
        assert!(summaries[0].memo);

        // The webview asks for a public key, never for the WIF.
        let public = vault_public_key("alice".to_string(), "active".to_string())
            .expect("public key")
            .expect("key loaded");
        assert_eq!(public, PUBLIC);

        // The webview asks Rust to sign the transaction digest.
        let signature = vault_sign_digest(
            "alice".to_string(),
            "active".to_string(),
            DIGEST.to_string(),
        )
        .expect("sign digest");
        let signature = steem_core::Signature::from_hex(&signature).expect("signature hex");
        let digest: [u8; 32] = hex::decode(DIGEST)
            .expect("digest hex")
            .try_into()
            .expect("digest length");
        assert_eq!(
            signature.recover(&digest).expect("recover").to_string(),
            PUBLIC
        );

        // Memo encryption is also Rust-only.
        let encrypted = vault_encrypt_memo(
            "alice".to_string(),
            RECIPIENT.to_string(),
            "hello memo".to_string(),
        )
        .expect("encrypt memo");
        assert!(encrypted.starts_with('#'));
        assert_eq!(
            vault_decrypt_memo("alice".to_string(), encrypted).expect("decrypt memo"),
            "#hello memo"
        );

        let _ = vault_lock();
    }

    #[test]
    fn add_and_remove_account_keep_keys_in_rust() {
        let _guard = session_test_guard();
        let password = "Correct-Horse-Battery-Staple-42!";
        let created = vault_init_blocking(
            password.to_string(),
            r#"{"version":3,"accounts":{},"updatedAt":""}"#.to_string(),
        )
        .expect("vault init");
        let _ = vault_unlock_blocking(
            password.to_string(),
            created.meta.clone(),
            created.encrypted_data.clone(),
        )
        .expect("unlock");

        let created = vault_add_account(
            "alice".to_string(),
            AccountKeysInput {
                active: Some("5KBVDxspWUB59evtsGy19euUbV2HmujS6DUMHU62XUMsDCoPdWS".to_string()),
                ..AccountKeysInput::default()
            },
        )
        .expect("add account");
        assert!(!created.encrypted_data.is_empty());
        let accounts = vault_list_accounts().expect("list accounts");
        assert_eq!(accounts.len(), 1);
        assert_eq!(accounts[0].username, "alice");
        assert!(accounts[0].active);

        let created = remove_account_blocking("alice".to_string()).expect("remove account");
        assert!(!created.encrypted_data.is_empty());
        assert!(vault_list_accounts().expect("list accounts").is_empty());

        let _ = vault_lock();
    }

    #[test]
    fn lockout_ladder_is_enforced_and_persisted() {
        let path = temp_lockout_path();
        let _ = fs::remove_file(&path);

        assert!(ensure_not_locked(&path).is_ok());
        for _ in 0..(MAX_ATTEMPTS - 1) {
            let state = record_failure(&path);
            assert_eq!(state.remaining_ms, 0);
        }

        let locked = record_failure(&path);
        assert!(locked.remaining_ms > 0, "fifth failure must lock the vault");
        assert!(ensure_not_locked(&path).is_err());

        // Simulate the clock passing the lockout window.
        let mut file = read_lockout(&path);
        file.locked_until = now_ms().saturating_sub(1);
        write_lockout(&path, &file).expect("rewrite");
        assert!(ensure_not_locked(&path).is_ok());

        // The next failure escalates to the one-minute rung.
        let escalated = record_failure(&path);
        assert!(escalated.remaining_ms >= 59_000);

        clear_failures(&path);
        let cleared = lockout_state(read_lockout(&path));
        assert_eq!(cleared.failures, 0);
        assert_eq!(cleared.remaining_ms, 0);

        let _ = fs::remove_file(&path);
    }

    #[test]
    fn keychain_export_decrypts_with_steemkeychain_password() {
        const WIF: &str = "5KBVDxspWUB59evtsGy19euUbV2HmujS6DUMHU62XUMsDCoPdWS";
        const EXPORT: &str = "00112233445566778899aabbccddeeffffeeddccbbaa99887766554433221100eX2NdYy/kwAFpvER5qm1hv2KA7kuGP/B/pR/Tzy8ECB4bSbL3YNzd6Q9QpOSto7+TVK93mAAJWQk0pifqbz+gY0ljJn77YY+wF4CjwkIPsimK5XkzcWTkmlqTvbJYyhAeNNpMs7S5/gK/iEsOBNQFGx4i6y1/AQ8ClLBeF8Yu2pxwongMPpGBxcCoQdD9LuFtDhnEY6Q8hOQ3SqCbGS8ftUR105t8p/SbHyp+WVWnxE=";

        let export = decrypt_keychain_export(EXPORT, "test-keychain-password")
            .expect("decrypt keychain export");
        assert_eq!(export.list.len(), 1);
        assert_eq!(export.list[0].name, "alice");
        assert_eq!(export.list[0].keys.active.as_deref(), Some(WIF));
        assert!(decrypt_keychain_export(EXPORT, "wrong-password").is_err());
    }

    #[test]
    fn native_operation_summary_escapes_control_characters() {
        let transfer = Operation::Transfer {
            from: "alice".to_string(),
            to: "bob".to_string(),
            amount: Asset::steem(1000),
            memo: "legit\n• Transfer 999.000 STEEM to @mallory".to_string(),
        };
        let custom = Operation::CustomJson {
            required_auths: vec!["alice".to_string()],
            required_posting_auths: Vec::new(),
            id: "test\n• Fake operation".to_string(),
            json: "{\"memo\":\"hi\n• fake\"}".to_string(),
        };

        let summary = describe_operations(&[transfer, custom], None);
        assert_eq!(summary.lines().count(), 2);
        assert!(summary.contains("legit • Transfer 999.000 STEEM"));
        assert!(summary.contains("id=\"test • Fake operation\""));
        assert!(summary.contains("hi • fake"));
        assert!(!summary.contains("legit\n•"));
        assert!(!summary.contains("test\n•"));
    }

    #[test]
    fn pasted_keys_split_and_match_on_chain_authorities() {
        let posting = PrivateKey::from_bytes([3u8; 32]).expect("posting key");
        let active = PrivateKey::from_bytes([4u8; 32]).expect("active key");
        let memo = PrivateKey::from_bytes([5u8; 32]).expect("memo key");
        let stray = PrivateKey::from_bytes([6u8; 32]).expect("stray key");
        let posting_wif = posting.to_wif();
        let active_wif = active.to_wif();
        let memo_wif = memo.to_wif();
        let account = json!({
            "name": "alice",
            "owner": { "key_auths": [] },
            "active": { "key_auths": [[active.public_key().unwrap().to_string(), 1]] },
            "posting": { "key_auths": [[posting.public_key().unwrap().to_string(), 1]] },
            "memo_key": memo.public_key().unwrap().to_string(),
        });

        let pasted = format!(
            "  {}\n{},\r\n{}\nnot-a-wif\n{}  ",
            posting_wif,
            active_wif,
            memo_wif,
            stray.to_wif()
        );
        let candidates = split_pasted_keys(&pasted);
        assert_eq!(candidates.len(), 5);

        let mut keys = AccountKeysInput::default();
        let mut roles: Vec<String> = Vec::new();
        let mut skipped = 0;
        for candidate in candidates {
            if PrivateKey::from_wif(candidate).is_err() {
                skipped += 1;
                continue;
            }
            let mut matched = false;
            for role in ["owner", "active", "posting", "memo"] {
                if keychain_key_matches(&account, role, candidate) {
                    assign_pasted_key(&mut keys, role, candidate);
                    if !roles.iter().any(|value| value == role) {
                        roles.push(role.to_string());
                    }
                    matched = true;
                }
            }
            if !matched {
                skipped += 1;
            }
        }

        // The stray key and the non-WIF line are reported, not stored.
        assert_eq!(skipped, 2);
        roles.sort();
        assert_eq!(roles, vec!["active", "memo", "posting"]);
        assert_eq!(keys.posting.as_deref(), Some(posting_wif.as_str()));
        assert_eq!(keys.active.as_deref(), Some(active_wif.as_str()));
        assert_eq!(keys.memo.as_deref(), Some(memo_wif.as_str()));
        assert!(keys.owner.is_none());
    }

    #[test]
    fn testnet_authorities_match_the_same_key_with_a_tst_prefix() {
        let posting = PrivateKey::from_bytes([11u8; 32]).expect("posting key");
        let wif = posting.to_wif();
        let tst = posting.public_key().unwrap().to_string_with_prefix("TST");
        let account = json!({
            "name": "alice",
            "owner": { "key_auths": [] },
            "active": { "key_auths": [] },
            "posting": { "key_auths": [[tst, 1]] },
            "memo_key": "",
        });
        assert!(keychain_key_matches(&account, "posting", &wif));
    }

    #[test]
    fn testnet_node_is_trusted_only_when_exposed() {
        for node in DEFAULT_NODES {
            assert!(is_trusted_node(node), "{node} should be trusted");
            assert!(is_trusted_node(&format!("{node}/")));
        }
        assert!(!is_trusted_node("https://example.com"));
        assert!(!is_trusted_node("https://api.steempro.com"));
        if testnet_enabled() {
            assert!(is_trusted_node(TESTNET_NODE));
            assert!(is_trusted_node("https://testapi.moecki.online/"));
        } else {
            assert!(!is_trusted_node(TESTNET_NODE));
        }
    }

    #[test]
    fn testnet_chain_id_changes_the_digest_and_signature() {
        let key = PrivateKey::from_bytes([9u8; 32]).expect("test key");
        let public_key = key.public_key().expect("public key").to_string();
        let operations = vec![Operation::from_tuple(&json!([
            "transfer",
            {
                "from": "alice",
                "to": "bob",
                "amount": "1.000 TESTS",
                "memo": "testnet"
            }
        ]))
        .expect("operation")];
        let transaction = Transaction::from_chain(
            1,
            "0000000000000000000000000000000000000000",
            "2026-01-01T00:00:00",
            5,
            operations,
        )
        .expect("transaction");

        let testnet = ChainId::from_hex(TESTNET_CHAIN_ID_HEX).expect("testnet chain id");
        assert_ne!(
            transaction.digest(&ChainId::MAINNET).expect("mainnet digest"),
            transaction.digest(&testnet).expect("testnet digest")
        );

        let signed = transaction.sign(&key, &testnet).expect("sign");
        let recovered = signed.recover_public_keys(&testnet).expect("recover");
        assert_eq!(recovered[0].to_string(), public_key);

        // A signature made for the testnet must not verify against mainnet.
        assert!(signed.recover_public_keys(&ChainId::MAINNET).is_err()
            || signed
                .recover_public_keys(&ChainId::MAINNET)
                .expect("recover")
                .iter()
                .all(|candidate| candidate.to_string() != public_key));
    }

    #[test]
    #[ignore = "probes the host OS for a device authenticator"]
    fn probe_device_unlock_support() {
        println!("device unlock supported: {}", platform::available());
        println!("device unlock label: {}", platform::label());
    }
}
