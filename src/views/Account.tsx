import React from "react";
import { KeyRound, LifeBuoy } from "lucide-react";
import { Client } from "../lib/steemClient";
import { AccountData, BroadcastFn, KeyRole } from "../types";
import { Authorities } from "./Authorities";
import { Recovery } from "./Recovery";

export type AccountTab = "authorities" | "recovery";

interface AccountProps {
  accountData: AccountData | null;
  onBroadcast: BroadcastFn;
  client: Client;
  accountName: string;
  keyStatus: Record<KeyRole, boolean>;
  tab: AccountTab;
  onTabChange: (tab: AccountTab) => void;
}

/**
 * Account page: groups authority management and account recovery behind one
 * sidebar destination so key permissions and recovery live together.
 */
export const Account: React.FC<AccountProps> = ({
  accountData,
  onBroadcast,
  client,
  accountName,
  keyStatus,
  tab,
  onTabChange,
}) => (
  <div className="page-body">
    <div className="tab-segmented tab-segmented--main">
      <button
        type="button"
        className={`tab-segmented-btn ${tab === "authorities" ? "active" : ""}`}
        onClick={() => onTabChange("authorities")}
      >
        <KeyRound size={15} aria-hidden="true" />
        Authorities
      </button>
      <button
        type="button"
        className={`tab-segmented-btn ${tab === "recovery" ? "active" : ""}`}
        onClick={() => onTabChange("recovery")}
      >
        <LifeBuoy size={15} aria-hidden="true" />
        Recovery
      </button>
    </div>

    {tab === "authorities" ? (
      <Authorities
        accountData={accountData}
        onBroadcast={onBroadcast}
        accountName={accountName}
        keyStatus={keyStatus}
      />
    ) : (
      <Recovery
        accountData={accountData}
        onBroadcast={onBroadcast}
        client={client}
        accountName={accountName}
      />
    )}
  </div>
);
