import React, { useState } from "react";
import {
  LifeBuoy,
  AlertOctagon,
  HelpCircle,
  ShieldAlert,
  KeyRound,
  Crown,
  Lock,
  AlertTriangle,
  UserCheck,
} from "lucide-react";
import { Client } from "../lib/steemClient";
import { AccountData, BroadcastFn } from "../types";
import { fetchAccount, steemOps } from "../lib/steem";
import {
  assertAccountName,
  assertPublicKey,
  formatDate,
} from "../lib/validation";
import { vault } from "../lib/vault";

interface RecoveryProps {
  accountData: AccountData | null;
  onBroadcast: BroadcastFn;
  client: Client;
  accountName: string;
}

export const Recovery: React.FC<RecoveryProps> = ({
  accountData,
  onBroadcast,
  client,
  accountName,
}) => {
  const [subTab, setSubTab] = useState<"partner" | "request">("partner");

  const [newRecoveryPartner, setNewRecoveryPartner] = useState("");
  const [isChangeLoading, setIsChangeLoading] = useState(false);

  const [accountToRecover, setAccountToRecover] = useState("");
  const [recoveryAuthority, setRecoveryAuthority] = useState(accountName);
  const [newOwnerKey, setNewOwnerKey] = useState("");
  const [isRequestLoading, setIsRequestLoading] = useState(false);

  const [errorMsg, setErrorMsg] = useState("");
  const [successMsg, setSuccessMsg] = useState("");

  const hasOwnerKey = vault.hasKey(accountName, "owner");
  const hasActiveKey = vault.hasKey(accountName, "active");
  const currentPartner = accountData?.recovery_account || "";

  const resetMessages = () => {
    setErrorMsg("");
    setSuccessMsg("");
  };

  const handleChangeRecovery = async (e: React.FormEvent) => {
    e.preventDefault();
    resetMessages();

    if (!hasOwnerKey) {
      setErrorMsg(
        "Your owner private key is not loaded. Changing the recovery account requires owner authority.",
      );
      return;
    }

    setIsChangeLoading(true);
    try {
      const partner = assertAccountName(
        newRecoveryPartner,
        "Recovery partner account",
      );

      if (partner === accountName) {
        throw new Error("You cannot set yourself as your own recovery partner.");
      }
      if (partner === currentPartner.toLowerCase()) {
        throw new Error(
          `@${partner} is already your recovery partner.`,
        );
      }

      const partnerAccount = await fetchAccount(client, partner);
      if (!partnerAccount) {
        throw new Error(
          `Recovery partner @${partner} does not exist on the Steem network.`,
        );
      }

      await onBroadcast(
        () => steemOps.changeRecoveryAccount(accountName, partner),
        `Requested recovery partner change to @${partner}`,
        {
          role: "owner",
          confirm: {
            title: "Change recovery partner?",
            description:
              "Changing the recovery account takes 30 days to take effect on-chain to prevent malicious takeovers. This transaction requires your owner key.",
            details: [
              { label: "Account", value: `@${accountName}` },
              { label: "Current partner", value: currentPartner ? `@${currentPartner}` : "none" },
              { label: "New partner", value: `@${partner}`, danger: true },
              { label: "Effective in", value: "30 days" },
              { label: "Signing authority", value: "owner", mono: true },
            ],
            danger: true,
            requirePassword: true,
            confirmLabel: "Change Recovery Partner",
          },
        },
      );

      setNewRecoveryPartner("");
      setSuccessMsg(
        `Recovery partner change to @${partner} submitted. It becomes active in 30 days.`,
      );
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setIsChangeLoading(false);
    }
  };

  const handleRequestRecovery = async (e: React.FormEvent) => {
    e.preventDefault();
    resetMessages();

    if (!hasActiveKey) {
      setErrorMsg(
        "Your active private key is not loaded. Submitting a recovery request requires active authority.",
      );
      return;
    }

    setIsRequestLoading(true);
    try {
      const target = assertAccountName(
        accountToRecover,
        "Account to recover",
      );
      const authority = assertAccountName(
        recoveryAuthority || accountName,
        "Recovery authority",
      );

      if (target === accountName) {
        throw new Error("You cannot request recovery for your own account.");
      }
      if (authority !== accountName) {
        throw new Error(
          `The recovery authority must be @${accountName}, because that is the account whose active key signs this request.`,
        );
      }

      const targetAccount = await fetchAccount(client, target);
      if (!targetAccount) {
        throw new Error(
          `Account @${target} does not exist on the Steem network.`,
        );
      }

      const targetRecovery = (targetAccount.recovery_account || "").toLowerCase();
      if (targetRecovery !== authority) {
        throw new Error(
          `@${target} has recovery partner @${targetRecovery || "none"}, not @${authority}. Only the configured recovery partner can request recovery.`,
        );
      }

      const newOwnerPublicKey = assertPublicKey(
        newOwnerKey,
        "New owner public key",
      );

      if (newOwnerPublicKey === targetAccount.owner?.key_auths?.[0]?.[0]) {
        throw new Error(
          "The new owner key is identical to the compromised owner key. Use a freshly generated key.",
        );
      }

      await onBroadcast(
        () =>
          steemOps.requestAccountRecovery(
            authority,
            target,
            newOwnerPublicKey,
          ),
        `Recovery request submitted for @${target}`,
        {
          role: "active",
          confirm: {
            title: "Broadcast account recovery request?",
            description:
              "This starts the on-chain recovery process for a compromised account. The new owner authority replaces the old one once the recovery is completed.",
            details: [
              { label: "Recovery authority", value: `@${authority}` },
              { label: "Account to recover", value: `@${target}`, danger: true },
              { label: "New owner key", value: newOwnerPublicKey, mono: true },
              { label: "Signing authority", value: "active", mono: true },
            ],
            danger: true,
            requirePassword: true,
            confirmLabel: "Broadcast Recovery Request",
          },
        },
      );

      setAccountToRecover("");
      setNewOwnerKey("");
      setSuccessMsg(
        `Recovery request for @${target} was broadcast successfully.`,
      );
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setIsRequestLoading(false);
    }
  };

  return (
    <div className="page-content">
      <div className="tab-segmented tab-segmented--sub">
        <button
          type="button"
          className={`tab-segmented-btn ${subTab === "partner" ? "active" : ""}`}
          onClick={() => {
            setSubTab("partner");
            resetMessages();
          }}
        >
          <UserCheck size={15} aria-hidden="true" />
          Recovery Partner
        </button>
        <button
          type="button"
          className={`tab-segmented-btn ${subTab === "request" ? "active" : ""}`}
          onClick={() => {
            setSubTab("request");
            resetMessages();
          }}
        >
          <LifeBuoy size={15} aria-hidden="true" />
          Request Recovery
        </button>
      </div>

      <div className="compact-form-container">
        {errorMsg && (
          <div className="inline-alert danger" style={{ marginBottom: 16 }}>
            <AlertTriangle size={14} />
            <span>{errorMsg}</span>
          </div>
        )}

        {successMsg && (
          <div className="inline-alert success" style={{ marginBottom: 16 }}>
            <UserCheck size={14} />
            <span>{successMsg}</span>
          </div>
        )}

        {subTab === "partner" && (
          <div className="page-grid page-grid-2">
            <div className="glass-card" style={{ borderLeft: "4px solid var(--primary)" }}>
              <h3 className="card-title" style={{ margin: 0 }}>
                <LifeBuoy size={18} style={{ color: "var(--primary)" }} />
                Current Recovery Partner
              </h3>
              <p
                style={{
                  fontSize: "1.4rem",
                  fontWeight: 700,
                  margin: "10px 0",
                  color: "var(--text)",
                }}
              >
                {currentPartner ? `@${currentPartner}` : "None set"}
              </p>
              <p
                style={{
                  fontSize: "0.82rem",
                  color: "var(--text-secondary)",
                  lineHeight: 1.5,
                }}
              >
                The recovery partner is a trusted account that can help you regain
                control if your owner key is ever compromised. Changing it requires
                your owner key and takes 30 days to apply.
              </p>
              <div
                style={{
                  display: "flex",
                  gap: "20px",
                  marginTop: "12px",
                  fontSize: "0.75rem",
                  color: "var(--text-muted)",
                  flexWrap: "wrap",
                }}
              >
                <span>Last owner update: {formatDate(accountData?.last_owner_update)}</span>
                <span>Last recovery: {formatDate(accountData?.last_account_recovery)}</span>
              </div>
            </div>

            <div className="glass-card">
              <h3 className="card-title">
                <ShieldAlert size={18} style={{ color: "var(--warning)" }} />
                Change Recovery Partner
              </h3>

              {!hasOwnerKey && (
                <div className="inline-alert warning" style={{ marginBottom: 16 }}>
                  <Lock size={14} />
                  <span>
                    Owner key not loaded. Re-import @{accountName} with its owner
                    private key to change the recovery partner.
                  </span>
                </div>
              )}

              <form onSubmit={handleChangeRecovery}>
                <div className="form-group">
                  <label>New Recovery Partner Account</label>
                  <div className="input-container">
                    <span
                      style={{
                        position: "absolute",
                        left: "14px",
                        color: "var(--text-muted)",
                      }}
                    >
                      @
                    </span>
                    <input
                      className="form-control"
                      placeholder="e.g. trusted-partner"
                      value={newRecoveryPartner}
                      onChange={(e) =>
                        setNewRecoveryPartner(e.target.value.toLowerCase().trim())
                      }
                      disabled={!hasOwnerKey || isChangeLoading}
                      required
                    />
                  </div>
                  <span className="field-hint">
                    The partner must be an existing Steem account that you trust to
                    verify your identity.
                  </span>
                </div>

                <button
                  type="submit"
                  className="btn btn-primary"
                  style={{ width: "100%", marginTop: "10px" }}
                  disabled={!hasOwnerKey || isChangeLoading || !newRecoveryPartner}
                >
                  {isChangeLoading ? (
                    "Broadcasting…"
                  ) : (
                    <>
                      <Crown size={14} style={{ marginRight: 6 }} />
                      Update Recovery Partner
                    </>
                  )}
                </button>
              </form>

              <div
                className="badge badge-info"
                style={{ marginTop: "16px", width: "100%", gap: "6px", fontSize: "0.78rem" }}
              >
                <HelpCircle size={14} />
                Changing recovery partners takes 30 days to apply on-chain.
              </div>
            </div>
          </div>
        )}

        {subTab === "request" && (
          <div className="glass-card">
            <h3 className="card-title">
              <AlertOctagon size={18} style={{ color: "var(--error)" }} />
              Request Account Recovery
            </h3>
            <p
              style={{
                fontSize: "0.82rem",
                color: "var(--text-secondary)",
                marginBottom: "16px",
                lineHeight: 1.5,
              }}
            >
              Use this when your account is the configured recovery partner for a
              compromised account. The request is signed with your active key.
            </p>

            {!hasActiveKey && (
              <div className="inline-alert warning" style={{ marginBottom: 16 }}>
                <Lock size={14} />
                <span>
                  Active key not loaded. Re-import @{accountName} with its active
                  private key to submit recovery requests.
                </span>
              </div>
            )}

            <form onSubmit={handleRequestRecovery} className="form-grid">
              <div className="form-group">
                <label>Compromised Account to Recover</label>
                <div className="input-container">
                  <span
                    style={{
                      position: "absolute",
                      left: "14px",
                      color: "var(--text-muted)",
                    }}
                  >
                    @
                  </span>
                  <input
                    className="form-control"
                    placeholder="e.g. victim-account"
                    value={accountToRecover}
                    onChange={(e) =>
                      setAccountToRecover(e.target.value.toLowerCase().trim())
                    }
                    disabled={isRequestLoading}
                    required
                  />
                </div>
              </div>

              <div className="form-group">
                <label>Recovery Authority</label>
                <div className="input-container">
                  <span
                    style={{
                      position: "absolute",
                      left: "14px",
                      color: "var(--text-muted)",
                    }}
                  >
                    @
                  </span>
                  <input
                    className="form-control"
                    value={recoveryAuthority}
                    onChange={(e) =>
                      setRecoveryAuthority(e.target.value.toLowerCase().trim())
                    }
                    disabled={isRequestLoading}
                    required
                  />
                </div>
                <span className="field-hint">
                  Must be the currently loaded account (@{accountName}), whose active
                  key signs this request.
                </span>
              </div>

              <div className="form-group">
                <label>New Owner Public Key</label>
                <div className="input-container">
                  <KeyRound size={16} />
                  <input
                    className="form-control"
                    placeholder="e.g. STM5kY1Vf…"
                    value={newOwnerKey}
                    onChange={(e) => setNewOwnerKey(e.target.value.trim())}
                    disabled={isRequestLoading}
                    spellCheck={false}
                    required
                  />
                </div>
                <span className="field-hint">
                  A freshly generated public key you control. Never paste a private
                  key (WIF) here.
                </span>
              </div>

              <button
                type="submit"
                className="btn btn-danger"
                style={{ width: "100%", marginTop: "10px" }}
                disabled={isRequestLoading || !hasActiveKey}
              >
                {isRequestLoading ? "Broadcasting…" : "Review & Broadcast Request"}
              </button>
            </form>
          </div>
        )}
      </div>
    </div>
  );
};
