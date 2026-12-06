import React, { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  Award,
  Braces,
  Info,
  Landmark,
  PenLine,
  PiggyBank,
  Play,
  Send,
  ShieldCheck,
  Sparkles,
  Users,
  UserPlus,
  Vote,
  Zap,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { AccountData, BroadcastFn, KeyRole } from "../types";
import {
  CustomOp,
  validateCustomOperations,
} from "../lib/customOps";
import { checkExchangeAccount } from "../lib/exchanges";
import { assetSymbol } from "../lib/network";
import {
  ExchangeWarning,
  exchangeNeedsAcknowledgement,
} from "../components/ExchangeWarning";

interface CustomProps {
  accountData: AccountData | null;
  accountName: string;
  onBroadcast: BroadcastFn;
  keyStatus: Record<KeyRole, boolean>;
}

interface CustomTemplate {
  id: string;
  label: string;
  description: string;
  icon: LucideIcon;
  role: KeyRole;
  build: (account: string, accountData: AccountData | null) => CustomOp[];
}

/** Operations that can send tokens to an exchange deposit account. */
const TRANSFER_OPS = new Set([
  "transfer",
  "transfer_to_savings",
  "transfer_from_savings",
  "recurrent_transfer",
]);

const TEMPLATES: CustomTemplate[] = [
  {
    id: "transfer",
    label: "Send tokens",
    description: `${assetSymbol("STEEM")} or ${assetSymbol("SBD")} transfer with a memo`,
    icon: Send,
    role: "active",
    build: (account) => [
      [
        "transfer",
        {
          from: account,
          to: "{{recipient}}",
          amount: `1.000 ${assetSymbol("STEEM")}`,
          memo: "",
        },
      ],
    ],
  },
  {
    id: "power-up",
    label: "Power up",
    description: `Lock liquid ${assetSymbol("STEEM")} into Steem Power`,
    icon: Zap,
    role: "active",
    build: (account) => [
      [
        "transfer_to_vesting",
        { from: account, to: account, amount: `10.000 ${assetSymbol("STEEM")}` },
      ],
    ],
  },
  {
    id: "savings",
    label: "Savings deposit",
    description: "Move liquid tokens into savings",
    icon: PiggyBank,
    role: "active",
    build: (account) => [
      [
        "transfer_to_savings",
        { from: account, to: account, amount: `10.000 ${assetSymbol("STEEM")}`, memo: "" },
      ],
    ],
  },
  {
    id: "delegate",
    label: "Delegate SP",
    description: "Delegate VESTS to another account",
    icon: Users,
    role: "active",
    build: () => [
      [
        "delegate_vesting_shares",
        { delegatee: "{{delegatee}}", vesting_shares: "{{VESTS amount}}" },
      ],
    ],
  },
  {
    id: "vote",
    label: "Vote on a post",
    description: "Upvote or downvote by weight",
    icon: Vote,
    role: "posting",
    build: (account) => [
      [
        "vote",
        {
          voter: account,
          author: "{{author}}",
          permlink: "{{permlink}}",
          weight: 10000,
        },
      ],
    ],
  },
  {
    id: "post",
    label: "Publish a post",
    description: "Comment operation with tags",
    icon: PenLine,
    role: "posting",
    build: (account) => [
      [
        "comment",
        {
          parent_author: "",
          parent_permlink: "{{category}}",
          author: account,
          permlink: "{{permlink}}",
          title: "{{title}}",
          body: "{{body}}",
          json_metadata: JSON.stringify({ tags: ["{{tag}}"] }),
        },
      ],
    ],
  },
  {
    id: "follow",
    label: "Follow an account",
    description: "custom_json follow plugin",
    icon: UserPlus,
    role: "posting",
    build: (account) => [
      [
        "custom_json",
        {
          required_auths: [],
          required_posting_auths: [account],
          id: "follow",
          json: JSON.stringify([
            "follow",
            { follower: account, following: "{{account}}", what: ["blog"] },
          ]),
        },
      ],
    ],
  },
  {
    id: "claim",
    label: "Claim rewards",
    description: "Collect pending author and curation rewards",
    icon: Award,
    role: "posting",
    build: (account, accountData) => [
      [
        "claim_reward_balance",
        {
          account,
          reward_steem: accountData?.reward_steem_balance ?? `0.000 ${assetSymbol("STEEM")}`,
          reward_sbd: accountData?.reward_sbd_balance ?? `0.000 ${assetSymbol("SBD")}`,
          reward_vests:
            accountData?.reward_vesting_balance ?? "0.000000 VESTS",
        },
      ],
    ],
  },
  {
    id: "proxy",
    label: "Set witness proxy",
    description: "Delegate witness voting to an account",
    icon: Landmark,
    role: "active",
    build: (account) => [
      ["account_witness_proxy", { account, proxy: "{{proxy account}}" }],
    ],
  },
];

const pretty = (ops: CustomOp[]) => JSON.stringify(ops, null, 2);

const ROLE_ORDER: KeyRole[] = ["posting", "active", "owner"];

export const Custom: React.FC<CustomProps> = ({
  accountData,
  accountName,
  onBroadcast,
  keyStatus,
}) => {
  const [code, setCode] = useState(() =>
    pretty(TEMPLATES[0].build(accountName, accountData)),
  );
  const [role, setRole] = useState<KeyRole>("active");
  const [isSigning, setIsSigning] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");
  const [exchangeAck, setExchangeAck] = useState(false);

  const validation = useMemo(() => validateCustomOperations(code), [code]);

  // Editing the operations invalidates a previous exchange acknowledgment.
  useEffect(() => {
    setExchangeAck(false);
  }, [code]);

  // Find a literal transfer recipient that is a verified exchange or a
  // lookalike. Template placeholders are ignored until they are filled in.
  const exchangeTarget = useMemo(() => {
    if (!validation.ok) return null;
    for (const [name, payload] of validation.ops) {
      if (!TRANSFER_OPS.has(name)) continue;
      const to = typeof payload.to === "string" ? payload.to : "";
      if (!to || /\{\{[^{}]+\}\}/.test(to)) continue;
      const memo = typeof payload.memo === "string" ? payload.memo : "";
      const check = checkExchangeAccount(to);
      if (check.verified || check.reason) return { to, memo };
    }
    return null;
  }, [validation]);

  const exchangeBlocked = exchangeTarget
    ? exchangeNeedsAcknowledgement(
        exchangeTarget.to,
        exchangeTarget.memo,
        exchangeAck,
      )
    : false;

  const requiredRole = validation.requiredRole;
  // The chain accepts active and owner authority for posting operations, so
  // selecting either is valid when the operation only requires posting.
  const roleSatisfiesRequirement =
    requiredRole === null ||
    role === requiredRole ||
    (requiredRole === "posting" && (role === "active" || role === "owner"));
  const roleMismatch = validation.ok && !roleSatisfiesRequirement;
  const keyAvailable = Boolean(keyStatus[role]);
  const opCount = validation.ops.length;
  const lineCount = code ? code.split("\n").length : 0;

  const applyTemplate = (template: CustomTemplate) => {
    setCode(pretty(template.build(accountName, accountData)));
    setRole(template.role);
    setErrorMsg("");
  };

  const handleFormat = () => {
    setErrorMsg("");
    try {
      const parsed = JSON.parse(code);
      setCode(JSON.stringify(parsed, null, 2));
    } catch (err) {
      setErrorMsg(`Cannot format: ${(err as Error).message}`);
    }
  };

  const handleClear = () => {
    setCode("");
    setErrorMsg("");
  };

  const handleSign = async () => {
    if (!validation.ok || roleMismatch || !keyAvailable) return;
    if (exchangeBlocked) {
      setErrorMsg(
        "Acknowledge the exchange deposit warning before broadcasting.",
      );
      return;
    }

    setIsSigning(true);
    setErrorMsg("");
    try {
      const names = validation.ops.map(([name]) => name).join(", ");
      const requiresPassword =
        role === "owner" ||
        validation.ops.some(([name]) =>
          [
            "account_update",
            "account_update2",
            "account_witness_proxy",
            "witness_update",
            "request_account_recovery",
            "change_recovery_account",
            "set_withdraw_vesting_route",
          ].includes(name),
        );
      await onBroadcast(
        () => validation.ops,
        `Broadcast ${opCount} operation${opCount === 1 ? "" : "s"}: ${names}`,
        {
          role,
          confirm: {
            title: "Sign custom operation?",
            description:
              "Review every field before signing. Broadcast transactions cannot be reversed.",
            details: [
              { label: "Account", value: `@${accountName}` },
              { label: "Signing key", value: role, mono: true },
              { label: "Operations", value: names, mono: true },
              { label: "Count", value: String(opCount), mono: true },
              ...(exchangeTarget
                ? [
                    {
                      label: "Recipient type",
                      value: checkExchangeAccount(exchangeTarget.to).verified
                        ? "Verified exchange deposit — memo/tag must be exact"
                        : "⚠ Unverified exchange lookalike",
                      danger: true,
                    },
                  ]
                : []),
            ],
            danger: role === "owner",
            requirePassword: requiresPassword,
            confirmLabel: "Sign & Broadcast",
          },
        },
      );
    } catch (err) {
      const message = (err as Error).message;
      // A cancelled confirmation is not a failure; leave the form clean.
      if (!/cancel/i.test(message)) setErrorMsg(message);
    } finally {
      setIsSigning(false);
    }
  };

  return (
    <div className="page-body">
      <div className="page-grid page-grid-main-side">
        <div className="page-stack">
          <div className="glass-card custom-editor-card">
            <div className="custom-card-head">
              <div className="custom-card-title">
                <span className="custom-card-icon">
                  <Braces size={16} />
                </span>
                <div>
                  <h3>Operation JSON</h3>
                  <p>Paste operations, then replace the {"{{...}}"} placeholders</p>
                </div>
              </div>
              <div className="custom-card-actions">
                <span
                  className={`custom-status ${validation.ok ? "ok" : "bad"}`}
                >
                  {validation.ok ? "Valid" : "Invalid"}
                </span>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={handleFormat}
                >
                  Format
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={handleClear}
                >
                  Clear
                </button>
              </div>
            </div>

            <div className="custom-editor-shell">
              <textarea
                className="custom-editor"
                value={code}
                onChange={(event) => setCode(event.target.value)}
                spellCheck={false}
                placeholder={'[["transfer", { "from": "alice", ... }]]'}
                aria-label="Custom operations JSON"
              />
            </div>

            <div className="custom-editor-foot">
              <span>
                {lineCount} line{lineCount === 1 ? "" : "s"} · {code.length}{" "}
                chars
              </span>
              <div className="custom-op-chips">
                {validation.ops.map(([name], index) => (
                  <span className="custom-op-chip" key={`${name}-${index}`}>
                    {name}
                  </span>
                ))}
              </div>
            </div>
          </div>

          {(validation.errors.length > 0 ||
            validation.warnings.length > 0) && (
            <div className="glass-card custom-checks">
              {validation.errors.length > 0 && (
                <div className="custom-check-block error">
                  <div className="custom-check-title">
                    <AlertTriangle size={14} /> Fix before signing
                  </div>
                  <ul>
                    {validation.errors.slice(0, 5).map((message, index) => (
                      <li key={index}>{message}</li>
                    ))}
                  </ul>
                  {validation.errors.length > 5 && (
                    <span className="custom-check-more">
                      +{validation.errors.length - 5} more issue
                      {validation.errors.length - 5 === 1 ? "" : "s"}
                    </span>
                  )}
                </div>
              )}

              {validation.warnings.length > 0 && (
                <div className="custom-check-block warning">
                  <div className="custom-check-title">
                    <Info size={14} /> Heads up
                  </div>
                  <ul>
                    {validation.warnings.map((message, index) => (
                      <li key={index}>{message}</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}

          <div className="glass-card custom-sign-card">
            <div className="custom-sign-head">
              <div>
                <h3>Signing key</h3>
                <p>
                  Signed locally, then broadcast through the selected node.
                </p>
              </div>
              {validation.ok && requiredRole && (
                <span className="custom-status ok">
                  Needs {requiredRole}
                </span>
              )}
            </div>

            <div className="custom-role-row">
              {ROLE_ORDER.map((option) => (
                <button
                  key={option}
                  type="button"
                  className={`custom-role-btn ${role === option ? "active" : ""}`}
                  onClick={() => setRole(option)}
                  disabled={!keyStatus[option]}
                >
                  {option}
                  {!keyStatus[option] && <span>not loaded</span>}
                </button>
              ))}
            </div>

            {roleMismatch && requiredRole && (
              <div className="inline-alert warning" style={{ marginTop: 10 }}>
                <AlertTriangle size={14} />
                <span>
                  These operations require the {requiredRole} key.{" "}
                  <button
                    type="button"
                    className="custom-link"
                    onClick={() => setRole(requiredRole)}
                  >
                    Switch to {requiredRole}
                  </button>
                </span>
              </div>
            )}

            {!keyAvailable && (
              <div className="inline-alert danger" style={{ marginTop: 10 }}>
                <AlertTriangle size={14} />
                <span>
                  The {role} key is not loaded for @{accountName}. Re-import the
                  account with this key to sign.
                </span>
              </div>
            )}

            {errorMsg && (
              <div className="inline-alert danger" style={{ marginTop: 10 }}>
                <AlertTriangle size={14} />
                <span>{errorMsg}</span>
              </div>
            )}

            {exchangeTarget && (
              <ExchangeWarning
                recipient={exchangeTarget.to}
                memo={exchangeTarget.memo}
                acknowledged={exchangeAck}
                onAcknowledge={setExchangeAck}
                asset="tokens"
              />
            )}

            <button
              type="button"
              className="btn btn-primary"
              style={{ width: "100%", marginTop: 12 }}
              onClick={handleSign}
              disabled={
                isSigning ||
                !validation.ok ||
                roleMismatch ||
                !keyAvailable ||
                exchangeBlocked
              }
            >
              <Play size={14} />
              {isSigning
                ? "Signing…"
                : `Sign & Broadcast${opCount ? ` (${opCount})` : ""}`}
            </button>
          </div>
        </div>

        <aside className="page-stack">
          <div className="glass-card">
            <h3 className="card-title">
              <Sparkles size={18} style={{ color: "var(--primary)" }} />
              Built-in operations
            </h3>
            <p className="custom-aside-sub">
              One click fills the editor with a ready-to-edit template.
            </p>
            <div className="custom-template-list">
              {TEMPLATES.map((template) => {
                const Icon = template.icon;
                return (
                  <button
                    key={template.id}
                    type="button"
                    className="custom-template"
                    onClick={() => applyTemplate(template)}
                  >
                    <span className="custom-template-icon">
                      <Icon size={14} />
                    </span>
                    <span className="custom-template-text">
                      <strong>{template.label}</strong>
                      <span>{template.description}</span>
                    </span>
                    <span
                      className={`custom-role-chip ${template.role}`}
                    >
                      {template.role}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="glass-card">
            <h3 className="card-title">
              <ShieldCheck size={18} style={{ color: "var(--success)" }} />
              Safety notes
            </h3>
            <ul className="custom-notes">
              <li>Broadcast transactions are irreversible.</li>
              <li>Keys stay on this device; nothing is shared with a third party.</li>
              <li>Use the owner key only for account-level operations.</li>
              <li>
                Operations that need different keys must be sent as separate
                transactions.
              </li>
            </ul>
          </div>
        </aside>
      </div>
    </div>
  );
};
