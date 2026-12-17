import React, { useEffect, useMemo, useState } from "react";
import {
  ShieldCheck,
  Lock,
  KeyRound,
  Clock,
  Download,
  Upload,
  Trash2,
  AlertTriangle,
  EyeOff,
  RefreshCw,
  Database,
  ShieldAlert,
  CheckCircle2,
  FileKey,
  Palette,
  SlidersHorizontal,
  Info,
  Moon,
  Sun,
  Monitor,
  Sparkles,
  RotateCcw,
  Cpu,
  Fingerprint,
  Globe,
  Timer,
  Code2,
  Usb,
  Copy,
  Check,
} from "lucide-react";
import { KeyRole } from "../types";
import { getVersion } from "@tauri-apps/api/app";
import { vault, VAULT_VERSION } from "../lib/vault";
import type { SecurityStatus } from "../lib/vault";
import {
  AppPreferences,
  BackgroundLock,
  CurrencyCode,
  DEFAULT_PREFERENCES,
  NumberFormat,
  ThemeMode,
} from "../utils/preferences";
import { isMobilePlatform } from "../lib/osLock";
import { formatFiat, formatNumber } from "../utils/format";
import { assetSymbol } from "../lib/network";

interface SettingsProps {
  accountName: string;
  autoLockMinutes: number;
  onAutoLockChange: (minutes: number) => void;
  onLockNow: () => void;
  onWipe: () => void;
  onNotify: (type: "success" | "error" | "info", message: string) => void;
  preferences: AppPreferences;
  onPreferencesChange: (patch: Partial<AppPreferences>) => void;
}

type SettingsTab = "security" | "appearance" | "preferences" | "about";

const ROLE_ORDER: KeyRole[] = ["owner", "active", "posting", "memo"];

const AUTO_LOCK_OPTIONS = [1, 2, 5, 10, 15, 30, 60];

const BACKGROUND_LOCK_OPTIONS: { value: BackgroundLock; label: string }[] = [
  { value: "immediate", label: "Lock immediately" },
  { value: "1m", label: "Stay unlocked for 1 minute" },
  { value: "5m", label: "Stay unlocked for 5 minutes" },
  { value: "15m", label: "Stay unlocked for 15 minutes" },
  { value: "device", label: "Only when the device locks" },
];

const SETTINGS_TABS = [
  { id: "security" as const, label: "Security", icon: ShieldCheck },
  { id: "appearance" as const, label: "Appearance", icon: Palette },
  { id: "preferences" as const, label: "Preferences", icon: SlidersHorizontal },
  { id: "about" as const, label: "About", icon: Info },
];

const THEME_OPTIONS = [
  { id: "dark" as ThemeMode, label: "Dark", icon: Moon },
  { id: "light" as ThemeMode, label: "Light", icon: Sun },
  { id: "system" as ThemeMode, label: "System", icon: Monitor },
];

const CURRENCY_OPTIONS: { id: CurrencyCode; label: string }[] = [
  { id: "USD", label: "USD ($)" },
  { id: "SBD", label: "SBD" },
];

const NUMBER_FORMAT_OPTIONS: { id: NumberFormat; label: string }[] = [
  { id: "comma", label: "1,234.56" },
  { id: "dot", label: "1.234,56" },
  { id: "space", label: "1 234,56" },
];

export const Settings: React.FC<SettingsProps> = ({
  accountName,
  autoLockMinutes,
  onAutoLockChange,
  onLockNow,
  onWipe,
  onNotify,
  preferences,
  onPreferencesChange,
}) => {
  const [tab, setTab] = useState<SettingsTab>("security");
  const [selectedKeyAccount, setSelectedKeyAccount] = useState("");
  // The bundle version comes from tauri.conf.json at build time, so the About
  // panel cannot drift from the released build.
  const [appVersion, setAppVersion] = useState("dev");
  useEffect(() => {
    getVersion()
      .then(setAppVersion)
      .catch(() => setAppVersion("dev"));
  }, []);

  const [isChanging, setIsChanging] = useState(false);
  const [changeError, setChangeError] = useState("");

  const [showExport, setShowExport] = useState(false);
  const [exportError, setExportError] = useState("");
  const [isExporting, setIsExporting] = useState(false);

  const [showRestore, setShowRestore] = useState(false);
  const [restoreError, setRestoreError] = useState("");
  const [restoreConfirmed, setRestoreConfirmed] = useState(false);
  const [restoreRecovery, setRestoreRecovery] = useState("");
  const [isRestoring, setIsRestoring] = useState(false);

  const [showWipe, setShowWipe] = useState(false);
  const [wipeText, setWipeText] = useState("");
  const [wipeError, setWipeError] = useState("");
  const [isWiping, setIsWiping] = useState(false);
  const [showAboutDetails, setShowAboutDetails] = useState(false);

  const [security, setSecurity] = useState<SecurityStatus | null>(null);
  const [showHardware, setShowHardware] = useState(false);
  const [hardwareBusy, setHardwareBusy] = useState(false);
  const [hardwareError, setHardwareError] = useState("");
  const [recoveryCode, setRecoveryCode] = useState("");
  const [recoverySaved, setRecoverySaved] = useState(false);
  const [recoveryCopied, setRecoveryCopied] = useState(false);
  const [confirmRemoveKey, setConfirmRemoveKey] = useState(false);
  const [confirmRemoveDevice, setConfirmRemoveDevice] = useState(false);
  const [hardwareIntent, setHardwareIntent] = useState<
    "setup" | "rotate" | "recovery" | "device-setup" | "device-rotate"
  >("setup");

  const refreshSecurity = async () => {
    try {
      setSecurity(await vault.securityStatus());
    } catch {
      // The backend reports no vault until one exists; the card stays hidden.
      setSecurity(null);
    }
  };

  useEffect(() => {
    void refreshSecurity();
  }, []);

  const info = vault.getInfo();

  const accountNames = useMemo(() => {
    const names = new Set(vault.getAccountNames());
    if (accountName) names.add(accountName);
    return Array.from(names).sort();
  }, [accountName]);

  const keyStatuses = accountNames.map((name) => ({
    name,
    status: vault.getKeyStatus(name),
  }));
  const totalKeys = keyStatuses.length * ROLE_ORDER.length;
  const loadedKeys = keyStatuses.reduce(
    (sum, entry) => sum + ROLE_ORDER.filter((role) => entry.status[role]).length,
    0,
  );
  const currentKeyAccount =
    keyStatuses.find((entry) => entry.name === selectedKeyAccount)?.name ??
    keyStatuses.find((entry) => entry.name === accountName)?.name ??
    keyStatuses[0]?.name ??
    "";
  const currentKeyStatus = keyStatuses.find(
    (entry) => entry.name === currentKeyAccount,
  );

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setChangeError("");

    setIsChanging(true);
    try {
      await vault.changePasswordWithPrompt();
      onNotify("success", "Master password changed. Vault re-encrypted.");
    } catch (err) {
      const message = (err as Error).message;
      if (!/cancel/i.test(message)) {
        setChangeError(message);
      }
    } finally {
      setIsChanging(false);
    }
  };

  const handleExportBackup = async (e: React.FormEvent) => {
    e.preventDefault();
    setExportError("");
    setIsExporting(true);
    try {
      await vault.verifyMasterPassword();

      const backup = vault.getEncryptedBackup();
      if (!backup) {
        throw new Error("No encrypted vault data was found on this device.");
      }

      const payload = {
        format: "steem-vault-encrypted-backup",
        version: VAULT_VERSION,
        exportedAt: new Date().toISOString(),
        note:
          "This backup is encrypted with your master password. Keep it offline and never share it. Restore it from Settings using the same master password.",
        meta: backup.meta,
        data: backup.data,
      };

      const blob = new Blob([JSON.stringify(payload, null, 2)], {
        type: "application/json",
      });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `steem-vault-backup-${new Date()
        .toISOString()
        .slice(0, 10)}.json`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);

      setShowExport(false);
      onNotify("success", "Encrypted backup downloaded.");
    } catch (err) {
      setExportError((err as Error).message);
    } finally {
      setIsExporting(false);
    }
  };

  const handleRestoreFile = async (
    e: React.ChangeEvent<HTMLInputElement>,
  ) => {
    const input = e.target;
    const file = input.files?.[0];
    if (!file) return;

    setRestoreError("");
    setIsRestoring(true);
    try {
      if (file.size > 5 * 1024 * 1024) {
        throw new Error("Backup files must be smaller than 5 MB.");
      }
      const text = await file.text();
      await vault.restoreBackup(text, restoreRecovery);
      setShowRestore(false);
      setRestoreConfirmed(false);
      setRestoreRecovery("");
      onNotify(
        "success",
        "Encrypted backup restored. Unlock it with the backup's master password (and its security key or recovery code, if it uses one).",
      );
      // The vault is locked now; send the user back to the unlock screen.
      onLockNow();
    } catch (err) {
      const message = (err as Error).message;
      if (!/cancel/i.test(message)) {
        setRestoreError(message);
      }
    } finally {
      setIsRestoring(false);
      input.value = "";
    }
  };

  const handleWipe = async (e: React.FormEvent) => {
    e.preventDefault();
    setWipeError("");

    if (wipeText.trim().toUpperCase() !== "WIPE") {
      setWipeError('Type "WIPE" to confirm.');
      return;
    }

    setIsWiping(true);
    try {
      await vault.verifyMasterPassword();
      onWipe();
      setShowWipe(false);
      setWipeText("");
    } catch (err) {
      const message = (err as Error).message;
      if (!/cancel/i.test(message)) {
        setWipeError(message);
      }
    } finally {
      setIsWiping(false);
    }
  };

  const handleResetPreferences = () => {
    onPreferencesChange(DEFAULT_PREFERENCES);
    onNotify("success", "Preferences restored to defaults.");
  };

  const closeHardwareModal = () => {
    if (recoveryCode && !recoverySaved) return;
    setShowHardware(false);
    setHardwareError("");
    setRecoveryCode("");
    setRecoverySaved(false);
    setRecoveryCopied(false);
  };

  const handleEnableHardware = async () => {
    setHardwareBusy(true);
    setHardwareError("");
    setRecoveryCode("");
    setRecoverySaved(false);
    setRecoveryCopied(false);
    try {
      const result = await vault.enableHardwareKey();
      setRecoveryCode(result.recoveryCode);
      await refreshSecurity();
      onNotify(
        "success",
        `${result.label} is now required to unlock. Save the recovery code shown now.`,
      );
    } catch (err) {
      const message = (err as Error).message;
      if (!/cancel/i.test(message)) {
        setHardwareError(message);
      }
    } finally {
      setHardwareBusy(false);
    }
  };

  const handleRotateHardware = async () => {
    setHardwareBusy(true);
    setHardwareError("");
    try {
      const result = await vault.rotateHardwareKey();
      await refreshSecurity();
      setShowHardware(false);
      onNotify("success", `Security key replaced with ${result.label}.`);
    } catch (err) {
      const message = (err as Error).message;
      if (!/cancel/i.test(message)) {
        setHardwareError(message);
      }
    } finally {
      setHardwareBusy(false);
    }
  };

  const handleDisableHardware = async () => {
    setHardwareBusy(true);
    setHardwareError("");
    try {
      await vault.disableHardwareKey();
      setRecoveryCode("");
      setConfirmRemoveKey(false);
      setShowHardware(false);
      await refreshSecurity();
      onNotify("success", "Security-key requirement removed.");
    } catch (err) {
      const message = (err as Error).message;
      if (!/cancel/i.test(message)) {
        setHardwareError(message);
      }
    } finally {
      setHardwareBusy(false);
    }
  };

  const handleRegenerateRecovery = async () => {
    setHardwareIntent("recovery");
    setConfirmRemoveKey(false);
    setShowHardware(true);
    setHardwareBusy(true);
    setHardwareError("");
    setRecoveryCode("");
    setRecoverySaved(false);
    setRecoveryCopied(false);
    try {
      const result = await vault.regenerateRecoveryCode();
      setRecoveryCode(result.recoveryCode);
      await refreshSecurity();
      onNotify("success", "New recovery code generated. The old one no longer works.");
    } catch (err) {
      const message = (err as Error).message;
      if (!/cancel/i.test(message)) {
        setHardwareError(message);
      }
    } finally {
      setHardwareBusy(false);
    }
  };

  const copyRecoveryCode = async () => {
    try {
      await navigator.clipboard.writeText(recoveryCode);
      setRecoveryCopied(true);
    } catch {
      setHardwareError("Copy failed. Select the code and copy it manually.");
    }
  };

  const handleEnableDevice = async () => {
    setHardwareBusy(true);
    setHardwareError("");
    setRecoveryCode("");
    setRecoverySaved(false);
    setRecoveryCopied(false);
    try {
      const result = await vault.enableDeviceUnlock();
      setRecoveryCode(result.recoveryCode);
      await refreshSecurity();
      onNotify(
        "success",
        `${result.label} is now required to unlock. Save the recovery code shown now.`,
      );
    } catch (err) {
      const message = (err as Error).message;
      if (!/cancel/i.test(message)) {
        setHardwareError(message);
      }
    } finally {
      setHardwareBusy(false);
    }
  };

  const handleRotateDevice = async () => {
    setHardwareBusy(true);
    setHardwareError("");
    try {
      const result = await vault.rotateDeviceUnlock();
      await refreshSecurity();
      setShowHardware(false);
      onNotify("success", `Device unlock replaced with ${result.label}.`);
    } catch (err) {
      const message = (err as Error).message;
      if (!/cancel/i.test(message)) {
        setHardwareError(message);
      }
    } finally {
      setHardwareBusy(false);
    }
  };

  const handleDisableDevice = async () => {
    setHardwareBusy(true);
    setHardwareError("");
    try {
      await vault.disableDeviceUnlock();
      setRecoveryCode("");
      setConfirmRemoveDevice(false);
      setShowHardware(false);
      await refreshSecurity();
      onNotify("success", "Device-unlock requirement removed.");
    } catch (err) {
      const message = (err as Error).message;
      if (!/cancel/i.test(message)) {
        setHardwareError(message);
      }
    } finally {
      setHardwareBusy(false);
    }
  };

  const hardwareEnabled = Boolean(security?.hardware);
  const hardwareSupported = security?.platformSupported ?? false;
  const deviceEnabled = Boolean(security?.deviceUnlock);
  const deviceSupported = security?.deviceUnlockSupported ?? false;
  const deviceLabel = security?.deviceUnlockLabel || "your device";

  const renderSecurity = () => (
    <>
      <div className="glass-card settings-hero">
        <div className="settings-hero-main">
          <div className="settings-hero-icon">
            <ShieldCheck size={26} />
          </div>
          <div className="settings-hero-copy">
            <span className="settings-hero-kicker">Vault security</span>
            <h3 className="settings-hero-title">
              {info.unlocked ? "Your vault is unlocked and protected" : "Your vault is locked"}
            </h3>
            <p className="settings-hero-sub">
              AES-256-GCM encryption · Argon2id key derivation · keys stay on this device.
            </p>
          </div>
          <span className={`settings-status-pill ${info.unlocked ? "ok" : "warn"}`}>
            <span className="settings-status-dot" />
            {info.unlocked ? "Unlocked" : "Locked"}
          </span>
        </div>

        <div className="settings-stat-grid">
          <div className="settings-stat">
            <Database size={15} />
            <span>Accounts</span>
            <strong>{info.accountCount}</strong>
          </div>
          <div className="settings-stat">
            <Clock size={15} />
            <span>Auto-lock</span>
            <strong>{autoLockMinutes} min</strong>
          </div>
          <div className="settings-stat">
            <Cpu size={15} />
            <span>Argon2id</span>
            <strong>
              {info.memoryKib ? `${Math.round(info.memoryKib / 1024)} MiB` : "—"}
            </strong>
          </div>
          <div className="settings-stat">
            <Fingerprint size={15} />
            <span>Format</span>
            <strong>v{VAULT_VERSION}</strong>
          </div>
        </div>

        <div className="settings-actions">
          <button type="button" className="btn btn-secondary btn-sm" onClick={onLockNow}>
            <Lock size={14} />
            Lock Wallet Now
          </button>
          <button
            type="button"
            className="btn btn-outline btn-sm"
            onClick={() => {
              setShowExport(true);
              setExportError("");
            }}
          >
            <Download size={14} />
            Export Encrypted Backup
          </button>
          <button
            type="button"
            className="btn btn-outline btn-sm"
            onClick={() => {
              setShowRestore(true);
              setRestoreError("");
              setRestoreConfirmed(false);
              setRestoreRecovery("");
            }}
          >
            <Upload size={14} />
            Restore Backup
          </button>
        </div>
      </div>

      <div className="settings-grid">
        <div className="glass-card">
          <h3 className="card-title">
            <RefreshCw size={18} style={{ color: "var(--primary)" }} />
            Change Master Password
          </h3>
          <form onSubmit={handleChangePassword}>
            <div className="inline-alert info" style={{ marginBottom: 14 }}>
              <Lock size={14} />
              <span>
                Your current and new passwords are entered in an isolated system
                window. This page never receives them.
                {hardwareEnabled
                  ? " You will also touch your security key, because it wraps the vault key."
                  : deviceEnabled
                    ? ` You will also confirm it is you with ${deviceLabel}, because it wraps the vault key.`
                    : ""}
              </span>
            </div>

            <div className="requirement-box">
              <div className="requirement-head">
                <span className="requirement-title">New password requirements</span>
              </div>
              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: 6,
                  marginTop: 8,
                }}
              >
                {[
                  "At least 12 characters",
                  "Uppercase and lowercase letters",
                  "At least one number",
                  "At least one symbol",
                ].map((rule) => (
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

            {changeError && (
              <div className="inline-alert danger" style={{ marginBottom: 14 }}>
                <AlertTriangle size={14} />
                <span>{changeError}</span>
              </div>
            )}

            <button
              type="submit"
              className="btn btn-primary"
              style={{ width: "100%" }}
              disabled={isChanging}
            >
              {isChanging
                ? "Waiting for secure prompt…"
                : "Change Master Password"}
            </button>
          </form>
        </div>

        <div className="glass-card">
          <div className="settings-card-head">
            <h3 className="card-title" style={{ marginBottom: 0 }}>
              <KeyRound size={18} style={{ color: "var(--secondary)" }} />
              Key Health
            </h3>
            {totalKeys > 0 && (
              <span
                className={`settings-key-total ${
                  loadedKeys === totalKeys ? "ok" : "warn"
                }`}
              >
                {loadedKeys}/{totalKeys} keys
              </span>
            )}
          </div>

          {keyStatuses.length === 0 ? (
            <p className="empty-hint" style={{ marginTop: 14 }}>
              No accounts are stored in this vault.
            </p>
          ) : (
            <>
              <div
                className="settings-key-list"
                role="listbox"
                aria-label="Accounts in this vault"
              >
                {keyStatuses.map(({ name, status }) => {
                  const loaded = ROLE_ORDER.filter((role) => status[role]).length;
                  const selected = name === currentKeyAccount;
                  return (
                    <button
                      key={name}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      className={`settings-key-account${selected ? " selected" : ""}`}
                      onClick={() => setSelectedKeyAccount(name)}
                    >
                      <span className="settings-key-avatar" aria-hidden="true">
                        {name.charAt(0)}
                      </span>
                      <span className="settings-key-account-name">@{name}</span>
                      {name === accountName && (
                        <span className="settings-key-active">Active</span>
                      )}
                      <span
                        className={`settings-key-count ${
                          loaded === ROLE_ORDER.length
                            ? "ok"
                            : loaded === 0
                              ? "none"
                              : "warn"
                        }`}
                      >
                        {loaded}/{ROLE_ORDER.length}
                      </span>
                    </button>
                  );
                })}
              </div>

              {currentKeyStatus && (
                <div className="settings-key-detail">
                  <div className="settings-key-detail-head">
                    <span className="settings-key-detail-name">
                      @{currentKeyStatus.name}
                    </span>
                    <span className="settings-key-detail-summary">
                      {
                        ROLE_ORDER.filter(
                          (role) => currentKeyStatus.status[role],
                        ).length
                      }
                      /{ROLE_ORDER.length} keys loaded
                    </span>
                  </div>

                  <div className="settings-key-roles">
                    {ROLE_ORDER.map((role) => (
                      <div
                        key={role}
                        className={`settings-key-role ${
                          currentKeyStatus.status[role] ? "loaded" : "missing"
                        }`}
                      >
                        <span className="settings-key-dot" aria-hidden="true" />
                        <span className="settings-key-role-label">{role}</span>
                        <span className="settings-key-role-state">
                          {currentKeyStatus.status[role] ? "Loaded" : "Missing"}
                        </span>
                      </div>
                    ))}
                  </div>

                  {!currentKeyStatus.status.owner &&
                    !currentKeyStatus.status.active &&
                    !currentKeyStatus.status.posting && (
                      <div className="settings-key-warning">
                        <AlertTriangle size={12} />
                        No signing key stored — re-import this account to transact.
                      </div>
                    )}
                </div>
              )}
            </>
          )}

          <div className="inline-alert info" style={{ marginTop: 14 }}>
            <ShieldAlert size={14} />
            <span>
              Keep the owner key offline. Store only the active key in this wallet for
              day-to-day use when possible.
            </span>
          </div>
        </div>

        <div className="glass-card span-2 hardware-key-card">
          <div className="settings-card-head">
            <h3 className="card-title" style={{ marginBottom: 0 }}>
              <Usb size={18} style={{ color: "var(--primary)" }} />
              Hardware Security Key
            </h3>
            <span
              className={`settings-status-pill ${
                hardwareEnabled ? "ok" : "warn"
              }`}
            >
              <span className="settings-status-dot" />
              {hardwareEnabled ? "Enrolled" : "Not enabled"}
            </span>
          </div>

          <p className="settings-hint">
            Add a USB FIDO2 key as a second factor. Unlocking then needs your
            master password <strong>and</strong> a touch on the physical key.
            The key never stores your wallet keys.
          </p>

          {!hardwareSupported ? (
            <div className="inline-alert warning" style={{ marginTop: 14 }}>
              <AlertTriangle size={14} />
              <span>
                Hardware security keys are available in the desktop app. Use the
                offline encrypted backup on this platform instead.
              </span>
            </div>
          ) : hardwareEnabled ? (
            <>
              <div className="hardware-key-summary">
                <div>
                  <span>Enrolled key</span>
                  <strong>{security?.hardware?.label || "Security key"}</strong>
                </div>
                <div>
                  <span>Recovery code</span>
                  <strong>{security?.hasRecovery ? "Active" : "Not set"}</strong>
                </div>
              </div>
              <div className="settings-actions">
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={hardwareBusy}
                  onClick={() => {
                    setHardwareIntent("rotate");
                    setConfirmRemoveKey(false);
                    setShowHardware(true);
                    setHardwareError("");
                  }}
                >
                  <RefreshCw size={14} />
                  Replace Key
                </button>
                <button
                  type="button"
                  className="btn btn-outline btn-sm"
                  disabled={hardwareBusy}
                  onClick={handleRegenerateRecovery}
                >
                  <KeyRound size={14} />
                  New Recovery Code
                </button>
                <button
                  type="button"
                  className="btn btn-danger btn-sm"
                  disabled={hardwareBusy}
                  onClick={() => setConfirmRemoveKey(true)}
                >
                  <Trash2 size={14} />
                  Remove Requirement
                </button>
              </div>
              {confirmRemoveKey && (
                <div className="inline-alert warning" style={{ marginTop: 14 }}>
                  <AlertTriangle size={14} />
                  <span>
                    Remove the security-key requirement? The vault will unlock
                    with the master password only, and the recovery code is
                    deleted. Your master password is asked once more in the
                    secure window.
                  </span>
                  <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => setConfirmRemoveKey(false)}
                      disabled={hardwareBusy}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      className="btn btn-danger btn-sm"
                      onClick={handleDisableHardware}
                      disabled={hardwareBusy}
                    >
                      {hardwareBusy ? "Waiting for secure prompt…" : "Remove"}
                    </button>
                  </div>
                </div>
              )}
            </>
          ) : (
            <>
              <div className="settings-actions">
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={deviceEnabled}
                  onClick={() => {
                    setHardwareIntent("setup");
                    setShowHardware(true);
                    setHardwareError("");
                    setRecoveryCode("");
                    setRecoverySaved(false);
                  }}
                >
                  <Usb size={14} />
                  Set Up Security Key
                </button>
              </div>
              {deviceEnabled && (
                <div className="inline-alert info" style={{ marginTop: 14 }}>
                  <Lock size={14} />
                  <span>
                    Remove device unlock first. A vault can require one extra
                    factor at a time.
                  </span>
                </div>
              )}
            </>
          )}

          {hardwareError && !hardwareIntent.startsWith("device") && (
            <div className="inline-alert danger" style={{ marginTop: 14 }}>
              <AlertTriangle size={14} />
              <span>{hardwareError}</span>
            </div>
          )}
        </div>

        <div className="glass-card span-2 hardware-key-card">
          <div className="settings-card-head">
            <h3 className="card-title" style={{ marginBottom: 0 }}>
              <Fingerprint size={18} style={{ color: "var(--primary)" }} />
              Device Unlock
            </h3>
            <span
              className={`settings-status-pill ${deviceEnabled ? "ok" : "warn"}`}
            >
              <span className="settings-status-dot" />
              {deviceEnabled ? "Enabled" : "Not enabled"}
            </span>
          </div>

          <p className="settings-hint">
            Confirm it is you with {deviceLabel} as a second factor. Unlocking
            then needs your master password <strong>and</strong> a device
            confirmation, so a stolen vault file is useless. This factor is tied
            to this device and cannot move to another one.
          </p>

          {!deviceSupported ? (
            <div className="inline-alert warning" style={{ marginTop: 14 }}>
              <AlertTriangle size={14} />
              <span>
                Device unlock needs Windows Hello or Android biometrics. Set up a
                screen lock or fingerprint first, or use a USB security key on
                desktop.
              </span>
            </div>
          ) : deviceEnabled ? (
            <>
              <div className="hardware-key-summary">
                <div>
                  <span>Method</span>
                  <strong>{security?.deviceUnlock?.label || deviceLabel}</strong>
                </div>
                <div>
                  <span>Recovery code</span>
                  <strong>{security?.hasRecovery ? "Active" : "Not set"}</strong>
                </div>
              </div>
              <div className="settings-actions">
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={hardwareBusy}
                  onClick={() => {
                    setHardwareIntent("device-rotate");
                    setConfirmRemoveDevice(false);
                    setShowHardware(true);
                    setHardwareError("");
                  }}
                >
                  <RefreshCw size={14} />
                  Replace Device Key
                </button>
                <button
                  type="button"
                  className="btn btn-outline btn-sm"
                  disabled={hardwareBusy}
                  onClick={handleRegenerateRecovery}
                >
                  <KeyRound size={14} />
                  New Recovery Code
                </button>
                <button
                  type="button"
                  className="btn btn-danger btn-sm"
                  disabled={hardwareBusy}
                  onClick={() => setConfirmRemoveDevice(true)}
                >
                  <Trash2 size={14} />
                  Remove Requirement
                </button>
              </div>
              {confirmRemoveDevice && (
                <div className="inline-alert warning" style={{ marginTop: 14 }}>
                  <AlertTriangle size={14} />
                  <span>
                    Remove the device-unlock requirement? The vault will unlock
                    with the master password only, and the recovery code is
                    deleted. Your master password is asked once more in the
                    secure window.
                  </span>
                  <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => setConfirmRemoveDevice(false)}
                      disabled={hardwareBusy}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      className="btn btn-danger btn-sm"
                      onClick={handleDisableDevice}
                      disabled={hardwareBusy}
                    >
                      {hardwareBusy ? "Waiting for secure prompt…" : "Remove"}
                    </button>
                  </div>
                </div>
              )}
            </>
          ) : hardwareEnabled ? (
            <div className="inline-alert info" style={{ marginTop: 14 }}>
              <Lock size={14} />
              <span>
                Remove the security-key requirement first. A vault can require
                one extra factor at a time.
              </span>
            </div>
          ) : (
            <div className="settings-actions">
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => {
                  setHardwareIntent("device-setup");
                  setShowHardware(true);
                  setHardwareError("");
                  setRecoveryCode("");
                  setRecoverySaved(false);
                }}
              >
                <Fingerprint size={14} />
                Set Up Device Unlock
              </button>
            </div>
          )}

          {hardwareError && hardwareIntent.startsWith("device") && (
            <div className="inline-alert danger" style={{ marginTop: 14 }}>
              <AlertTriangle size={14} />
              <span>{hardwareError}</span>
            </div>
          )}
        </div>

        <div className="glass-card span-2 settings-danger">
          <h3 className="card-title" style={{ color: "var(--error)" }}>
            <AlertTriangle size={18} />
            Danger Zone
          </h3>
          <p className="settings-hint">
            Permanently delete every encrypted key and the master password verifier from
            this device. This cannot be undone.
          </p>
          <button
            type="button"
            className="btn btn-danger"
            onClick={() => {
              setShowWipe(true);
              setWipeError("");
            }}
          >
            <Trash2 size={14} />
            Wipe Wallet & Delete All Keys
          </button>
        </div>
      </div>
    </>
  );

  const renderAppearance = () => (
    <div className="settings-grid">
      <div className="glass-card span-2">
        <h3 className="card-title">
          <Palette size={18} style={{ color: "var(--secondary)" }} />
          Theme
        </h3>
        <p className="settings-hint">
          Choose how Steem Vault looks. System follows your operating system appearance.
        </p>
        <div className="theme-options">
          {THEME_OPTIONS.map((option) => {
            const Icon = option.icon;
            const active = preferences.theme === option.id;
            return (
              <button
                key={option.id}
                type="button"
                className={`theme-option${active ? " active" : ""}`}
                onClick={() => onPreferencesChange({ theme: option.id })}
                aria-pressed={active}
              >
                <span className={`theme-preview ${option.id}`} aria-hidden="true">
                  <span className="theme-preview-topbar" />
                  <span className="theme-preview-body">
                    <span className="theme-preview-sidebar" />
                    <span className="theme-preview-content">
                      <span className="theme-preview-line w70" />
                      <span className="theme-preview-line w90" />
                      <span className="theme-preview-line w50" />
                    </span>
                  </span>
                </span>
                <span className="theme-option-label">
                  <Icon size={14} />
                  {option.label}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="glass-card span-2">
        <h3 className="card-title">
          <EyeOff size={18} style={{ color: "var(--primary)" }} />
          Display & Privacy
        </h3>
        <div className="pref-list">
          <div className="pref-row">
            <div className="pref-row-info">
              <strong>Hide balances</strong>
              <span>Mask wallet amounts across the app. Toggle the eye icon to reveal.</span>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={preferences.hideBalances}
              aria-label={preferences.hideBalances ? "Show balances" : "Hide balances"}
              className={`toggle-switch${preferences.hideBalances ? " on" : ""}`}
              onClick={() =>
                onPreferencesChange({ hideBalances: !preferences.hideBalances })
              }
            >
              <span className="toggle-knob" />
            </button>
          </div>

          <div className="pref-row">
            <div className="pref-row-info">
              <strong>Currency</strong>
              <span>Label used for estimated wallet value.</span>
            </div>
            <div className="pref-control">
              <select
                className="select-control"
                value={preferences.currency}
                onChange={(e) =>
                  onPreferencesChange({
                    currency: e.target.value as CurrencyCode,
                  })
                }
              >
                {CURRENCY_OPTIONS.map((option) => (
                  <option key={option.id} value={option.id}>
                    {option.id === "SBD" ? assetSymbol("SBD") : option.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="pref-row">
            <div className="pref-row-info">
              <strong>Number format</strong>
              <span>Thousands and decimal separators.</span>
            </div>
            <div className="pref-control">
              <select
                className="select-control"
                value={preferences.numberFormat}
                onChange={(e) =>
                  onPreferencesChange({
                    numberFormat: e.target.value as NumberFormat,
                  })
                }
              >
                {NUMBER_FORMAT_OPTIONS.map((option) => (
                  <option key={option.id} value={option.id}>
                    {option.label}
                  </option>
                ))}
              </select>
            </div>
          </div>
        </div>

        <div className="settings-preview">
          <span className="settings-preview-label">Live preview</span>
          <strong className="settings-preview-value">
            {formatFiat(1234.56, preferences.currency, preferences.numberFormat)}
          </strong>
          <span className="settings-preview-sub">
            {formatNumber(1234.567, preferences.numberFormat, 3)} {assetSymbol("STEEM")}
          </span>
        </div>
      </div>
    </div>
  );

  const renderPreferences = () => (
    <div className="settings-grid">
      <div className="glass-card span-2">
        <h3 className="card-title">
          <Clock size={18} style={{ color: "var(--primary)" }} />
          Auto-Lock
        </h3>
        <p className="settings-hint">
          The wallet locks after this period of inactivity and drops every decrypted
          private key from memory. On desktop it also locks immediately when your
          operating system session locks or your computer sleeps, whatever the idle
          timeout is set to.
        </p>
        <div className="pref-list">
          <div className="pref-row">
            <div className="pref-row-info">
              <strong>Idle timeout</strong>
              <span>Shorter windows are safer on shared computers.</span>
            </div>
            <div className="pref-control">
              <select
                id="autolock-select"
                className="select-control"
                value={autoLockMinutes}
                onChange={(e) => onAutoLockChange(Number(e.target.value))}
              >
                {AUTO_LOCK_OPTIONS.map((minutes) => (
                  <option key={minutes} value={minutes}>
                    {minutes} minute{minutes === 1 ? "" : "s"}
                  </option>
                ))}
              </select>
            </div>
          </div>
          {isMobilePlatform() && (
            <div className="pref-row">
              <div className="pref-row-info">
                <strong>When the app is in the background</strong>
                <span>
                  Switching apps or locking the screen. The master password is
                  always required after a lock.
                </span>
              </div>
              <div className="pref-control">
                <select
                  id="background-lock-select"
                  className="select-control"
                  value={preferences.backgroundLock}
                  onChange={(e) => {
                    const option = BACKGROUND_LOCK_OPTIONS.find(
                      (item) => item.value === e.target.value,
                    );
                    if (option) {
                      onPreferencesChange({ backgroundLock: option.value });
                    }
                  }}
                >
                  {BACKGROUND_LOCK_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          )}
        </div>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          style={{ marginTop: 14 }}
          onClick={onLockNow}
        >
          <Lock size={14} />
          Lock Wallet Now
        </button>
      </div>

      <div className="glass-card">
        <h3 className="card-title">
          <Sparkles size={18} style={{ color: "var(--warning)" }} />
          Motion
        </h3>
        <div className="pref-list">
          <div className="pref-row">
            <div className="pref-row-info">
              <strong>Reduce motion</strong>
              <span>Minimise transitions and animations.</span>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={preferences.reduceMotion}
              aria-label="Reduce motion"
              className={`toggle-switch${preferences.reduceMotion ? " on" : ""}`}
              onClick={() =>
                onPreferencesChange({ reduceMotion: !preferences.reduceMotion })
              }
            >
              <span className="toggle-knob" />
            </button>
          </div>
        </div>
      </div>

      <div className="glass-card">
        <h3 className="card-title">
          <RotateCcw size={18} style={{ color: "var(--text-muted)" }} />
          Reset Preferences
        </h3>
        <p className="settings-hint">
          Restore theme, display and motion preferences to defaults. Your vault and keys
          are untouched.
        </p>
        <button
          type="button"
          className="btn btn-outline btn-sm"
          onClick={handleResetPreferences}
        >
          <RotateCcw size={14} />
          Restore Defaults
        </button>
      </div>
    </div>
  );

  const renderAbout = () => (
    <div className="settings-grid">
      <div className="glass-card span-2 settings-about-hero">
        <div className="settings-about-logo">
          <img src="/logo-transparent-256.png" alt="Steem Vault logo" />
        </div>
        <div className="settings-about-copy">
          <h3>Steem Vault</h3>
          <p>A private Steem wallet that keeps your keys encrypted on your own device.</p>
          <div className="settings-about-meta">
            <span className="badge badge-info">Version {appVersion}</span>
            <span className="settings-about-dev">by SteemPro Team</span>
          </div>
        </div>
      </div>

      <div className="glass-card span-2">
        <h3 className="card-title">
          <Info size={18} style={{ color: "var(--text-muted)" }} />
          About
        </h3>
        <p className="settings-about-body">
          Steem Vault is a private wallet for your Steem account. It keeps your keys
          encrypted on this device, so you can vote, post, transfer and power up
          without trusting anyone else. There is no sign-up, no cloud and no
          tracking — just you and the Steem blockchain. It is built and maintained by
          the SteemPro Team.
        </p>
        <div className="summary-list settings-about-dev-list" style={{ marginTop: 16 }}>
          <div className="summary-row">
            <span className="summary-row-label">Developer</span>
            <span className="summary-row-value">SteemPro Team</span>
          </div>
        </div>
        <button
          type="button"
          className="btn btn-primary btn-sm settings-about-more"
          onClick={() => setShowAboutDetails(true)}
        >
          <ShieldCheck size={14} />
          Security &amp; details
        </button>
      </div>
    </div>
  );

  return (
    <div className="page-body">
      <div className="settings-tabs" role="tablist" aria-label="Settings categories">
        {SETTINGS_TABS.map(({ id, label, icon: Icon }) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            className={`settings-tab${tab === id ? " active" : ""}`}
            onClick={() => setTab(id)}
          >
            <Icon size={16} />
            <span>{label}</span>
          </button>
        ))}
      </div>

      {tab === "security" && renderSecurity()}
      {tab === "appearance" && renderAppearance()}
      {tab === "preferences" && renderPreferences()}
      {tab === "about" && renderAbout()}

      {showExport && (
        <div className="modal-overlay">
          <div className="modal-card" style={{ maxWidth: "460px" }}>
            <div className="modal-header">
              <div className="modal-icon">
                <FileKey size={20} />
              </div>
              <h3 className="modal-title">Export encrypted backup</h3>
              <button
                type="button"
                className="modal-close"
                onClick={() => {
                  setShowExport(false);
                  setExportError("");
                }}
              >
                ✕
              </button>
            </div>
            <p className="modal-description">
              The backup file is encrypted with your master password. Store it
              offline in a safe place. Anyone with the file and your password can
              access your keys.
              {hardwareEnabled
                ? " Because this vault also requires a security key, restoring the backup needs that key or your saved recovery code."
                : deviceEnabled
                  ? ` Because this vault also requires device unlock, restoring the backup needs this device or your saved recovery code.`
                  : ""}
            </p>
            <form onSubmit={handleExportBackup}>
              <div className="inline-alert info" style={{ marginBottom: 14 }}>
                <Lock size={14} />
                <span>
                  A secure system window will ask for your master password before
                  the backup is generated.
                </span>
              </div>
              {exportError && <div className="modal-error">{exportError}</div>}
              <div className="modal-actions">
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => {
                    setShowExport(false);
                    setExportError("");
                  }}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={isExporting}
                >
                  {isExporting ? "Waiting for secure prompt…" : "Download Backup"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {showRestore && (
        <div className="modal-overlay">
          <div className="modal-card" style={{ maxWidth: "500px" }}>
            <div className="modal-header">
              <div className="modal-icon">
                <Upload size={20} />
              </div>
              <h3 className="modal-title">Restore encrypted backup</h3>
              <button
                type="button"
                className="modal-close"
                onClick={() => {
                  setShowRestore(false);
                  setRestoreError("");
                  setRestoreConfirmed(false);
                  setRestoreRecovery("");
                }}
              >
                ✕
              </button>
            </div>
            <div className="modal-body-text">
              <p>
                Select a backup exported from Steem Vault. A secure system window
                will ask for the master password that was active when the backup
                was created, and the password is checked before anything is
                replaced.
              </p>
              <p>
                If the backup was made with a USB security key or device unlock
                on another machine, enter its recovery code below. The recovery
                code only helps after the master password is verified.
              </p>
              <p style={{ color: "var(--warning)", fontWeight: 600 }}>
                This replaces the vault currently stored on this device. Export your
                current vault first if you have not already backed it up.
              </p>
            </div>
            <label
              style={{
                display: "flex",
                alignItems: "flex-start",
                gap: "8px",
                fontSize: "0.8rem",
                color: "var(--text-secondary)",
                marginBottom: "14px",
                cursor: "pointer",
              }}
            >
              <input
                type="checkbox"
                checked={restoreConfirmed}
                onChange={(e) => setRestoreConfirmed(e.target.checked)}
                style={{ marginTop: "2px" }}
              />
              I understand this replaces the vault on this device.
            </label>
            <div className="form-group">
              <label htmlFor="restore-file">Backup file</label>
              <input
                id="restore-file"
                type="file"
                accept=".json,application/json"
                className="form-control form-control-no-icon"
                onChange={handleRestoreFile}
                disabled={!restoreConfirmed || isRestoring}
              />
            </div>
            <div className="form-group">
              <label htmlFor="restore-recovery">
                Recovery code <span style={{ color: "var(--text-muted)" }}>(only if the backup needs one)</span>
              </label>
              <input
                id="restore-recovery"
                type="text"
                className="form-control form-control-no-icon"
                placeholder="XXXXX-XXXXX-XXXXX-XXXXX-XXXXX-XXXXX-XXXXX-XXXXX"
                value={restoreRecovery}
                onChange={(e) => setRestoreRecovery(e.target.value)}
                autoComplete="off"
                spellCheck={false}
                disabled={isRestoring}
              />
            </div>
            {isRestoring && (
              <p style={{ fontSize: "0.8rem", color: "var(--text-muted)" }}>
                Waiting for the secure password prompt and restoring backup…
              </p>
            )}
            {restoreError && <div className="modal-error">{restoreError}</div>}
            <div className="modal-actions">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => {
                  setShowRestore(false);
                  setRestoreError("");
                  setRestoreConfirmed(false);
                  setRestoreRecovery("");
                }}
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {showWipe && (
        <div className="modal-overlay">
          <div className="modal-card modal-danger" style={{ maxWidth: "480px" }}>
            <div className="modal-header">
              <div className="modal-icon danger">
                <AlertTriangle size={20} />
              </div>
              <h3 className="modal-title">Wipe wallet permanently</h3>
              <button
                type="button"
                className="modal-close"
                onClick={() => {
                  setShowWipe(false);
                  setWipeText("");
                  setWipeError("");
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
                Every encrypted private key and the master password verifier will be
                deleted from this device. Without a separate backup you will lose
                access to your accounts.
              </p>
            </div>
            <form onSubmit={handleWipe}>
              <div className="inline-alert info" style={{ marginBottom: 14 }}>
                <Lock size={14} />
                <span>
                  A secure system window will ask for your master password before
                  the wallet is wiped.
                </span>
              </div>
              <div className="form-group">
                <label htmlFor="wipe-confirm">Type WIPE to confirm</label>
                <input
                  id="wipe-confirm"
                  type="text"
                  className="form-control form-control-no-icon"
                  value={wipeText}
                  onChange={(e) => setWipeText(e.target.value)}
                  placeholder="WIPE"
                  required
                />
              </div>
              {wipeError && <div className="modal-error">{wipeError}</div>}
              <div className="modal-actions">
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => {
                    setShowWipe(false);
                    setWipeText("");
                    setWipeError("");
                  }}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="btn btn-danger"
                  disabled={
                    isWiping || wipeText.trim().toUpperCase() !== "WIPE"
                  }
                >
                  {isWiping
                    ? "Waiting for secure prompt…"
                    : "Wipe Everything"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {showAboutDetails && (
        <div
          className="modal-overlay"
          role="dialog"
          aria-modal="true"
          aria-labelledby="about-details-title"
        >
          <div className="modal-card about-details">
            <div className="modal-header">
              <img
                src="/logo-transparent-256.png"
                alt=""
                className="about-details-logo"
              />
              <div className="about-details-heading">
                <h3 className="modal-title" id="about-details-title">
                  About Steem Vault
                </h3>
                <span className="about-details-sub">
                  Version {appVersion} · SteemPro Team
                </span>
              </div>
              <button
                type="button"
                className="modal-close"
                onClick={() => setShowAboutDetails(false)}
                aria-label="Close"
              >
                ✕
              </button>
            </div>

            <p className="modal-description">
              Steem Vault is a self-custody Steem wallet: your keys are encrypted and
              used only on this device, and every signature is approved by you.
            </p>

            <div className="about-details-list">
              <section className="about-details-item">
                <div className="about-details-icon">
                  <ShieldCheck size={16} />
                </div>
                <div>
                  <h4>Keys never leave this device</h4>
                  <p>
                    Owner, active, posting and memo keys are encrypted into one vault
                    file in local app storage. Nothing is uploaded, and the wallet
                    interface never receives your private keys.
                  </p>
                </div>
              </section>

              <section className="about-details-item">
                <div className="about-details-icon">
                  <Lock size={16} />
                </div>
                <div>
                  <h4>Modern, authenticated encryption</h4>
                  <p>
                    The vault uses AES-256-GCM with a key derived from your master
                    password by Argon2id
                    {info.memoryKib
                      ? ` (${Math.round(info.memoryKib / 1024)} MiB memory, ${
                          info.iterations ?? "—"
                        } passes, ${info.parallelism ?? "—"} lanes)`
                      : ""}
                    . Any tampering with the stored file is detected instead of
                    silently accepted.
                  </p>
                </div>
              </section>

              <section className="about-details-item">
                <div className="about-details-icon">
                  <Fingerprint size={16} />
                </div>
                <div>
                  <h4>You approve every signature</h4>
                  <p>
                    Signing happens inside the Rust core only after a native
                    confirmation shows exactly what will be signed. Owner-level
                    actions display an extra warning before they can proceed.
                  </p>
                </div>
              </section>

              <section className="about-details-item">
                <div className="about-details-icon">
                  <Timer size={16} />
                </div>
                <div>
                  <h4>Locks when you step away</h4>
                  <p>
                    The vault locks after your chosen idle time, and immediately when
                    the operating system session locks or the device sleeps. Decrypted
                    session keys are wiped from memory on lock.
                  </p>
                </div>
              </section>

              <section className="about-details-item">
                <div className="about-details-icon">
                  <KeyRound size={16} />
                </div>
                <div>
                  <h4>No shortcut unlock</h4>
                  <p>
                    There is deliberately no OS-keychain fast unlock. Anyone using
                    this device still needs the master password to open the vault.
                  </p>
                </div>
              </section>

              <section className="about-details-item">
                <div className="about-details-icon">
                  <Globe size={16} />
                </div>
                <div>
                  <h4>Only the nodes you choose</h4>
                  <p>
                    The wallet talks to four built-in public Steem nodes. There are
                    no accounts, no telemetry and no analytics — nothing is sent
                    anywhere except the node you pick in the top bar.
                  </p>
                </div>
              </section>

              <section className="about-details-item">
                <div className="about-details-icon">
                  <Code2 size={16} />
                </div>
                <div>
                  <h4>Built on</h4>
                  <p>
                    A Tauri shell with a Rust security core (steem-core, steem-rpc)
                    and a React interface. Importing SteemKeychain .kc exports is
                    supported, and every imported key is checked against your on-chain
                    authorities.
                  </p>
                </div>
              </section>
            </div>

            <div className="about-details-facts">
              <div className="summary-row">
                <span className="summary-row-label">Vault format</span>
                <span className="summary-row-value">v{VAULT_VERSION}</span>
              </div>
              <div className="summary-row">
                <span className="summary-row-label">Accounts</span>
                <span className="summary-row-value">{info.accountCount}</span>
              </div>
              <div className="summary-row">
                <span className="summary-row-label">Created</span>
                <span className="summary-row-value">
                  {info.createdAt
                    ? new Date(info.createdAt).toLocaleDateString()
                    : "This session"}
                </span>
              </div>
              <div className="summary-row">
                <span className="summary-row-label">Developer</span>
                <span className="summary-row-value">SteemPro Team</span>
              </div>
            </div>

            <div className="modal-actions">
              <a
                className="btn btn-secondary about-details-link"
                href="https://www.steempro.com"
                target="_blank"
                rel="noreferrer"
              >
                <Globe size={14} />
                steempro.com
              </a>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => setShowAboutDetails(false)}
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
      {showHardware && (
        <div
          className="modal-overlay"
          role="dialog"
          aria-modal="true"
          aria-labelledby="hardware-title"
        >
          <div className="modal-card" style={{ maxWidth: "560px" }}>
            <div className="modal-header">
              <div className="modal-icon">
                {hardwareIntent.startsWith("device") ? (
                  <Fingerprint size={20} />
                ) : hardwareIntent === "recovery" ? (
                  <KeyRound size={20} />
                ) : (
                  <Usb size={20} />
                )}
              </div>
              <h3 className="modal-title" id="hardware-title">
                {recoveryCode
                  ? "Save your recovery code"
                  : hardwareIntent === "device-setup"
                    ? "Set up device unlock"
                    : hardwareIntent === "device-rotate"
                      ? "Replace device key"
                      : hardwareIntent === "rotate"
                        ? "Replace security key"
                        : hardwareIntent === "recovery"
                          ? "New recovery code"
                          : "Set up security key"}
              </h3>
              <button
                type="button"
                className="modal-close"
                onClick={closeHardwareModal}
                disabled={Boolean(recoveryCode && !recoverySaved)}
                aria-label="Close"
              >
                ✕
              </button>
            </div>

            {recoveryCode ? (
              <>
                <div className="modal-body-text">
                  <p>
                    This code opens the vault if the security key or device
                    unlock is unavailable. It is shown once and is not stored by
                    the app.
                  </p>
                  <div className="hardware-recovery-code">
                    <code>{recoveryCode}</code>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={copyRecoveryCode}
                    >
                      {recoveryCopied ? <Check size={14} /> : <Copy size={14} />}
                      {recoveryCopied ? "Copied" : "Copy"}
                    </button>
                  </div>
                  <div className="inline-alert warning">
                    <AlertTriangle size={14} />
                    <span>
                      Treat this code like a second master password. Write it
                      down and keep it offline. Anyone who has it and a copy of
                      this device&apos;s vault file can decrypt the vault. The
                      app still asks for your master password when you use it.
                      Losing it cannot be undone.
                    </span>
                  </div>
                  <label className="hardware-recovery-ack">
                    <input
                      type="checkbox"
                      checked={recoverySaved}
                      onChange={(e) => setRecoverySaved(e.target.checked)}
                    />
                    <span>I have saved this recovery code somewhere safe.</span>
                  </label>
                </div>
                <div className="modal-actions">
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={!recoverySaved}
                    onClick={closeHardwareModal}
                  >
                    Done
                  </button>
                </div>
              </>
            ) : (
              <>
                <div className="modal-body-text">
                  {hardwareIntent === "device-rotate" ? (
                    <p>
                      Enter your master password and confirm it is you with{" "}
                      {deviceLabel} again. The previous device key stops working
                      for this vault. The recovery code stays the same.
                    </p>
                  ) : hardwareIntent === "device-setup" ? (
                    <>
                      <p>
                        SteemVault asks {deviceLabel} for a device-bound secret,
                        then mixes it with your master password. A copied vault
                        file cannot be opened without both.
                      </p>
                      <ul className="hardware-key-requirements">
                        <li>Your master password, entered in the isolated system window.</li>
                        <li>One confirmation with {deviceLabel}.</li>
                        <li>
                          You will get a one-time recovery code, because this
                          factor cannot move to another device.
                        </li>
                      </ul>
                    </>
                  ) : hardwareIntent === "rotate" ? (
                    <p>
                      Connect the new FIDO2 key, then continue. Enter your master
                      password and touch the new key when it blinks. The old key
                      stops working for this vault.
                    </p>
                  ) : hardwareIntent === "recovery" ? (
                    <p>
                      Generating a new recovery code replaces the current one.
                      Enter your master password in the secure window; the old
                      code stops working immediately. No key touch is needed.
                    </p>
                  ) : (
                    <>
                      <p>
                        SteemVault uses the key&apos;s CTAP2
                        <strong> hmac-secret </strong>
                        capability, so the key contributes a real encryption
                        secret rather than a cosmetic login gesture.
                      </p>
                      <ul className="hardware-key-requirements">
                        <li>A FIDO2 USB key that supports hmac-secret (for example YubiKey 5 or SoloKey).</li>
                        <li>Your master password, entered in the isolated system window.</li>
                        <li>One touch on the key when it blinks.</li>
                        <li>You will get a one-time recovery code for a lost key.</li>
                      </ul>
                    </>
                  )}

                  {hardwareBusy && (
                    <div className="inline-alert info">
                      {hardwareIntent === "recovery" ? (
                        <Lock size={14} />
                      ) : hardwareIntent.startsWith("device") ? (
                        <Fingerprint size={14} />
                      ) : (
                        <Usb size={14} />
                      )}
                      <span>
                        {hardwareIntent === "recovery"
                          ? "Waiting for the secure password prompt…"
                          : hardwareIntent.startsWith("device")
                            ? "Waiting for the secure prompt and your device confirmation…"
                            : "Waiting for the security key. Touch it when it blinks."}
                      </span>
                    </div>
                  )}

                  {hardwareError && (
                    <div className="inline-alert danger">
                      <AlertTriangle size={14} />
                      <span>{hardwareError}</span>
                    </div>
                  )}
                </div>
                <div className="modal-actions">
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={closeHardwareModal}
                    disabled={hardwareBusy}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={
                      hardwareIntent === "device-rotate"
                        ? handleRotateDevice
                        : hardwareIntent === "device-setup"
                          ? handleEnableDevice
                          : hardwareIntent === "rotate"
                            ? handleRotateHardware
                            : hardwareIntent === "recovery"
                              ? handleRegenerateRecovery
                              : handleEnableHardware
                    }
                    disabled={hardwareBusy}
                  >
                    {hardwareBusy
                      ? "Waiting…"
                      : hardwareIntent === "device-rotate"
                        ? "Replace device key"
                        : hardwareIntent === "device-setup"
                          ? "Enable device unlock"
                          : hardwareIntent === "rotate"
                            ? "Replace key"
                            : hardwareIntent === "recovery"
                              ? "Generate new code"
                              : "Enable security key"}
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
