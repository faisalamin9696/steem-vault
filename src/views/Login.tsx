import React, { useState } from "react";
import {
  AlertTriangle,
  Download,
  Info,
  KeyRound,
  ShieldCheck,
  Upload,
} from "lucide-react";

interface LoginProps {
  /** Rust opens a native file picker, reads the key file and imports it. */
  onImportFile: (rememberMe: boolean) => Promise<void>;
  /** Rust decrypts a SteemKeychain `.kc` export with this password. */
  onImportKeychain: (keychainPassword: string, rememberMe: boolean) => Promise<void>;
  /** Rust reads keys pasted into the isolated native prompt. */
  onImportPastedKeys: (rememberMe: boolean) => Promise<void>;
  onCancel?: () => void;
  hasSavedAccounts?: boolean;
}

const TEMPLATE = {
  username: "your-account",
  owner: "",
  active: "5...",
  posting: "5...",
  memo: "5...",
};

/**
 * Account import screen.
 *
 * The key file is selected and read by Rust. The WIFs never enter this
 * webview, and the main process validates them against the on-chain
 * authorities before encrypting them.
 */
export const Login: React.FC<LoginProps> = ({
  onImportFile,
  onImportKeychain,
  onImportPastedKeys,
  onCancel,
  hasSavedAccounts,
}) => {
  const [isImporting, setIsImporting] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");
  const [rememberMe, setRememberMe] = useState(false);
  const [keychainPassword, setKeychainPassword] = useState("");
  const [isKeychainImporting, setIsKeychainImporting] = useState(false);
  const [keychainError, setKeychainError] = useState("");
  const [isPasteImporting, setIsPasteImporting] = useState(false);
  const [pasteError, setPasteError] = useState("");

  const handlePasteImport = async () => {
    setPasteError("");
    setIsPasteImporting(true);
    try {
      await onImportPastedKeys(rememberMe);
    } catch (err) {
      const message =
        typeof err === "string"
          ? err
          : (err as Error)?.message ?? String(err);
      if (!/cancel/i.test(message)) {
        setPasteError(message || "Unable to save the pasted keys.");
      }
    } finally {
      setIsPasteImporting(false);
    }
  };

  const handleImport = async () => {
    setErrorMsg("");
    setIsImporting(true);
    try {
      await onImportFile(rememberMe);
    } catch (err) {
      // Tauri commands reject with a plain string, not an Error instance.
      const message =
        typeof err === "string"
          ? err
          : (err as Error)?.message ?? String(err);
      if (!/cancel/i.test(message)) {
        setErrorMsg(message || "Unable to import the account.");
      }
    } finally {
      setIsImporting(false);
    }
  };

  const handleKeychainImport = async () => {
    setKeychainError("");
    if (!keychainPassword) {
      setKeychainError("Enter your SteemKeychain password first.");
      return;
    }
    setIsKeychainImporting(true);
    try {
      await onImportKeychain(keychainPassword, rememberMe);
      setKeychainPassword("");
    } catch (err) {
      const message =
        typeof err === "string"
          ? err
          : (err as Error)?.message ?? String(err);
      if (!/cancel/i.test(message)) {
        setKeychainError(message || "Unable to import the SteemKeychain file.");
      }
    } finally {
      setIsKeychainImporting(false);
    }
  };

  const downloadTemplate = () => {
    const blob = new Blob([JSON.stringify(TEMPLATE, null, 2)], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = "steem-vault-keys-template.json";
    anchor.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="login-container">
      <div className="glass-card login-card">
        <div className="login-header">
          <div className="login-brand">
            <img
              className="login-brand-img"
              src="/logo-transparent-256.png"
              alt="Steem Vault"
              draggable={false}
            />
          </div>
          <h1 className="login-title">Steem Vault</h1>
          <p className="login-subtitle">
            Secure desktop wallet · encrypted local key storage
          </p>
          <div className="security-chip" style={{ marginTop: 12 }}>
            <ShieldCheck size={12} />
            Keys never leave this device
          </div>
        </div>

        <div className="inline-alert info" style={{ marginBottom: 14 }}>
          <Info size={14} />
          <span>
            Paste your keys into a secure native window, or import a JSON key
            file. Rust validates every key against the on-chain authority and
            encrypts it. The keys never enter this screen.
          </span>
        </div>

        <div
          className="form-group"
          style={{ margin: "0 0 16px 0", paddingBottom: 16, borderBottom: "1px solid var(--border)" }}
        >
          <button
            type="button"
            className="btn btn-secondary"
            style={{ width: "100%" }}
            onClick={() => void handlePasteImport()}
            disabled={isPasteImporting}
          >
            <KeyRound size={15} style={{ marginRight: 6 }} />
            {isPasteImporting ? "Waiting for keys…" : "Paste private keys"}
          </button>
          <span className="field-hint">
            No key file? Enter the account name and paste one or more WIFs, one
            per line, in a native prompt. Posting, active, owner and memo keys
            are detected automatically. Clear your clipboard afterwards.
          </span>
          {pasteError && (
            <div
              className="badge badge-error login-status"
              style={{ width: "100%", marginTop: 10 }}
            >
              <AlertTriangle size={14} style={{ marginRight: "6px" }} />
              {pasteError}
            </div>
          )}
        </div>

        <div className="form-group">
          <label>Key file format</label>
          <pre className="mono-box" style={{ fontSize: "0.72rem", margin: 0 }}>
{`{
  "username": "alice",
  "active": "5...",
  "posting": "5...",
  "memo": "5...",
  "owner": "5..."
}`}
          </pre>
          <span className="field-hint">
            Include at least one key. Leave optional keys as empty strings.
          </span>
        </div>

        <div className="form-group" style={{ margin: "4px 0 12px 0" }}>
          <div
            className={`switch-group ${rememberMe ? "checked" : ""}`}
            onClick={() => setRememberMe(!rememberMe)}
          >
            <div className="switch-track">
              <span className="switch-thumb"></span>
            </div>
            <span style={{ fontSize: "0.85rem", color: "var(--text-secondary)" }}>
              Remember this account name on this machine
            </span>
          </div>
        </div>

        {errorMsg && (
          <div className="badge badge-error login-status" style={{ width: "100%" }}>
            <AlertTriangle size={14} style={{ marginRight: "6px" }} />
            {errorMsg}
          </div>
        )}

        <button
          type="button"
          className="btn btn-primary"
          style={{ width: "100%", marginTop: 16 }}
          onClick={() => void handleImport()}
          disabled={isImporting}
        >
          {isImporting ? (
            "Opening key file…"
          ) : (
            <>
              <Upload size={15} style={{ marginRight: 6 }} />
              Import keys from file
            </>
          )}
        </button>

        <div
          style={{
            marginTop: 18,
            paddingTop: 14,
            borderTop: "1px solid var(--border)",
          }}
        >
          <div className="inline-alert info" style={{ marginBottom: 12 }}>
            <KeyRound size={14} />
            <span>
              Import accounts and keys from a SteemKeychain <code>.kc</code>{" "}
              export. Rust decrypts the file and validates each key against the
              on-chain authority.
            </span>
          </div>
          <div className="form-group">
            <label>SteemKeychain password</label>
            <input
              type="password"
              className="form-control form-control-no-icon"
              placeholder="SteemKeychain unlock password"
              value={keychainPassword}
              onChange={(event) => setKeychainPassword(event.target.value)}
              autoComplete="off"
            />
            <span className="field-hint">
              This is your SteemKeychain password, not your Steem Vault master
              password.
            </span>
          </div>
          {keychainError && (
            <div
              className="badge badge-error login-status"
              style={{ width: "100%", marginBottom: 10 }}
            >
              <AlertTriangle size={14} style={{ marginRight: "6px" }} />
              {keychainError}
            </div>
          )}
          <button
            type="button"
            className="btn btn-secondary"
            style={{ width: "100%" }}
            onClick={() => void handleKeychainImport()}
            disabled={isKeychainImporting || !keychainPassword}
          >
            <KeyRound size={15} style={{ marginRight: 6 }} />
            {isKeychainImporting
              ? "Opening .kc file…"
              : "Import from SteemKeychain (.kc)"}
          </button>
        </div>

        <button
          type="button"
          className="btn-link"
          style={{ width: "100%", marginTop: 10 }}
          onClick={downloadTemplate}
          disabled={isImporting}
        >
          <Download size={13} style={{ marginRight: 4 }} />
          Download key file template
        </button>

        {hasSavedAccounts && onCancel && (
          <button
            type="button"
            className="btn btn-secondary"
            style={{ width: "100%", marginTop: 10 }}
            onClick={onCancel}
            disabled={isImporting}
          >
            Cancel & Back to Wallet
          </button>
        )}

        <div className="login-footer">
          <p>
            Steem Vault runs entirely on your computer. Always keep an offline
            backup of your owner key.
          </p>
        </div>
      </div>
    </div>
  );
};
