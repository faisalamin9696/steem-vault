import React, { useEffect, useState } from "react";
import {
  ShieldAlert,
  ShieldCheck,
  FileText,
  Lock,
  KeyRound,
  Fingerprint,
  Info,
  CheckCircle2,
} from "lucide-react";
import {
  vault,
  LockoutState,
} from "../lib/vault";
import type { SecurityStatus } from "../lib/vault";
import { formatDuration } from "../utils/time";

interface AppLockProps {
  /** Opens the isolated native password window. */
  onUnlock: () => Promise<void>;
  /** Unlocks with the master password plus a recovery code. */
  onRecoveryUnlock: (recoveryCode: string) => Promise<void>;
  /** Opens the isolated native window in setup mode. */
  onSetup: () => Promise<void>;
  onReset: () => void;
  isSetupMode: boolean;
}

const EMPTY_LOCKOUT: LockoutState = {
  failures: 0,
  maxAttempts: 5,
  lockedUntil: 0,
  remainingMs: 0,
};

const PASSWORD_RULES = [
  "At least 12 characters",
  "Uppercase and lowercase letters",
  "At least one number",
  "At least one symbol",
];

export const AppLock: React.FC<AppLockProps> = ({
  onUnlock,
  onRecoveryUnlock,
  onSetup,
  onReset,
  isSetupMode,
}) => {
  const [loginError, setLoginError] = useState("");
  const [isUnlocking, setIsUnlocking] = useState(false);

  const [showRecovery, setShowRecovery] = useState(false);
  const [recoveryCode, setRecoveryCode] = useState("");
  const [recoveryError, setRecoveryError] = useState("");
  const [isRecovering, setIsRecovering] = useState(false);
  // The backend reads the authoritative stored vault while locked, so a stale
  // browser blob cannot hide the security-key or recovery state.
  const [storedSecurity, setStoredSecurity] = useState<SecurityStatus | null>(
    null,
  );

  const [signupError, setSignupError] = useState("");
  const [isSettingUp, setIsSettingUp] = useState(false);
  const [agreedToTerms, setAgreedToTerms] = useState(false);

  const [showTermsModal, setShowTermsModal] = useState(false);
  const [showResetModal, setShowResetModal] = useState(false);
  const [resetInput, setResetInput] = useState("");

  const [lockout, setLockout] = useState<LockoutState>(EMPTY_LOCKOUT);
  const [now, setNow] = useState(Date.now());

  const refreshLockout = async () => {
    try {
      setLockout(await vault.getLockoutState());
    } catch {
      // Lockout lives in the Rust backend; a plain browser has no state.
    }
  };

  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    void refreshLockout();
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    if (isSetupMode) return;
    let active = true;
    vault
      .securityStatus()
      .then((status) => {
        if (active) setStoredSecurity(status);
      })
      .catch(() => {
        // No stored vault yet; the local metadata is the only source.
      });
    return () => {
      active = false;
    };
  }, [isSetupMode]);

  const remainingLockoutMs = Math.max(0, lockout.lockedUntil - now);
  const isLockedOut = remainingLockoutMs > 0;
  const attemptsLeft = Math.max(0, lockout.maxAttempts - lockout.failures);
  const vaultInfo = vault.getInfo();
  const factorRequired = storedSecurity
    ? storedSecurity.factor
    : vaultInfo.factor;
  const hardwareRequired = factorRequired === "hardware";
  const platformRequired = factorRequired === "platform";
  const deviceLabel =
    (storedSecurity?.deviceUnlock?.label ||
      storedSecurity?.deviceUnlockLabel ||
      "your device").trim() || "your device";
  const canRecover = storedSecurity
    ? storedSecurity.hasRecovery
    : Boolean(vaultInfo.hasRecovery);

  const handleUnlock = async () => {
    setLoginError("");
    if (remainingLockoutMs > 0) {
      setLoginError("Too many failed attempts. Please wait before trying again.");
      return;
    }

    setIsUnlocking(true);
    try {
      await onUnlock();
      await refreshLockout();
    } catch (err) {
      const message =
        (err as Error).message || "Unable to unlock the wallet.";
      // A cancelled prompt is not an error worth shouting about.
      if (!/cancel/i.test(message)) {
        setLoginError(message);
      }
      await refreshLockout();
    } finally {
      setIsUnlocking(false);
    }
  };

  const handleRecovery = async (e: React.FormEvent) => {
    e.preventDefault();
    setRecoveryError("");
    if (!recoveryCode.trim()) {
      setRecoveryError("Enter your recovery code.");
      return;
    }
    setIsRecovering(true);
    try {
      await onRecoveryUnlock(recoveryCode);
      setRecoveryCode("");
      setShowRecovery(false);
      await refreshLockout();
    } catch (err) {
      const message =
        (err as Error).message || "Unable to use this recovery code.";
      if (!/cancel/i.test(message)) {
        setRecoveryError(message);
      }
      await refreshLockout();
    } finally {
      setIsRecovering(false);
    }
  };

  const handleSignupSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSignupError("");

    if (!agreedToTerms) {
      setSignupError("Please accept the Terms & Conditions first.");
      return;
    }

    setIsSettingUp(true);
    try {
      await onSetup();
      await refreshLockout();
    } catch (err) {
      const message =
        (err as Error).message || "Failed to create the master lock.";
      if (!/cancel/i.test(message)) {
        setSignupError(message);
      }
    } finally {
      setIsSettingUp(false);
    }
  };

  return (
    <div className="auth-container">
      <div className="glass-card auth-card">
        <div style={{ textAlign: "center", marginBottom: "24px" }}>
          <div
            style={{
              width: "56px",
              height: "56px",
              borderRadius: "14px",
              background: "var(--primary-glow)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              margin: "0 auto 16px",
              color: "var(--primary)",
            }}
          >
            {isSetupMode ? <Fingerprint size={28} /> : <Lock size={28} />}
          </div>
          <h2 style={{ fontSize: "1.4rem", fontWeight: 700, color: "var(--text)" }}>
            {isSetupMode ? "Create App Lock" : "Unlock Wallet"}
          </h2>
          <p
            style={{
              fontSize: "0.8rem",
              color: "var(--text-muted)",
              marginTop: "4px",
            }}
          >
            {isSetupMode
              ? "Create a master password that encrypts every private key on this device."
              : "Your master password is entered in a secure system window, never on this page."}
          </p>
          <div className="security-chip" style={{ marginTop: "12px" }}>
            <ShieldCheck size={12} />
            AES-256-GCM · Argon2id · 256 MiB · 4 passes
          </div>
          {!isSetupMode && hardwareRequired && (
            <div className="security-chip" style={{ marginTop: "8px" }}>
              <KeyRound size={12} />
              Security key required · touch it when it blinks
            </div>
          )}
          {!isSetupMode && platformRequired && (
            <div className="security-chip" style={{ marginTop: "8px" }}>
              <Fingerprint size={12} />
              {deviceLabel} required · confirm it is you
            </div>
          )}
        </div>

        {!isSetupMode && (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void handleUnlock();
            }}
          >
            <div className="inline-alert info" style={{ marginBottom: 14 }}>
              <Lock size={14} />
              <span>
                The password prompt opens in an isolated window. The main wallet
                screen never receives your master password.
              </span>
            </div>

            {isLockedOut && (
              <div className="inline-alert danger" style={{ marginBottom: 14 }}>
                <ShieldAlert size={14} />
                <span>
                  Wallet temporarily locked. Try again in{" "}
                  {formatDuration(remainingLockoutMs)}.
                </span>
              </div>
            )}

            {!isLockedOut && lockout.failures > 0 && (
              <div className="inline-alert warning" style={{ marginBottom: 14 }}>
                <ShieldAlert size={14} />
                <span>
                  {attemptsLeft > 0
                    ? `${attemptsLeft} attempt${attemptsLeft === 1 ? "" : "s"} remaining before a temporary lockout.`
                    : "The next failed attempt will trigger a longer lockout."}
                </span>
              </div>
            )}

            {loginError && (
              <div className="inline-alert danger" style={{ marginBottom: 14 }}>
                <ShieldAlert size={14} />
                <span>{loginError}</span>
              </div>
            )}

            <button
              type="submit"
              className="btn btn-primary"
              style={{ width: "100%" }}
              disabled={isUnlocking || isLockedOut}
            >
              <KeyRound size={16} style={{ marginRight: 6 }} />
              {isUnlocking ? "Waiting for secure prompt…" : "Enter master password"}
            </button>

            <div style={{ textAlign: "center", marginTop: "16px" }}>
              <button
                type="button"
                className="btn-link danger-link"
                onClick={() => setShowResetModal(true)}
              >
                Forgot password? Reset wallet
              </button>
            </div>
          </form>
        )}

        {!isSetupMode && canRecover && (
          <div
            style={{
              marginTop: "20px",
              paddingTop: "16px",
              borderTop: "1px solid var(--border)",
            }}
          >
            {!showRecovery ? (
              <div style={{ textAlign: "center" }}>
                <button
                  type="button"
                  className="btn-link"
                  onClick={() => {
                    setShowRecovery(true);
                    setRecoveryError("");
                  }}
                >
                  Lost your security key or device? Use a recovery code
                </button>
              </div>
            ) : (
              <form onSubmit={handleRecovery}>
                <div className="inline-alert warning" style={{ marginBottom: 12 }}>
                  <ShieldAlert size={14} />
                  <span>
                    A recovery code only replaces the security key or device
                    unlock. Your master password is still required in the secure
                    prompt.
                  </span>
                </div>
                <label
                  htmlFor="recovery-code"
                  style={{
                    display: "block",
                    marginBottom: 6,
                    fontSize: "0.78rem",
                    color: "var(--text-secondary)",
                  }}
                >
                  Recovery code
                </label>
                <input
                  id="recovery-code"
                  type="text"
                  className="form-control form-control-no-icon"
                  placeholder="XXXXX-XXXXX-XXXXX-…"
                  autoComplete="off"
                  spellCheck={false}
                  value={recoveryCode}
                  onChange={(e) => setRecoveryCode(e.target.value)}
                />
                {recoveryError && (
                  <div className="inline-alert danger" style={{ marginTop: 12 }}>
                    <ShieldAlert size={14} />
                    <span>{recoveryError}</span>
                  </div>
                )}
                <div style={{ display: "flex", gap: 10, marginTop: 12 }}>
                  <button
                    type="submit"
                    className="btn btn-primary"
                    style={{ flex: 1 }}
                    disabled={isRecovering}
                  >
                    {isRecovering ? "Verifying…" : "Unlock with recovery code"}
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => {
                      setShowRecovery(false);
                      setRecoveryCode("");
                      setRecoveryError("");
                    }}
                  >
                    Cancel
                  </button>
                </div>
              </form>
            )}
          </div>
        )}

        {isSetupMode && (
          <form onSubmit={handleSignupSubmit}>
            <div className="inline-alert info" style={{ marginBottom: 14 }}>
              <Info size={14} />
              <span>
                Choose and confirm your master password in the secure system
                window that opens next.
              </span>
            </div>

            <div className="requirement-box">
              <div className="requirement-head">
                <span className="requirement-title">Password requirements</span>
              </div>
              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: 6,
                  marginTop: 8,
                }}
              >
                {PASSWORD_RULES.map((rule) => (
                  <span
                    key={rule}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 6,
                      fontSize: "0.78rem",
                      color: "var(--text-secondary)",
                    }}
                  >
                    <CheckCircle2 size={13} style={{ color: "var(--primary)" }} />
                    {rule}
                  </span>
                ))}
              </div>
            </div>

            <div
              style={{
                display: "flex",
                alignItems: "flex-start",
                gap: "8px",
                marginBottom: "20px",
                fontSize: "0.8rem",
              }}
            >
              <input
                id="terms-check"
                type="checkbox"
                style={{ marginTop: "3px", cursor: "pointer" }}
                checked={agreedToTerms}
                onChange={(e) => setAgreedToTerms(e.target.checked)}
                required
              />
              <label
                htmlFor="terms-check"
                style={{ color: "var(--text-secondary)", cursor: "pointer", lineHeight: 1.3 }}
              >
                I understand that this password cannot be recovered and agree to the{" "}
                <button
                  type="button"
                  className="btn-link"
                  onClick={() => setShowTermsModal(true)}
                >
                  Terms & Conditions
                </button>
              </label>
            </div>

            {signupError && (
              <div className="inline-alert danger" style={{ marginBottom: 14 }}>
                <ShieldAlert size={14} />
                <span>{signupError}</span>
              </div>
            )}

            <button
              type="submit"
              className="btn btn-primary"
              style={{ width: "100%" }}
              disabled={!agreedToTerms || isSettingUp}
            >
              {isSettingUp ? "Encrypting vault…" : "Create Master Lock"}
            </button>
          </form>
        )}
      </div>

      {showTermsModal && (
        <div className="modal-overlay">
          <div className="modal-card" style={{ maxWidth: "520px" }}>
            <div className="modal-header">
              <div className="modal-icon">
                <FileText size={20} />
              </div>
              <h3 className="modal-title">Terms & Conditions</h3>
              <button
                type="button"
                className="modal-close"
                onClick={() => setShowTermsModal(false)}
              >
                ✕
              </button>
            </div>
            <div className="modal-body-text">
              <p>
                <strong>1. Self-custody.</strong> Steem Vault is a non-custodial,
                client-side wallet. Private keys are encrypted on this device with
                your master password. Nobody else can decrypt them.
              </p>
              <p>
                <strong>2. No recovery.</strong> If you lose your master password,
                the encrypted keys cannot be recovered. You must reset the wallet
                and re-import your keys from a backup.
              </p>
              <p>
                <strong>3. Transaction risk.</strong> Blockchain transactions are
                irreversible. Always verify the recipient, amount and authority
                before confirming.
              </p>
              <p>
                <strong>4. Local security.</strong> Keep your operating system
                updated, avoid untrusted browser extensions, and never share your
                WIF keys or master password.
              </p>
            </div>
            <div className="modal-actions">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setShowTermsModal(false)}
              >
                Close
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => {
                  setAgreedToTerms(true);
                  setShowTermsModal(false);
                }}
              >
                Agree & Accept
              </button>
            </div>
          </div>
        </div>
      )}

      {showResetModal && (
        <div className="modal-overlay">
          <div className="modal-card modal-danger" style={{ maxWidth: "480px" }}>
            <div className="modal-header">
              <div className="modal-icon danger">
                <ShieldAlert size={20} />
              </div>
              <h3 className="modal-title">Reset wallet & wipe data</h3>
              <button
                type="button"
                className="modal-close"
                onClick={() => {
                  setShowResetModal(false);
                  setResetInput("");
                }}
              >
                ✕
              </button>
            </div>
            <div className="modal-body-text">
              <p style={{ color: "var(--error)", fontWeight: 600 }}>
                This action is destructive and irreversible.
              </p>
              <p>
                Every encrypted account key and the master password verifier will
                be permanently deleted from this device.
              </p>
              <p>
                If you do not have a separate backup of your Steem WIF keys, you
                will lose control of your accounts. The developers cannot recover
                your keys.
              </p>
              <p>
                Type <strong>RESET</strong> to confirm.
              </p>
              <input
                type="text"
                className="form-control form-control-no-icon"
                style={{ borderColor: "var(--error)", color: "var(--error)" }}
                placeholder="Type RESET"
                value={resetInput}
                onChange={(e) => setResetInput(e.target.value)}
              />
            </div>
            <div className="modal-actions">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => {
                  setShowResetModal(false);
                  setResetInput("");
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-danger"
                disabled={resetInput.trim().toUpperCase() !== "RESET"}
                onClick={() => {
                  onReset();
                  setShowResetModal(false);
                  setResetInput("");
                }}
              >
                Reset & Wipe All Data
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
