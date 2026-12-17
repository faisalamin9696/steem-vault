# Steem Vault — releases

Desktop bundles (Windows, Linux and macOS) are built and attached to a GitHub release by
`.github/workflows/desktop-release.yml`. See the main README for the platform list and publishing
steps.

The Android artifacts below are built and signed locally.

## APK (sideload / testing)

`SteemVault-0.1.2-universal.apk`

- Package: `com.steempro.vault`
- Version: `0.1.2` (versionCode `1002`)
- Min SDK: 24 (Android 7.0)
- Target SDK: 37
- ABIs: `arm64-v8a`, `armeabi-v7a`, `x86`, `x86_64`
- Signature: APK Signature Scheme v2, `CN=Steem Vault, O=SteemPro, OU=Wallet` (covered on every supported Android version, 7.0+)
- Size: ~35.4 MB
- SHA-256: `E3709B984A88F7D024B873E36AAAB1AC6E089942673C15D26D67770A19C67F61`

Install on a connected device:

```powershell
adb install -r .\SteemVault-0.1.2-universal.apk
```

## Google Play bundle (AAB)

`SteemVault-0.1.2-universal.aab`

- Package: `com.steempro.vault`
- Version: `0.1.2` (versionCode `1002`)
- Min SDK: 24 (Android 7.0)
- Target SDK: 37
- ABIs: `arm64-v8a`, `armeabi-v7a`, `x86`, `x86_64`
- Signature: JAR-signed with the upload key, `CN=Steem Vault, O=SteemPro, OU=Wallet`
- Upload-key certificate SHA-256: `7A:EE:63:D2:FD:5A:0B:46:70:57:B9:9D:84:C0:C6:8A:E2:16:E0:28:C6:A9:51:E6:AF:75:7F:47:86:3A:33:66`
- Size: ~20.4 MB
- SHA-256: `1EE833CD9AE7555C623304C7C04B1ADB979D46FD90823D79F2BA034E3209846B`

Upload this file in Play Console. On the first upload, enroll in **Play App
Signing**. Either let Google generate the app signing key and keep this
keystore as the upload key, or upload this existing key as the app signing key
to preserve signature continuity with sideloaded APKs. Back up the upload key
and its passwords — losing it is recoverable through Play Console, but losing a
self-managed app signing key is not.

## Security model

- The master password is entered only in a native prompt: an isolated system
  window on desktop and a native Android dialog on mobile. The wallet WebView
  never receives it.
- There is deliberately no OS-keychain fast unlock. Reading a stored key
  without an OS user-presence check would let anyone with access to an unlocked
  OS session open the vault, which defeats the master password.
- Sensitive operations require a native confirmation. Higher-risk operations
  also require the master password again in the native prompt.
- The vault locks after the idle timeout, and on desktop when the OS session
  locks or the machine sleeps. On Android the background policy in Settings
  chooses whether the vault locks immediately, stays unlocked for 1, 5 or 15
  minutes, or locks only when the device locks; the master password is always
  required after a lock.
- Private keys can be imported from a JSON key file, a SteemKeychain `.kc`
  export, or pasted into a native prompt. Pasted keys are matched to the
  account's on-chain posting, active, owner and memo authorities in Rust, so
  the wallet WebView never receives a key and never decides which role a key
  belongs to.

## Signing key

- Keystore: `keys\steem-vault-release.keystore`
- Credentials: `keys\steem-vault-release.properties`

Both files are stored in the project's `keys/` folder, which is gitignored.
Keep an encrypted backup outside the project as well, and never force-add the
folder to git. Android updates must be signed with the same key. If the
keystore is lost, Play App Signing can reset an upload key, but a self-managed
app signing key cannot be recovered.

The Gradle release build reads `storeFile`, `storePassword`, `keyAlias` and
`keyPassword` from the properties file. It defaults to
`keys\steem-vault-release.properties` relative to the repository root; set
`STEEMVAULT_KEYSTORE_PROPERTIES` to use another location. A relative
`storeFile` is resolved next to the properties file. If the file is missing,
release artifacts stay unsigned.

## Rebuild

Tauri uses the newest complete NDK in
`%LOCALAPPDATA%\Android\Sdk\ndk`. These builds were produced with NDK r29
(`29.0.14206865`); pin it explicitly when a machine has several NDKs installed.

### APK

```powershell
$env:NDK_HOME = "C:\Users\faisal\AppData\Local\Android\Sdk\ndk\29.0.14206865"
$env:ANDROID_NDK_HOME = $env:NDK_HOME
npx tauri android build --apk --ci
```

Output: `src-tauri/gen/android/app/build/outputs/apk/universal/release/app-universal-release.apk`

### AAB

```powershell
$env:NDK_HOME = "C:\Users\faisal\AppData\Local\Android\Sdk\ndk\29.0.14206865"
$env:ANDROID_NDK_HOME = $env:NDK_HOME
$env:STEEMVAULT_KEYSTORE_PROPERTIES = "C:\Users\faisal\.steemvault\keys\steem-vault-release.properties"
npx tauri android build --aab --ci
```

Output: `src-tauri/gen/android/app/build/outputs/bundle/universalRelease/app-universal-release.aab`

Verify the signature before uploading:

```powershell
jarsigner -verify .\app-universal-release.aab
keytool -printcert -jarfile .\app-universal-release.aab
```

## Play Console checklist

1. Create the app in Play Console (Finance category, free) and complete
   identity verification.
2. Complete **App content**: privacy policy URL, data safety, content rating,
   target audience, ads declaration, and the financial-features declaration
   for a non-custodial cryptocurrency wallet.
3. Upload the AAB under **Testing → Internal testing** first, add testers, and
   install from the opt-in link.
4. When the internal build is verified, promote it to **Closed** or
   **Production**. New personal developer accounts may need a closed test with
   the required number of testers before production.
5. Store listing needs a 512×512 icon, a 1024×500 feature graphic, at least two
   phone screenshots, a short description, a full description, and contact
   details. Use `https://www.steempro.com` as the website.

### Versioning

Tauri derives the Android versionCode from the app version:
`major * 1,000,000 + minor * 1,000 + patch`. Bump `version` in
`src-tauri/tauri.conf.json` before every Play upload (for example `0.1.1` →
versionCode `1001`). Never reuse a versionCode. You can also set an explicit
`bundle.android.versionCode` in the Tauri config.
