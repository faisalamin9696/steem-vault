//! USB FIDO2 security-key support (desktop only).
//!
//! The vault uses the CTAP2 `hmac-secret` extension. That extension lets a
//! FIDO2 key derive a stable 32-byte secret from a salt without ever exposing
//! the credential's internal secret. The result is mixed into the vault key
//! with HKDF, so a stolen `vault-blob.json` cannot be opened with the master
//! password alone.
//!
//! Only USB HID is implemented. NFC keys can still be used over their USB
//! connector; direct NFC/PCSC transport is deliberately not claimed here.

use base64::{engine::general_purpose::STANDARD, Engine as _};

/// Relying-party id. It is hashed into the credential and never fetched.
#[cfg(any(target_os = "windows", target_os = "macos", target_os = "linux"))]
pub const RP_ID: &str = "vault.steempro.com";

pub struct EnrolledKey {
    pub credential_id: Vec<u8>,
    pub hmac_salt: [u8; 32],
    pub hmac_output: [u8; 32],
    pub label: String,
}

pub fn credential_id_to_b64(credential_id: &[u8]) -> String {
    STANDARD.encode(credential_id)
}

pub fn credential_id_from_b64(value: &str) -> Result<Vec<u8>, String> {
    let decoded = STANDARD
        .decode(value)
        .map_err(|_| "The security-key credential id is not valid base64.".to_string())?;
    if decoded.is_empty() || decoded.len() > 1_024 {
        return Err("The security-key credential id is malformed.".to_string());
    }
    Ok(decoded)
}

pub fn salt_from_b64(value: &str) -> Result<[u8; 32], String> {
    let decoded = STANDARD
        .decode(value)
        .map_err(|_| "The security-key salt is not valid base64.".to_string())?;
    if decoded.len() != 32 {
        return Err("The security-key salt must be 32 bytes.".to_string());
    }
    let mut salt = [0u8; 32];
    salt.copy_from_slice(&decoded);
    Ok(salt)
}

pub fn salt_to_b64(salt: &[u8; 32]) -> String {
    STANDARD.encode(salt)
}

#[cfg(any(target_os = "windows", target_os = "macos", target_os = "linux"))]
mod desktop {
    use super::*;
    use ctap_hid_fido2::fidokey::make_credential::Extension as MakeCredentialExtension;
    use ctap_hid_fido2::fidokey::{
        AssertionExtension, CredentialExtension, GetAssertionArgsBuilder, MakeCredentialArgsBuilder,
    };
    use ctap_hid_fido2::public_key_credential_user_entity::PublicKeyCredentialUserEntity;
    use ctap_hid_fido2::{Cfg, FidoKeyHid, FidoKeyHidFactory};
    use rand::RngCore;

    fn friendly(error: String) -> String {
        let lower = error.to_lowercase();
        if lower.contains("fido device not found") || lower.contains("no fido") {
            return "No security key was found. Plug in a FIDO2 USB security key and try again."
                .to_string();
        }
        if lower.contains("multiple fido devices") || lower.contains("multiple devices") {
            return "More than one security key is connected. Keep only the key you want to use connected, then try again.".to_string();
        }
        if lower.contains("pin_required") || lower.contains("pin required") || lower.contains("0x36")
        {
            return "This security key requires a PIN before it will approve the operation. Choose a key that does not force an always-on PIN for now.".to_string();
        }
        if lower.contains("action_timeout")
            || lower.contains("keepalive")
            || lower.contains("timed out")
            || lower.contains("timeout")
        {
            return "The security key did not respond in time. Touch it when it blinks and try again."
                .to_string();
        }
        if lower.contains("no_credentials")
            || lower.contains("no credentials")
            || lower.contains("0x2e")
        {
            return "This security key does not contain the SteemVault credential. Use the key that was enrolled for this vault.".to_string();
        }
        if lower.contains("failed to open device") {
            return "The security key could not be opened. Close other apps that may be using it, then try again.".to_string();
        }
        if lower.contains("unsupported_extension") || lower.contains("unsupported extension") {
            return "This security key does not support the hmac-secret extension required for vault encryption.".to_string();
        }
        format!("Security key error: {error}")
    }

    fn open_key() -> Result<FidoKeyHid, String> {
        FidoKeyHidFactory::create(&Cfg::init()).map_err(|error| friendly(error.to_string()))
    }

    fn device_label() -> String {
        ctap_hid_fido2::get_fidokey_devices()
            .into_iter()
            .next()
            .map(|device| {
                let label = device.product_string.trim();
                if label.is_empty() {
                    "Security key".to_string()
                } else {
                    label.to_string()
                }
            })
            .unwrap_or_else(|| "Security key".to_string())
    }

    fn hmac_from_assertion(
        device: &FidoKeyHid,
        credential_id: &[u8],
        hmac_salt: &[u8; 32],
    ) -> Result<[u8; 32], String> {
        let mut challenge = [0u8; 32];
        rand::rngs::OsRng.fill_bytes(&mut challenge);
        let args = GetAssertionArgsBuilder::new(RP_ID, &challenge)
            .credential_id(credential_id)
            .extensions(&[AssertionExtension::HmacSecret(Some(*hmac_salt))])
            // A touch is required; a key PIN is not. The master password is the
            // knowledge factor, so a PIN would add a third thing to remember.
            .without_pin_and_uv()
            .build();
        let assertions = device
            .get_assertion_with_args(&args)
            .map_err(|error| friendly(error.to_string()))?;
        let assertion = assertions
            .into_iter()
            .next()
            .ok_or_else(|| "The security key returned no assertion.".to_string())?;
        for extension in assertion.extensions {
            if let AssertionExtension::HmacSecret(Some(output)) = extension {
                return Ok(output);
            }
        }
        Err("The security key did not return an hmac-secret value. Choose a key that supports the hmac-secret extension.".to_string())
    }

    /// Create a new credential on the connected key and immediately prove that
    /// the hmac-secret extension works.
    pub fn enroll() -> Result<EnrolledKey, String> {
        let label = device_label();
        let device = open_key()?;

        let info = device
            .get_info()
            .map_err(|error| friendly(error.to_string()))?;
        if !info.extensions.iter().any(|value| value == "hmac-secret") {
            return Err(
                "This security key does not advertise hmac-secret support, which SteemVault needs. Try a FIDO2 key such as a YubiKey 5, SoloKey or a compatible key."
                    .to_string(),
            );
        }

        let mut challenge = [0u8; 32];
        rand::rngs::OsRng.fill_bytes(&mut challenge);
        let mut user_id = [0u8; 32];
        rand::rngs::OsRng.fill_bytes(&mut user_id);
        let user = PublicKeyCredentialUserEntity::new(
            Some(&user_id),
            Some("steemvault"),
            Some("Steem Vault"),
        );

        let args = MakeCredentialArgsBuilder::new(RP_ID, &challenge)
            .user_entity(&user)
            .extensions(&[CredentialExtension::HmacSecret(Some(true))])
            .without_pin_and_uv()
            .build();
        let attestation = device
            .make_credential_with_args(&args)
            .map_err(|error| friendly(error.to_string()))?;

        let hmac_enabled = attestation.extensions.iter().any(|extension| {
            matches!(
                extension,
                MakeCredentialExtension::HmacSecret(Some(true))
            )
        });
        if !hmac_enabled {
            return Err(
                "The security key did not enable hmac-secret for this credential. It cannot protect the vault. Try a different FIDO2 key."
                    .to_string(),
            );
        }

        let credential_id = attestation.credential_descriptor.id;
        if credential_id.is_empty() {
            return Err("The security key did not return a credential id.".to_string());
        }

        let mut hmac_salt = [0u8; 32];
        rand::rngs::OsRng.fill_bytes(&mut hmac_salt);
        let hmac_output = hmac_from_assertion(&device, &credential_id, &hmac_salt)?;

        Ok(EnrolledKey {
            credential_id,
            hmac_salt,
            hmac_output,
            label,
        })
    }

    /// Ask an already-enrolled key for the vault's hmac-secret value.
    pub fn assert(credential_id: &[u8], hmac_salt: &[u8; 32]) -> Result<[u8; 32], String> {
        if credential_id.is_empty() {
            return Err("The vault does not contain a security-key credential id.".to_string());
        }
        let device = open_key()?;
        hmac_from_assertion(&device, credential_id, hmac_salt)
    }

    pub fn platform_supported() -> bool {
        true
    }
}

#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
mod desktop {
    use super::*;

    pub fn enroll() -> Result<EnrolledKey, String> {
        Err("Hardware security keys are available in the desktop app only.".to_string())
    }

    pub fn assert(_credential_id: &[u8], _hmac_salt: &[u8; 32]) -> Result<[u8; 32], String> {
        Err("Hardware security keys are available in the desktop app only.".to_string())
    }

    pub fn platform_supported() -> bool {
        false
    }
}

pub use desktop::{assert, enroll, platform_supported};
