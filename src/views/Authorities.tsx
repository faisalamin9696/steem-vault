import React, { useEffect, useState } from "react";
import {
  KeyRound,
  Shield,
  Trash2,
  AlertTriangle,
  UserCheck,
  Lock,
  Crown,
  Zap,
} from "lucide-react";
import {
  AccountAuthority,
  AccountData,
  BroadcastFn,
  KeyRole,
} from "../types";
import { steemOps } from "../lib/steem";
import { assertAccountName, assertPublicKey } from "../lib/validation";

interface AuthoritiesProps {
  accountData: AccountData | null;
  onBroadcast: BroadcastFn;
  accountName: string;
  keyStatus: Record<KeyRole, boolean>;
}

type AuthTab = "posting" | "active" | "owner" | "memo";

const EMPTY_AUTH: AccountAuthority = {
  weight_threshold: 1,
  key_auths: [],
  account_auths: [],
  address_auths: [],
};

function cloneAuthority(authority: AccountAuthority | undefined): AccountAuthority {
  const source = authority ?? EMPTY_AUTH;
  return {
    weight_threshold: source.weight_threshold,
    key_auths: (source.key_auths ?? []).map(([key, weight]) => [key, weight] as [string, number]),
    account_auths: (source.account_auths ?? []).map(
      ([account, weight]) => [account, weight] as [string, number],
    ),
    address_auths: (source.address_auths ?? []).map(
      ([address, weight]) => [address, weight] as [string, number],
    ),
  };
}

export const Authorities: React.FC<AuthoritiesProps> = ({
  accountData,
  onBroadcast,
  accountName,
  keyStatus,
}) => {
  const [subTab, setSubTab] = useState<AuthTab>("posting");
  const [authAccount, setAuthAccount] = useState("");
  const [authKey, setAuthKey] = useState("");
  const [authWeight, setAuthWeight] = useState("1");
  const [authThreshold, setAuthThreshold] = useState("1");
  const [newMemoKey, setNewMemoKey] = useState("");
  const [isAuthLoading, setIsAuthLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");

  const postingAuths = accountData?.posting ?? EMPTY_AUTH;
  const activeAuths = accountData?.active ?? EMPTY_AUTH;
  const ownerAuths = accountData?.owner ?? EMPTY_AUTH;
  const memoKey = accountData?.memo_key ?? "";
  const jsonMetadata = accountData?.json_metadata ?? "";

  const canEditOwner = keyStatus.owner;

  const currentAuths =
    subTab === "posting" ? postingAuths : subTab === "active" ? activeAuths : ownerAuths;

  useEffect(() => {
    if (subTab !== "memo") {
      setAuthThreshold(String(currentAuths.weight_threshold || 1));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [subTab, accountData?.name, accountData?.posting.weight_threshold, accountData?.active.weight_threshold, accountData?.owner.weight_threshold]);

  const roleForTab = (): "owner" | "active" | "posting" => {
    if (subTab === "owner") return "owner";
    if (subTab === "active") return "active";
    return "posting";
  };

  const signingRole = (): KeyRole => (subTab === "owner" ? "owner" : "active");

  const broadcastAuthority = async (
    authority: AccountAuthority,
    successMsg: string,
    confirmTitle: string,
    confirmDescription: string,
    extraDetails: { label: string; value: string; mono?: boolean; danger?: boolean }[] = [],
  ) => {
    const role = roleForTab();
    await onBroadcast(
      () =>
        steemOps.updateAuthority(
          accountName,
          role,
          authority,
          memoKey,
          jsonMetadata,
        ),
      successMsg,
      {
        role: signingRole(),
        confirm: {
          title: confirmTitle,
          description: confirmDescription,
          details: [
            { label: "Account", value: `@${accountName}` },
            { label: "Authority", value: role },
            { label: "Threshold", value: String(authority.weight_threshold), mono: true },
            { label: "Keys", value: String(authority.key_auths.length), mono: true },
            { label: "Accounts", value: String(authority.account_auths.length), mono: true },
            ...extraDetails,
          ],
          danger: role !== "posting",
          requirePassword: role !== "posting",
          confirmLabel: `Update ${role} authority`,
        },
      },
    );
  };

  const handleSetThreshold = async () => {
    setErrorMsg("");
    setIsAuthLoading(true);
    try {
      const threshold = Number.parseInt(authThreshold, 10);
      if (!Number.isInteger(threshold) || threshold < 1) {
        throw new Error("Threshold must be a positive integer.");
      }
      const authority = cloneAuthority(currentAuths);
      authority.weight_threshold = threshold;

      const totalPossible =
        authority.key_auths.reduce((sum, [, weight]) => sum + weight, 0) +
        authority.account_auths.reduce((sum, [, weight]) => sum + weight, 0);
      if (threshold > totalPossible) {
        throw new Error(
          `Threshold ${threshold} exceeds the total available authority weight (${totalPossible}). This would lock the account.`,
        );
      }

      await broadcastAuthority(
        authority,
        `${subTab} authority threshold updated to ${threshold}`,
        `Update ${subTab} threshold?`,
        "Changing the threshold changes how many signatures are required for this authority.",
      );
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setIsAuthLoading(false);
    }
  };

  const handleAddAuthority = async (isKey: boolean) => {
    setErrorMsg("");
    setIsAuthLoading(true);
    try {
      const weight = Number.parseInt(authWeight, 10);
      if (!Number.isInteger(weight) || weight < 1) {
        throw new Error("Authorization weight must be a positive integer.");
      }

      const authority = cloneAuthority(currentAuths);
      let label = "";

      if (isKey) {
        const key = assertPublicKey(authKey, "Public key");
        label = key;
        const index = authority.key_auths.findIndex(([existing]) => existing === key);
        if (index > -1) authority.key_auths[index][1] = weight;
        else authority.key_auths.push([key, weight]);
      } else {
        const account = assertAccountName(authAccount, "Authorized account");
        label = `@${account}`;
        if (account === accountName) {
          throw new Error("You cannot grant authority to the account itself.");
        }
        const index = authority.account_auths.findIndex(
          ([existing]) => existing === account,
        );
        if (index > -1) authority.account_auths[index][1] = weight;
        else authority.account_auths.push([account, weight]);
      }

      await broadcastAuthority(
        authority,
        `Granted ${subTab} authority to ${label}`,
        `Grant ${subTab} authority?`,
        "This grants signing power over your account. Only continue if you fully trust the key or account.",
        [{ label: "Grantee", value: label, mono: true, danger: true }],
      );

      setAuthAccount("");
      setAuthKey("");
      setAuthWeight("1");
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setIsAuthLoading(false);
    }
  };

  const handleRemoveAuthority = async (target: string, isKey: boolean) => {
    setErrorMsg("");
    setIsAuthLoading(true);
    try {
      const authority = cloneAuthority(currentAuths);

      if (isKey) {
        authority.key_auths = authority.key_auths.filter(([key]) => key !== target);
      } else {
        authority.account_auths = authority.account_auths.filter(
          ([account]) => account !== target,
        );
      }

      if (
        authority.key_auths.length === 0 &&
        authority.account_auths.length === 0
      ) {
        throw new Error(
          "Refusing to remove the last authority. This would permanently lock the account.",
        );
      }

      const totalPossible =
        authority.key_auths.reduce((sum, [, weight]) => sum + weight, 0) +
        authority.account_auths.reduce((sum, [, weight]) => sum + weight, 0);
      if (totalPossible < authority.weight_threshold) {
        throw new Error(
          `Removing this authority would leave only weight ${totalPossible}, below the threshold of ${authority.weight_threshold}. Lower the threshold first.`,
        );
      }

      await broadcastAuthority(
        authority,
        `Revoked ${subTab} authority of ${isKey ? target : `@${target}`}`,
        `Revoke ${subTab} authority?`,
        "Revoking authority immediately removes that key or account's signing power.",
        [{ label: "Revoke", value: isKey ? target : `@${target}`, mono: true, danger: true }],
      );
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setIsAuthLoading(false);
    }
  };

  const handleUpdateMemoKey = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg("");
    setIsAuthLoading(true);
    try {
      const key = assertPublicKey(newMemoKey, "Memo public key");
      await onBroadcast(
        () => steemOps.updateMemoKey(accountName, key, jsonMetadata),
        "Memo key updated successfully",
        {
          role: "active",
          confirm: {
            title: "Update memo key?",
            description:
              "The memo key encrypts and decrypts private transfer memos. Make sure you control the corresponding private key.",
            details: [
              { label: "Account", value: `@${accountName}` },
              { label: "New memo key", value: key, mono: true },
            ],
            danger: true,
            requirePassword: true,
            confirmLabel: "Update Memo Key",
          },
        },
      );
      setNewMemoKey("");
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setIsAuthLoading(false);
    }
  };

  const renderAuthorityEditor = () => {
    if (subTab === "owner" && !canEditOwner) {
      return (
        <div className="glass-card">
          <h3 className="card-title">
            <Crown size={18} style={{ color: "var(--warning)" }} />
            Owner Authority
          </h3>
          <div className="inline-alert warning" style={{ marginBottom: 16 }}>
            <Lock size={14} />
            <span>
              The owner key is not loaded. Owner authority changes are disabled to
              prevent accidental lockouts. Re-import this account with its owner
              key to make changes.
            </span>
          </div>
          <AuthorityList authority={ownerAuths} onRemove={() => undefined} disabled />
        </div>
      );
    }

    const totalPossible =
      currentAuths.key_auths.reduce((sum, [, weight]) => sum + weight, 0) +
      currentAuths.account_auths.reduce((sum, [, weight]) => sum + weight, 0);

    return (
      <div className="glass-card">
        <h3 className="card-title">
          <Shield size={18} />
          {subTab.charAt(0).toUpperCase() + subTab.slice(1)} Authority Configuration
        </h3>

        <div className="authority-summary">
          <div>
            <span>Current threshold</span>
            <strong>{currentAuths.weight_threshold}</strong>
          </div>
          <div>
            <span>Total available weight</span>
            <strong>{totalPossible}</strong>
          </div>
          <div>
            <span>Signing role</span>
            <strong>{subTab === "owner" ? "owner" : "active"}</strong>
          </div>
        </div>

        <div style={{ marginBottom: "20px" }}>
          <label className="form-label">Change required threshold weight</label>
          <div style={{ display: "flex", gap: "8px" }}>
            <input
              type="number"
              min="1"
              step="1"
              className="form-control form-control-no-icon"
              value={authThreshold}
              onChange={(e) => setAuthThreshold(e.target.value)}
              style={{ flex: 1 }}
            />
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={handleSetThreshold}
              disabled={isAuthLoading}
            >
              Set Threshold
            </button>
          </div>
        </div>

        <AuthorityList
          authority={currentAuths}
          onRemove={handleRemoveAuthority}
          disabled={isAuthLoading}
        />

        <div style={{ borderTop: "1px solid var(--border)", paddingTop: "16px", marginTop: 8 }}>
          <h4 style={{ fontSize: "0.9rem", marginBottom: "12px" }}>Grant new authorization</h4>

          <div className="form-group">
            <label>Authorize account</label>
            <div style={{ display: "flex", gap: "8px" }}>
              <div className="input-container" style={{ flex: 1 }}>
                <span style={{ position: "absolute", left: "14px", color: "var(--text-muted)" }}>@</span>
                <input
                  className="form-control"
                  placeholder="e.g. bob"
                  value={authAccount}
                  onChange={(e) => setAuthAccount(e.target.value.toLowerCase().trim())}
                />
              </div>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => handleAddAuthority(false)}
                disabled={isAuthLoading || !authAccount}
              >
                Grant
              </button>
            </div>
          </div>

          <div className="form-group" style={{ marginTop: "12px" }}>
            <label>Authorize public key</label>
            <div style={{ display: "flex", gap: "8px" }}>
              <div className="input-container" style={{ flex: 1 }}>
                <KeyRound size={16} />
                <input
                  className="form-control"
                  placeholder="e.g. STM65uF7B…"
                  value={authKey}
                  onChange={(e) => setAuthKey(e.target.value.trim())}
                  spellCheck={false}
                />
              </div>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => handleAddAuthority(true)}
                disabled={isAuthLoading || !authKey}
              >
                Grant
              </button>
            </div>
          </div>

          <div className="form-group" style={{ marginTop: "12px" }}>
            <label>Authorization weight</label>
            <input
              type="number"
              min="1"
              step="1"
              className="form-control form-control-no-icon"
              value={authWeight}
              onChange={(e) => setAuthWeight(e.target.value)}
            />
          </div>
        </div>
      </div>
    );
  };

  return (
    <div className="page-content">
      <div className="tab-segmented tab-segmented--sub">
        {(["posting", "active", "owner", "memo"] as AuthTab[]).map((tab) => {
          const Icon =
            tab === "posting"
              ? KeyRound
              : tab === "active"
                ? Zap
                : tab === "owner"
                  ? Crown
                  : Lock;
          return (
            <button
              key={tab}
              className={`tab-segmented-btn ${subTab === tab ? "active" : ""}`}
              onClick={() => setSubTab(tab)}
            >
              <Icon size={15} aria-hidden="true" />
              {tab === "memo" ? "Memo Key" : tab.charAt(0).toUpperCase() + tab.slice(1)}
            </button>
          );
        })}
      </div>

      <div className="page-grid page-grid-main-side">
        <div className="compact-form-container">
        {errorMsg && (
          <div className="inline-alert danger" style={{ marginBottom: 16 }}>
            <AlertTriangle size={14} />
            <span>{errorMsg}</span>
          </div>
        )}

        {subTab !== "memo" && renderAuthorityEditor()}

        {subTab === "memo" && (
          <div className="glass-card">
            <h3 className="card-title">
              <UserCheck size={18} />
              Memo Public Key Configuration
            </h3>
            <div style={{ marginBottom: "16px" }}>
              <label style={{ fontSize: "0.85rem", color: "var(--text-secondary)" }}>
                Current memo public key
              </label>
              <p className="mono-box">{memoKey || "No memo public key configured"}</p>
            </div>
            <form onSubmit={handleUpdateMemoKey}>
              <div className="form-group">
                <label>Update memo public key</label>
                <div className="input-container">
                  <KeyRound size={16} />
                  <input
                    className="form-control"
                    placeholder="e.g. STM5kY1Vf…"
                    value={newMemoKey}
                    onChange={(e) => setNewMemoKey(e.target.value.trim())}
                    spellCheck={false}
                    required
                  />
                </div>
              </div>
              <button
                type="submit"
                className="btn btn-primary"
                style={{ width: "100%" }}
                disabled={isAuthLoading || !newMemoKey}
              >
                {isAuthLoading ? "Broadcasting…" : "Review & Update Memo Key"}
              </button>
            </form>
          </div>
        )}

        <div className="badge badge-warning" style={{ gap: "6px", fontSize: "0.78rem", width: "100%", marginTop: "20px" }}>
          <AlertTriangle size={14} />
          Incorrect authority changes can permanently lock you out. Every change is
          confirmed and high-risk changes require your master password.
        </div>
        </div>

        <aside className="page-stack">
          <div className="glass-card">
            <h3 className="card-title">
              <Shield size={18} style={{ color: "var(--primary)" }} />
              Authority Snapshot
            </h3>
            <div className="summary-list">
              {(["owner", "active", "posting"] as const).map((role) => {
                const auth = accountData?.[role];
                return (
                  <div className="summary-row" key={role}>
                    <span
                      className="summary-row-label"
                      style={{ textTransform: "capitalize" }}
                    >
                      {role} · threshold {auth?.weight_threshold ?? "—"}
                    </span>
                    <span className="summary-row-value mono">
                      {auth?.key_auths.length ?? 0} keys
                    </span>
                  </div>
                );
              })}
              <div className="summary-row">
                <span className="summary-row-label">Memo key</span>
                <span
                  className="summary-row-value mono"
                  style={{
                    color: memoKey ? "var(--success)" : "var(--warning)",
                  }}
                >
                  {memoKey ? "Configured" : "Missing"}
                </span>
              </div>
            </div>
          </div>

          <div className="glass-card">
            <h3 className="card-title">
              <AlertTriangle size={18} style={{ color: "var(--warning)" }} />
              Lockout Warning
            </h3>
            <p
              style={{
                fontSize: "0.8rem",
                color: "var(--text-secondary)",
                lineHeight: 1.55,
              }}
            >
              Removing the last key or raising the threshold above the available
              weight can permanently lock the account. Owner and active edits
              require your master password.
            </p>
          </div>
        </aside>
      </div>
    </div>
  );
};

const AuthorityList: React.FC<{
  authority: AccountAuthority;
  onRemove: (target: string, isKey: boolean) => void;
  disabled?: boolean;
}> = ({ authority, onRemove, disabled }) => (
  <div style={{ marginBottom: "24px" }}>
    <h4 className="authority-list-title">Authorized keys</h4>
    {authority.key_auths.length === 0 ? (
      <p className="empty-hint">No authorized public keys.</p>
    ) : (
      <div style={{ display: "flex", flexDirection: "column", gap: "6px", marginBottom: "16px" }}>
        {authority.key_auths.map(([key, weight]) => (
          <div key={key} className="auth-row" style={{ padding: "8px 12px" }}>
            <span className="auth-key" style={{ fontSize: "0.78rem" }}>{key}</span>
            <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
              <span className="auth-weight">{weight}</span>
              <button
                type="button"
                className="theme-toggle"
                style={{ padding: "4px" }}
                onClick={() => onRemove(key, true)}
                disabled={disabled}
                title="Remove key"
              >
                <Trash2 size={13} style={{ color: "var(--error)" }} />
              </button>
            </div>
          </div>
        ))}
      </div>
    )}

    <h4 className="authority-list-title">Authorized accounts</h4>
    {authority.account_auths.length === 0 ? (
      <p className="empty-hint">No authorized accounts.</p>
    ) : (
      <div style={{ display: "flex", flexDirection: "column", gap: "6px", marginBottom: "16px" }}>
        {authority.account_auths.map(([account, weight]) => (
          <div key={account} className="auth-row" style={{ padding: "8px 12px" }}>
            <span className="auth-key" style={{ fontWeight: "bold", fontSize: "0.82rem" }}>@{account}</span>
            <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
              <span className="auth-weight">{weight}</span>
              <button
                type="button"
                className="theme-toggle"
                style={{ padding: "4px" }}
                onClick={() => onRemove(account, false)}
                disabled={disabled}
                title="Remove account"
              >
                <Trash2 size={13} style={{ color: "var(--error)" }} />
              </button>
            </div>
          </div>
        ))}
      </div>
    )}
  </div>
);
