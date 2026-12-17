//! OS platform authenticator: Windows Hello and Android biometrics.
//!
//! This is a *device-bound* factor, not a portable one like the USB security
//! key. It produces a stable 32-byte secret that only this device and this user
//! can reproduce:
//!
//! * Windows Hello signs a fixed challenge with a TPM-backed credential. RSA
//!   PKCS#1 v1.5 is deterministic, so the signature is stable, and HKDF turns it
//!   into a key. Enrolment signs twice and refuses if the result is unstable,
//!   because an unstable factor would produce a vault that can never be opened.
//! * Android generates a random secret in Rust and seals it with an
//!   `AndroidKeyStore` AES key that requires a strong biometric for every use.
//!   The sealed copy lives in the vault metadata; the Keystore key never leaves
//!   the TEE.
//!
//! Either way the secret is mixed into the vault key with HKDF, so the master
//! password is still required. A stolen `vault-blob.json` is useless.
//!
//! The secret never reaches the webview: Windows Hello is called from Rust, and
//! the Android prompt returns straight into Rust through JNI.

use base64::{engine::general_purpose::STANDARD, Engine as _};

pub const KIND_WINDOWS_HELLO: &str = "windows-hello";
pub const KIND_ANDROID_BIOMETRIC: &str = "android-biometric";

/// Result of enrolling the platform authenticator.
pub struct EnrolledPlatform {
    /// One of [`KIND_WINDOWS_HELLO`] / [`KIND_ANDROID_BIOMETRIC`].
    pub kind: &'static str,
    pub label: String,
    /// Android only: base64 of the self-describing sealed blob
    /// (alias length, alias, GCM nonce, ciphertext). Windows Hello re-derives
    /// the secret instead.
    pub sealed_secret: Option<String>,
    /// The 32-byte secret used to wrap the vault key.
    pub secret: [u8; 32],
}

/// Validate a sealed secret coming from vault metadata before it is used.
pub fn sealed_secret_from_b64(value: &str) -> Result<Vec<u8>, String> {
    let decoded = STANDARD
        .decode(value)
        .map_err(|_| "The sealed device secret is not valid base64.".to_string())?;
    // 12-byte GCM nonce + 32-byte secret + 16-byte tag, with room for growth.
    if decoded.len() < 12 + 32 + 16 || decoded.len() > 128 {
        return Err("The sealed device secret is malformed.".to_string());
    }
    Ok(decoded)
}

#[cfg(windows)]
mod windows_hello {
    use super::*;
    use windows::core::HSTRING;
    use windows::Security::Credentials::{
        KeyCredential, KeyCredentialCreationOption, KeyCredentialManager, KeyCredentialStatus,
    };
    use windows::Storage::Streams::{DataReader, DataWriter, IBuffer};

    const CREDENTIAL: &str = "SteemVault";
    const CHALLENGE: &[u8] = b"steemvault-windows-hello-v1";

    /// WinRT needs an initialized COM apartment. Tauri's blocking workers start
    /// without one, so every Hello call runs inside this guard.
    fn with_com<T>(run: impl FnOnce() -> T) -> T {
        use windows_sys::Win32::System::Com::{
            CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED,
        };
        let result = unsafe { CoInitializeEx(std::ptr::null(), COINIT_MULTITHREADED as u32) };
        let value = run();
        if result >= 0 {
            unsafe { CoUninitialize() };
        }
        value
    }

    /// Windows Hello signs a fixed challenge; the signature is the raw key
    /// material, so HKDF derives the secret from it.
    fn derive(signature: &[u8]) -> [u8; 32] {
        crate::hkdf_key(
            signature,
            CHALLENGE,
            b"steemvault-windows-hello-secret-v1",
        )
    }

    fn wait<T, F>(future: F) -> Result<T, String>
    where
        F: std::future::IntoFuture<Output = windows::core::Result<T>>,
    {
        tauri::async_runtime::block_on(future.into_future())
            .map_err(|error| format!("Windows Hello is unavailable: {error}"))
    }

    fn status_error(status: KeyCredentialStatus) -> String {
        if status == KeyCredentialStatus::UserCanceled {
            "Windows Hello was cancelled.".to_string()
        } else if status == KeyCredentialStatus::NotFound {
            "No Windows Hello credential exists for SteemVault. Set up Windows Hello in Windows Settings, then try again."
                .to_string()
        } else if status == KeyCredentialStatus::CredentialAlreadyExists {
            "A Windows Hello credential already exists for SteemVault.".to_string()
        } else {
            "Windows Hello could not verify you. Make sure a PIN or biometric is set up in Windows Settings."
                .to_string()
        }
    }

    fn buffer_bytes(buffer: &IBuffer) -> Result<Vec<u8>, String> {
        let reader = DataReader::FromBuffer(buffer)
            .map_err(|error| format!("Windows Hello returned unreadable data: {error}"))?;
        let length = reader
            .UnconsumedBufferLength()
            .map_err(|error| format!("Windows Hello returned unreadable data: {error}"))?
            as usize;
        let mut bytes = vec![0u8; length];
        reader
            .ReadBytes(&mut bytes)
            .map_err(|error| format!("Windows Hello returned unreadable data: {error}"))?;
        Ok(bytes)
    }

    fn sign(credential: &KeyCredential) -> Result<Vec<u8>, String> {
        let writer = DataWriter::new()
            .map_err(|error| format!("Windows Hello is unavailable: {error}"))?;
        writer
            .WriteBytes(CHALLENGE)
            .map_err(|error| format!("Windows Hello is unavailable: {error}"))?;
        let challenge = writer
            .DetachBuffer()
            .map_err(|error| format!("Windows Hello is unavailable: {error}"))?;
        let operation = credential
            .RequestSignAsync(&challenge)
            .map_err(|error| format!("Windows Hello could not sign the vault challenge: {error}"))?;
        let result = wait(operation)?;
        let status = result
            .Status()
            .map_err(|error| format!("Windows Hello failed: {error}"))?;
        if status != KeyCredentialStatus::Success {
            return Err(status_error(status));
        }
        let buffer = result
            .Result()
            .map_err(|error| format!("Windows Hello failed: {error}"))?;
        buffer_bytes(&buffer)
    }

    fn open_credential() -> Result<KeyCredential, String> {
        let name = HSTRING::from(CREDENTIAL);
        let result = wait(KeyCredentialManager::OpenAsync(&name).map_err(|error| {
            format!("Windows Hello is unavailable: {error}")
        })?)?;
        let status = result
            .Status()
            .map_err(|error| format!("Windows Hello failed: {error}"))?;
        if status != KeyCredentialStatus::Success {
            return Err(status_error(status));
        }
        result
            .Credential()
            .map_err(|error| format!("Windows Hello failed: {error}"))
    }

    pub fn available() -> bool {
        with_com(|| {
            KeyCredentialManager::IsSupportedAsync()
                .ok()
                .and_then(|operation| wait(operation).ok())
                .unwrap_or(false)
        })
    }

    pub fn label() -> String {
        "Windows Hello".to_string()
    }

    pub fn enroll() -> Result<EnrolledPlatform, String> {
        with_com(enroll_inner)
    }

    fn enroll_inner() -> Result<EnrolledPlatform, String> {
        let name = HSTRING::from(CREDENTIAL);
        let result = wait(KeyCredentialManager::RequestCreateAsync(
            &name,
            KeyCredentialCreationOption::ReplaceExisting,
        )
        .map_err(|error| format!("Windows Hello is unavailable: {error}"))?)?;
        let status = result
            .Status()
            .map_err(|error| format!("Windows Hello failed: {error}"))?;
        if status != KeyCredentialStatus::Success {
            return Err(status_error(status));
        }
        let credential = result
            .Credential()
            .map_err(|error| format!("Windows Hello failed: {error}"))?;

        // Prove the signature is stable before anything is written. Windows
        // Hello is expected to sign deterministically; if a device or policy
        // makes it randomised, enrolling would create a vault that can never be
        // opened again, so fail here instead.
        let first = sign(&credential)?;
        let second = sign(&credential)?;
        if first != second {
            return Err("Windows Hello did not produce a stable key on this device, so it cannot protect the vault. Use a USB security key instead."
                .to_string());
        }

        Ok(EnrolledPlatform {
            kind: KIND_WINDOWS_HELLO,
            label: label(),
            sealed_secret: None,
            secret: derive(&first),
        })
    }

    pub fn secret(sealed: Option<&str>) -> Result<[u8; 32], String> {
        with_com(|| secret_inner(sealed))
    }

    fn secret_inner(_sealed: Option<&str>) -> Result<[u8; 32], String> {
        let credential = open_credential()?;
        let signature = sign(&credential)?;
        Ok(derive(&signature))
    }
}

#[cfg(target_os = "android")]
mod android_biometric {
    use super::*;
    use rand::RngCore;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::{mpsc, Mutex};
    use std::time::Duration;

    /// The Activity class that owns the Keystore key and the biometric prompt.
    const CLASS: &str = "com.steempro.vault.PlatformFactor";

    static REQUEST: Mutex<Option<(u64, mpsc::Sender<Result<String, String>>)>> = Mutex::new(None);
    static NEXT_REQUEST: AtomicU64 = AtomicU64::new(1);

    fn vm_and_activity() -> Result<(jni::JavaVM, jni::sys::jobject), String> {
        // Tao exposes the real Activity, which is what can own a
        // BiometricPrompt. The application context cannot.
        let context = tao::platform::android::prelude::main_android_context()
            .ok_or_else(|| "No Android activity is available.".to_string())?;
        let vm = unsafe { jni::JavaVM::from_raw(context.java_vm.cast()) }
            .map_err(|error| format!("JNI VM is unavailable: {error}"))?;
        Ok((vm, context.context_jobject.cast()))
    }

    fn load_class<'local>(
        env: &mut jni::JNIEnv<'local>,
        activity: &jni::objects::JObject<'local>,
    ) -> Result<jni::objects::JClass<'local>, String> {
        let loader = env
            .call_method(activity, "getClassLoader", "()Ljava/lang/ClassLoader;", &[])
            .and_then(|value| value.l())
            .map_err(|error| format!("Unable to read the Android class loader: {error}"))?;
        let name = env
            .new_string(CLASS)
            .map_err(|error| format!("Unable to prepare the biometric prompt: {error}"))?;
        let class = env
            .call_method(
                &loader,
                "loadClass",
                "(Ljava/lang/String;)Ljava/lang/Class;",
                &[jni::objects::JValue::Object(&name)],
            )
            .and_then(|value| value.l())
            .map_err(|error| format!("Unable to load the biometric prompt: {error}"))?;
        Ok(class.into())
    }

    /// Call `PlatformFactor.<method>(Activity, String, long)` and wait for the
    /// JNI callback. The calling thread is a blocking worker, so waiting here is
    /// safe and keeps the secret out of the webview.
    fn request(method: &str, payload: &str) -> Result<String, String> {
        let request_id = NEXT_REQUEST.fetch_add(1, Ordering::SeqCst);
        let (sender, receiver) = mpsc::channel();
        {
            let mut guard = REQUEST
                .lock()
                .map_err(|_| "Biometric state is unavailable.".to_string())?;
            if guard.is_some() {
                return Err("A biometric prompt is already open.".to_string());
            }
            *guard = Some((request_id, sender));
        }

        let dispatch = (|| -> Result<(), String> {
            let (vm, raw) = vm_and_activity()?;
            let mut env = vm
                .attach_current_thread()
                .map_err(|error| format!("Unable to attach to the JVM: {error}"))?;
            let activity = unsafe { jni::objects::JObject::from_raw(raw) };
            let class = load_class(&mut env, &activity)?;
            let value = env
                .new_string(payload)
                .map_err(|error| format!("Unable to prepare the biometric prompt: {error}"))?;
            env.call_static_method(
                class,
                method,
                "(Landroid/app/Activity;Ljava/lang/String;J)V",
                &[
                    jni::objects::JValue::Object(&activity),
                    jni::objects::JValue::Object(&value),
                    jni::objects::JValue::Long(request_id as i64),
                ],
            )
            .map_err(|error| format!("Unable to show the biometric prompt: {error}"))?;
            Ok(())
        })();
        if let Err(error) = dispatch {
            if let Ok(mut guard) = REQUEST.lock() {
                if guard.as_ref().map(|(id, _)| *id) == Some(request_id) {
                    *guard = None;
                }
            }
            return Err(error);
        }

        let response = receiver.recv_timeout(Duration::from_secs(300));
        if let Ok(mut guard) = REQUEST.lock() {
            if guard.as_ref().map(|(id, _)| *id) == Some(request_id) {
                *guard = None;
            }
        }
        match response {
            Ok(Ok(value)) => Ok(value),
            Ok(Err(error)) => Err(error),
            Err(_) => Err("The biometric prompt timed out.".to_string()),
        }
    }

    fn call_boolean(method: &str, signature: &str) -> bool {
        let Ok((vm, raw)) = vm_and_activity() else {
            return false;
        };
        let Ok(mut env) = vm.attach_current_thread() else {
            return false;
        };
        let activity = unsafe { jni::objects::JObject::from_raw(raw) };
        let Ok(class) = load_class(&mut env, &activity) else {
            return false;
        };
        env.call_static_method(
            class,
            method,
            signature,
            &[jni::objects::JValue::Object(&activity)],
        )
        .and_then(|value| value.z())
        .unwrap_or(false)
    }

    pub fn available() -> bool {
        call_boolean("isSupported", "(Landroid/app/Activity;)Z")
    }

    pub fn consume_screen_off() -> bool {
        let Ok((vm, raw)) = vm_and_activity() else {
            return false;
        };
        let Ok(mut env) = vm.attach_current_thread() else {
            return false;
        };
        let activity = unsafe { jni::objects::JObject::from_raw(raw) };
        let Ok(class) = load_class(&mut env, &activity) else {
            return false;
        };
        env.call_static_method(class, "consumeScreenOff", "()Z", &[])
            .and_then(|value| value.z())
            .unwrap_or(false)
    }

    pub fn label() -> String {
        let Ok((vm, raw)) = vm_and_activity() else {
            return "Device biometrics".to_string();
        };
        let Ok(mut env) = vm.attach_current_thread() else {
            return "Device biometrics".to_string();
        };
        let activity = unsafe { jni::objects::JObject::from_raw(raw) };
        let Ok(class) = load_class(&mut env, &activity) else {
            return "Device biometrics".to_string();
        };
        let value = env
            .call_static_method(
                class,
                "label",
                "(Landroid/app/Activity;)Ljava/lang/String;",
                &[jni::objects::JValue::Object(&activity)],
            )
            .and_then(|value| value.l());
        match value {
            Ok(value) => {
                let value = jni::objects::JString::from(value);
                let text = crate::android_string(&mut env, &value);
                if text.trim().is_empty() {
                    "Device biometrics".to_string()
                } else {
                    text
                }
            }
            Err(_) => "Device biometrics".to_string(),
        }
    }

    pub fn enroll() -> Result<EnrolledPlatform, String> {
        let mut secret = [0u8; 32];
        rand::rngs::OsRng.fill_bytes(&mut secret);
        let encoded = STANDARD.encode(secret);
        let sealed = request("enroll", &encoded)?;
        sealed_secret_from_b64(&sealed)?;
        Ok(EnrolledPlatform {
            kind: KIND_ANDROID_BIOMETRIC,
            label: label(),
            sealed_secret: Some(sealed),
            secret,
        })
    }

    pub fn secret(sealed: Option<&str>) -> Result<[u8; 32], String> {
        let sealed = sealed
            .ok_or_else(|| "This vault has no sealed device secret.".to_string())?;
        sealed_secret_from_b64(sealed)?;
        let encoded = request("unseal", sealed)?;
        let decoded = STANDARD
            .decode(encoded.trim())
            .map_err(|_| "The device returned an invalid secret.".to_string())?;
        if decoded.len() != 32 {
            return Err("The device returned an invalid secret.".to_string());
        }
        let mut secret = [0u8; 32];
        secret.copy_from_slice(&decoded);
        Ok(secret)
    }

    fn finish(request_id: u64, payload: Option<String>, error: Option<String>) {
        let Ok(mut guard) = REQUEST.lock() else {
            return;
        };
        if guard.as_ref().map(|(id, _)| *id) != Some(request_id) {
            return;
        }
        if let Some((_, sender)) = guard.take() {
            let _ = sender.send(match (payload, error) {
                (Some(value), _) => Ok(value),
                (None, Some(message)) => Err(message),
                (None, None) => Err("The biometric prompt was cancelled.".to_string()),
            });
        }
    }

    #[no_mangle]
    pub extern "system" fn Java_com_steempro_vault_PlatformFactor_nativeOnResult(
        mut env: jni::JNIEnv,
        _class: jni::objects::JClass,
        request_id: jni::sys::jlong,
        payload: jni::objects::JString,
        error: jni::objects::JString,
    ) {
        let payload = crate::android_string(&mut env, &payload);
        let error = crate::android_string(&mut env, &error);
        finish(
            request_id as u64,
            if payload.is_empty() {
                None
            } else {
                Some(payload)
            },
            if error.is_empty() { None } else { Some(error) },
        );
    }
}

#[cfg(not(any(windows, target_os = "android")))]
mod unsupported {
    use super::*;

    const MESSAGE: &str =
        "Device unlock is available on Windows and Android only. Use a USB security key or your master password on this platform.";

    pub fn available() -> bool {
        false
    }

    pub fn label() -> String {
        String::new()
    }

    pub fn enroll() -> Result<EnrolledPlatform, String> {
        Err(MESSAGE.to_string())
    }

    pub fn secret(_sealed: Option<&str>) -> Result<[u8; 32], String> {
        Err(MESSAGE.to_string())
    }
}

#[cfg(windows)]
use windows_hello as imp;
#[cfg(target_os = "android")]
use android_biometric as imp;
#[cfg(not(any(windows, target_os = "android")))]
use unsupported as imp;

pub use imp::{available, enroll, label, secret};

/// True once if the device screen turned off (the user locked the device)
/// since the previous call. Android only; always false elsewhere.
pub fn consume_screen_off() -> bool {
    #[cfg(target_os = "android")]
    {
        android_biometric::consume_screen_off()
    }
    #[cfg(not(target_os = "android"))]
    {
        false
    }
}
