# Steem Vault

A privacy-first Steem wallet for desktop and Android. The UI is React + TypeScript; every cryptographic operation, signing flow and private-key operation runs in Rust.

## Security model

- The master password is entered only in a native prompt: an isolated system window on desktop and a native Android `AlertDialog` on mobile. The main wallet WebView never receives it.
- Vault contents are sealed with AES-256-GCM under a random 32-byte data key. The data key is wrapped by a key derived with Argon2id (256 MiB, 4 passes, 4 lanes) from the master password, and the data key is kept only in a zeroizing Rust session. A hidden password verifier still checks the master password on every unlock.
- An optional USB FIDO2 security key adds a second factor: the data key is wrapped by HKDF(Argon2id output, the key's CTAP2 `hmac-secret` output). Unlocking then needs the master password **and** a touch on the physical key. A one-time recovery code wraps the same data key for the lost-key case. It is a second high-entropy credential: keep it offline, and the app still asks for the master password when it is used.
- Windows Hello and Android biometrics can add the same kind of second factor on a single device: the data key is wrapped by HKDF(Argon2id output, a device-bound secret). Unlocking then needs the master password **and** a Windows Hello / biometric confirmation. The device secret never reaches the WebView. A recovery code is created at enrolment because this factor cannot move to another device.
- There is deliberately no OS-keychain fast unlock. Anyone with access to the device still needs the master password.
- Sensitive operations require native confirmation. Higher-risk operations require the master password again in the native prompt.
- Only the built-in Steem nodes are accepted: `api.steemit.com`, `api.justyy.com`, `steemd.steemworld.org`, `api.moecki.online`. The Steem testnet node exists only in debug builds and is stripped from production builds.
- SteemKeychain `.kc` exports can be imported. Rust decrypts the file, validates each key against the on-chain authority, and encrypts the matching keys.
- The transfer address book stores only recipient names, titles and memos in per-account browser storage — never keys or the master password.

## Hardware security keys

Desktop builds can enrol a USB FIDO2 key from **Settings → Security → Hardware Security Key**. Android exposes the option as unavailable.

- The key must support CTAP2 `hmac-secret` (for example a YubiKey 5 or SoloKey). SteemVault uses the derived 32-byte secret as a real encryption factor, not a cosmetic WebAuthn assertion.
- Enrolment, rotation, removal and recovery-code regeneration each ask for the master password in the isolated native window. The app then waits for a key touch.
- The recovery code is shown once and never stored. It replaces only the security key; the master password is still required to unlock. Regenerating it invalidates the previous code.
- Only USB HID transport is implemented. NFC keys work through their USB connector; direct PCSC/NFC transport is not claimed.
- A backup exported from a hardware-protected vault also needs the enrolled key (or the recovery code) to restore.
- On Linux, install the standard FIDO udev rules (for example the `libu2f-udev` package, which provides `70-u2f.rules`) so the key can be opened without root. Windows and macOS need no extra setup.

## Device unlock

Windows and Android builds can also require the device itself from **Settings → Security → Device Unlock**.

- **Windows Hello.** Enrolment creates a TPM-backed Hello credential and signs a fixed challenge with it. RSA PKCS#1 v1.5 signatures are deterministic, so the signature is stable; HKDF turns it into the device secret. Enrolment signs twice and refuses to continue if the two signatures differ, so a device that cannot produce a stable key can never create a vault it cannot open.
- **Android biometrics.** Rust generates a random 32-byte secret and seals it with an `AndroidKeyStore` AES-256-GCM key that requires a strong biometric for every use. The sealed copy is stored in the vault metadata; the Keystore key never leaves the TEE. Unlocking shows the system `BiometricPrompt` and returns the secret straight to Rust.
- Only one extra factor is active at a time. Remove the security key before enabling device unlock, and the reverse.
- Removing all biometrics invalidates the Android Keystore key. The vault then reports that the device factor changed; unlock with the recovery code and set device unlock up again.
- The factor is tied to the device. A backup made with it needs the recovery code to restore elsewhere.
- macOS has no equivalent that works without code signing, and Linux has none, so those builds offer the USB security key instead.

## Requirements

- Node.js 20+
- Rust stable
- Tauri prerequisites for your platform
- For Android: Android SDK, NDK 29, and a device or emulator

## Development

The Rust crates are provided by the `steem-rs` submodule.

```powershell
git clone --recursive https://github.com/faisalamin9696/steem-vault.git
cd steem-vault
npm install
npm run tauri dev
```

If the repository was cloned without submodules:

```powershell
git submodule update --init --recursive
```

## Tests

```powershell
cd src-tauri
cargo test
cargo clippy --all-targets -- -D warnings
```

## Desktop releases

`.github/workflows/desktop-release.yml` builds Windows, Linux and macOS bundles on GitHub Actions and uploads them to a draft GitHub release.

Push a version tag, or run **Desktop Release** from the repository's Actions tab:

```powershell
git tag v0.1.0
git push origin v0.1.0
```

Bump `version` in `src-tauri/tauri.conf.json` before tagging so the bundle and release names match. The workflow publishes:

- Windows: `.msi` installer and NSIS `-setup.exe`
- Linux: `.AppImage`, `.deb` and `.rpm` (built on Ubuntu 22.04)
- macOS: universal `.dmg` for Apple Silicon and Intel

The release is created as a **draft**; review the artifacts, add their SHA-256 hashes to the notes, then publish it. Desktop bundles are unsigned, so Windows SmartScreen and macOS Gatekeeper warnings are expected.

GitHub Actions must be allowed to write repository contents for the release upload: **Settings → Actions → General → Workflow permissions → Read and write permissions**. Android remains a local signed build because its keystore is not in the repository.

## Testnet (development only)

Debug builds expose `https://testapi.moecki.online` in the node picker and show a striped “Testnet”
banner. Release builds do not compile the testnet RPC at all: there is no flag, environment variable,
or stored selection that can enable it after release.

The chain id is pinned to `18dcf0a2…274e`; testnet amounts use `TESTS`/`TBD`. A production build
cannot select, reach, or sign for the testnet.

Verify reads with `node scripts/testnet-smoke.mjs`, and live writes with the opt-in key suite:

```powershell
$env:STEEMVAULT_TESTNET_ACCOUNT = "myaccount"
$env:STEEMVAULT_TESTNET_ACTIVE_WIF = "5..."
$env:STEEMVAULT_TESTNET_POSTING_WIF = "5..."
# Optional: fund the account with 8 TESTS before the write paths run
$env:STEEMVAULT_TESTNET_FUNDER = "funderaccount"
$env:STEEMVAULT_TESTNET_FUNDER_WIF = "5..."
cd src-tauri
cargo test --test testnet_write_paths -- --ignored --nocapture
```

Local keys live in `keys/testnet-credentials.json`, which is gitignored. The latest run
(2026-12-07) used `@steemwrites` funded by `@steempro.com`: **24/24** read checks and **17 passed,
2 skipped, 0 failed** write paths, with `claim_reward_balance` and `update_proposal_votes` skipped
because the chain has no rewards or proposals to exercise.

See `docs/testnet-report.md` for the current pass/fail matrix.

## Icons

```powershell
npm run icons
```

Sources the artwork from `assets/logo-steemvault.png` and regenerates desktop, Android, iOS and web icons. Android adaptive icons use extra padding so launcher masks do not crop the artwork.

## Android release

```powershell
$env:NDK_HOME = "C:\Users\<user>\AppData\Local\Android\Sdk\ndk\29.0.14206865"
$env:ANDROID_NDK_HOME = $env:NDK_HOME
# Optional: defaults to .\keys\steem-vault-release.properties
$env:STEEMVAULT_KEYSTORE_PROPERTIES = "keys\steem-vault-release.properties"
npx tauri android build --apk --ci   # sideload APK
npx tauri android build --aab --ci   # Play Store bundle
```

Gradle signs release artifacts with the keystore referenced by
`STEEMVAULT_KEYSTORE_PROPERTIES`. The `keys/` folder is gitignored; never
commit it. If the properties file is missing, the artifacts remain unsigned.
See `releases/README.md` for the Play Console checklist and versionCode rules.

If the build reports a missing `source.properties` for an NDK version, an
interrupted NDK install is present under
`%LOCALAPPDATA%\Android\Sdk\ndk`. Remove that version or reinstall it from
SDK Manager, or set `NDK_HOME` and `ANDROID_NDK_HOME` to a complete NDK.

## Links

- Website: [www.steempro.com](https://www.steempro.com)
