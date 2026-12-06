import React from "react";
import { TrendingDown, Clock, Zap } from "lucide-react";
import { AccountData } from "../types";
import { vestsToSteem } from "../lib/steem";
import { PrivateAmount } from "./PrivateAmount";

interface PowerDownCardProps {
  accountData: AccountData | null;
  vestingRatio: number | null;
  onNavigate: (tab: string) => void;
}

/**
 * Shows an informational amber-accented card when the account has an
 * active power-down (vesting_withdraw_rate > 0).
 * Steem power-down distributes in 4 equal weekly instalments (HF23+).
 * Uses the app-level vestingRatio prop for accurate SP conversion.
 */
export const PowerDownCard: React.FC<PowerDownCardProps> = ({
  accountData,
  vestingRatio,
  onNavigate,
}) => {
  const raw = accountData as any;

  // Steem node fields for an active powerdown
  const withdrawRate: string = raw?.vesting_withdraw_rate ?? "0.000000 VESTS";
  const nextPayout: string | undefined = raw?.next_vesting_withdrawal;
  const toWithdraw: string = raw?.to_withdraw ?? "0";
  const withdrawn: string = raw?.withdrawn ?? "0";

  const rateVests = parseFloat(withdrawRate);
  // to_withdraw and withdrawn are stored as micro-VESTS (integer strings) by the node
  const totalVests = parseFloat(toWithdraw) / 1e6;
  const doneVests = parseFloat(withdrawn) / 1e6;
  const remainingVests = Math.max(0, totalVests - doneVests);

  const isActive = rateVests > 0 && remainingVests > 0;

  if (!isActive) return null;

  // Steem power-down completes in 4 weekly instalments (HF23+).
  const POWERDOWN_WEEKS = 4;

  // Use live ratio if available; show raw VESTS if not yet loaded
  const rateSp =
    vestingRatio !== null ? vestsToSteem(rateVests, vestingRatio) : null;
  const remainingSp =
    vestingRatio !== null ? vestsToSteem(remainingVests, vestingRatio) : null;

  // How many weekly payments are left (capped at 4)
  const weeksRemaining =
    rateVests > 0
      ? Math.min(POWERDOWN_WEEKS, Math.ceil(remainingVests / rateVests))
      : 0;

  // Format next payout date
  let nextPayoutLabel = "—";
  if (nextPayout) {
    try {
      const d = new Date(
        nextPayout.endsWith("Z") ? nextPayout : nextPayout + "Z",
      );
      nextPayoutLabel = d.toLocaleDateString(undefined, {
        month: "short",
        day: "numeric",
        year: "numeric",
      });
    } catch {
      nextPayoutLabel = nextPayout;
    }
  }

  // Progress percentage
  const progressPct =
    totalVests > 0 ? Math.min(100, (doneVests / totalVests) * 100) : 0;

  const rateLabel =
    rateSp !== null
      ? `${rateSp.toFixed(3)} SP/week`
      : `${rateVests.toFixed(6)} VESTS/week`;
  const remainingLabel =
    remainingSp !== null
      ? `${remainingSp.toFixed(3)} SP remaining`
      : `${remainingVests.toFixed(6)} VESTS remaining`;

  return (
    <div
      className="glass-card"
      style={{
        marginBottom: "24px",
        borderLeft: "4px solid hsl(38 92% 50%)",
        background: "hsla(38, 92%, 50%, 0.07)",
        padding: "16px 20px",
      }}
    >
      {/* Header row */}
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "flex-start",
          gap: "12px",
        }}
      >
        {/* Icon + title */}
        <div style={{ display: "flex", alignItems: "flex-start", gap: "12px" }}>
          <div
            style={{
              width: "38px",
              height: "38px",
              borderRadius: "10px",
              background: "hsla(38, 92%, 50%, 0.18)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              flexShrink: 0,
            }}
          >
            <TrendingDown size={18} color="hsl(38 92% 50%)" />
          </div>
          <div>
            <h4
              style={{
                display: "flex",
                alignItems: "center",
                gap: "6px",
                color: "hsl(38 92% 50%)",
                margin: 0,
                fontSize: "0.88rem",
                fontWeight: 600,
              }}
            >
              <Zap size={13} />
              Active Power-Down in Progress
            </h4>
            <p
              className="balance-amount"
              style={{
                fontSize: "0.78rem",
                color: "var(--text-secondary)",
                marginTop: "3px",
                lineHeight: 1.4,
              }}
            >
              <PrivateAmount>{rateLabel}</PrivateAmount> ·{" "}
              <PrivateAmount>{remainingLabel}</PrivateAmount> ·{" "}
              {weeksRemaining} week{weeksRemaining !== 1 ? "s" : ""} left
            </p>
          </div>
        </div>

        {/* Manage button */}
        <button
          className="btn btn-secondary btn-sm"
          style={{ flexShrink: 0, minWidth: "76px" }}
          onClick={() => onNavigate("power")}
        >
          Manage
        </button>
      </div>

      {/* Progress bar */}
      <div
        style={{
          marginTop: "12px",
          height: "5px",
          borderRadius: "999px",
          background: "hsla(38, 92%, 50%, 0.15)",
          overflow: "hidden",
        }}
      >
        <div
          style={{
            height: "100%",
            width: `${progressPct}%`,
            background: "hsl(38 92% 50%)",
            borderRadius: "999px",
            transition: "width 0.4s ease",
          }}
        />
      </div>

      {/* Next payout row */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: "5px",
          marginTop: "8px",
          fontSize: "0.73rem",
          color: "var(--text-muted)",
        }}
      >
        <Clock size={11} />
        Next payout:{" "}
        <strong style={{ color: "var(--text-secondary)" }}>
          {nextPayoutLabel}
        </strong>
        <span style={{ marginLeft: "auto" }}>
          {progressPct.toFixed(1)}% complete
        </span>
      </div>
    </div>
  );
};
