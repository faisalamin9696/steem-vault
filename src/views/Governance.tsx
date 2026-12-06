import React from "react";
import { ShieldCheck, FileText } from "lucide-react";
import { Client } from "../lib/steemClient";
import { BroadcastFn } from "../types";
import { Witnesses } from "./Witnesses";
import { Proposals } from "./Proposals";

export type GovernanceTab = "witnesses" | "proposals";

interface GovernanceProps {
  onBroadcast: BroadcastFn;
  client: Client;
  accountName: string;
  vestingRatio: number | null;
  tab: GovernanceTab;
  onTabChange: (tab: GovernanceTab) => void;
}

/**
 * Governance page: groups witness voting and SPS proposal voting behind one
 * sidebar destination since both are stake-weighted on-chain votes.
 */
export const Governance: React.FC<GovernanceProps> = ({
  onBroadcast,
  client,
  accountName,
  vestingRatio,
  tab,
  onTabChange,
}) => (
  <div className="page-body">
    <div className="tab-segmented tab-segmented--main">
      <button
        type="button"
        className={`tab-segmented-btn ${tab === "witnesses" ? "active" : ""}`}
        onClick={() => onTabChange("witnesses")}
      >
        <ShieldCheck size={15} aria-hidden="true" />
        Witnesses
      </button>
      <button
        type="button"
        className={`tab-segmented-btn ${tab === "proposals" ? "active" : ""}`}
        onClick={() => onTabChange("proposals")}
      >
        <FileText size={15} aria-hidden="true" />
        Proposals
      </button>
    </div>

    {tab === "witnesses" ? (
      <Witnesses
        onBroadcast={onBroadcast}
        client={client}
        accountName={accountName}
        vestingRatio={vestingRatio}
      />
    ) : (
      <Proposals
        onBroadcast={onBroadcast}
        client={client}
        accountName={accountName}
        vestingRatio={vestingRatio}
      />
    )}
  </div>
);
