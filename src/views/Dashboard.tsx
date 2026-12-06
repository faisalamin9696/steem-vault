import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowUpRight,
  ArrowDownLeft,
  ArrowLeftRight,
  TrendingUp,
  History,
  Copy,
  Check,
  ShieldCheck,
  PiggyBank,
  Wallet,
  Coins,
  Lock,
  Clock,
  FileText,
  KeyRound,
  AlertTriangle,
  ChevronUp,
  ChevronDown,
  RefreshCw,
} from "lucide-react";
import { AccountData, BroadcastFn, KeyRole, MedianPrice, TransactionLog } from "../types";
import { Client } from "../lib/steemClient";
import { ClaimRewardsCard } from "../components/ClaimRewardsCard";
import { PowerDownCard } from "../components/PowerDownCard";
import { Avatar } from "../components/Avatar";
import { PrivateAmount } from "../components/PrivateAmount";
import {
  AccountTransfer,
  AccountTransferPage,
  VESTS_FALLBACK_RATIO,
  fetchAccountTransfers,
  vestsToSteem,
} from "../lib/steem";
import { TokenPrices, formatPriceAge, usdToDisplay } from "../lib/prices";
import { assetSymbol } from "../lib/network";
import { CurrencyCode, NumberFormat } from "../utils/preferences";
import { formatFiat, formatFiatPrice, formatNumber } from "../utils/format";

interface DashboardProps {
  accountData: AccountData | null;
  keyStatus: Record<KeyRole, boolean>;
  logs: TransactionLog[];
  onNavigate: (tab: string) => void;
  onBroadcast: BroadcastFn;
  client: Client;
  accountName: string;
  vestingRatio: number | null;
  medianPrice: MedianPrice | null;
  prices: TokenPrices | null;
  autoLockMinutes: number;
  numberFormat: NumberFormat;
  currency: CurrencyCode;
}

/** Wallet history page size (matches the official wallet `limit`). */
const HISTORY_PAGE_SIZE = 25;

function transferLabel(type: string): string {
  switch (type) {
    case "transfer_to_vesting":
      return "Power up";
    case "transfer_to_savings":
      return "To savings";
    case "transfer_from_savings":
      return "From savings";
    case "cancel_transfer_from_savings":
      return "Withdrawal cancelled";
    case "withdraw_vesting":
      return "Power down";
    case "fill_vesting_withdraw":
      return "Power down payout";
    case "claim_reward_balance":
      return "Claim rewards";
    case "delegate_vesting_shares":
      return "Delegation";
    case "return_vesting_delegation":
      return "Delegation returned";
    case "interest":
      return "Savings interest";
    case "fill_convert_request":
      return "Convert payout";
    case "fill_order":
      return "Market order";
    default:
      return "Transfer";
  }
}

/** Compact date for history rows: "Nov 16, 12:00 PM". */
function formatTransferTime(value: string): string {
  if (!value) return "—";
  const normalized = value.endsWith("Z") ? value : `${value}Z`;
  const date = new Date(normalized);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export const Dashboard: React.FC<DashboardProps> = ({
  accountData,
  keyStatus,
  logs,
  onNavigate,
  onBroadcast,
  client,
  accountName,
  vestingRatio,
  medianPrice,
  prices,
  autoLockMinutes,
  numberFormat,
  currency,
}) => {
  const [copied, setCopied] = useState(false);

  // Home activity tabs: session log vs. on-chain wallet history.
  const [homeTab, setHomeTab] = useState<"activity" | "history">("activity");
  const [transfers, setTransfers] = useState<AccountTransfer[]>([]);
  const [historyNext, setHistoryNext] = useState<number | null>(null);
  const [historyAtNewest, setHistoryAtNewest] = useState(true);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyLoaded, setHistoryLoaded] = useState(false);
  const [historyError, setHistoryError] = useState("");

  // Scanning backwards costs a few round trips per batch, so batches already
  // fetched are kept until the user refreshes.
  const historyCache = useRef<Map<number, AccountTransferPage>>(new Map());

  /**
   * Load history from `start`. With `append` the older entries are added below
   * what is already on screen instead of replacing it.
   */
  const loadHistory = useCallback(
    async (start: number, append = false, force = false) => {
      if (!accountName) return;

      const cached = force ? undefined : historyCache.current.get(start);
      const page = cached ?? null;

      if (!page) {
        setHistoryLoading(true);
        setHistoryError("");
      }

      try {
        const result =
          page ??
          (await fetchAccountTransfers(
            client,
            accountName,
            start,
            HISTORY_PAGE_SIZE,
          ));
        if (!page) historyCache.current.set(start, result);

        setTransfers((previous) => {
          if (!append) return result.transfers;
          const seen = new Set(previous.map((entry) => entry.index));
          return [
            ...previous,
            ...result.transfers.filter((entry) => !seen.has(entry.index)),
          ];
        });
        setHistoryNext(result.nextStart);
        setHistoryAtNewest(!append);
      } catch (err) {
        setHistoryError(
          (err as Error).message || "Could not load the account history.",
        );
        if (!append) {
          setTransfers([]);
          setHistoryNext(null);
        }
      } finally {
        setHistoryLoading(false);
        setHistoryLoaded(true);
      }
    },
    [accountName, client],
  );

  // A different account starts a fresh history.
  useEffect(() => {
    historyCache.current.clear();
    setTransfers([]);
    setHistoryNext(null);
    setHistoryAtNewest(true);
    setHistoryLoaded(false);
    setHistoryError("");
  }, [accountName]);

  // Fetch the newest entries the first time the history tab is opened.
  useEffect(() => {
    if (homeTab !== "history" || historyLoaded || historyLoading) return;
    void loadHistory(-1);
  }, [homeTab, historyLoaded, historyLoading, loadHistory]);

  const showNewest = () => {
    if (historyLoading || historyAtNewest) return;
    void loadHistory(-1);
  };

  const loadOlder = () => {
    if (historyNext === null || historyLoading) return;
    void loadHistory(historyNext, true);
  };

  const refreshHistory = () => {
    historyCache.current.clear();
    void loadHistory(-1, false, true);
  };

  // Counterparty for the row: who sent it (in) or received it (out).
  const transferCounterparty = (transfer: AccountTransfer) => {
    const party =
      transfer.direction === "in"
        ? transfer.from || transfer.to
        : transfer.to || transfer.from;
    return party;
  };

  // VESTS amounts are shown as Steem Power, everything else as-is.
  const transferAmounts = (transfer: AccountTransfer) => {
    // A power up turns liquid STEEM into Steem Power rather than spending it,
    // so it is listed without a minus sign.
    const sign =
      transfer.type === "transfer_to_vesting"
        ? ""
        : transfer.direction === "out"
          ? "−"
          : transfer.direction === "in"
            ? "+"
            : "";
    return transfer.amounts.map((raw) => {
      const [rawValue, asset = ""] = raw.split(" ");
      const value = parseFloat(rawValue) || 0;
      const display =
        asset === "VESTS"
          ? `${formatNumber(
              vestsToSteem(value, vestingRatio ?? VESTS_FALLBACK_RATIO),
              numberFormat,
              3,
            )} SP`
          : `${formatNumber(value, numberFormat, 3)}${asset ? ` ${asset}` : ""}`;
      return `${sign}${display}`;
    });
  };

  const steemBal = accountData?.balance || `0.000 ${assetSymbol("STEEM")}`;
  const sbdBal = accountData?.sbd_balance || `0.000 ${assetSymbol("SBD")}`;
  const vestsBal = accountData?.vesting_shares || "0.000000 VESTS";
  const delegatedVests = accountData?.delegated_vesting_shares || "0.000000 VESTS";
  const receivedVests = accountData?.received_vesting_shares || "0.000000 VESTS";
  const savingsSteem = accountData?.savings_balance || `0.000 ${assetSymbol("STEEM")}`;
  const savingsSbd = accountData?.savings_sbd_balance || `0.000 ${assetSymbol("SBD")}`;

  const steemVal = parseFloat(steemBal) || 0;
  const sbdVal = parseFloat(sbdBal) || 0;
  const vestsVal = parseFloat(vestsBal) || 0;
  const delegatedVal = parseFloat(delegatedVests) || 0;
  const receivedVal = parseFloat(receivedVests) || 0;
  const saveSteemVal = parseFloat(savingsSteem) || 0;
  const saveSbdVal = parseFloat(savingsSbd) || 0;

  const effectiveVests = Math.max(0, vestsVal - delegatedVal + receivedVal);
  const ratio = vestingRatio ?? VESTS_FALLBACK_RATIO;
  // Wallet value counts every VEST the account owns, including the ones it has
  // delegated out. Received delegation is not owned and is excluded.
  const ownedSpVal = vestsToSteem(vestsVal, ratio);
  const effectiveSpVal = vestsToSteem(effectiveVests, ratio);

  const chainMedianUsd = medianPrice
    ? (() => {
        const base = parseFloat(medianPrice.base);
        const quote = parseFloat(medianPrice.quote);
        return quote > 0 ? base / quote : null;
      })()
    : null;

  const steemPriceUsd = prices?.steem ?? chainMedianUsd;
  const sbdPriceUsd = prices?.sbd ?? 1;
  const hasPrice = steemPriceUsd !== null;

  const totalValueUsd = hasPrice
    ? steemVal * steemPriceUsd +
      sbdVal * sbdPriceUsd +
      ownedSpVal * steemPriceUsd +
      saveSteemVal * steemPriceUsd +
      saveSbdVal * sbdPriceUsd
    : null;

  const displayValue = (valueUsd: number) =>
    formatFiat(usdToDisplay(valueUsd, currency, prices), currency, numberFormat);

  const priceSource = prices
    ? `${prices.source === "live" ? "Live" : "Cached"} · ${formatPriceAge(prices.fetchedAt)}`
    : "Chain median fallback";

  const copyAccountName = () => {
    navigator.clipboard.writeText(accountName);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const loadedRoles = (Object.keys(keyStatus) as KeyRole[]).filter(
    (role) => keyStatus[role],
  );

  return (
    <div className="page-body">
      <div className="glass-card identity-card" style={{ marginBottom: "24px" }}>
        <div
          className="identity-head"
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: "16px",
            flexWrap: "wrap",
          }}
        >
          <div>
            <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
              <Avatar username={accountName} size={28} />
              <span
                style={{
                  fontSize: "1rem",
                  fontWeight: 600,
                  color: "var(--text)",
                }}
              >
                @{accountName}
              </span>
              <button
                onClick={copyAccountName}
                style={{
                  background: "transparent",
                  border: "none",
                  color: "var(--text-muted)",
                  cursor: "pointer",
                  display: "flex",
                  alignItems: "center",
                }}
                title="Copy username"
              >
                {copied ? (
                  <Check size={14} style={{ color: "var(--success)" }} />
                ) : (
                  <Copy size={14} />
                )}
              </button>
            </div>
            <div
              style={{
                fontSize: "0.78rem",
                color: "var(--text-muted)",
                marginTop: "6px",
                display: "flex",
                flexDirection: "column",
                gap: "4px",
              }}
            >
              <span>
                Node:{" "}
                {Array.isArray(client.address)
                  ? client.address[0].split("//")[1]
                  : client.address.split("//")[1]}
              </span>
              <div style={{ display: "flex", gap: "10px", flexWrap: "wrap", fontSize: "0.7rem", marginTop: "2px" }}>
                {(["owner", "active", "posting", "memo"] as KeyRole[]).map((role) => (
                  <span
                    key={role}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: "3px",
                      color: keyStatus[role] ? "var(--success)" : "var(--text-muted)",
                    }}
                  >
                    ● {role.charAt(0).toUpperCase() + role.slice(1)}:{" "}
                    {keyStatus[role] ? "Loaded" : "Missing"}
                  </span>
                ))}
              </div>
            </div>
          </div>

          <div className="identity-value" style={{ textAlign: "right" }}>
            <span
              style={{
                fontSize: "0.78rem",
                color: "var(--text-muted)",
                textTransform: "uppercase",
                letterSpacing: "0.5px",
              }}
            >
              Estimated Wallet Value
            </span>
            <div
              className="balance-amount"
              style={{
                fontSize: "1.8rem",
                fontWeight: 800,
                color: "var(--success)",
                fontFamily: "var(--font-display)",
                marginTop: "2px",
              }}
            >
              {totalValueUsd !== null ? (
                <PrivateAmount>
                  {displayValue(totalValueUsd)}
                </PrivateAmount>
              ) : (
                <span style={{ fontSize: "1.2rem", color: "var(--text-muted)" }}>
                  Price unavailable
                </span>
              )}
            </div>
            <span style={{ fontSize: "0.68rem", color: "var(--text-muted)" }}>
              {steemPriceUsd !== null
                ? `1 ${assetSymbol("STEEM")} ≈ ${formatFiatPrice(
                    usdToDisplay(steemPriceUsd, currency, prices),
                    currency,
                    numberFormat,
                  )} · 1 ${assetSymbol("SBD")} ≈ ${formatFiatPrice(
                    usdToDisplay(sbdPriceUsd, currency, prices),
                    currency,
                    numberFormat,
                  )} · ${priceSource}`
                : `Waiting for a live ${assetSymbol("STEEM")} price`}
            </span>
          </div>
        </div>

        <div className="identity-actions">
          <button
            className="btn btn-primary btn-sm"
            style={{ flex: 1 }}
            onClick={() => onNavigate("transfers")}
          >
            <ArrowUpRight size={14} /> Send
          </button>
          <button
            className="btn btn-secondary btn-sm"
            style={{ flex: 1 }}
            onClick={() => onNavigate("power")}
          >
            <TrendingUp size={14} /> Power Up
          </button>
          <button
            className="btn btn-secondary btn-sm"
            style={{ flex: 1 }}
            onClick={() => onNavigate("witnesses")}
          >
            <ShieldCheck size={14} /> Vote Witness
          </button>
          <button
            className="btn btn-secondary btn-sm"
            style={{ flex: 1 }}
            onClick={() => onNavigate("proposals")}
          >
            <FileText size={14} /> Proposals
          </button>
        </div>
      </div>

      {/* Security posture card */}
      <div className="glass-card security-card">
        <div className="security-card-header">
          <div className="security-card-title">
            <span className="security-card-badge">
              <ShieldCheck size={15} />
            </span>
            <div>
              <h3>Security</h3>
              <p>Vault encryption, auto-lock and signing keys</p>
            </div>
          </div>
          <span
            className={`security-status ${keyStatus.active ? "ok" : "warn"}`}
          >
            {keyStatus.active ? "Protected" : "Action needed"}
          </span>
        </div>

        <div className="security-posture">
          <div className="security-posture-item">
            <span className="security-posture-icon ok">
              <Lock size={15} />
            </span>
            <div>
              <strong>Encrypted vault</strong>
              <span>AES-256-GCM · Argon2id</span>
            </div>
          </div>
          <div className="security-posture-item">
            <span className="security-posture-icon primary">
              <Clock size={15} />
            </span>
            <div>
              <strong>Auto-lock</strong>
              <span>{autoLockMinutes} min idle</span>
            </div>
          </div>
          <div className="security-posture-item">
            <span
              className={`security-posture-icon ${keyStatus.active ? "ok" : "warn"}`}
            >
              <KeyRound size={15} />
            </span>
            <div>
              <strong>Signing keys</strong>
              <span>
                {loadedRoles.length ? loadedRoles.join(", ") : "None loaded"}
              </span>
            </div>
          </div>
        </div>

        {!keyStatus.active && (
          <div className="inline-alert warning security-alert">
            <AlertTriangle size={14} />
            <span>
              No active key loaded. Transfers, power operations, witness votes and
              proposal votes will be unavailable until you re-import it.
            </span>
          </div>
        )}
      </div>

      <ClaimRewardsCard
        accountData={accountData}
        accountName={accountName}
        vestingRatio={vestingRatio}
        onBroadcast={onBroadcast}
      />

      <PowerDownCard
        accountData={accountData}
        vestingRatio={vestingRatio}
        onNavigate={onNavigate}
      />

      <div
        className="glass-card"
        style={{ padding: "0", overflow: "hidden", marginBottom: "24px" }}
      >
        <div
          style={{
            padding: "16px 20px",
            borderBottom: "1px solid var(--border)",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
          }}
        >
          <h3
            style={{
              fontSize: "0.95rem",
              display: "flex",
              alignItems: "center",
              gap: "8px",
              margin: 0,
            }}
          >
            <Coins size={16} style={{ color: "var(--primary)" }} />
            Asset Ledger
          </h3>
          <span style={{ fontSize: "0.78rem", color: "var(--text-muted)" }}>
            Balances sync dynamically
          </span>
        </div>

        <div>
          <div className="asset-row">
            <div className="asset-main">
              <div className="asset-icon" style={{ background: "var(--primary-glow)", color: "var(--primary)" }}>
                <Wallet size={18} />
              </div>
              <div>
                <div style={{ fontWeight: 600, color: "var(--text)", fontSize: "0.9rem" }}>
                  {assetSymbol("STEEM")}
                </div>
                <div style={{ fontSize: "0.75rem", color: "var(--text-muted)" }}>
                  Liquid utility token
                </div>
              </div>
            </div>
            <div className="asset-values">
              <div className="asset-balance">
                <div style={{ fontWeight: "bold", color: "var(--text)" }}>
                  <PrivateAmount>
                    {formatNumber(steemVal, numberFormat, 3)}
                  </PrivateAmount>
                </div>
                <div style={{ fontSize: "0.75rem", color: "var(--text-muted)" }}>
                  {steemPriceUsd !== null ? (
                    <PrivateAmount>
                      {displayValue(steemVal * steemPriceUsd)}
                    </PrivateAmount>
                  ) : (
                    "—"
                  )}
                </div>
              </div>
              <button
                className="btn btn-secondary btn-sm"
                style={{ padding: "4px 8px", fontSize: "0.75rem" }}
                onClick={() => onNavigate("transfers")}
              >
                Manage
              </button>
            </div>
          </div>

          <div className="asset-row">
            <div className="asset-main">
              <div className="asset-icon" style={{ background: "hsla(142, 70%, 45%, 0.15)", color: "var(--success)" }}>
                <Coins size={18} />
              </div>
              <div>
                <div style={{ fontWeight: 600, color: "var(--text)", fontSize: "0.9rem" }}>
                  Steem Dollar ({assetSymbol("SBD")})
                </div>
                <div style={{ fontSize: "0.75rem", color: "var(--text-muted)" }}>
                  Pegged stablecoin
                </div>
              </div>
            </div>
            <div className="asset-values">
              <div className="asset-balance">
                <div style={{ fontWeight: "bold", color: "var(--text)" }}>
                  <PrivateAmount>
                    {formatNumber(sbdVal, numberFormat, 3)}
                  </PrivateAmount>
                </div>
                <div style={{ fontSize: "0.75rem", color: "var(--text-muted)" }}>
                  <PrivateAmount>
                    {displayValue(sbdVal * sbdPriceUsd)}
                  </PrivateAmount>
                </div>
              </div>
              <button
                className="btn btn-secondary btn-sm"
                style={{ padding: "4px 8px", fontSize: "0.75rem" }}
                onClick={() => onNavigate("transfers")}
              >
                Manage
              </button>
            </div>
          </div>

          <div className="asset-row">
            <div className="asset-main">
              <div className="asset-icon" style={{ background: "hsla(270, 85%, 65%, 0.15)", color: "var(--secondary)" }}>
                <TrendingUp size={18} />
              </div>
              <div>
                <div style={{ fontWeight: 600, color: "var(--text)", fontSize: "0.9rem" }}>
                  Steem Power (SP)
                </div>
                <div style={{ fontSize: "0.75rem", color: "var(--text-muted)" }}>
                  {delegatedVal > 0
                    ? "Total owned · includes delegated-out SP"
                    : receivedVal > 0
                      ? `Owned SP · ${formatNumber(effectiveSpVal, numberFormat, 3)} SP effective`
                      : "Total owned Steem Power"}
                </div>
              </div>
            </div>
            <div className="asset-values">
              <div className="asset-balance">
                <div style={{ fontWeight: "bold", color: "var(--text)" }}>
                  <PrivateAmount>
                    {formatNumber(ownedSpVal, numberFormat, 3)}
                  </PrivateAmount>{" "}
                  SP
                </div>
                <div style={{ fontSize: "0.75rem", color: "var(--text-muted)" }}>
                  {steemPriceUsd !== null ? (
                    <PrivateAmount>
                      {displayValue(ownedSpVal * steemPriceUsd)}
                    </PrivateAmount>
                  ) : (
                    "—"
                  )}
                </div>
              </div>
              <button
                className="btn btn-secondary btn-sm"
                style={{ padding: "4px 8px", fontSize: "0.75rem" }}
                onClick={() => onNavigate("power")}
              >
                Manage
              </button>
            </div>
          </div>

          <div className="asset-row" style={{ borderBottom: "none" }}>
            <div className="asset-main">
              <div className="asset-icon" style={{ background: "hsla(45, 90%, 50%, 0.15)", color: "var(--warning)" }}>
                <PiggyBank size={18} />
              </div>
              <div>
                <div style={{ fontWeight: 600, color: "var(--text)", fontSize: "0.9rem" }}>
                  Savings Vault
                </div>
                <div style={{ fontSize: "0.75rem", color: "var(--text-muted)" }}>
                  Locked cold assets (3-day unlock)
                </div>
              </div>
            </div>
            <div className="asset-values">
              <div className="asset-balance">
                <div style={{ fontWeight: "bold", color: "var(--text)", fontSize: "0.85rem" }}>
                  <PrivateAmount>
                    {formatNumber(saveSteemVal, numberFormat, 3)}
                  </PrivateAmount>{" "}
                  {assetSymbol("STEEM")}
                </div>
                <div style={{ fontWeight: "bold", color: "var(--text)", fontSize: "0.85rem", marginTop: "2px" }}>
                  <PrivateAmount>
                    {formatNumber(saveSbdVal, numberFormat, 3)}
                  </PrivateAmount>{" "}
                  {assetSymbol("SBD")}
                </div>
                {hasPrice && (
                  <div style={{ fontSize: "0.75rem", color: "var(--text-muted)", marginTop: "2px" }}>
                    <PrivateAmount>
                      {displayValue(
                        saveSteemVal * (steemPriceUsd ?? 0) +
                          saveSbdVal * sbdPriceUsd,
                      )}
                    </PrivateAmount>
                  </div>
                )}
              </div>
              <button
                className="btn btn-secondary btn-sm"
                style={{ padding: "4px 8px", fontSize: "0.75rem" }}
                onClick={() => onNavigate("transfers")}
              >
                Manage
              </button>
            </div>
          </div>
        </div>
      </div>

      <div className="glass-card home-activity">
        <div className="home-activity-bar">
          <div
            className="tab-segmented home-activity-tabs"
            role="tablist"
            aria-label="Home activity"
          >
            <button
              type="button"
              role="tab"
              aria-selected={homeTab === "activity"}
              className={`tab-segmented-btn${
                homeTab === "activity" ? " active" : ""
              }`}
              onClick={() => setHomeTab("activity")}
            >
              <History size={14} />
              Activity Log
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={homeTab === "history"}
              className={`tab-segmented-btn${
                homeTab === "history" ? " active" : ""
              }`}
              onClick={() => setHomeTab("history")}
            >
              <ArrowLeftRight size={14} />
              Transfer / Account History
            </button>
          </div>

          {homeTab === "history" && (
            <button
              type="button"
              className="home-activity-refresh"
              onClick={refreshHistory}
              disabled={historyLoading}
              title="Refresh account history"
              aria-label="Refresh account history"
            >
              <RefreshCw size={15} />
            </button>
          )}
        </div>

        {homeTab === "activity" ? (
          logs.length === 0 ? (
            <div className="home-activity-empty">
              No transactions in this session.
            </div>
          ) : (
            <div className="log-list">
              {logs.map((log) => (
                <div
                  key={log.id}
                  className={`log-item ${log.status}`}
                  style={{
                    padding: "8px 12px",
                    borderLeftWidth: "3px",
                    marginBottom: "6px",
                  }}
                >
                  <span className="log-time" style={{ fontSize: "0.75rem" }}>
                    {log.timestamp.toLocaleTimeString()}
                  </span>
                  <span
                    className="log-desc"
                    style={{ fontSize: "0.78rem", marginLeft: "10px" }}
                  >
                    {log.details}
                  </span>
                  <span
                    className={`badge ${
                      log.status === "success"
                        ? "badge-success"
                        : log.status === "failed"
                          ? "badge-error"
                          : "badge-warning"
                    }`}
                    style={{ fontSize: "0.65rem" }}
                  >
                    {log.status}
                  </span>
                </div>
              ))}
            </div>
          )
        ) : historyLoading && transfers.length === 0 ? (
          <div className="home-activity-empty">
            <span className="spinner spinner-primary" />
            <span>Scanning account history…</span>
          </div>
        ) : historyError ? (
          <div className="home-activity-empty error">
            <AlertTriangle size={15} />
            <span>{historyError}</span>
            <button
              type="button"
              className="btn btn-outline btn-sm"
              onClick={refreshHistory}
            >
              Retry
            </button>
          </div>
        ) : (
          <>
            {transfers.length === 0 ? (
              <div className="home-activity-empty">
                {historyNext === null
                  ? `No wallet activity found for @${accountName}.`
                  : "No wallet activity in this part of the history."}
              </div>
            ) : (
              <div className="home-history-list">
                {transfers.map((transfer) => {
                  const party = transferCounterparty(transfer);
                  const showParty = party && party !== accountName;
                  const amounts = transferAmounts(transfer);
                  return (
                    <div
                      className="withdrawal-row history-row"
                      key={`${transfer.index}-${transfer.txId}`}
                    >
                      <div
                        className={`history-icon ${
                          transfer.direction === "in" ? "in" : "out"
                        }`}
                      >
                        {transfer.direction === "in" ? (
                          <ArrowDownLeft size={15} />
                        ) : (
                          <ArrowUpRight size={15} />
                        )}
                      </div>
                      <div className="history-title">
                        <span className="history-kind">
                          {transferLabel(transfer.type)}
                        </span>
                        {showParty && (
                          <span className="history-party">@{party}</span>
                        )}
                      </div>
                      <div
                        className={`history-amount ${
                          transfer.direction === "in" ? "in" : "out"
                        }`}
                      >
                        {amounts.map((amount) => (
                          <span key={amount}>{amount}</span>
                        ))}
                      </div>
                      <div className="history-meta">
                        {transfer.memo ? `${transfer.memo} · ` : ""}
                        {formatTransferTime(transfer.timestamp)}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {historyLoading && transfers.length > 0 && (
              <div className="home-activity-empty">
                <span className="spinner spinner-primary" />
                <span>Loading older activity…</span>
              </div>
            )}

            {(historyNext !== null || !historyAtNewest) && (
              <div className="pagination-bar">
                <span className="pagination-info">
                  {transfers.length} entr{transfers.length === 1 ? "y" : "ies"} ·
                  newest first
                </span>
                <div className="pagination-controls">
                  <button
                    type="button"
                    className="btn btn-outline btn-sm"
                    onClick={showNewest}
                    disabled={historyAtNewest || historyLoading}
                  >
                    <ChevronUp size={14} style={{ marginRight: 4 }} />
                    Newest
                  </button>
                  <button
                    type="button"
                    className="btn btn-outline btn-sm"
                    onClick={loadOlder}
                    disabled={historyNext === null || historyLoading}
                  >
                    <ChevronDown size={14} style={{ marginRight: 4 }} />
                    Older
                  </button>
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
};
