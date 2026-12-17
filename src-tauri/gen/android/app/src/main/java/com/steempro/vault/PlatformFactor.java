package com.steempro.vault;

import android.app.Activity;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageManager;
import android.os.Build;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyPermanentlyInvalidatedException;
import android.security.keystore.KeyProperties;
import android.util.Base64;

import androidx.annotation.Keep;
import androidx.biometric.BiometricManager;
import androidx.biometric.BiometricPrompt;
import androidx.core.content.ContextCompat;
import androidx.fragment.app.FragmentActivity;

import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.security.SecureRandom;
import java.util.concurrent.Executor;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * Android device unlock.
 *
 * Rust generates a random 32-byte secret and hands it here. This class seals it
 * with an AndroidKeyStore AES-256-GCM key that requires a strong biometric for
 * every use, and returns only the sealed blob to Rust. On unlock the sealed
 * blob comes back, the user confirms with a biometric, and the plaintext secret
 * is returned straight to Rust through JNI. The secret never enters the WebView.
 *
 * The Keystore key is bound to this device and this user. Removing all
 * biometrics invalidates it, which is why the master password and a recovery
 * code are always required as well.
 */
@Keep
public final class PlatformFactor {
    static {
        System.loadLibrary("steem_vault_lib");
    }

    private static final String KEYSTORE = "AndroidKeyStore";
    private static final String TRANSFORMATION = "AES/GCM/NoPadding";
    private static final int TAG_BITS = 128;
    private static final int IV_BYTES = 12;
    private static final String ALIAS_PREFIX = "steemvault-device-";
    private static final SecureRandom RANDOM = new SecureRandom();

    private PlatformFactor() {}

    /** Set when the screen turns off, i.e. the user locked the device. */
    private static volatile boolean screenOffSeen = false;
    private static boolean screenReceiverRegistered = false;

    /**
     * Watch for the device locking. The flag is consumed by Rust when the app
     * returns to the foreground, so the "only when the device locks" policy can
     * tell a device lock apart from an ordinary app switch.
     */
    @Keep
    public static void registerScreenOff(Activity activity) {
        if (screenReceiverRegistered) {
            return;
        }
        Context context = activity.getApplicationContext();
        BroadcastReceiver receiver = new BroadcastReceiver() {
            @Override
            public void onReceive(Context ctx, Intent intent) {
                if (Intent.ACTION_SCREEN_OFF.equals(intent.getAction())) {
                    screenOffSeen = true;
                }
            }
        };
        ContextCompat.registerReceiver(
                context,
                receiver,
                new IntentFilter(Intent.ACTION_SCREEN_OFF),
                ContextCompat.RECEIVER_NOT_EXPORTED);
        screenReceiverRegistered = true;
    }

    /** True once if the screen turned off since the previous call. */
    @Keep
    public static boolean consumeScreenOff() {
        boolean seen = screenOffSeen;
        screenOffSeen = false;
        return seen;
    }

    /** Called from Rust to decide whether the device card is shown. */
    @Keep
    public static boolean isSupported(Activity activity) {
        if (!(activity instanceof FragmentActivity)) {
            return false;
        }
        return BiometricManager.from(activity)
                .canAuthenticate(BiometricManager.Authenticators.BIOMETRIC_STRONG)
                == BiometricManager.BIOMETRIC_SUCCESS;
    }

    /** Friendly name for the enrolled method, shown in the settings card. */
    @Keep
    public static String label(Activity activity) {
        PackageManager manager = activity.getPackageManager();
        if (manager.hasSystemFeature(PackageManager.FEATURE_FINGERPRINT)) {
            return "Fingerprint unlock";
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q
                && manager.hasSystemFeature(PackageManager.FEATURE_FACE)) {
            return "Face unlock";
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q
                && manager.hasSystemFeature(PackageManager.FEATURE_IRIS)) {
            return "Iris unlock";
        }
        return "Device biometrics";
    }

    /**
     * Seal a base64 32-byte secret. Creates a fresh Keystore key, so a repeat
     * enrolment replaces the previous device key.
     */
    @Keep
    public static void enroll(Activity activity, String secretB64, long requestId) {
        if (!(activity instanceof FragmentActivity)) {
            nativeOnResult(requestId, "", "Device unlock is not available in this window.");
            return;
        }
        FragmentActivity host = (FragmentActivity) activity;
        host.runOnUiThread(() -> {
            byte[] secret;
            try {
                secret = Base64.decode(secretB64, Base64.NO_WRAP);
                if (secret.length != 32) {
                    throw new IllegalArgumentException("bad secret length");
                }
            } catch (RuntimeException error) {
                nativeOnResult(requestId, "", "The device secret is malformed.");
                return;
            }

            String alias = ALIAS_PREFIX + randomHex();
            Cipher cipher;
            try {
                cipher = Cipher.getInstance(TRANSFORMATION);
                cipher.init(Cipher.ENCRYPT_MODE, createKey(alias));
            } catch (Exception error) {
                nativeOnResult(requestId, "", describe(error));
                return;
            }

            byte[] iv = cipher.getIV();
            if (iv == null || iv.length != IV_BYTES) {
                nativeOnResult(requestId, "", "This device produced an unusable encryption key.");
                return;
            }

            prompt(
                    host,
                    "Set up device unlock",
                    "Confirm it is you to protect the vault",
                    cipher,
                    unlocked -> {
                        byte[] ciphertext = unlocked.doFinal(secret);
                        nativeOnResult(requestId, pack(alias, iv, ciphertext), "");
                    },
                    message -> nativeOnResult(requestId, "", message));
        });
    }

    /**
     * Unseal a base64 blob produced by {@link #enroll}. The alias travels
     * inside the blob, so a re-enrolment never needs to delete the old key.
     */
    @Keep
    public static void unseal(Activity activity, String sealedB64, long requestId) {
        if (!(activity instanceof FragmentActivity)) {
            nativeOnResult(requestId, "", "Device unlock is not available in this window.");
            return;
        }
        FragmentActivity host = (FragmentActivity) activity;
        host.runOnUiThread(() -> {
            String alias;
            byte[] iv;
            byte[] ciphertext;
            try {
                ByteBuffer buffer = ByteBuffer.wrap(Base64.decode(sealedB64, Base64.NO_WRAP));
                int nameLength = buffer.get() & 0xFF;
                if (nameLength < 1 || nameLength > 64 || buffer.remaining() < nameLength + IV_BYTES + 16) {
                    throw new IllegalArgumentException("bad sealed secret");
                }
                byte[] name = new byte[nameLength];
                buffer.get(name);
                alias = new String(name, StandardCharsets.UTF_8);
                iv = new byte[IV_BYTES];
                buffer.get(iv);
                ciphertext = new byte[buffer.remaining()];
                buffer.get(ciphertext);
            } catch (RuntimeException error) {
                nativeOnResult(requestId, "", "The sealed device secret is malformed.");
                return;
            }

            Cipher cipher;
            try {
                SecretKey key = loadKey(alias);
                if (key == null) {
                    throw new IllegalStateException(
                            "This device no longer has the key for device unlock. Use your recovery code, then set device unlock up again.");
                }
                cipher = Cipher.getInstance(TRANSFORMATION);
                cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(TAG_BITS, iv));
            } catch (KeyPermanentlyInvalidatedException error) {
                nativeOnResult(requestId,
                        "",
                        "The device unlock was invalidated because the biometrics on this device changed. Use your recovery code, then set device unlock up again.");
                return;
            } catch (Exception error) {
                nativeOnResult(requestId, "", describe(error));
                return;
            }

            prompt(
                    host,
                    "Unlock SteemVault",
                    "Confirm it is you to unlock the vault",
                    cipher,
                    unlocked -> {
                        byte[] secret = unlocked.doFinal(ciphertext);
                        nativeOnResult(requestId,
                                Base64.encodeToString(secret, Base64.NO_WRAP), "");
                    },
                    message -> nativeOnResult(requestId, "", message));
        });
    }

    private interface Unlocked {
        void run(Cipher cipher) throws Exception;
    }

    private interface Failure {
        void run(String message);
    }

    private static void prompt(
            FragmentActivity activity,
            String title,
            String subtitle,
            Cipher cipher,
            Unlocked onSuccess,
            Failure onFailure) {
        Executor executor = ContextCompat.getMainExecutor(activity);
        BiometricPrompt prompt = new BiometricPrompt(
                activity,
                executor,
                new BiometricPrompt.AuthenticationCallback() {
                    @Override
                    public void onAuthenticationError(int code, CharSequence message) {
                        if (code == BiometricPrompt.ERROR_NEGATIVE_BUTTON
                                || code == BiometricPrompt.ERROR_USER_CANCELED
                                || code == BiometricPrompt.ERROR_CANCELED) {
                            onFailure.run("Cancelled.");
                        } else {
                            onFailure.run(message == null
                                    ? "The biometric confirmation failed."
                                    : message.toString());
                        }
                    }

                    @Override
                    public void onAuthenticationSucceeded(BiometricPrompt.AuthenticationResult result) {
                        BiometricPrompt.CryptoObject object = result.getCryptoObject();
                        Cipher unlocked = object == null ? null : object.getCipher();
                        if (unlocked == null) {
                            onFailure.run("This device did not return a usable key.");
                            return;
                        }
                        try {
                            onSuccess.run(unlocked);
                        } catch (Exception error) {
                            onFailure.run(describe(error));
                        }
                    }
                });

        BiometricPrompt.PromptInfo info = new BiometricPrompt.PromptInfo.Builder()
                .setTitle(title)
                .setSubtitle(subtitle)
                .setAllowedAuthenticators(BiometricManager.Authenticators.BIOMETRIC_STRONG)
                .setNegativeButtonText("Cancel")
                .build();
        prompt.authenticate(info, new BiometricPrompt.CryptoObject(cipher));
    }

    private static SecretKey createKey(String alias) throws Exception {
        KeyGenerator generator = KeyGenerator.getInstance(
                KeyProperties.KEY_ALGORITHM_AES, KEYSTORE);
        generator.init(new KeyGenParameterSpec.Builder(
                alias,
                KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .setUserAuthenticationRequired(true)
                // The master password is always required, so invalidating the
                // key when a new fingerprint is added would only create lockout
                // risk without adding protection.
                .setInvalidatedByBiometricEnrollment(false)
                .build());
        return generator.generateKey();
    }

    private static SecretKey loadKey(String alias) throws Exception {
        KeyStore store = KeyStore.getInstance(KEYSTORE);
        store.load(null);
        KeyStore.Entry entry = store.getEntry(alias, null);
        if (entry instanceof KeyStore.SecretKeyEntry) {
            return ((KeyStore.SecretKeyEntry) entry).getSecretKey();
        }
        return null;
    }

    private static String pack(String alias, byte[] iv, byte[] ciphertext) {
        byte[] name = alias.getBytes(StandardCharsets.UTF_8);
        ByteBuffer buffer = ByteBuffer.allocate(1 + name.length + iv.length + ciphertext.length);
        buffer.put((byte) name.length);
        buffer.put(name);
        buffer.put(iv);
        buffer.put(ciphertext);
        return Base64.encodeToString(buffer.array(), Base64.NO_WRAP);
    }

    private static String randomHex() {
        byte[] bytes = new byte[8];
        RANDOM.nextBytes(bytes);
        StringBuilder text = new StringBuilder(bytes.length * 2);
        for (byte value : bytes) {
            text.append(String.format("%02x", value & 0xFF));
        }
        return text.toString();
    }

    private static String describe(Exception error) {
        if (error instanceof KeyPermanentlyInvalidatedException) {
            return "The device unlock was invalidated because the biometrics on this device changed. Use your recovery code, then set device unlock up again.";
        }
        String message = error.getMessage();
        return message == null || message.isEmpty()
                ? "The device could not confirm it is you."
                : message;
    }

    private static native void nativeOnResult(long requestId, String payload, String error);
}
