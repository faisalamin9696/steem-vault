import React, { useState } from "react";
import { Award, Sparkles } from "lucide-react";
import {
  VESTS_FALLBACK_RATIO,
  steemOps,
  vestsToSteem,
} from "../lib/steem";
import { assetSymbol } from "../lib/network";
import { AccountData, BroadcastFn } from "../types";
import { PrivateAmount } from "./PrivateAmount";

interface ClaimRewardsCardProps {
  accountData: AccountData | null;
  accountName: string;
  vestingRatio: number | null;
  onBroadcast: BroadcastFn;
}

export const ClaimRewardsCard: React.FC<ClaimRewardsCardProps> = ({
  accountData,
  accountName,
  vestingRatio,
  onBroadcast,
}) => {
  const [isClaiming, setIsClaiming] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");

  const rewardSteem =
    accountData && (accountData as any).reward_steem_balance
      ? (accountData as any).reward_steem_balance
      : `0.000 ${assetSymbol("STEEM")}`;
  const rewardSbd =
    accountData && (accountData as any).reward_sbd_balance
      ? (accountData as any).reward_sbd_balance
      : `0.000 ${assetSymbol("SBD")}`;
  const rewardVests =
    accountData && (accountData as any).reward_vesting_balance
      ? (accountData as any).reward_vesting_balance
      : "0.000000 VESTS";

  // Show the user-facing SP value even before the live vesting ratio arrives.
  // The raw VESTS amount is still what gets signed in the claim operation.
  const ratio = vestingRatio ?? VESTS_FALLBACK_RATIO;
  const rewardSp = vestsToSteem(parseFloat(rewardVests), ratio);

  const hasRewards =
    parseFloat(rewardSteem) > 0 ||
    parseFloat(rewardSbd) > 0 ||
    parseFloat(rewardVests) > 0;

  if (!hasRewards) return null;

  const handleClaim = async () => {
    if (!accountData) return;
    setErrorMsg("");
    setIsClaiming(true);
    try {
      await onBroadcast(
        () =>
          steemOps.claimRewards(
            accountName,
            rewardSteem,
            rewardSbd,
            rewardVests,
          ),
        "Rewards claimed successfully!",
        {
          role: "posting",
          // The chain also accepts the active authority for posting
          // operations, so claiming still works when only the active key was
          // imported.
          fallbackRoles: ["active"],
          confirm: {
            title: "Claim pending rewards?",
            description:
              "Claiming moves your pending author/curation rewards into your wallet. This is signed with your posting key, or your active key when the posting key is not loaded.",
            details: [
              { label: "Account", value: `@${accountName}` },
              { label: assetSymbol("STEEM"), value: rewardSteem, mono: true },
              { label: assetSymbol("SBD"), value: rewardSbd, mono: true },
              { label: "SP", value: `${rewardSp.toFixed(3)} SP`, mono: true },
            ],
            confirmLabel: "Claim Rewards",
          },
        },
      );
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setIsClaiming(false);
    }
  };

  // Build reward display parts. SP is always shown in user-facing units.
  const rewardParts: string[] = [];
  if (parseFloat(rewardSteem) > 0) rewardParts.push(rewardSteem);
  if (parseFloat(rewardSbd) > 0) rewardParts.push(rewardSbd);
  if (parseFloat(rewardVests) > 0) {
    rewardParts.push(`${rewardSp.toFixed(3)} SP`);
  }

  return (
    <div
      className="glass-card"
      style={{
        marginBottom: "24px",
        borderLeft: "4px solid var(--success)",
        background: "hsla(142, 70%, 45%, 0.08)",
        padding: "16px 20px",
      }}
    >
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          gap: "12px",
        }}
      >
        {/* Left: icon + text */}
        <div style={{ display: "flex", alignItems: "flex-start", gap: "12px" }}>
          <div
            style={{
              width: "38px",
              height: "38px",
              borderRadius: "10px",
              background: "hsla(142, 70%, 45%, 0.18)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              flexShrink: 0,
            }}
          >
            <Sparkles size={18} color="var(--success)" />
          </div>
          <div>
            <h4
              style={{
                display: "flex",
                alignItems: "center",
                gap: "6px",
                color: "var(--success)",
                margin: 0,
                fontSize: "0.88rem",
                fontWeight: 600,
              }}
            >
              <Award size={14} />
              Claimable Rewards Pending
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
              <PrivateAmount>{rewardParts.join(" · ")}</PrivateAmount>
            </p>
            {errorMsg && (
              <p
                style={{
                  fontSize: "0.74rem",
                  color: "var(--error)",
                  marginTop: "6px",
                  lineHeight: 1.4,
                }}
              >
                {errorMsg}
              </p>
            )}
          </div>
        </div>

        {/* Right: claim button */}
        <button
          className="btn btn-sm"
          style={{
            backgroundColor: "var(--success)",
            color: "#fff",
            border: "none",
            boxShadow: "none",
            flexShrink: 0,
            minWidth: "76px",
          }}
          onClick={handleClaim}
          disabled={isClaiming}
        >
          {isClaiming ? "Claiming…" : "Claim"}
        </button>
      </div>
    </div>
  );
};
